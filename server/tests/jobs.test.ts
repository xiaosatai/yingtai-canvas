import assert from 'node:assert/strict'
import { testServer } from './local-http.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import type { Channel, Job, JobInput, Overview, User } from '../../shared/types.ts'
import { createApp } from '../src/app.ts'
import { installChannels } from '../src/channels.ts'
import { createQueue } from '../src/queue.ts'

const input = (project: string, key = 'request'): JobInput => ({
  project,
  key,
  sources: [],
  channel: 'preview',
  prompt: '蓝色的海面',
  count: 1,
  refs: [],
  ratio: '1:1',
  tier: '1K',
  action: 'create',
  format: 'png',
})
const admin = { name: 'queueAdmin', password: 'queue-test-admin' }
const config = {
  name: '仅做配置校验',
  kind: 'openai',
  model: 'gpt-image-1',
  shared: false,
  url: 'https://api.openai.com/v1/',
  secret: 'not-a-real-api-credential',
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    assert.ok(Date.now() < deadline, '任务未在预期时间内完成')
    await delay(10)
  }
}

async function studio(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-jobs-'))
  const previous = {
    STUDIO_ADMIN_NAME: process.env.STUDIO_ADMIN_NAME,
    STUDIO_ADMIN_PASSWORD: process.env.STUDIO_ADMIN_PASSWORD,
  }
  process.env.STUDIO_ADMIN_NAME = admin.name
  process.env.STUDIO_ADMIN_PASSWORD = admin.password
  let instance
  try {
    instance = createApp(dir)
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
  }
  const { core, app, close } = instance
  const server = await testServer(app)
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
  async function session() {
    let cookie = ''
    async function api<T = unknown>(
      path: string,
      method = 'GET',
      body?: unknown,
      expected?: number,
    ): Promise<T> {
      const res = await fetch(base + path, {
        method,
        headers: { cookie, 'X-Studio': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
      })
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      const text = await res.text()
      assert.ok(!text.includes(config.secret), '返回内容不应包含通道密钥')
      assert.ok(
        expected == null ? res.ok : res.status === expected,
        `${method} ${path}: ${res.status} ${text}`,
      )
      const value = text ? JSON.parse(text) : undefined
      if (!res.ok) assert.equal(typeof value.error, 'string')
      return value
    }
    await api('/me')
    return api
  }
  return { core, session }
}

test('通道私有隔离、共享权限、凭据封装与管理设置', async (t) => {
  const { session, core } = await studio(t)
  const guest = await session(),
    member = await session(),
    manager = await session()
  const user = await member<User>('/register', 'POST', { name: 'member', password: 'member-test' })
  await manager('/login', 'POST', admin)
  await guest('/channels', 'POST', config, 403)
  await member('/channels', 'POST', { ...config, shared: true }, 403)
  await member('/channels', 'POST', { ...config, kind: 'preview' }, 400)
  await member('/channels', 'POST', { ...config, url: 'http://localhost/v1' }, 400)
  await member('/channels', 'POST', { ...config, secret: '' }, 400)
  const own = await member<Channel>('/channels', 'POST', config)
  const shared = await manager<Channel>('/channels', 'POST', { ...config, shared: true })
  assert.equal(own.url, 'https://api.openai.com/v1')
  assert.ok(!('secret' in own) && !('sealed' in own))
  assert.deepEqual(
    (await guest<Channel[]>('/channels')).map((c) => c.id),
    ['preview'],
  )
  assert.deepEqual(
    (await member<Channel[]>('/channels')).map((c) => c.id),
    ['preview', own.id, shared.id],
  )
  assert.deepEqual(
    (await manager<Channel[]>('/channels')).map((c) => c.id),
    ['preview', shared.id],
  )
  const sealed = core.db.prepare('SELECT sealed FROM channels WHERE id=?').get(own.id)!.sealed as Uint8Array
  assert.ok(!Buffer.from(sealed).includes(config.secret))
  const vault = installChannels(express(), core)
  assert.equal(vault.forRender(user.id, own.id).secret, config.secret)
  assert.equal(vault.forRender(user.id, shared.id).secret, config.secret)
  assert.equal(vault.forRender(user.id, 'preview').secret, '')
  await manager(`/channels/${own.id}`, 'DELETE', undefined, 404)
  await member(`/channels/${shared.id}`, 'DELETE', undefined, 403)
  await manager('/channels/preview', 'DELETE', undefined, 403)
  // Even if authorization failed, these deliberately unsupported jobs cannot contact a provider.
  for (const [api, channel, code] of [
    [guest, shared.id, 403],
    [manager, own.id, 404],
  ] as const) {
    const project = await api<{ id: string }>('/projects', 'POST', { title: '权限', scene: { items: [] } })
    await api('/jobs', 'POST', { ...input(project.id), channel, action: 'svg' }, code)
  }
  await member('/admin', 'GET', undefined, 403)
  await member('/admin', 'PUT', { concurrency: 2 }, 403)
  await manager('/admin', 'PUT', { concurrency: 129 }, 400)
  assert.equal((await manager<Overview>('/admin', 'PUT', { concurrency: 128 })).concurrency, 128)
  const overview = await manager<Overview>('/admin', 'PUT', { concurrency: 3 })
  assert.equal(overview.concurrency, 3)
  assert.ok(!JSON.stringify(overview).includes('password'))
  await manager(`/channels/${shared.id}`, 'DELETE', undefined, 204)
  await member(`/channels/${own.id}`, 'DELETE', undefined, 204)
})

test('同源批量：不确认、不合规、超额整批拒绝，断线重放不重复出图，校验项目和参数', async (t) => {
  const { session } = await studio(t),
    api = await session(),
    other = await session()
  const { id } = await api<{ id: string }>('/projects', 'POST', { title: '独立批次', scene: { items: [] } })
  const { key, project, ...base } = input(id, 'same-batch')
  const first = { ...base, sources: ['a', 'origin'], refs: ['sample-sun'], prompt: '黑白' }
  const last = { ...first, sources: ['b', 'origin'], prompt: '暖色', format: 'jpeg' }
  const batch = { key, project, confirmed: true, items: [first, last] },
    path = '/jobs/batch'
  await other(path, 'POST', batch, 404)
  await api(path, 'POST', { ...batch, confirmed: false }, 400)
  await api(path, 'POST', { ...batch, items: [first, first] }, 400)
  await api(path, 'POST', { ...batch, items: [first, { ...last, refs: ['missing'] }] }, 404)
  await api(path, 'POST', { ...batch, items: [{ ...first, count: 8 }, last] }, 429)
  await api('/jobs', 'POST', input(id, 'group:same-batch:0'), 400)
  assert.deepEqual(await api('/jobs?project=' + id), [])
  const created = await api<Job[]>(path, 'POST', batch, 202)
  assert.deepEqual(
    created.map((j) => j.input.prompt),
    ['黑白', '暖色'],
  )
  assert.deepEqual(
    created.map((j) => j.input.format),
    ['png', 'jpeg'],
  )
  await api(path, 'POST', { ...batch, items: [first] }, 409)
  await api(path, 'POST', { ...batch, items: [first, { ...last, prompt: '再次' }] }, 409)
  const replay = await api<Job[]>(path, 'POST', batch, 200)
  assert.deepEqual(
    replay.map((j) => j.id),
    created.map((j) => j.id),
  )
  await until(async () => (await api<Job[]>('/jobs?project=' + id)).every((j) => j.status === 'done'))
  assert.equal((await api<Job[]>('/jobs?project=' + id)).length, 2)
})

test('试绘任务按用户与项目隔离，逐图保存、重放、引用和参数限制', async (t) => {
  const { session } = await studio(t)
  const api = await session(),
    other = await session()
  const body = { title: '试绘', scene: { items: [] } }
  const { id } = await api<{ id: string }>('/projects', 'POST', body)
  const project = await other<{ id: string }>('/projects', 'POST', body)
  const task = { ...input(id), count: 2 }
  await other('/jobs', 'POST', task, 404)
  await other(`/jobs?project=${id}`, 'GET', undefined, 404)
  await api('/jobs', 'GET', undefined, 400)
  const job = await api<Job>('/jobs', 'POST', task)
  assert.equal(job.model, '试绘')
  assert.equal((await api<Job>('/jobs', 'POST', task)).id, job.id)
  await api('/jobs', 'POST', { ...task, count: 1 }, 409)
  await other(`/jobs/${job.id}`, 'GET', undefined, 404)
  await other(`/jobs/${job.id}/cancel`, 'POST', {}, 404)
  await until(async () => (await api<Job>(`/jobs/${job.id}`)).results.length === 2)
  const finished = await api<Job>(`/jobs/${job.id}`)
  assert.equal(finished.status, 'done')
  assert.deepEqual(
    finished.results.map((r) => [r.index, r.media.length]),
    [
      [0, 1],
      [1, 1],
    ],
  )
  assert.deepEqual(await api(`/jobs/${job.id}/cancel`, 'POST'), finished)
  const ref = finished.results[0].media[0].id
  await other('/jobs', 'POST', { ...input(project.id), refs: [ref] }, 404)
  await other('/jobs', 'POST', { ...input(project.id), refs: ['sample-sun'], action: 'mask', mask: ref }, 404)
  for (const invalid of [
    { count: 0 },
    { count: 1.5 },
    { count: 9 },
    { refs: Array(9).fill(ref) },
    { ratio: '0:0' },
    { tier: '4K' },
    { action: 'layers' },
    { action: 'svg' },
    { previous: job.id },
    { action: 'mask', refs: [ref], mask: 'sample-sun' },
    { action: 'upscale', refs: [ref], tier: '2K', count: 2 },
    { action: 'upscale', refs: [ref], ratio: 'auto', prompt: '', target: { width: 2000, height: 2000 } },
    { action: 'outpaint', refs: [ref], ratio: 'auto', target: { width: 2000, height: 2000, anchor: 4 } },
    { target: { width: 1024, height: 1024 } },
    { transparent: true, format: 'jpeg' },
    { transparent: true, refs: [ref] },
    { quality: 'max' },
    { count: 16 },
    { search: true },
    { prompt: '   ' },
    { secret: 'not-a-field' },
  ])
    await api('/jobs', 'POST', { ...input(id, 'invalid'), ...invalid }, 400)
  const linked = await api<Job>('/jobs', 'POST', { ...input(id, 'linked'), refs: [ref], previous: job.id })
  await until(async () => (await api<Job>(`/jobs/${linked.id}`)).status === 'done')
  assert.deepEqual(
    (await api<Job[]>(`/jobs?project=${id}`)).map((j) => j.id),
    [linked.id, job.id],
  )
  await api(`/projects/${id}`, 'DELETE', undefined, 204)
  await api(`/jobs/${job.id}`, 'GET', undefined, 404)
})

test('访客队列上限、执行中取消、释放并发槽且不覆盖终态', async (t) => {
  const { core, session } = await studio(t)
  const api = await session()
  const { id } = await api<{ id: string }>('/projects', 'POST', { title: '取消', scene: { items: [] } })
  const original = core.store
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let started = 0
  core.store = async () => {
    started++
    await held
    throw new Error('模拟存储中断')
  }
  let cancelled: Job
  try {
    const batch = await api<Job>('/jobs', 'POST', { ...input(id), count: 8 })
    await until(() => started === 2)
    await api('/jobs', 'POST', input(id, 'more'), 429)
    cancelled = await api<Job>(`/jobs/${batch.id}/cancel`, 'POST')
    assert.equal(cancelled.status, 'cancelled')
  } finally {
    core.store = original
    release()
  }
  const sample = await api<Job>('/jobs', 'POST', { ...input(id, 'more'), refs: ['sample-sun'] })
  await until(async () => (await api<Job>(`/jobs/${sample.id}`)).status === 'done')
  assert.equal(started, 2)
  assert.deepEqual(await api(`/jobs/${cancelled.id}`), cancelled)
})

function memoryQueue(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT); INSERT INTO users VALUES('u','test','member');
    CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p'); CREATE TABLE media(id TEXT);`)
  const slots: { index: number; signal: AbortSignal; finish: () => void }[] = []
  const queue = createQueue(
    db,
    (_owner, _input, index, signal) =>
      new Promise((resolve) => {
        const finish = () => resolve({ media: [], error: '单图失败' })
        slots.push({ index, signal, finish })
        signal.addEventListener('abort', finish, { once: true })
      }),
  )
  t.after(() => {
    queue.stop()
    db.close()
  })
  return { db, slots, queue }
}

