import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Express, Request } from 'express'
import type { Channel, Job, JobInput, Project, User } from '../../shared/types.ts'
import { installJobs } from '../src/jobs.ts'
import { installLibrary } from '../src/library.ts'
import { mediaStorage } from '../src/media.ts'
import { openStorage } from '../src/persistence.ts'
import { createQueue } from '../src/queue.ts'
import type { exchange } from '../src/transport.ts'
import { sampleVideo } from './fixtures/video.ts'

const model = 'doubao-seedance-1-5-pro-251215'
const secret = 'isolated-video-test-credential'
const taskId = 'cgt-private-upstream-id'
const reply = (value: unknown) => Buffer.from(JSON.stringify(value))
const complete = reply({
  id: taskId,
  status: 'completed',
  progress: '100%',
  video_url: 'https://cdn.openai.com/fixture.mp4',
})
const owner = 'fixture-owner'
const other = 'fixture-other'
const scene = { items: [] }

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-video-jobs-'))
  const closers: (() => void)[] = []
  t.after(() => {
    for (const close of closers.reverse()) close()
    rmSync(dir, { recursive: true, force: true })
  })
  return function start(send: typeof exchange) {
    const storage = openStorage(dir)
    const { db } = storage
    for (const id of [owner, other])
      db.prepare("INSERT OR IGNORE INTO users(id,name,role,created) VALUES(?,?,'member',1)").run(id, id)
    type Handler = (req: unknown, res: unknown) => unknown
    const handlers = new Map<string, Handler>()
    const register = (method: string) => (path: string, fn: Handler) => handlers.set(`${method} ${path}`, fn)
    const app = {
      post: register('POST'),
      get: register('GET'),
      put: register('PUT'),
      delete: register('DELETE'),
      patch: register('PATCH'),
    } as unknown as Express
    const core = {
      ...storage,
      ...mediaStorage(db, storage.key),
      user: (req: Request) =>
        db.prepare('SELECT id,name,role FROM users WHERE id=?').get(String(req.params.actor)) as User,
    }
    const { queue, stop } = installJobs(app, core, send)
    installLibrary(app, core)
    const close = () => {
      if (db.isOpen) {
        stop()
        db.close()
      }
    }
    closers.push(close)

    async function request<T>(
      method: string,
      route: string,
      options: {
        body?: unknown
        id?: string
        project?: string
        status?: number
        actor?: string
      } = {},
    ) {
      let status = 200
      let result!: T
      const res = {
        status(code: number) {
          status = code
          return this
        },
        set() {
          return this
        },
        json(value: T) {
          result = value
          return this
        },
        once() {},
        off() {},
      }
      const fn = handlers.get(`${method} /api${route}`)
      assert.ok(fn, `Missing ${method} ${route}`)
      await fn(
        {
          body: options.body,
          params: { actor: options.actor ?? owner, id: options.id },
          query: { project: options.project },
        },
        res,
      )
      if (options.status !== undefined) assert.equal(status, options.status)
      const json = JSON.stringify(result) ?? ''
      assert.ok(!json.includes(secret) && !json.includes(taskId), '接口泄漏渠道凭据或上游任务 ID')
      return result
    }
    const createChannel = (body: object = {}) =>
      request<Channel>('POST', '/channels', {
        body: {
          name: 'Fixture',
          kind: 'openai',
          model,
          url: 'https://api.openai.com/v1',
          shared: false,
          secret,
          ...body,
        },
      })
    const createProject = (actor = owner) =>
      request<{ id: string; scene: unknown }>('POST', '/projects', {
        body: { title: '视频测试', scene },
        actor,
      })
    const submit = (body: unknown, status?: number, actor = owner) =>
      request<Job>('POST', '/jobs', { body, status, actor })
    const get = (id: string, actor = owner) => request<Job>('GET', '/jobs/:id', { id, actor })
    return { db, queue, close, request, createChannel, createProject, submit, get, core }
  }
}

function recipe(project: string, channel: string, key = 'video-key'): JobInput {
  return {
    project,
    channel,
    key,
    sources: [],
    refs: [],
    prompt: '镜头缓慢推近',
    count: 1,
    action: 'video',
    videoConfirmed: true,
    video: { seconds: 5, resolution: '720p', mode: 'frames' },
    ratio: '16:9',
    tier: '1K',
    format: 'png',
  }
}

async function until<T>(read: () => Promise<T>, condition: (value: T) => boolean) {
  const deadline = Date.now() + 10_000
  do {
    const value = await read()
    if (condition(value)) return value
    await delay(15)
  } while (Date.now() < deadline)
  return assert.fail('未观察到预期的异步视频任务状态')
}

