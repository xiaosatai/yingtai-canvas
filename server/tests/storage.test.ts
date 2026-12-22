import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import type { Express } from 'express'
import sharp from 'sharp'
import {
  cleanupConfirmation,
  type CleanupPreview,
  type CleanupRun,
  type ProfileInput,
  type StorageProfile,
  type StorageView,
} from '../../shared/storage.ts'
import type { Media, User } from '../../shared/types.ts'
import type { Core } from '../src/core.ts'
import { installMedia, mediaStorage } from '../src/media.ts'
import {
  buildObjectRequest,
  publicStorageAddress,
  validateObjectConfig,
  type ObjectRequest,
  type ObjectTarget,
  type ObjectTransport,
} from '../src/object-store.ts'
import { openStorage } from '../src/persistence.ts'
import { installStorage, storageSystem } from '../src/storage.ts'

const s3: ObjectTarget = {
  provider: 's3',
  endpoint: 'https://storage.example.com',
  region: 'us-east-1',
  bucket: 'synthetic-images',
  prefix: 'qa/图',
  virtualHosted: false,
  accessKey: 'SyntheticID',
  secretKey: 'SyntheticOnlyKey-NotASecret',
  sessionToken: 'FakeToken==',
}
const oss: ObjectTarget = {
  ...s3,
  provider: 'oss',
  endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
  region: 'cn-hangzhou',
  virtualHosted: true,
}
const admin: User = { id: 'synthetic-admin', name: '测试管理员', role: 'admin' }
const another: User = { id: 'synthetic-alt', name: '另一测试管理员', role: 'admin' }
const member: User = { id: 'synthetic-member', name: '测试成员', role: 'member' }
const base = '/api/admin/storage'
const oldTime = Date.now() - 32 * 86400_000
const routeError = (status: number) => (e: unknown) =>
  e instanceof Error && 'status' in e && e.status === status

test('fixed path-style S3 and virtual OSS v4 signatures, including UTF-8 object keys and STS', () => {
  const options = {
    now: new Date('2025-12-09T12:34:56Z'),
    data: Buffer.from('hello synthetic'),
    mime: 'image/png',
  }
  const a = buildObjectRequest(s3, 'qa/图/9/original', 'PUT', options)
  assert.equal(a.url.href, 'https://storage.example.com/synthetic-images/qa/%E5%9B%BE/9/original')
  assert.equal(
    a.headers.authorization,
    'AWS4-HMAC-SHA256 Credential=SyntheticID/20251209/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=6f6cb86d44443938d1b4c74541d099c0c0b9fd3bc90c9bc106bae6b3ba73020e',
  )
  assert.equal(a.headers['content-length'], '15')
  const b = buildObjectRequest(oss, 'qa/图/9/original', 'PUT', options)
  assert.equal(b.url.href, 'https://synthetic-images.oss-cn-hangzhou.aliyuncs.com/qa/%E5%9B%BE/9/original')
  assert.equal(
    b.headers.authorization,
    'OSS4-HMAC-SHA256 Credential=SyntheticID/20251209/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=host,Signature=83a4a8c2133dad2b1f4c03c5d645dc716379ac2efb910c4cbb391be01bee98db',
  )
  assert.equal(b.headers['x-oss-content-sha256'], 'UNSIGNED-PAYLOAD')
  const anonymous = buildObjectRequest(oss, 'qa/图/9/original', 'GET', { anonymous: true })
  assert.deepEqual(anonymous.headers, { host: 'synthetic-images.oss-cn-hangzhou.aliyuncs.com' })
})

test('endpoint and resolved addresses are restricted without issuing a network request', () => {
  for (const endpoint of [
    'http://storage.example.com',
    'https://127.0.0.1',
    'https://2130706433',
    'https://[::1]',
    'https://node.local',
    'https://storage.example.com/?secret=test',
    'https://storage.example.com/path',
    'https://name@storage.example.com/',
  ])
    assert.throws(() => validateObjectConfig({ ...s3, endpoint }), routeError(400))
  assert.throws(() => validateObjectConfig({ ...s3, prefix: 'test/../bad' }), routeError(400))
  assert.throws(() => validateObjectConfig({ ...oss, virtualHosted: false }), routeError(400))
  assert.throws(() => validateObjectConfig({ ...oss, bucket: 'dotted.bucket' }), routeError(400))
  assert.equal(validateObjectConfig({ ...s3, bucket: 'dotted.bucket' }).bucket, 'dotted.bucket')
  for (const address of [
    '169.254.169.254',
    '192.168.1.2',
    '172.16.1.2',
    '127.0.0.1',
    '100.64.1.2',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
  ]) {
    assert.equal(publicStorageAddress(address), false, address)
  }
  assert.equal(publicStorageAddress('8.8.8.8'), true)
  assert.equal(publicStorageAddress('2600:100::2'), true)
})

