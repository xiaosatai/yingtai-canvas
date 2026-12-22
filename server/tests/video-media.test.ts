import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import sharp from 'sharp'
import type { User } from '../../shared/types.ts'
import { httpError } from '../src/core.ts'
import { installMedia, mediaStorage } from '../src/media.ts'
import type { ObjectRequest, ObjectTransport } from '../src/object-store.ts'
import { openStorage } from '../src/persistence.ts'
import { initAdminPolicy } from '../src/admin-policy.ts'
import { storageSystem } from '../src/storage.ts'
import { maxVideoBytes, parseVideoRange, videoBlockBytes } from '../src/video-media.ts'
import { sampleVideo } from './fixtures/video.ts'

const users = ['clip-owner', 'other-owner', 'guest-owner'].map((id): User => ({
  id,
  name: id,
  role: id === 'guest-owner' ? 'guest' : 'member',
}))
const [owner, other, guest] = users
const isStatus = (status: number) => (e: unknown) =>
  e instanceof Error && 'status' in e && e.status === status
const supported = ['ffmpeg', 'ffprobe'].every(
  (binary) => spawnSync(binary, ['-version'], { timeout: 3_000 }).status === 0,
)
const withTools = { skip: supported ? false : 'FFmpeg and FFprobe are needed for generated MP4 tests' }

function withPadding(video: Buffer) {
  // A legal top-level free atom makes the fixture span multiple DB/object blocks.
  const free = Buffer.alloc(2 * videoBlockBytes, 0xaa)
  free.writeUInt32BE(free.length)
  free.write('free', 4, 4, 'ascii')
  return Buffer.concat([video, free])
}

function fakeTransport() {
  const objects = new Map<string, Buffer>()
  const requests: ObjectRequest[] = []
  const faults = { corrupt: false, badContentRange: false, ignoreRange: false }
  const transfer: ObjectTransport = async (request) => {
    requests.push(request)
    const { url, method, headers, data, maxBytes } = request
    const key = url.pathname
    if (!headers.authorization) return { status: 403, data: Buffer.alloc(0) }
    if (method === 'PUT') {
      objects.set(key, Buffer.from(data!))
      return { status: 200, data: Buffer.alloc(0) }
    }
    if (method === 'DELETE') {
      objects.delete(key)
      return { status: 204, data: Buffer.alloc(0) }
    }
    const bytes = objects.get(key)
    if (!bytes) return { status: 404, data: Buffer.alloc(0) }
    if (headers.range) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!
      const start = Number(match[1]),
        end = Number(match[2])
      assert.equal(maxBytes, end - start + 1)
      const part = Buffer.from(bytes.subarray(start, end + 1))
      if (faults.corrupt) part[0] ^= 1
      return {
        status: faults.ignoreRange ? 200 : 206,
        data: part,
        contentRange: `bytes ${start}-${end}/${bytes.length + Number(faults.badContentRange)}`,
      }
    }
    return { status: 200, data: bytes }
  }
  return { requests, objects, faults, transfer }
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-video-media-test-'))
  const disk = openStorage(dir)
  const { db, key } = disk
  for (const u of users)
    db.prepare('INSERT INTO users(id,name,role,created) VALUES(?,?,?,0)').run(u.id, u.name, u.role)
  initAdminPolicy(db)
  const fake = fakeTransport()
  const media = mediaStorage(db, key, fake.transfer)
  const storage = storageSystem(db)
  const app = express()
  installMedia(app, {
    ...disk,
    ...media,
    user(req) {
      const user = users.find(({ id }) => id === req.get('x-test-owner'))
      if (!user) throw httpError(401, 'unauthenticated')
      return user
    },
  })
  app.use(((error, _req, res, _next) => res.sendStatus(error.status ?? 500)) as ErrorRequestHandler)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = (path = '', init: RequestInit = {}, actor?: User) => {
    const headers = new Headers(init.headers)
    if (actor) headers.set('x-test-owner', actor.id)
    return fetch(`http://127.0.0.1:${address.port}/api/media${path}`, { ...init, headers })
  }
  return { ...disk, media, storage, fake, request }
}