test('项目任务窗口保留旧的排队任务和刚完成的结果，按创建时间倒序返回', (t) => {
  const { db, queue } = memoryQueue(t)
  const first = queue.enqueue('u', input('p', 'oldest'), '试绘', 1)
  for (let i = 0; i < 105; i++) {
    const job = queue.enqueue('u', input('p', `new-${i}`), '试绘', 1)
    queue.cancel('u', job.id)
  }
  const list = () => queue.list('u', 'p')
  assert.equal(list().length, 100)
  assert.equal(list().at(-1)?.id, first.id)
  db.prepare("UPDATE jobs SET status='done', updated=? WHERE id=?").run(Date.now() + 1, first.id)
  assert.equal(list().at(-1)?.status, 'done')
  assert.equal(list()[0].input.key, 'new-104')
})

test('并发按单张分配；取消停止未启动项和运行项，保留已写结果', async (t) => {
  const { queue, slots } = memoryQueue(t)
  const job = queue.enqueue('u', { ...input('p'), count: 4 }, '试绘', 1)
  await until(() => slots.length === 2)
  slots[1].finish()
  await until(() => slots.length === 3)
  assert.deepEqual(
    slots.map((s) => s.index),
    [0, 1, 2],
  )
  const cancelled = queue.cancel('u', job.id)!
  assert.equal(cancelled.status, 'cancelled')
  assert.ok(slots[0].signal.aborted && slots[2].signal.aborted)
  assert.deepEqual(cancelled.results, [{ index: 1, media: [], error: '单图失败' }])
  const next = queue.enqueue('u', input('p', 'next'), '试绘', 1)
  await until(() => slots.length === 4)
  slots[3].finish()
  await until(() => queue.get('u', next.id)?.status === 'failed')
  assert.deepEqual(queue.get('u', job.id), cancelled)
})