function fakeTransport() {
  const requests: ObjectRequest[] = []
  const objects = new Map<string, Buffer>()
  const faults = {
    public: false,
    corrupt: false,
    failThumb: false,
    failReads: false,
    failDeletes: false,
    rejectKey: '',
  }
  const exchange: ObjectTransport = async (req) => {
    requests.push(req)
    const address = req.url.href
    const yes = (status: number, data = Buffer.alloc(0)) => ({ status, data })
    if (!req.headers.authorization) return yes(faults.public && objects.has(address) ? 200 : 403)
    if (faults.rejectKey && req.headers.authorization.includes(`Credential=${faults.rejectKey}/`))
      return yes(403)
    if (req.method === 'PUT') {
      assert.ok(req.data)
      if (faults.failThumb && req.url.pathname.endsWith('/thumb')) return yes(503)
      objects.set(address, req.data)
      return yes(200)
    }
    if (req.method === 'DELETE') {
      if (faults.failDeletes) return yes(503)
      objects.delete(address)
      return yes(204)
    }
    if (!objects.has(address)) return yes(404)
    if (faults.failReads && req.url.pathname.includes('/media/')) return yes(503)
    const bytes = objects.get(address)!
    if (faults.corrupt && req.url.pathname.includes('/media/'))
      return yes(200, Buffer.alloc(bytes.length, 42))
    return { status: 200, data: bytes }
  }
  return { requests, objects, faults, exchange }
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'studio-object-test-'))
  const disk = openStorage(directory)
  const { db, key } = disk
  t.after(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  for (const user of [admin, another, member])
    db.prepare('INSERT INTO users(id,name,role,created) VALUES(?,?,?,?)').run(
      user.id,
      user.name,
      user.role,
      Date.now(),
    )
  const mock = fakeTransport()
  const media = mediaStorage(db, key, mock.exchange)
  const core: Core = { ...disk, ...media, user: (req) => (req as unknown as { actor: User }).actor }
  // Capture real route handlers and middleware in process; never start a listener or make fetch requests.
  type Handler = (...args: any[]) => unknown
  const guards = new Map<string, Handler>()
  const routes = new Map<string, Handler[]>()
  const app = {
    use: (path: string, handler: Handler) => guards.set(path, handler),
    ...Object.fromEntries(
      ['GET', 'POST', 'PUT', 'DELETE'].map((method) => [
        method.toLowerCase(),
        (path: string, ...handlers: Handler[]) => routes.set(`${method} ${path}`, handlers),
      ]),
    ),
  } as unknown as Express
  installMedia(app, core)
  installStorage(app, core)
  async function route<T>(
    method: string,
    path: string,
    options: { actor?: User; input?: unknown; id?: string; thumb?: boolean; mime?: string } = {},
  ) {
    const { actor = admin, input, id, thumb, mime } = options
    const handlers = routes.get(`${method} ${path}`)!
    assert.ok(handlers)
    let status = 200
    let output: unknown
    const headers: Record<string, string> = {}
    const boundary = {
      status: (code: number) => {
        status = code
        return boundary
      },
      json: (data: T) => {
        output = data
        return boundary
      },
      end: () => undefined,
      send: (data: Buffer) => {
        output = data
        return boundary
      },
      type: (type: string) => {
        headers['content-type'] = type
        return boundary
      },
      getHeader: (name: string) => headers[name],
      once: () => boundary,
    }
    const request = {
      actor,
      body: input,
      params: { id },
      query: { thumb: thumb ? '1' : undefined },
      get: (name: string) => (name === 'content-type' ? mime : undefined),
    }
    if (path.startsWith(base)) guards.get(base)!(request, boundary, () => {})
    if (path === '/api/media' && method === 'POST') {
      // Buffer validation runs on already parsed bytes. Express's raw parser itself is covered by core.test.ts.
      handlers[0](request, boundary, () => {})
    }
    await handlers.at(-1)!(request, boundary)
    return { body: output as T, status, headers }
  }
  const setupProfile = async (input: ProfileInput = { ...s3, name: '私有 S3' }) =>
    (await route<{ profile: StorageProfile }>('POST', `${base}/profiles`, { input })).body.profile
  const view = async () => (await route<StorageView>('GET', base)).body
  const mode = async (mode: StorageView['mode'], activeProfileId: string | null) =>
    (
      await route<StorageView>('PUT', base, {
        input: { mode, activeProfileId, revision: (await view()).revision },
      })
    ).body
  const png = () =>
    sharp({ create: { width: 10, height: 8, channels: 3, background: '#3333cc' } })
      .png()
      .toBuffer()
  return { ...mock, ...disk, media, route, setupProfile, view, mode, png }
}