test('single MP4 byte intervals accept ranges, clamps and suffixes; reject invalid or multipart', () => {
  for (const [range, expected] of [
    ['bytes=3-6', { start: 3, end: 6 }],
    ['bytes=6-', { start: 6, end: 9 }],
    ['bytes=-2', { start: 8, end: 9 }],
    ['bytes=-9999', { start: 0, end: 9 }],
    ['bytes=4-9999', { start: 4, end: 9 }],
    ['bytes=4-3', null],
    ['bytes=10-', null],
    ['bytes=-0', null],
    ['bytes=-', null],
    ['bytes=0-1,4-5', null],
    ['junk', null],
  ] as const)
    assert.deepEqual(parseVideoRange(range, 10), expected)
})

test('all raw and in-process bitmap upload paths still reject MP4 without invoking media tools', async (t) => {
  const { request, media, db } = await setup(t)
  const mp4Prefix = Uint8Array.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0])
  for (const type of ['video/mp4', 'image/png']) {
    const response = await request(
      '',
      { method: 'POST', headers: { 'content-type': type }, body: mp4Prefix },
      owner,
    )
    assert.equal(response.status, 415)
  }
  await assert.rejects(media.store(owner.id, Buffer.from(mp4Prefix), 'test.mp4', 'generated'), isStatus(415))
  await assert.rejects(media.storeVideo(owner.id, Buffer.alloc(maxVideoBytes + 1), 'test.mp4'), isStatus(413))
  await assert.rejects(media.storeVideo(owner.id, Buffer.from('bad video'), 'test.mp4'), isStatus(415))
  assert.equal(db.prepare('SELECT count(*) AS n FROM media').get()?.n, 0)
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#f00' } })
    .png()
    .toBuffer()
  const response = await request(
    '',
    { method: 'POST', headers: { 'content-type': 'image/png' }, body: Uint8Array.from(png) },
    owner,
  )
  assert.equal(response.status, 201)
})

test(
  'local generated MP4 stores real WebP, supports owner-only playback, ranges and download',
  withTools,
  async (t) => {
    const { db, media, request } = await setup(t)
    const sample = await sampleVideo()
    await assert.rejects(media.storeVideo(owner.id, sample.subarray(0, 32), 'bad.mp4'), isStatus(400))
    const input = withPadding(sample)
    const meta = await media.storeVideo(owner.id, input, 'unsafe/原片.jpg')
    assert.deepEqual(
      { width: meta.width, height: meta.height, mime: meta.mime, name: meta.name },
      {
        width: 96,
        height: 54,
        mime: 'video/mp4',
        name: '原片.mp4',
      },
    )
    assert.deepEqual(media.read(owner.id, meta.id).data, input)
    assert.deepEqual((await media.load(owner.id, meta.id)).data, input)
    assert.equal(db.prepare('SELECT origin FROM storage_media WHERE id=?').get(meta.id)?.origin, 'generated')
    assert.equal(
      db.prepare('SELECT length(original) AS size FROM media_content WHERE id=?').get(meta.id)?.size,
      0,
    )
    assert.equal(db.prepare('SELECT count(*) AS n FROM video_media_blocks WHERE id=?').get(meta.id)?.n, 3)
    const path = `/${meta.id}`
    assert.equal((await request(path)).status, 401)
    assert.equal((await request(`${path}?thumb=1`, {}, other)).status, 404)
    assert.equal((await request(path, { headers: { range: 'bytes=0-2' } }, other)).status, 404)
    const range = `bytes=${videoBlockBytes - 2}-${videoBlockBytes + 5}`
    const first = await request(path, { headers: { range } }, owner)
    assert.equal(first.status, 206)
    assert.equal(
      first.headers.get('content-range'),
      `bytes ${videoBlockBytes - 2}-${videoBlockBytes + 5}/${input.length}`,
    )
    assert.equal(first.headers.get('content-length'), '8')
    assert.equal(first.headers.get('content-type'), 'video/mp4')
    assert.equal(first.headers.get('accept-ranges'), 'bytes')
    assert.deepEqual(
      Buffer.from(await first.arrayBuffer()),
      input.subarray(videoBlockBytes - 2, videoBlockBytes + 6),
    )
    const suffix = await request(path, { headers: { range: 'bytes=-19' } }, owner)
    assert.equal(suffix.status, 206)
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), input.subarray(-19))
    const invalid = await request(path, { headers: { range: 'bytes=9999999-' } }, owner)
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), `bytes */${input.length}`)
    const head = await request(path, { method: 'HEAD', headers: { range: 'bytes=0-9' } }, owner)
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(input.length))
    const download = await request(`${path}?download=1`, { headers: { range, 'if-range': '"stale"' } }, owner)
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-disposition')!, /^attachment; .*\.mp4/)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), input)
    const thumb = await request(`${path}?thumb=1`, {}, owner)
    assert.equal(thumb.headers.get('content-type'), 'image/webp')
    const image = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()
    assert.deepEqual([image.format, image.width, image.height, image.pages ?? 1], ['webp', 96, 54, 1])

    const guestAsset = await media.storeVideo(guest.id, sample, 'guest-quota.mp4')
    db.prepare('UPDATE media SET bytes=? WHERE id=?').run(maxVideoBytes, guestAsset.id)
    await assert.rejects(media.storeVideo(guest.id, sample, 'second.mp4'), isStatus(413))
    await media.discard(owner.id, meta.id)
    assert.equal(db.prepare('SELECT count(*) AS n FROM video_media_blocks WHERE id=?').get(meta.id)?.n, 0)
    assert.equal((await request(path, {}, owner)).status, 404)
  },
)