test('视频单任务有单独计费确认；拒绝批量、越权、非法选项和图片路径中的视频', async (t) => {
  let calls = 0
  const app = fixture(t)(async () => {
    calls++
    return Buffer.alloc(0)
  })
  const { id } = await app.createProject()
  const { id: otherProject } = await app.createProject(other)
  const video = await app.createChannel()
  const custom = await app.createChannel({
    model: 'vendor-video-v1',
    modelType: 'video',
    videoProfile: 'happywan',
  })
  const text = await app.createChannel({ model: 'gpt-4o', modelType: 'text' })
  const image = await app.createChannel({ model: 'gpt-image-1' })
  const videoMedia = await app.core.storeVideo!(owner, await sampleVideo(), 'source.mp4')
  const base = recipe(id, video.id)
  for (const body of [
    { ...base, videoConfirmed: undefined },
    { ...base, videoConfirmed: false },
    { ...base, video: undefined },
    { ...base, video: { ...base.video, seconds: -1 } },
    { ...base, count: 2 },
    { ...base, prompt: ' ' },
    { ...base, ratio: '42:23' },
    { ...base, tier: '4K' },
    { ...base, format: 'webp' },
    { ...base, channel: image.id },
    { ...base, refs: [videoMedia.id] },
    { ...base, video: { ...base.video, videoProfile: model } },
    { ...base, channel: custom.id },
    { ...base, channel: custom.id, video: { ...base.video, videoProfile: 'seedance-2.0-mini' } },
    { ...base, channel: custom.id, video: { ...base.video, videoProfile: 'vendor-video-v1' } },
    { ...base, channel: custom.id, video: { ...base.video, videoProfile: 'happywan', seconds: 46 } },
  ])
    await assert.rejects(app.submit(body), { status: 400 })
  await assert.rejects(app.submit({ ...base, project: otherProject }, undefined, other), { status: 404 })
  await assert.rejects(app.submit({ ...base, project: otherProject }), { status: 404 })
  const { project, key, ...item } = base
  await assert.rejects(
    app.request('POST', '/jobs/batch', {
      body: { project, key, confirmed: true, items: [{ ...item, sources: ['frame'] }] },
    }),
    { status: 400 },
  )
  const imageJob = { ...base, action: 'create', video: undefined, videoConfirmed: undefined }
  await assert.rejects(app.submit(imageJob), { status: 400 })
  await assert.rejects(app.submit({ ...imageJob, channel: custom.id }), { status: 400 })
  await assert.rejects(app.submit({ ...imageJob, channel: image.id, refs: [videoMedia.id] }), { status: 400 })
  await assert.rejects(
    app.request('POST', '/describe', { body: { channel: text.id, media: videoMedia.id } }),
    {
      status: 400,
      message: /不能发送视频/,
    },
  )
  assert.equal(calls, 0)
  assert.deepEqual(await app.request('GET', '/jobs', { project }), [])
})

test('Mini：4 秒、缺图、直链数量和地址不合规均拒绝入队，外链不进入数据库或回放', async (t) => {
  let posts = 0
  const urls = ['https://cdn.openai.com/temporary.jpg?token=never-persist']
  const app = fixture(t)(async (_url, _signal, upload) => {
    assert.ok(upload)
    posts++
    assert.deepEqual(JSON.parse(upload.body.toString()), {
      model: 'seedance-2.0-mini',
      prompt: '镜头缓慢推近',
      duration: 5,
      aspect_ratio: '1:1',
      resolution: '720p',
      reference_images: urls,
    })
    return reply({ id: taskId, status: 'failed' })
  })
  const { id } = await app.createProject()
  const channel = await app.createChannel({
    model: 'seedance-2.0-mini',
    url: 'https://api.wukong.support/v1',
  })
  const base = recipe(id, channel.id)
  base.ratio = '1:1'
  base.video = { seconds: 5, resolution: '720p', mode: 'reference', linkCount: 1 }
  await assert.rejects(
    app.submit({ ...base, video: { ...base.video, seconds: 4 }, videoReferenceUrls: urls }),
    { status: 400, message: /5–15/ },
  )
  for (const videoReferenceUrls of [
    undefined,
    [],
    [...urls, ...urls],
    ['http://cdn.openai.com/a'],
    ['https://localhost/a'],
    ['https://10.0.0.2/'],
    ['https://user:secret@cdn.openai.com/'],
  ]) {
    await assert.rejects(app.submit({ ...base, videoReferenceUrls }), { status: 400 })
  }
  assert.equal(posts, 0)
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM jobs').get()?.n, 0)
  const job = await app.submit({ ...base, videoReferenceUrls: urls }, 202)
  const replay = await app.submit({ ...base, videoReferenceUrls: urls }, 200)
  assert.equal(job.id, replay.id)
  const failed = await until(
    () => app.get(job.id),
    (j) => j.status === 'failed',
  )
  assert.equal(posts, 1)
  assert.doesNotMatch(
    JSON.stringify([job, replay, failed, app.db.prepare('SELECT * FROM jobs').all()]),
    /temporary.jpg|never-persist|videoReferenceUrls/,
  )
})

