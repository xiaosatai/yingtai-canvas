import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import express from 'express'
import sharp from 'sharp'
import { request } from 'undici'
import type { Channel, Job, User } from '../../shared/types.ts'
import type { VideoRelayView } from '../../shared/video-relay.ts'
import { initAdminPolicy } from '../src/admin-policy.ts'
import { createBusinessApi } from '../src/business-api.ts'
import { installJobs } from '../src/jobs.ts'
import { mediaStorage } from '../src/media.ts'
import type { ObjectTransport } from '../src/object-store.ts'
import { openStorage } from '../src/persistence.ts'
import { storageSystem } from '../src/storage.ts'
import { publicUrl } from '../src/transport.ts'
import { httpsOrigin, validateRelayUrl } from '../src/video-links.ts'
import { createVideoRelay } from '../src/video-relay.ts'
import { videoRelayObjects } from '../src/video-relay-objects.ts'

const admin: User = { id: 'tester', role: 'admin', name: 'Tester' }
const member: User = { ...admin, role: 'member' }
const root = 'https://relay.openai.com'
const profile = {
  provider: 's3',
  name: '临时存储',
  endpoint: 'https://synthetic.s3.us-east-1.amazonaws.com',
  bucket: 'synthetic-images',
  region: 'us-east-1',
  prefix: 'isolated',
  virtualHosted: false,
  accessKey: 'SyntheticOnly',
  secretKey: 'SyntheticOnlyNeverReturn',
} as const
const jpeg = await sharp({ create: { width: 6, height: 4, channels: 3, background: '#00aaff' } })
  .jpeg()
  .toBuffer()
const second = await sharp(jpeg).negate().jpeg().toBuffer()
const path = '/admin/video-relay'
const noop = () => {}
const signal = () => new AbortController().signal