test('administrator-only profile controls encrypt and redact secrets; blank rotation preserves active access', async (t) => {
  const f = setup(t)
  await assert.rejects(f.route('GET', base, { actor: member }), routeError(403))
  await assert.rejects(
    f.route('POST', `${base}/profiles`, { actor: member, input: { ...s3, name: '测试' } }),
    routeError(403),
  )
  assert.equal(f.requests.length, 0)
  assert.equal((await f.view()).mode, 'local')
  await assert.rejects(f.mode('object', null), routeError(400))
  f.faults.public = true
  await assert.rejects(f.setupProfile(), (e) => routeError(422)(e) && /私有/.test(String(e)))
  assert.equal(f.objects.size, 0)
  assert.equal((await f.view()).profiles.length, 0)
  f.faults.public = false
  const one = await f.setupProfile({ ...oss, name: '阿里云' })
  assert.ok(one.verifiedAt)
  assert.equal(one.hasSessionToken, true)
  assert.doesNotMatch(JSON.stringify(await f.view()), /SyntheticID|SyntheticOnlyKey|FakeToken/)
  const row = f.db.prepare('SELECT credentials FROM storage_profiles WHERE id=?').get(one.id)!
  assert.doesNotMatch(
    Buffer.from(row.credentials as Uint8Array).toString(),
    /SyntheticID|SyntheticOnlyKey|FakeToken/,
  )
  await f.mode('object', one.id)
  await assert.rejects(f.route('DELETE', `${base}/profiles/:id`, { id: one.id }), routeError(409))
  const { accessKey, secretKey, sessionToken, ...details } = oss
  const priorRequests = f.requests.length
  await assert.rejects(
    f.route('PUT', `${base}/profiles/:id`, {
      id: one.id,
      input: { ...details, endpoint: 'https://other.example.com', name: '另一端点', revision: one.revision },
    }),
    routeError(409),
  )
  assert.equal(f.requests.length, priorRequests)
  const {
    body: { profile: updated },
  } = await f.route<{ profile: StorageProfile }>('PUT', `${base}/profiles/:id`, {
    id: one.id,
    input: {
      ...details,
      name: '仅改名称',
      revision: one.revision,
      accessKey: '',
      secretKey: '',
      sessionToken: '',
    },
  })
  assert.equal(updated.revision, one.revision + 1)
  assert.equal(updated.hasSessionToken, true)
  assert.equal(updated.name, '仅改名称')
  assert.ok(
    f.requests.some(
      (req) =>
        req.headers['x-oss-security-token'] === sessionToken &&
        req.headers.authorization.includes(`Credential=${accessKey}/`),
    ),
  )
  f.faults.rejectKey = 'BlockedSynthetic'
  await assert.rejects(
    f.route('PUT', `${base}/profiles/:id`, {
      id: one.id,
      input: {
        ...details,
        name: '轮换失败',
        accessKey: 'BlockedSynthetic',
        secretKey,
        revision: updated.revision,
      },
    }),
    routeError(422),
  )
  assert.equal((await f.view()).profiles[0].name, '仅改名称')
  const {
    body: { profile: cleared },
  } = await f.route<{ profile: StorageProfile }>('PUT', `${base}/profiles/:id`, {
    id: one.id,
    input: { ...details, name: '清除令牌', revision: updated.revision, clearSessionToken: true },
  })
  assert.equal(cleared.hasSessionToken, false)
  assert.equal(f.requests.at(-1)?.headers['x-oss-security-token'], undefined)
  await assert.rejects(
    f.route('PUT', base, { input: { mode: 'local', activeProfileId: null, revision: 1 } }),
    routeError(409),
  )
  const audit = f.db.prepare('SELECT action,target_id FROM admin_audit').all()
  assert.ok(audit.some((row) => row.action === 'storage.create' && row.target_id === one.id))
  assert.doesNotMatch(JSON.stringify(audit), /SyntheticID|SyntheticOnlyKey|FakeToken/)
})