test('排队直链不持久化，重启不会上传连线图片替代丢失的直链', async (t) => {
  const start = fixture(t)
  let calls = 0
  const deny = async () => {
    calls++
    return assert.fail('不应发起请求')
  }
  const first = start(deny)
  first.queue.setSettings({ concurrency: 1, paused: true, timeoutSeconds: 300 })
  const { id } = await first.createProject()
  const channel = await first.createChannel({
    model: 'seedance-2.0-mini',
    url: 'https://api.wukong.support/v1',
  })
  const base = recipe(id, channel.id)
  base.refs = ['sample-hills']
  base.video = { seconds: 5, resolution: '720p', mode: 'reference', linkCount: 1 }
  const job = await first.submit(
    { ...base, videoReferenceUrls: ['https://cdn.openai.com/ephemeral.jpg'] },
    202,
  )
  assert.equal(job.status, 'pending')
  assert.doesNotMatch(
    JSON.stringify(first.db.prepare('SELECT * FROM jobs').all()),
    /ephemeral|videoReferenceUrls/,
  )
  first.close()
  const second = start(deny)
  second.queue.setSettings({ concurrency: 1, paused: false, timeoutSeconds: 300 })
  const failed = await until(
    () => second.get(job.id),
    (j) => j.status === 'failed',
  )
  assert.match(failed.results[0].error!, /直链已失效/)
  assert.equal(calls, 0)
})

test('自定义视频型号和进度持久化；重启只 GET，已完成回放不再次收费，原 MP4 可读取', async (t) => {
  const start = fixture(t)
  const actualModel = 'vendor-happywan-compatible'
  const videoProfile = 'happywan'
  const mp4 = await sampleVideo()
  let uploads = 0,
    polls = 0,
    downloads = 0
  const paths: string[] = []
  const first = start(async (url, _signal, upload) => {
    const { pathname } = new URL(url)
    paths.push(pathname)
    if (pathname === '/v1/videos') {
      uploads++
      const body = JSON.parse(upload!.body.toString())
      assert.equal(body.model, actualModel)
      assert.equal(body.seconds, '30')
      assert.equal(body.videoProfile, undefined)
      return reply({ id: taskId })
    }
    assert.equal(pathname, `/v1/videos/${taskId}`)
    polls++
    return reply({ id: taskId, status: 'in_progress', progress: '67%' })
  })
  const { id } = await first.createProject()
  const { id: channel } = await first.createChannel({ model: actualModel, modelType: 'video', videoProfile })
  const base = recipe(id, channel)
  base.video = { ...base.video!, videoProfile, seconds: 30 }
  const job = await first.submit(base, 202)
  assert.equal(job.progress, 0)
  assert.equal((await first.submit(base, 200)).id, job.id)
  await assert.rejects(first.submit({ ...base, prompt: '另一条视频' }), { status: 409 })
  await assert.rejects(first.get(job.id, other), { status: 404 })
  const running = await until(
    () => first.get(job.id),
    (value) => value.progress === 67,
  )
  assert.equal(running.status, 'running')
  assert.equal(first.db.prepare('SELECT video_task FROM jobs WHERE id=?').get(job.id)?.video_task, taskId)
  first.close()

  const second = start(async (url, _signal, upload) => {
    const { pathname } = new URL(url)
    paths.push(pathname)
    assert.equal(upload, undefined, '恢复时只允许 GET，不能重复发送收费请求或上传素材')
    if (pathname === `/v1/videos/${taskId}`) {
      polls++
      return complete
    }
    assert.equal(pathname, '/fixture.mp4')
    downloads++
    return mp4
  })
  const restored = await second.get(job.id)
  assert.equal(restored.progress, 67)
  const done = await until(
    () => second.get(job.id),
    ({ status }) => status === 'done' || status === 'failed',
  )
  assert.equal(done.status, 'done', JSON.stringify(done.results))
  assert.equal(done.progress, 100)
  const [media] = done.results[0].media
  assert.equal(media.mime, 'video/mp4')
  assert.deepEqual((await second.core.load!(owner, media.id)).data, mp4)
  assert.deepEqual(await second.submit(base, 200), done)
  assert.deepEqual(await second.request('GET', '/jobs', { project: id }), [done])
  const { videoConfirmed: _, ...generation } = done.input
  const item = {
    id: 'result',
    name: media.name,
    x: 0,
    y: 0,
    w: 96,
    h: 54,
    media: media.id,
    clip: true,
    generation,
  }
  const draft = {
    id: 'video',
    name: '视频框',
    x: 100,
    y: 0,
    w: 360,
    h: 216,
    draft: true,
    video: { ...generation.video, model: actualModel, channel: generation.channel, ratio: generation.ratio },
  }
  for (const items of [
    [{ ...item, clip: undefined }],
    [item, { ...draft, inputs: [item.id] }],
    [item, { ...draft, generation: { ...generation, refs: [media.id] } }],
    [{ ...draft, video: { ...draft.video, videoProfile: undefined } }],
    [{ ...draft, video: { ...draft.video, videoProfile: 'new-video-protocol' } }],
    [{ ...draft, video: { ...draft.video, model } }],
    [{ ...draft, video: { ...draft.video, model: 'gpt-image-2' } }],
    [{ ...draft, video: { ...draft.video, model: 'vendor/invalid-video' } }],
    [{ ...item, media: 'sample-hills' }],
  ]) {
    await assert.rejects(
      second.request('PUT', '/projects/:id', {
        id,
        body: { rev: 1, title: '不接受视频作为图片', scene: { items } },
      }),
      { status: 400 },
    )
  }
  await second.request('PUT', '/projects/:id', {
    id,
    body: { rev: 1, title: '带视频的画板', scene: { items: [item, draft] } },
  })
  assert.deepEqual((await second.request<Project>('GET', '/projects/:id', { id })).scene.items, [item, draft])
  assert.deepEqual([uploads, polls, downloads], [1, 2, 1], paths.join(','))
})