async function fixture(t: TestContext, env?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-relay-'))
  const storage = openStorage(dir)
  const { db, key } = storage
  db.prepare('INSERT INTO users(id,name,role,created) VALUES(?,?,?,0)').run(admin.id, admin.name, admin.role)
  initAdminPolicy(db)
  const files = new Map<string, Buffer>()
  const puts: Buffer[] = []
  const faults = { public: false, corrupt: false, offline: false, delete: false, disconnect: false }
  const probes: string[] = []
  const fake: ObjectTransport = async ({ url, headers, method, data }) => {
    const reply = (status: number, data = Buffer.alloc(0) as Buffer) => ({ status, data })
    if (method === 'PUT') {
      assert(data)
      files.set(url.pathname, data)
      if (url.pathname.includes('/video-reference/')) puts.push(data)
      if (faults.disconnect) throw Error('Private URL: ' + url.href)
      return reply(200)
    }
    if (method === 'DELETE') {
      if (faults.delete) return reply(503)
      files.delete(url.pathname)
      return reply(204)
    }
    if (!headers.authorization && !url.search && !faults.public) return reply(403)
    if (!files.has(url.pathname)) return reply(404)
    return reply(200, faults.corrupt ? Buffer.from('wrong') : files.get(url.pathname))
  }
  const media = mediaStorage(db, key, fake)
  const store = storageSystem(db)
  const { routes, invoke, user } = createBusinessApi(() => admin)
  const web = express()
  const server = web.listen(0, '127.0.0.1')
  await new Promise<void>((r) => server.once('listening', r))
  const address = server.address()
  assert(address && typeof address === 'object')
  const local = `http://127.0.0.1:${address.port}`
  async function read(raw: string) {
    const url = new URL(raw)
    const r = await request(local + url.pathname + url.search)
    return { status: r.statusCode, data: Buffer.from(await r.body.arrayBuffer()) }
  }
  const relay = createVideoRelay(db, env, async ({ url, method, headers }) => {
    assert.match(url.pathname, /^\/api\/video-reference\/[a-f0-9]{64}\.jpg$/)
    assert.equal(method, 'GET')
    assert.deepEqual(headers, { host: url.host })
    probes.push(url.href)
    if (faults.offline) throw Error('Transport failure ' + url.href)
    const result = await read(url.href)
    if (faults.corrupt) result.data[15] ^= 1
    return result
  })
  relay.install(web)
  web.use((_req, res) => res.status(401).end())
  relay.admin(routes, user)
  const call = (method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown, actor = () => admin) =>
    invoke(actor, '127.0.0.1', { method, path, body })
  const view = () => call('GET', path) as Promise<VideoRelayView>
  const save = async (body: object) =>
    call('PUT', path, { revision: (await view()).revision, ...body }) as Promise<VideoRelayView>
  const create = async () => (await store.saveProfile(profile, undefined, noop)).profile.id
  let stop = noop
  const jobs = () => {
    const service = installJobs(
      routes,
      { ...storage, ...media, user },
      async () => {
        throw Error('Unexpected video call')
      },
      relay,
    )
    stop = service.stop
    return service.queue
  }
  t.after(async () => {
    stop()
    relay.close()
    await new Promise<void>((r) => server.close(() => r()))
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, dir, store, fake, relay, read, probes, files, puts, faults, call, view, save, create, jobs }
}

test('只对临时 JPEG 入口接受规范公网 IPv4，手填地址和通用传输仍拒绝 IP', () => {
  const host = 'https://8.8.8.8'
  assert.equal(httpsOrigin(host + ':443/'), host)
  const link = `${host}/api/video-reference/${'a'.repeat(64)}.jpg`
  validateRelayUrl(link)
  for (const url of [link + '?q', host + '/media', link.replace('8.8.8.8', '127.0.0.1')])
    assert.throws(() => validateRelayUrl(url))
  assert.throws(() => publicUrl(link))
  for (const invalid of [
    '10.1.1.1',
    '172.16.0.5',
    '192.168.0.3',
    '100.64.0.1',
    '169.254.169.254',
    '168.63.129.16',
    '192.0.2.5',
    '224.1.1.1',
    '127.1',
    '[::1]',
    '0x08080808',
    '134744072',
    '8.8.8.8.',
    '8.8.8.8:444',
    'x@8.8.8.8',
    '8.8.8.8/..',
    '8.8.8.8?',
    '8.8.8.8#',
    '8.8.8.8\n',
  ])
    assert.throws(() => httpsOrigin('https://' + invalid), invalid)
})

test('管理员专属、严格输入与并发保护；探测失败不切换，不写入敏感信息', async (t) => {
  const f = await fixture(t)
  assert.equal(f.relay.options(), undefined)
  assert.equal((await f.view()).mode, 'manual')
  for (const method of ['GET', 'PUT'] as const)
    await assert.rejects(
      f.call(method, path, {}, () => member),
      { status: 403 },
    )
  for (const input of [
    { mode: 'manual', origin: root },
    { mode: 'origin', origin: 'https://192.168.0.1' },
    { mode: 'inherit' },
    { mode: 'object', profileId: 'missing' },
  ])
    await assert.rejects(f.save(input), { status: 400 })
  assert.equal(f.probes.length, 0)
  f.faults.corrupt = true
  await assert.rejects(f.save({ mode: 'origin', origin: root }), { message: /回读/ })
  assert.equal((await f.read(f.probes[0])).status, 401)
  f.faults.corrupt = false
  const next = await f.save({ mode: 'origin', origin: root })
  assert.ok(next.verifiedAt)
  await assert.rejects(f.save({ mode: 'manual', revision: 1 }), { status: 409 })
  await assert.rejects(
    f.call(
      'PUT',
      path,
      { mode: 'origin', origin: root, revision: next.revision },
      (() => {
        let first = true
        return () => {
          if (!first) return member
          first = false
          return admin
        }
      })(),
    ),
    { status: 403 },
  )
  f.faults.offline = true
  await assert.rejects(
    f.save({ mode: 'origin', origin: 'https://missing.openai.com' }),
    (e) => e instanceof Error && !e.message.includes('https:'),
  )
  assert.equal((await f.view()).revision, next.revision)
  assert.equal((await f.view()).origin, root)
  const audits = f.db.prepare('SELECT * FROM admin_audit').all()
  assert.equal(audits.length, 1)
  assert.doesNotMatch(JSON.stringify(audits), /https:|\.jpg/)
})

test('按序回读公司 HTTPS JPEG、取消即时撤销、入口离线拒发；覆盖与恢复环境配置', async (t) => {
  const f = await fixture(t, root)
  assert.equal((await f.view()).inherited, true)
  const initial = f.relay.options()!
  const c = new AbortController()
  const lease = await f.relay.publish([jpeg, second], c.signal, initial.revision)
  assert.deepEqual((await f.read(lease.urls[0])).data, jpeg)
  assert.deepEqual((await f.read(lease.urls[1])).data, second)
  assert.equal((await f.read(lease.urls[1] + '?x')).status, 404)
  c.abort()
  assert.equal((await f.read(lease.urls[0])).status, 401)
  f.faults.offline = true
  await assert.rejects(f.relay.publish([jpeg], signal(), initial.revision), /回读/)
  f.faults.offline = false
  await f.save({ mode: 'manual' })
  assert.equal(f.relay.options(), undefined)
  const saved = await f.save({ mode: 'inherit' })
  assert.equal(saved.inherited, true)
  await assert.rejects(f.relay.publish([jpeg], signal(), initial.revision), /已变更/)
  f.relay.close()
  const changed = createVideoRelay(f.db, 'https://other.openai.com', f.fake)
  assert.notEqual(changed.options()?.revision, saved.revision)
  changed.close()
})

test('对象转发与图库独立；已选和租用中的位置受保护，释放时删除，签名不进设置', async (t) => {
  const f = await fixture(t)
  const profileId = await f.create()
  const saved = await f.save({ mode: 'object', profileId })
  assert.equal(f.files.size, 0)
  assert.equal(f.store.view().mode, 'local')
  assert.throws(() => f.store.deleteProfile(profileId, noop), /转发正在使用/)
  await assert.rejects(
    f.store.saveProfile({ ...profile, prefix: 'other', revision: 1 }, profileId, noop),
    /转发正在使用/,
  )
  const lease = await f.relay.publish([jpeg, second], signal(), saved.revision)
  assert.equal(f.files.size, 2)
  assert.deepEqual(
    lease.urls.map((url) => f.files.get(new URL(url).pathname)),
    [jpeg, second],
  )
  assert.ok(lease.urls.every((url) => url.includes('X-Amz-Expires=900')))
  assert.doesNotMatch(
    JSON.stringify([
      await f.view(),
      f.relay.options(),
      f.db.prepare('SELECT * FROM video_relay_objects').all(),
    ]),
    /SyntheticOnly|https:|X-Amz-/,
  )
  await f.save({ mode: 'manual' })
  assert.throws(() => f.store.deleteProfile(profileId, noop), /临时视频参考图/)
  lease.release()
  lease.release()
  await setImmediate()
  assert.equal(f.files.size, 0)
  f.store.deleteProfile(profileId, noop)
})

test('存储变为公开先阻断，写入响应丢失和取消清理副本，测试图删除失败不启用', async (t) => {
  const f = await fixture(t)
  const profileId = await f.create()
  f.faults.delete = true
  await assert.rejects(f.save({ mode: 'object', profileId }), /删除失败/)
  assert.equal((await f.view()).pendingCleanup, 1)
  assert.equal(f.relay.options(), undefined)
  f.faults.delete = false
  const saved = await f.save({ mode: 'object', profileId })
  f.faults.public = true
  await assert.rejects(f.relay.publish([jpeg], signal(), saved.revision), /私有存储/)
  assert.ok(!f.puts.includes(jpeg))
  f.faults.public = false
  f.faults.disconnect = true
  await assert.rejects(f.relay.publish([jpeg], signal(), saved.revision), /私有存储/)
  f.faults.disconnect = false
  const controller = new AbortController()
  await f.relay.publish([jpeg, second], controller.signal, saved.revision)
  controller.abort()
  await setImmediate()
  assert.equal(f.files.size, 1)
  assert.equal((await f.view()).pendingCleanup, 1)
})

test('数据库重开后仍使用原私有配置，回收过期残留对象，不改写普通素材', async (t) => {
  const f = await fixture(t)
  const profileId = await f.create()
  const { revision } = await f.save({ mode: 'object', profileId })
  const lease = await f.relay.publish([jpeg], signal(), revision)
  f.relay.close()
  f.db.close()
  lease.release()
  assert.equal(f.files.size, 1)
  const { db, key } = openStorage(f.dir)
  const store = storageSystem(db, key, f.fake)
  const journal = videoRelayObjects(db)
  try {
    await journal.cleanup()
    assert.equal(f.files.size, 1)
    assert.equal(db.prepare('SELECT profileId FROM video_relay').get()?.profileId, profileId)
    db.exec('UPDATE video_relay_objects SET retryAt=0,expires=0')
    await journal.cleanup()
    assert.equal(journal.pending(), 0)
    assert.equal(f.files.size, 0)
    assert.equal(store.view().mode, 'local')
  } finally {
    journal.close()
    db.close()
  }
})

test('确认与派发均绑定转发版本；排队期间变更设置不自动改投新目标', async (t) => {
  const f = await fixture(t, root)
  const queue = f.jobs()
  queue.setSettings({ paused: true, concurrency: 1, timeoutSeconds: 120 })
  const channel = (await f.call('POST', '/channels', {
    kind: 'openai',
    name: 'Fixture',
    model: 'seedance-2.0-mini',
    url: 'https://api.wukong.support/v1',
    shared: false,
    secret: randomUUID(),
  })) as Channel
  f.db.prepare("INSERT INTO projects VALUES('p',?,'Test','{}',1,0)").run(admin.id)
  const options = await f.call('GET', '/image-options', undefined, () => member)
  assert.doesNotMatch(JSON.stringify(options), /openai|addresses|profiles|\.jpg/)
  const body = {
    project: 'p',
    key: 'test',
    sources: [],
    channel: channel.id,
    prompt: '镜头缓慢推近',
    refs: ['sample-hills'],
    action: 'video',
    videoConfirmed: true,
    video: { seconds: 5, resolution: '720p', mode: 'reference' },
    ratio: '1:1',
    count: 1,
    tier: '1K',
    format: 'png',
  }
  await assert.rejects(f.call('POST', '/jobs', body), { status: 409 })
  const videoRelayRevision = f.relay.options()!.revision
  const job = (await f.call('POST', '/jobs', { ...body, videoRelayRevision })) as Job
  assert.equal(job.status, 'pending')
  assert.ok(!('videoRelayRevision' in job.input))
  await f.save({ mode: 'manual' })
  await assert.rejects(f.call('POST', '/jobs', { ...body, key: 'new', videoRelayRevision }), { status: 409 })
  queue.setSettings({ paused: false, concurrency: 1, timeoutSeconds: 120 })
  await setImmediate()
  const failed = queue.get(admin.id, job.id)!
  assert.equal(failed.status, 'failed')
  assert.match(failed.results[0].error!, /已变更/)
  assert.equal(f.probes.length, 0)
})