test('object mode writes both variants without BLOBs, reads through original profile, honors ownership', async (t) => {
  const f = setup(t)
  const png = await f.png()
  const legacy = await f.media.store(member.id, png, '旧本地.png')
  f.db.prepare('DELETE FROM storage_media WHERE id=?').run(legacy.id)
  const one = await f.setupProfile()
  await f.mode('object', one.id)
  const { body: remote, status } = await f.route<Media>('POST', '/api/media', {
    input: png,
    actor: member,
    mime: 'image/png',
  })
  assert.equal(status, 201)
  assert.equal(f.db.prepare('SELECT id FROM media_content WHERE id=?').get(remote.id), undefined)
  assert.throws(() => f.media.read(member.id, remote.id), routeError(404))
  assert.deepEqual(f.media.read(member.id, legacy.id).data, png)
  assert.deepEqual((await f.media.load(member.id, remote.id)).data, png)
  assert.equal(f.objects.size, 2)
  assert.deepEqual(
    new Set([...f.objects.keys()].map((path) => path.split('/').at(-1))),
    new Set(['original', 'thumb']),
  )
  const thumb = await f.route<Buffer>('GET', '/api/media/:id', { actor: member, id: remote.id, thumb: true })
  assert.equal(thumb.headers['content-type'], 'image/webp')
  assert.equal((await sharp(thumb.body).metadata()).format, 'webp')
  const reads = f.requests.length
  await assert.rejects(f.route('GET', '/api/media/:id', { actor: another, id: remote.id }), routeError(404))
  assert.equal(f.requests.length, reads)
  const two = await f.setupProfile({ ...oss, name: '第二个配置' })
  await f.mode('object', two.id)
  assert.deepEqual((await f.media.load(member.id, remote.id)).data, png)
  assert.equal(f.requests.at(-1)?.url.host, 'storage.example.com')
  await assert.rejects(f.route('DELETE', `${base}/profiles/:id`, { id: one.id }), routeError(409))
  await assert.rejects(
    f.route('PUT', `${base}/profiles/:id`, {
      id: one.id,
      input: { ...s3, bucket: 'other-bucket', revision: one.revision, name: one.name },
    }),
    routeError(409),
  )
  await f.mode('local', null)
  await f.route('DELETE', `${base}/profiles/:id`, { id: two.id })
  assert.equal((await f.view()).profiles.length, 1)
  f.faults.corrupt = true
  await assert.rejects(f.media.load(member.id, remote.id), routeError(503))
  f.faults.corrupt = false
  assert.deepEqual((await f.media.load(member.id, remote.id)).data, png)
})

test('database reopen retains encrypted profiles and original cloud locations independently of write mode', async (t) => {
  const f = setup(t)
  const bytes = await f.png()
  const profile = await f.setupProfile({ ...oss, name: '重启历史配置' })
  await f.mode('object', profile.id)
  const saved = await f.media.store(member.id, bytes, '远程历史.png')
  await f.mode('local', null)
  const reopened = openStorage(f.dir)
  try {
    const readAgain = mediaStorage(reopened.db, reopened.key, f.exchange)
    assert.deepEqual((await readAgain.load(member.id, saved.id)).data, bytes)
    assert.match(f.requests.at(-1)!.url.host, /aliyuncs\.com$/)
    assert.deepEqual((await readAgain.load(member.id, saved.id)).meta, saved)
    assert.equal(reopened.db.prepare('SELECT id FROM media_content WHERE id=?').get(saved.id), undefined)
  } finally {
    reopened.db.close()
  }
})

test('dual requires both writes, falls back to local reads, and hybrid never silently writes a failed cloud image locally', async (t) => {
  const f = setup(t)
  const png = await f.png()
  const one = await f.setupProfile()
  await f.mode('dual', one.id)
  const dual = await f.media.store(member.id, png, '双写.png')
  assert.equal((await f.view()).media[0].backend, 'dual')
  assert.equal(f.objects.size, 2)
  f.faults.failReads = true
  assert.deepEqual((await f.media.load(member.id, dual.id)).data, png)
  assert.equal((await f.media.load(member.id, dual.id, 'thumb')).meta.mime, 'image/webp')
  f.faults.failThumb = true
  await assert.rejects(f.media.store(member.id, png, '不应提交.png'), routeError(503))
  assert.equal(f.objects.size, 2)
  assert.equal(f.db.prepare('SELECT count(*) n FROM media').get()!.n, 1)
  f.faults.failThumb = false
  await f.mode('hybrid', one.id)
  storageSystem(f.db).setDirectory(join(f.dir, 'synthetic-no-such-data-volume'))
  const remote = await f.media.store(member.id, png, '自动分流.png')
  assert.equal(f.db.prepare('SELECT id FROM media_content WHERE id=?').get(remote.id), undefined)
  f.faults.failThumb = true
  f.faults.failDeletes = true
  await assert.rejects(f.media.store(member.id, png, '不会退回本地.png'), routeError(503))
  assert.equal(f.db.prepare('SELECT count(*) n FROM media').get()!.n, 2)
  assert.equal((await f.view()).profiles[0].retainedCount, 1)
  await f.mode('local', null)
  await assert.rejects(f.route('DELETE', `${base}/profiles/:id`, { id: one.id }), routeError(409))
  f.faults.failDeletes = false
  const preview = (await f.route<CleanupPreview>('POST', `${base}/cleanup/preview`, { input: { days: 7 } }))
    .body
  assert.equal(preview.retainedCount, 1)
  const { body: run } = await f.route<CleanupRun>('POST', `${base}/cleanup`, {
    input: { previewId: preview.id, confirmation: cleanupConfirmation },
  })
  await finished(f, run.id)
  assert.equal((await f.view()).profiles[0].retainedCount, 0)
  await f.media.discard(another.id, dual.id)
  assert.ok(f.db.prepare('SELECT id FROM media WHERE id=?').get(dual.id))
  await f.media.discard(member.id, dual.id)
  assert.equal(f.db.prepare('SELECT id FROM media WHERE id=?').get(dual.id), undefined)
  assert.equal(f.objects.size, 2)
})