test('重启不重放已发送请求；恢复待处理队列和并发设置，独立记录脱敏错误', async (t) => {
  const { db, queue, slots } = memoryQueue(t)
  queue.setConcurrency(1)
  const interrupted = queue.enqueue('u', input('p'), '试绘', 1)
  const waiting = queue.enqueue('u', { ...input('p', 'batch'), count: 2 }, '试绘', 1)
  await until(() => slots.length === 1)
  assert.equal(queue.overview().waiting, 1)
  queue.stop()
  const dispatched: string[] = []
  const restarted = createQueue(db, async (_owner, request, index) => {
    dispatched.push(request.key)
    if (index === 0) throw new Error(config.secret)
    return { media: [{ id: 'm', name: 'ok', mime: 'image/png', width: 1, height: 1, created: 1 }] }
  })
  try {
    assert.equal(restarted.overview().concurrency, 1)
    assert.equal(restarted.get('u', interrupted.id)?.status, 'failed')
    await until(() => restarted.get('u', waiting.id)?.status === 'done')
    assert.deepEqual(dispatched, ['batch', 'batch'])
    const results = restarted.get('u', waiting.id)!.results
    assert.ok(results[0].error && results[1].media.length === 1)
    assert.equal(restarted.overview().errors.length, 2)
    assert.ok(!JSON.stringify([results, restarted.overview()]).includes(config.secret))
  } finally {
    restarted.stop()
  }
})
