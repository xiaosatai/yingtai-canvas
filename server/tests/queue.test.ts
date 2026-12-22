import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Express } from 'express'
import sharp from 'sharp'
import { MAX_CONCURRENCY } from '../../shared/admin.ts'
import type { Channel, Job, JobInput, User } from '../../shared/types.ts'
import { type Core } from '../src/core.ts'
import { installJobs } from '../src/jobs.ts'
import { createQueue } from '../src/queue.ts'

const input = (owner: string, key: string, count = 1): JobInput => ({
  project: owner,
  key,
  sources: [key],
  channel: 'fixture',
  prompt: owner,
  count,
  refs: [],
  ratio: '1:1',
  tier: '1K',
  action: 'create',
  format: 'png',
})

function database(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT);
    CREATE TABLE projects(id TEXT PRIMARY KEY,owner TEXT);
    CREATE TABLE media(id TEXT PRIMARY KEY,owner TEXT,width INTEGER,height INTEGER,mime TEXT,bytes INTEGER);`)
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    db.prepare('INSERT INTO users VALUES (?,?,?)').run(id, id, id === 'a' ? 'admin' : 'member')
    db.prepare('INSERT INTO projects VALUES (?,?)').run(id, id)
  }
  t.after(() => db.close())
  return db
}

test('真实批次入口：4 个账号各 32 张同时等候模拟上游，第 129 张排队，取消后补位', async (t) => {
  assert.equal(MAX_CONCURRENCY, 128)
  const db = database(t)
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#298473' } })
    .png()
    .toBuffer()
  const reply = Buffer.from(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
  const calls: { owner: string; signal: AbortSignal; finish: () => void }[] = []
  let stored = 0
  let complete!: () => void
  const saved = new Promise<void>((resolve) => {
    complete = resolve
  })
  const core: Core = {
    db,
    key: Buffer.alloc(32),
    dir: '',
    user: (req) => db.prepare('SELECT * FROM users WHERE id=?').get(String(req.params.owner)) as User,
    read: () => assert.fail('本测试不读取素材'),
    store: async (_owner, bytes, name) => {
      assert.deepEqual(bytes, png)
      if (++stored === 120) complete()
      return { id: String(stored), width: 64, height: 64, created: 1, mime: 'image/png', name }
    },
  }
  // Exercise production validation, admission, claiming, credentials, serialization,
  // decoding and settlement. Replace the network boundary only; never bind a port.
  type Handler = (req: unknown, res: unknown) => unknown
  const handlers = new Map<string, Handler>()
  const app = {
    post(path: string, fn: Handler) {
      handlers.set(path, fn)
    },
    get() {},
    put() {},
    delete() {},
    patch() {},
  } as unknown as Express
  const { queue, stop } = installJobs(app, core, async (_url, signal, upload) => {
    const { prompt: owner, n } = JSON.parse(upload!.body.toString())
    assert.equal(n, 1)
    return new Promise<Buffer>((resolve, reject) => {
      calls.push({ owner, signal, finish: () => resolve(reply) })
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  t.after(stop)
  function post<T>(owner: string, path: string, body: unknown) {
    let result: T
    const res = {
      status() {
        return this
      },
      json(value: T) {
        result = value
      },
    }
    handlers.get('/api/' + path)!({ params: { owner }, body }, res)
    return result!
  }
  const { id: channel } = post<Channel>('a', 'channels', {
    name: '隔离调度测试',
    model: 'gpt-image-2',
    kind: 'openai',
    url: 'https://api.openai.com/v1',
    secret: 'mock-only-transport',
    shared: true,
  })
  queue.setSettings({ concurrency: 128, timeoutSeconds: 30, paused: true })
  function submit(owner: string, count: number, key = 'batch') {
    const items = Array.from({ length: count }, (_, i) => {
      const { key, project, ...item } = input(owner, `frame-${i}`, 8)
      return { ...item, channel }
    })
    return post<Job[]>(owner, 'jobs/batch', { confirmed: true, project: owner, key, items })
  }
  const batches = ['a', 'b', 'c', 'd'].map((owner) => submit(owner, 4))
  assert.throws(() => submit('a', 1, 'excess'), { status: 429 })
  await nextTurn()
  assert.equal(calls.length, 0)
  queue.setSettings({ concurrency: 128, timeoutSeconds: 30, paused: false })
  await nextTurn()
  assert.equal(calls.length, 128)
  assert.equal(queue.state().active, 128)
  assert.equal(queue.state().running, 16)
  assert.deepEqual(calls.map((c) => c.owner).join(''), 'abcd'.repeat(32))
  assert.equal(calls.filter((c) => c.signal.aborted).length, 0)
  const extra = submit('e', 1)
  await nextTurn()
  assert.equal(calls.length, 128)
  assert.equal(queue.state().waiting, 1)
  const first = batches[0][0]
  assert.equal(queue.cancel('b', first.id), undefined)
  assert.equal(queue.cancel('a', first.id)?.status, 'cancelled')
  assert.equal(calls.filter((c) => c.signal.aborted).length, 8)
  await nextTurn()
  assert.equal(calls.length, 136)
  assert.equal(queue.state().active, 128)
  // Cancel the replacement batch before finishing the other 120 in reverse order.
  queue.cancel('e', extra[0].id)
  await nextTurn()
  assert.equal(queue.state().active, 120)
  for (const call of [...calls].reverse()) call.finish()
  // All 120 live workers deliver a real, locally encoded PNG to store.
  await saved
  await nextTurn()
  assert.equal(stored, 120)
  assert.equal(queue.state().active, 0)
  assert.equal(queue.get('a', first.id)?.status, 'cancelled')
  for (const job of batches.flat().slice(1)) {
    const result = queue.get(job.input.project, job.id)!
    assert.equal(result.status, 'done')
    assert.deepEqual(
      result.results.map((r) => r.index),
      [0, 1, 2, 3, 4, 5, 6, 7],
    )
  }
})

test('保留原配置并支持重启恢复 128，暂停、缩容及跨账号轮转不重发', async (t) => {
  const db = database(t)
  db.exec(
    'CREATE TABLE queue_config(id INTEGER PRIMARY KEY,concurrency INTEGER NOT NULL); INSERT INTO queue_config VALUES(1,5)',
  )
  const old = createQueue(db, () => assert.fail('暂停时不发出请求'))
  assert.equal(old.state().concurrency, 5)
  assert.throws(() => old.setConcurrency(129), RangeError)
  assert.throws(() => old.setSettings({ concurrency: 0, timeoutSeconds: 30, paused: true }), RangeError)
  assert.equal(old.state().paused, false)
  old.setSettings({ concurrency: 128, timeoutSeconds: 40, paused: true })
  old.enqueue('a', input('a', 'first', 3), 'fixture', 1)
  old.enqueue('a', input('a', 'second'), 'fixture', 1)
  old.enqueue('b', input('b', 'other', 3), 'fixture', 1)
  old.stop()
  const started: string[] = []
  const release: (() => void)[] = []
  const q = createQueue(
    db,
    (owner, request, index, signal) =>
      new Promise((resolve) => {
        started.push(`${owner}:${request.key}:${index}`)
        const finish = () => resolve({ media: [], error: '离线模拟' })
        release.push(finish)
        signal.addEventListener('abort', finish, { once: true })
      }),
  )
  t.after(q.stop)
  assert.equal(q.state().concurrency, 128)
  assert.equal(q.state().paused, true)
  assert.equal(q.state().timeoutSeconds, 40)
  q.setSettings({ concurrency: 3, timeoutSeconds: 40, paused: false })
  await nextTurn()
  assert.deepEqual(started, ['a:first:0', 'b:other:0', 'a:first:1'])
  q.setConcurrency(1)
  release[0]()
  release[1]()
  await nextTurn()
  assert.equal(q.state().active, 1)
  assert.equal(started.length, 3)
  for (let i = 2; i < 7; i++) {
    release[i]()
    await nextTurn()
    await nextTurn()
  }
  assert.deepEqual(started.slice(3), ['b:other:1', 'a:first:2', 'b:other:2', 'a:second:0'])
  assert.equal(q.state().active, 0)
})

test('老库升级未领取的本地试绘仍最多 8 张，不修改全站并发配置', async (t) => {
  const db = database(t)
  const old = createQueue(db, () => assert.fail('原队列已暂停'))
  old.setSettings({ concurrency: 8, timeoutSeconds: 40, paused: true })
  old.enqueue('a', { ...input('a', 'legacy', 12), channel: 'preview' }, '试绘', 1)
  old.stop()
  const q = createQueue(
    db,
    (_, req, _index, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ media: [] }), { once: true })
      }),
  )
  t.after(q.stop)
  assert.equal(q.state().concurrency, 8)
  assert.equal(q.state().paused, true)
  q.setSettings({ concurrency: 128, timeoutSeconds: 40, paused: false })
  await nextTurn()
  assert.equal(q.state().active, 8)
  assert.equal(q.state().concurrency, 128)
})

test('128 只扩普通图，大图最多两张，超大图独占，取消后归还预算', async (t) => {
  const db = database(t)
  const calls: string[] = []
  const q = createQueue(
    db,
    (_, req, _index, signal) =>
      new Promise((resolve) => {
        calls.push(req.key)
        signal.addEventListener('abort', () => resolve({ media: [] }), { once: true })
      }),
  )
  t.after(q.stop)
  q.setConcurrency(128)
  const large = q.enqueue('a', input('a', 'large', 2), 'fixture', 4)
  const huge = q.enqueue('a', input('a', 'huge'), 'fixture', 8)
  q.enqueue('a', input('a', 'rest', 10), 'fixture', 1)
  await nextTurn()
  assert.deepEqual(calls, ['large', 'large'])
  q.cancel('a', large.id)
  await nextTurn()
  assert.deepEqual(calls, ['large', 'large', 'huge'])
  q.setConcurrency(9)
  await nextTurn()
  assert.equal(q.state().active, 1)
  q.cancel('a', huge.id)
  await nextTurn()
  assert.equal(q.state().active, 9)
  assert.deepEqual(calls.slice(3), Array(9).fill('rest'))
})