async function finished(f: ReturnType<typeof setup>, id: string) {
  for (let tries = 0; tries < 30; tries++) {
    const { body: run } = await f.route<CleanupRun>('GET', `${base}/cleanup/:id`, { id })
    if (run.status !== 'running') return run
    await setImmediate()
  }
  throw new Error('In-process mock cleanup did not finish')
}

test('cleanup requires explicit actor-bound confirmation and rechecks newly added canvas and OCR references', async (t) => {
  const f = setup(t)
  const bytes = await f.png()
  const save = (name: string, origin: 'generated' | 'derived' = 'generated') =>
    f.media.store(member.id, bytes, `${name}.png`, origin)
  const [old, ocrSource, lateReference, derivative, recent, activeTask] = await Promise.all([
    save('待删'),
    save('文字原图'),
    save('后新增引用'),
    save('编辑产物', 'derived'),
    save('近期生成'),
    save('任务使用中'),
  ])
  const { body: upload } = await f.route<Media>('POST', '/api/media', {
    input: bytes,
    actor: member,
    mime: 'image/png',
  })
  for (const media of [old, ocrSource, lateReference, derivative, upload, activeTask])
    f.db.prepare('UPDATE media SET created=? WHERE id=?').run(oldTime, media.id)
  const scene = (after = false) =>
    JSON.stringify({
      items: [
        { media: derivative.id, retype: { source: ocrSource.id } },
        ...(after ? [{ media: lateReference.id }] : []),
      ],
    })
  f.db
    .prepare('INSERT INTO projects(id,owner,title,scene,rev,updated) VALUES(?,?,?,?,1,?)')
    .run('test-project', member.id, '测试场景', scene(), Date.now())
  f.db.exec('CREATE TABLE jobs (owner TEXT, status TEXT, input TEXT, results TEXT)')
  f.db
    .prepare('INSERT INTO jobs(owner,status,input,results) VALUES(?,?,?,?)')
    .run(member.id, 'running', JSON.stringify({ refs: [activeTask.id] }), '[]')
  const { body: preview } = await f.route<CleanupPreview>('POST', `${base}/cleanup/preview`, {
    input: { days: 30 },
  })
  assert.equal(preview.count, 2)
  assert.equal(preview.protectedCount, 2)
  const confirm = { previewId: preview.id, confirmation: cleanupConfirmation }
  await assert.rejects(
    f.route('POST', `${base}/cleanup`, { input: { ...confirm, confirmation: 'delete' } }),
    routeError(400),
  )
  await assert.rejects(
    f.route('POST', `${base}/cleanup`, { actor: another, input: confirm }),
    routeError(409),
  )
  f.db.prepare('UPDATE projects SET scene=? WHERE id=?').run(scene(true), 'test-project')
  const { body: run, status } = await f.route<CleanupRun>('POST', `${base}/cleanup`, { input: confirm })
  assert.equal(status, 202)
  assert.equal(run.status, 'running')
  const done = await finished(f, run.id)
  assert.deepEqual([done.status, done.deleted, done.failed, done.skipped], ['done', 1, 0, 1])
  assert.equal(f.db.prepare('SELECT id FROM media WHERE id=?').get(old.id), undefined)
  for (const item of [ocrSource, lateReference, derivative, upload, recent, activeTask])
    assert.deepEqual(f.media.read(member.id, item.id).data, bytes)
  await assert.rejects(f.route('POST', `${base}/cleanup`, { input: confirm }), routeError(409))
})