test('取消会中断快照轮询；未收到上游 ID 的 POST 在重启后不会重放', async (t) => {
  const start = fixture(t)
  let acknowledge = true
  let query: AbortSignal | undefined
  let unclear: AbortSignal | undefined
  let posts = 0
  let restartedCalls = 0
  const hold = (signal: AbortSignal) =>
    new Promise<Buffer>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  const app = start(async (url, signal) => {
    if (new URL(url).pathname === '/v1/videos') {
      posts++
      if (acknowledge) return reply({ id: taskId })
      unclear = signal
      return hold(signal)
    }
    query = signal
    return hold(signal)
  })
  const { id } = await app.createProject()
  const { id: channel } = await app.createChannel()
  const first = await app.submit(recipe(id, channel))
  await until(async () => query, Boolean)
  const cancelled = await app.request<Job>('POST', '/jobs/:id/cancel', { id: first.id })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(query?.aborted, true)

  acknowledge = false
  const second = await app.submit(recipe(id, channel, 'unacknowledged'))
  await until(async () => unclear, Boolean)
  app.close()
  assert.equal(unclear?.aborted, true)

  const restarted = start(async () => {
    restartedCalls++
    return Buffer.alloc(0)
  })
  const failed = await restarted.get(second.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.results[0].error!, /服务重启/)
  assert.deepEqual(await restarted.get(first.id), cancelled)
  assert.deepEqual(await restarted.submit(recipe(id, channel, 'unacknowledged'), 200), failed)
  assert.equal(posts, 2)
  assert.equal(restartedCalls, 0)
})

test('迁移旧 jobs 表不改变历史图片；视频排队按半容量权重限制并发', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT, role TEXT);
    CREATE TABLE projects(id TEXT PRIMARY KEY);
    CREATE TABLE media(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES('fixture-owner','Fixture','member');
    INSERT INTO projects VALUES('p');
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL, input TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      total INTEGER NOT NULL, cost INTEGER NOT NULL, next INTEGER NOT NULL DEFAULT 0,
      results TEXT NOT NULL DEFAULT '[]', UNIQUE(owner,token)
    );`)
  const image = {
    ...recipe('p', 'old', 'legacy'),
    action: 'create',
    video: undefined,
    videoConfirmed: undefined,
  }
  db.prepare(
    `INSERT INTO jobs VALUES ('legacy',?,'p','legacy','old','old-image',?,'done',1,1,1,1,1,'[]')`,
  ).run(owner, JSON.stringify(image))
  let count = 0
  const queue = createQueue(db, async (_owner, _input, _index, signal) => {
    count++
    await delay(120_000, undefined, { signal })
    return { media: [] }
  })
  t.after(() => {
    queue.stop()
    db.close()
  })
  assert.deepEqual(queue.get(owner, 'legacy'), {
    id: 'legacy',
    input: JSON.parse(JSON.stringify(image)),
    model: 'old-image',
    created: 1,
    updated: 1,
    status: 'done',
    results: [],
  })
  queue.setConcurrency(128)
  for (const key of ['first', 'second', 'third']) queue.enqueue(owner, recipe('p', 'fixture', key), model, 4)
  await until(
    async () => count,
    (n) => n >= 2,
  )
  assert.equal(count, 2)
  assert.equal(queue.state().waiting, 1)
  queue.cancel(owner, queue.replay(owner, 'second')!.id)
  await until(
    async () => count,
    (n) => n === 3,
  )
  assert.equal(queue.state().waiting, 0)
})
