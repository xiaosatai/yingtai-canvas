import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_CONCURRENCY } from '../../shared/admin.ts'
import type { AdminError, AdminJob, QueueSettings, QueueState } from '../../shared/admin.ts'
import type { Job, JobInput, Overview } from '../../shared/types.ts'
import { initAdminPolicy, queuePolicy, runtimeErrorMessage } from './admin-policy.ts'

type Result = Job['results'][number]
const timeoutError = '生成超过等待上限，未自动重试；请先核对用量'
const restartError = '服务重启，任务中断。请确认结果后再决定是否重新生成。'
const defaultConcurrency = 2
// Provider queues for video take longer than the administrator's image deadline.
const videoTimeoutSeconds = 15 * 60
const validConcurrency = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENCY
function checkConcurrency(n: number) {
  if (!validConcurrency(n)) throw new RangeError(`并发数必须为 1 至 ${MAX_CONCURRENCY} 的整数`)
}
type Worker = (
  owner: string,
  input: JobInput,
  index: number,
  signal: AbortSignal,
  video: {
    jobId: string
    taskId?: string
    relayRevision?: number
    onProgress: (taskId: string, progress: number) => void
  },
) => Promise<Omit<Result, 'index'>>
type Row = Omit<Job, 'input' | 'results' | 'progress'> & {
  input: string
  results: string
  owner: string
  next: number
  cost: number
  total: number
  video_task: string | null
  video_progress: number | null
  relay_revision: number | null
}
type Claim = Pick<Row, 'id' | 'owner' | 'cost' | 'next' | 'total'>

function expose({ id, input, model, created, updated, status, results, video_progress }: Row): Job {
  return {
    id,
    input: JSON.parse(input),
    model,
    created,
    updated,
    status,
    results: JSON.parse(results),
    ...(video_progress == null ? {} : { progress: video_progress }),
  }
}