test(
  'object, dual and hybrid video preserve checksums and only fetch the needed blocks',
  withTools,
  async (t) => {
    const { db, media, request, storage, fake, dir } = await setup(t)
    const profile = (
      await storage.saveProfile(
        {
          name: 'Test Storage',
          provider: 's3',
          endpoint: 'https://storage.example.com',
          region: 'us-east-1',
          bucket: 'synthetic-only',
          prefix: '',
          virtualHosted: false,
          accessKey: 'FakeAccess',
          secretKey: 'FakeSecret',
        },
        undefined,
        () => undefined,
      )
    ).profile
    const input = withPadding(await sampleVideo())
    for (const mode of ['object', 'dual', 'hybrid'] as const) {
      storage.updateSettings(
        { mode, activeProfileId: profile.id, revision: storage.view().revision },
        () => undefined,
      )
      // Hybrid without verifiable free space follows the cloud path, without filling a disk.
      if (mode === 'hybrid') storage.setDirectory(join(dir, 'nonexistent'))
      const meta = await media.storeVideo(owner.id, input, `${mode}.mp4`)
      assert.equal(
        Boolean(db.prepare('SELECT 1 FROM media_content WHERE id=?').get(meta.id)),
        mode === 'dual',
      )
      const path = `/${meta.id}`
      const start = videoBlockBytes + 9
      const end = start + 30
      const range = { headers: { range: `bytes=${start}-${end}` } }
      const response = await request(path, range, owner)
      assert.equal(response.status, 206)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), input.subarray(start, end + 1))
      assert.equal(fake.requests.at(-1)?.headers.range, `bytes=${videoBlockBytes}-${2 * videoBlockBytes - 1}`)
      assert.equal(fake.requests.at(-1)?.maxBytes, videoBlockBytes)
      for (const fault of ['badContentRange', 'corrupt', 'ignoreRange'] as const) {
        fake.faults[fault] = true
        const guarded = await request(path, range, owner)
        assert.equal(guarded.status, mode === 'dual' ? 206 : 503)
        if (mode === 'dual')
          assert.deepEqual(Buffer.from(await guarded.arrayBuffer()), input.subarray(start, end + 1))
        fake.faults[fault] = false
      }
      const thumb = await request(`${path}?thumb=1`, {}, owner)
      assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).format, 'webp')
      const download = await request(`${path}?download=1`, {}, owner)
      assert.equal(download.status, 200)
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), input)
      assert.equal(fake.requests.at(-1)?.headers.range, undefined)
      await media.discard(owner.id, meta.id)
      assert.equal(fake.objects.size, 0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM video_media_blocks WHERE id=?').get(meta.id)?.n, 0)
    }
  },
)
