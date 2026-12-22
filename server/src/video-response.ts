import { setTimeout as delay } from 'node:timers/promises'
import {
  type exchange,
  MAX_VIDEO,
  MAX_VIDEO_STATUS,
  providerFailure,
  publicUrl,
  RenderError,
  validateBaseUrl,
  VideoQueryError,
} from './transport.ts'

type VideoResponseOptions = {
  endpoint: string
  secret: string
  signal: AbortSignal
  onProgress: (taskId: string, progress: number) => void
  taskId?: string
  submitted?: Buffer
}

type Fields = Record<string, unknown>
const completed = new Set(['completed', 'succeeded', 'success', 'finished', 'done'])
const failed = new Set(['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired'])
const active = new Set(['queued', 'pending', 'submitted', 'processing', 'running', 'in_progress'])

function record(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined
}

function taskRecords(bytes: Buffer): Fields[] {
  if (bytes.length > MAX_VIDEO_STATUS) return []
  try {
    const records: Fields[] = []
    let fields = record(JSON.parse(bytes.toString('utf8')))
    for (let depth = 0; fields && depth < 4; depth++) {
      records.unshift(fields)
      fields = record(fields.data)
    }
    return fields ? [] : records
  } catch {
    return []
  }
}

function taskIds(records: Fields[]) {
  return records.flatMap(({ id, task_id }) => [id, task_id].filter((value) => value !== undefined))
}

function validTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(value)
}

function statusFields({ status, state }: Fields) {
  return [status, state]
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .map((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_'),
    )
}

function taskStatus(records: Fields[]) {
  const statuses = records.flatMap(statusFields)
  // An outer envelope may say "success" while the inner task is running or
  // has merely been accepted without any state yet.
  const task = records.find(
    (fields) => fields.id !== undefined || fields.task_id !== undefined || statusFields(fields).length,
  )
  return (
    statuses.find((status) => failed.has(status)) ??
    statuses.find((status) => active.has(status)) ??
    (task && statusFields(task)[0])
  )
}

function percent(value: unknown) {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\s*\d+(?:\.\d+)?%?\s*$/.test(value)
        ? Number.parseFloat(value)
        : 0
  return Number.isFinite(number) ? Math.min(99, Math.max(0, Math.floor(number))) : 0
}

function resultUrl(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 16)) {
      const url = resultUrl(item, depth + 1)
      if (url) return url
    }
    return undefined
  }
  const fields = record(value)
  if (!fields) return undefined
  if (typeof fields.video_url === 'string' && fields.video_url) return fields.video_url
  if (typeof fields.official_video_url === 'string' && fields.official_video_url)
    return fields.official_video_url
  for (const key of ['result', 'output', 'video', 'videos', 'data', 'content']) {
    const url = resultUrl(fields[key], depth + 1)
    if (url) return url
  }
  return typeof fields.url === 'string' && fields.url ? fields.url : undefined
}

// Receives the one-shot POST response or resumes a known task. All I/O here is GET.
export async function receiveVideo(options: VideoResponseOptions, send: typeof exchange): Promise<Buffer> {
  const { endpoint, secret, signal, onProgress, submitted } = options
  const base = validateBaseUrl(endpoint)
  if (!base.pathname.endsWith('/videos')) throw new RenderError('视频请求目标不匹配')
  const authorization = `Bearer ${secret}`
  const initial = submitted === undefined ? undefined : taskRecords(submitted)
  let id = options.taskId
  if (id === undefined) {
    const ids = taskIds(initial ?? [])
    const first = ids[0]
    if (!validTaskId(first) || ids.some((candidate) => candidate !== first))
      throw new RenderError('未收到有效的视频任务编号，请先核对上游任务和用量，未重新提交')
    id = first
    onProgress(id, 0)
  }
  if (!validTaskId(id)) throw new RenderError('视频任务编号无效，未重新提交')
  const query = `${base.href}/${id}`

  const download = async (records: Fields[], status: string | undefined) => {
    if (status && failed.has(status))
      throw providerFailure(undefined, records.find((fields) => fields.error)?.error ?? status, 'video')
    if (!status || !completed.has(status)) return undefined
    const url = records.map((fields) => resultUrl(fields)).find((value) => value !== undefined)
    if (!url && status !== 'completed') return undefined
    signal.throwIfAborted()
    const data = url
      ? await send(publicUrl(url).href, signal, undefined, { kind: 'video-media' })
      : await send(`${query}/content`, signal, undefined, {
          kind: 'video-content',
          origin: base.origin,
          authorization,
        })
    if (!data.length || data.length > MAX_VIDEO) throw new RenderError('视频结果为空或超过 128 MiB')
    signal.throwIfAborted()
    return data
  }

  // A valid terminal submit response need not be polled again.
  if (options.taskId === undefined && initial?.length) {
    signal.throwIfAborted()
    const data = await download(initial, taskStatus(initial))
    if (data) {
      onProgress(id, 100)
      return data
    }
  }

  let progress = 0
  let failures = 0
  for (;;) {
    signal.throwIfAborted()
    let records: Fields[] = []
    try {
      records = taskRecords(
        await send(query, signal, undefined, { kind: 'video-query', origin: base.origin, authorization }),
      )
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RenderError && !(error instanceof VideoQueryError && error.retryable)) throw error
    }
    signal.throwIfAborted()
    if (taskIds(records).some((candidate) => candidate !== id))
      throw new RenderError('视频状态返回的任务编号不匹配，请核对上游任务，未重新提交')
    const status = taskStatus(records)
    const data = await download(records, status)
    if (data) {
      onProgress(id, 100)
      return data
    }
    if (status && active.has(status)) {
      failures = 0
      const next = percent(records.find((fields) => fields.progress !== undefined)?.progress)
      if (next > progress) onProgress(id, (progress = next))
    } else if (++failures >= 6) {
      throw new RenderError('多次未能读取视频任务状态，请核对上游任务，未重新提交')
    }
    try {
      await delay(Math.min(2_000 * 2 ** failures, 15_000), undefined, { signal })
    } finally {
      signal.throwIfAborted()
    }
  }
}