// One scheduler per SQLite database. Each claim is one output, not a whole image batch.
export function createQueue(db: DatabaseSync, worker: Worker) {
  initAdminPolicy(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL, input TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      total INTEGER NOT NULL, cost INTEGER NOT NULL, next INTEGER NOT NULL DEFAULT 0,
      results TEXT NOT NULL DEFAULT '[]', video_task TEXT, video_progress INTEGER, relay_revision INTEGER, UNIQUE(owner,token)
    );
    CREATE INDEX IF NOT EXISTS jobs_project ON jobs(owner,project,created DESC);
    CREATE INDEX IF NOT EXISTS jobs_active ON jobs(created) WHERE status IN ('pending','running');
    CREATE TABLE IF NOT EXISTS queue_config (id INTEGER PRIMARY KEY, concurrency INTEGER NOT NULL);
    INSERT OR IGNORE INTO queue_config(id,concurrency) VALUES(1,${defaultConcurrency});
    -- Upgrade only unclaimed legacy jobs; neither the saved limit nor the
    -- per-image results of already dispatched jobs need a migration.
    UPDATE jobs SET cost=CASE WHEN json_extract(input,'$.action')='svg' THEN 4 ELSE 2 END
      WHERE status='pending' AND cost=1 AND
      (channel='preview' OR json_extract(input,'$.action') IN ('mask','svg'));
  `)
  const columns = db.prepare('PRAGMA table_info(jobs)').all()
  if (!columns.some((column) => column.name === 'video_task'))
    db.exec('ALTER TABLE jobs ADD COLUMN video_task TEXT')
  if (!columns.some((column) => column.name === 'video_progress'))
    db.exec('ALTER TABLE jobs ADD COLUMN video_progress INTEGER')
  if (!columns.some((column) => column.name === 'relay_revision'))
    db.exec('ALTER TABLE jobs ADD COLUMN relay_revision INTEGER')
  const active = new Map<AbortController, { id: string; owner: string; cost: number }>()
  const readLimit = db.prepare('SELECT concurrency FROM queue_config WHERE id=1')
  function concurrencyLimit() {
    const n = Number(readLimit.get()!.concurrency)
    return validConcurrency(n) ? n : defaultConcurrency
  }
  const turns = new Set<string>()
  let stopped = false
  let scheduled: NodeJS.Immediate | undefined

  const byId = db.prepare('SELECT * FROM jobs WHERE owner=? AND id=?')
  const byKey = db.prepare('SELECT * FROM jobs WHERE owner=? AND token=?')
  // Long-running jobs must not disappear when many newer jobs finish first.
  // Keep newly settled results in the same window, then restore creation order for the UI.
  const byProject = db.prepare(`SELECT * FROM (
    SELECT *,rowid AS seq FROM jobs WHERE owner=? AND project=?
    ORDER BY (status IN ('pending','running')) DESC,updated DESC,rowid DESC LIMIT 100
  ) ORDER BY created DESC,seq DESC`)
  const pending = db.prepare(`SELECT id,owner,cost,next,total FROM jobs
    WHERE status IN ('pending','running') AND next<total ORDER BY created,rowid`)
  const claim = db.prepare(`UPDATE jobs SET next=next+1,status='running',updated=?
    WHERE id=? AND next=? AND status IN ('pending','running') RETURNING input,video_task,video_progress,relay_revision`)
  const update = db.prepare(`UPDATE jobs SET results=?,status=?,updated=?,
    video_progress=CASE WHEN video_progress IS NOT NULL AND ?='done' THEN 100 ELSE video_progress END
    WHERE id=? AND status='running'`)
  const updateVideo =
    db.prepare(`UPDATE jobs SET video_task=?,video_progress=max(coalesce(video_progress,0),?),updated=?
    WHERE id=? AND status='running' AND (video_task IS NULL OR video_task=?)`)

  function persist(id: string, results: Result[], total: number) {
    results.sort((a, b) => a.index - b.index)
    const status =
      results.length < total ? 'running' : results.some((r) => r.media.length) ? 'done' : 'failed'
    update.run(JSON.stringify(results), status, Date.now(), status, id)
  }

  // A dispatched request might already have incurred a charge. Never replay one on startup.
  // Acknowledged video IDs let us resume read-only polling instead of submitting again.
  db.exec(`UPDATE jobs SET next=0,status='pending' WHERE status='running' AND total=1
    AND video_task IS NOT NULL AND json_array_length(results)=0 AND json_extract(input,'$.action')='video'`)
  // Fully pending jobs are safe to resume; interrupted batches retain their completed images.
  for (const row of db.prepare("SELECT * FROM jobs WHERE status='running'").all() as Row[]) {
    const { results } = expose(row)
    for (let index = 0; index < row.total; index++) {
      if (!results.some((r) => r.index === index)) {
        results.push({ index, media: [], error: restartError })
      }
    }
    persist(row.id, results, row.total)
  }

  function schedule() {
    if (!scheduled && !stopped) scheduled = setImmediate(drain)
  }

  function drain() {
    scheduled = undefined
    const policy = queuePolicy(db)
    if (policy.paused) return
    const concurrency = concurrencyLimit()
    if (active.size >= concurrency) return
    // Existing cost classes 1/4/8 keep the old behavior up to eight slots.
    // Only ordinary remote requests scale: local CPU work (2) gets at most eight
    // slots, large requests reserve half the capacity, and 8K reserves all of it.
    const capacity = Math.max(8, concurrency)
    function weight(cost: number) {
      if (cost === 1) return 1
      if (cost === 2) return capacity / 8
      if (cost === 4) return capacity / 2
      return capacity
    }
    // Recompute from live workers on every drain: administrators may change
    // the limit while requests are in flight, including during cancellation.
    let budget = capacity
    for (const running of active.values()) budget -= weight(running.cost)
    const owners = new Map<string, Claim[]>()
    for (const row of pending.all() as Claim[]) {
      const jobs = owners.get(row.owner) ?? []
      jobs.push(row)
      owners.set(row.owner, jobs)
      turns.add(row.owner)
    }
    for (const owner of turns) if (!owners.has(owner)) turns.delete(owner)
    // Oldest job first per account, one output per turn. Keep the next account
    // across drains so even a single slot cannot be monopolized by one batch.
    while (!stopped && turns.size && active.size < concurrency) {
      const owner = turns.values().next().value!
      const jobs = owners.get(owner)!
      const row = jobs[0]
      const units = weight(row.cost)
      // Do not let a steady stream of smaller requests starve an exclusive job.
      if (units > budget) break
      const claimed = claim.get(Date.now(), row.id, row.next)
      if (!claimed) {
        schedule()
        break
      }
      const controller = new AbortController()
      active.set(controller, { id: row.id, owner, cost: row.cost })
      budget -= units
      turns.delete(owner)
      void run(
        { ...row, ...(claimed as Pick<Row, 'input' | 'video_task' | 'video_progress' | 'relay_revision'>) },
        controller,
        policy.timeoutSeconds,
      )
      if (++row.next === row.total) jobs.shift()
      if (jobs.length) turns.add(owner)
    }
  }

  async function run(
    row: Claim & Pick<Row, 'input' | 'video_task' | 'video_progress' | 'relay_revision'>,
    controller: AbortController,
    timeoutSeconds: number,
  ) {
    const { owner, id, next: index } = row
    const timeout = AbortSignal.timeout(
      (row.video_progress === null ? timeoutSeconds : videoTimeoutSeconds) * 1000,
    )
    const signal = AbortSignal.any([controller.signal, timeout])
    try {
      let result: Omit<Result, 'index'>
      try {
        const input = JSON.parse(row.input) as JobInput
        result = await worker(owner, input, index, signal, {
          jobId: id,
          ...(row.relay_revision !== null && { relayRevision: row.relay_revision }),
          ...(row.video_task === null ? {} : { taskId: row.video_task }),
          onProgress(taskId, progress) {
            signal.throwIfAborted()
            if (input.action !== 'video' || !taskId || taskId.length > 256)
              throw new Error('Invalid video task ID')
            const percent = Number.isFinite(progress) ? Math.min(99, Math.max(0, Math.round(progress))) : 0
            if (!updateVideo.run(taskId, percent, Date.now(), id, taskId).changes)
              throw new Error('Video job no longer active or task ID changed')
          },
        })
      } catch {
        // Don't log or persist arbitrary third-party errors, request URLs or credentials.
        result = { media: [], error: '生成失败，请检查通道配置或稍后重试' }
      }
      if (stopped || controller.signal.aborted) return
      if (timeout.aborted && !result.media.length) result = { media: [], error: timeoutError }
      // Read again after await: other indices may have completed in the meantime.
      const current = byId.get(owner, id) as Row | undefined
      if (current?.status !== 'running') return
      const { results } = expose(current)
      results.push({ ...result, index })
      persist(id, results, current.total)
    } finally {
      active.delete(controller)
      schedule()
    }
  }

  function get(owner: string, id: string) {
    const row = byId.get(owner, id) as Row | undefined
    return row && expose(row)
  }

  function replay(owner: string, key: string) {
    const row = byKey.get(owner, key) as Row | undefined
    return row && expose(row)
  }

  function list(owner: string, project: string) {
    return (byProject.all(owner, project) as Row[]).map(expose)
  }

  function enqueue(
    owner: string,
    input: JobInput,
    model: string,
    cost: 1 | 2 | 4 | 8,
    relayRevision?: number,
  ): Job {
    const created = Date.now()
    const id = randomUUID()
    db.prepare(
      `INSERT INTO jobs(id,owner,project,token,channel,model,input,status,created,updated,total,cost,video_progress,relay_revision)
      VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?,?,?)`,
    ).run(
      id,
      owner,
      input.project,
      input.key,
      input.channel,
      model,
      JSON.stringify(input),
      created,
      created,
      input.count,
      cost,
      input.action === 'video' ? 0 : null,
      relayRevision ?? null,
    )
    schedule()
    return {
      id,
      input,
      created,
      updated: created,
      model,
      status: 'pending',
      results: [],
      ...(input.action === 'video' ? { progress: 0 } : {}),
    }
  }

  function cancel(owner: string, id: string) {
    if (
      db
        .prepare(
          `UPDATE jobs SET status='cancelled', updated=?
      WHERE owner=? AND id=? AND status IN ('pending','running')`,
        )
        .run(Date.now(), owner, id).changes
    ) {
      for (const [controller, running] of active) if (running.id === id) controller.abort()
      schedule()
    }
    return get(owner, id)
  }

  function abortDisabled(owner: string) {
    for (const [controller, running] of active) if (running.owner === owner) controller.abort()
    schedule()
  }

  function state(): QueueState {
    const counts = db
      .prepare(
        `SELECT (SELECT count(*) FROM projects) AS projects,
      (SELECT count(*) FROM media) AS media, count(*) AS jobs,
      count(*) FILTER (WHERE status='running') AS running,
      count(*) FILTER (WHERE status='pending') AS waiting FROM jobs`,
      )
      .get() as Pick<Overview, 'projects' | 'media' | 'jobs' | 'running' | 'waiting'>
    return { ...counts, ...queuePolicy(db), active: active.size, concurrency: concurrencyLimit() }
  }

  function overview(): Overview {
    const { projects, media, jobs, running, waiting, concurrency } = state()
    const users = db.prepare('SELECT id,name,role FROM users ORDER BY rowid DESC').all() as Overview['users']
    const errors = errorPage(20, 0, 'generation', null).items.map(({ message, created }) => ({
      message,
      created,
    }))
    return { projects, media, jobs, running, waiting, users, errors, concurrency }
  }

  function setConcurrency(value: number) {
    checkConcurrency(value)
    db.prepare('UPDATE queue_config SET concurrency=? WHERE id=1').run(value)
    schedule()
  }

  function setSettings({ concurrency, timeoutSeconds, paused }: QueueSettings) {
    checkConcurrency(concurrency)
    db.prepare('UPDATE studio_policy SET queue_paused=?,queue_timeout=? WHERE id=1').run(
      Number(paused),
      timeoutSeconds,
    )
    setConcurrency(concurrency)
  }

  function jobsPage(limit: number, offset: number, modelType: AdminJob['modelType'] | null = null) {
    // Use the saved action, not the model ID or a channel that may since have been edited or removed.
    const video = `json_extract(j.input,'$.action')='video'`
    const type = `CASE WHEN ${video} THEN 'video' ELSE 'image' END`
    type AdminJobRow = Omit<AdminJob, 'progress'> & { progress: number | null }
    const rows = db
      .prepare(
        `SELECT j.id,u.name AS ownerName,j.model,j.status,j.created,j.total,
      ${type} AS modelType, CASE WHEN ${video} THEN j.video_progress END AS progress,
      json_array_length(j.results) AS finished FROM jobs j JOIN users u ON j.owner=u.id
      WHERE j.status IN ('running','pending') AND (? IS NULL OR ${type}=?)
      ORDER BY j.created,j.rowid LIMIT ? OFFSET ?`,
      )
      .all(modelType, modelType, limit + 1, offset) as AdminJobRow[]
    const items = rows
      .slice(0, limit)
      .map(({ progress, ...job }): AdminJob => (progress === null ? job : { ...job, progress }))
    return { items, more: rows.length > limit }
  }

  const errors = `WITH errors AS (
    SELECT 'job:' || j.id || ':' || json_extract(r.value,'$.index') AS id, j.updated AS created,
      'generation' AS source, j.id AS jobId, json_extract(r.value,'$.index') AS idx,
      CASE json_extract(r.value,'$.error') WHEN ? THEN 'timeout' WHEN ? THEN 'restart' ELSE 'failed' END AS code
    FROM jobs j, json_each(j.results) r WHERE json_extract(r.value,'$.error') IS NOT NULL
    UNION ALL
    SELECT 'event:' || id, created, source, NULL, NULL, code FROM admin_runtime_errors
  )`

  type ErrorRow = Omit<AdminError, 'message' | 'index'> & { idx: number | null; code: string }
  function mapError({ idx, code, ...row }: ErrorRow): AdminError {
    return { ...row, index: idx, message: runtimeErrorMessage(row.source, code) }
  }

  function errorPage(limit: number, offset: number, source: string | null, jobId: string | null) {
    const rows = db
      .prepare(
        `${errors} SELECT * FROM errors WHERE source=coalesce(?,source)
      AND (? IS NULL OR jobId=?) ORDER BY created DESC,id DESC LIMIT ? OFFSET ?`,
      )
      .all(timeoutError, restartError, source, jobId, jobId, limit + 1, offset) as ErrorRow[]
    return { items: rows.slice(0, limit).map(mapError), more: rows.length > limit }
  }

  function errorDetail(id: string) {
    const row = db
      .prepare(`${errors} SELECT * FROM errors WHERE id=?`)
      .get(timeoutError, restartError, id) as ErrorRow | undefined
    return row && mapError(row)
  }

  function stop() {
    stopped = true
    if (scheduled) clearImmediate(scheduled)
    for (const controller of active.keys()) controller.abort()
  }

  schedule()
  return {
    get,
    replay,
    list,
    enqueue,
    cancel,
    abortDisabled,
    overview,
    state,
    setConcurrency,
    setSettings,
    jobsPage,
    errorPage,
    errorDetail,
    stop,
  }
}
