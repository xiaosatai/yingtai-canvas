import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import sharp from 'sharp'
import { registerImaging } from '../src/agent-imaging.ts'
import type { Core } from '../src/core.ts'
import { mediaStorage } from '../src/media.ts'
import type { Media } from '../../shared/types.ts'

async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT);
    INSERT INTO users VALUES('a','member'),('b','member');
    CREATE TABLE media(id TEXT PRIMARY KEY,owner TEXT,name TEXT,width INTEGER,height INTEGER,mime TEXT,created INTEGER,bytes INTEGER);
    CREATE TABLE media_content(id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,thumb BLOB,original BLOB);
    CREATE TABLE projects(id TEXT PRIMARY KEY,owner TEXT,rev INTEGER,scene TEXT);`)
  const core: Core = {
    db,
    key: Buffer.alloc(32),
    dir: '',
    user() {
      throw Error('session not needed')
    },
    ...mediaStorage(db),
  }
  const png = await sharp(
    Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 50, 50, 50, 100, 100, 100]),
    { raw: { width: 3, height: 2, channels: 3 } },
  )
    .png()
    .toBuffer()
  const original = await core.store('a', png, 'original'),
    foreign = await core.store('b', png, 'other')
  const projectId = randomUUID(),
    otherProject = randomUUID()
  const scene = JSON.stringify({
    items: [
      { id: 'img', media: original.id, name: '图片', x: -3, y: 0, w: 3, h: 2 },
      { id: 'text', name: '文字', text: '<text> & 标题', x: 0, y: 0, w: 300, h: 65 },
      { id: 'draft', draft: true, name: '草稿', x: 0, y: 0, w: 500, h: 500 },
      { id: 'hidden', hidden: true, name: '隐藏', media: original.id, x: -3, y: 0, w: 3, h: 2 },
    ],
  })
  db.prepare('INSERT INTO projects VALUES(?,?,1,?),(?,?,1,?)').run(
    projectId,
    'a',
    scene,
    otherProject,
    'b',
    scene,
  )
  let valid = true
  const server = new McpServer({ name: 'isolated-image-server', version: '1' })
  registerImaging(server, core, 'a', () => valid)
  const [browser, wire] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'offline-test', version: '1' })
  await server.connect(wire)
  await client.connect(browser)
  t.after(async () => {
    await client.close()
    await server.close()
  })
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
  const ok = async (name: string, args: Record<string, unknown>) => {
    const r = await call(name, args)
    assert.ok(!r.isError && r.structuredContent, JSON.stringify(r.content))
    return r.structuredContent as {
      media: Media
      tiles: { number: number; media: Media }[]
      width: number
      height: number
      base64: string
      bytes: number
      layers: number
    }
  }
  const read = (media: Media) => sharp(core.read('a', media.id).data).ensureAlpha().raw().toBuffer()
  const count = () => db.prepare('SELECT COUNT(*) n FROM media').get()!.n
  return {
    core,
    original,
    foreign,
    projectId,
    otherProject,
    call,
    ok,
    read,
    count,
    revoke: () => {
      valid = false
    },
  }
}

test('image_edit: crop in display space then rotate, flip, tone, key, alpha, resize and encode without replacing source', async (t) => {
  const { original, ok, read } = await fixture(t)
  const edit = (args: Record<string, unknown>) => ok('image_edit', { mediaId: original.id, ...args })
  const crop = { left: 0, top: 0, width: 2, height: 2 }
  const { media } = await edit({ crop, rotate: 90, flipX: true, key: { color: '#ffffff' }, opacity: 50 })
  assert.deepEqual([media.width, media.height, media.mime], [2, 2, 'image/png'])
  const data = await read(media)
  assert.deepEqual([...data.subarray(0, 4)], [255, 0, 0, 128])
  assert.equal(data[7], 0)
  const resized = await edit({
    rotate: 90,
    flipY: true,
    resize: { width: 5, height: 6 },
    tone: { saturation: -100 },
  })
  assert.deepEqual([resized.media.width, resized.media.height], [5, 6])
  const grey = await read(resized.media)
  assert.equal(grey[0], grey[2])
  for (const format of ['jpeg', 'webp']) assert.equal((await edit({ format })).media.mime, 'image/' + format)
  const matte = await edit({ format: 'jpeg', extend: { left: 32 }, opacity: 0 })
  assert.deepEqual([...(await read(matte.media)).subarray(0, 4)], [255, 255, 255, 255])
  for (const fill of ['transparent', 'mirror', 'blur', 'solid']) {
    const image = await edit({ extend: { fill, left: 2, top: 2, right: 1, bottom: 1, color: '#bc1234' } })
    assert.deepEqual([image.media.width, image.media.height], [6, 5])
    const rgba = await read(image.media)
    assert.equal(rgba[3], fill === 'transparent' ? 0 : 255)
    if (fill === 'solid') assert.deepEqual([...rgba.subarray(0, 3)], [188, 18, 52])
  }
  assert.equal((await read(original))[3], 255)
})

test('image_slice: odd sizes, ordered subsets, validation, rollback on interrupted store', async (t) => {
  const { original, ok, call, read, core, count } = await fixture(t)
  const options = { mediaId: original.id, rows: 2, columns: 2 }
  const { tiles } = await ok('image_slice', { ...options, tiles: [4, 1] })
  assert.deepEqual(
    tiles.map((x) => [x.number, x.media.width, x.media.height]),
    [
      [1, 1, 1],
      [4, 2, 1],
    ],
  )
  assert.deepEqual([...(await read(tiles[1].media))], [50, 50, 50, 255, 100, 100, 100, 255])
  for (const extra of [{ tiles: [1, 1] }, { tiles: [5] }, { columns: 16 }, { rows: 3 }])
    assert.ok((await call('image_slice', { ...options, ...extra })).isError)
  const initial = count(),
    store = core.store
  let calls = 0
  core.store = async (...args) => {
    if (++calls === 2) throw Error('internal-diagnostic')
    return store(...args)
  }
  const error = await call('image_slice', options)
  assert.ok(error.isError)
  assert.doesNotMatch(JSON.stringify(error), /internal-diagnostic/)
  assert.equal(count(), initial)
})

test('project_export: image selection, note, visible layers, hidden PSD record and merged dimensions', async (t) => {
  const { projectId, original, ok, read, count } = await fixture(t)
  const { media } = await ok('project_export', { projectId, itemIds: ['img'] })
  assert.deepEqual(await read(media), await read(original))
  const board = await ok('project_export', { projectId, revision: 1 })
  assert.deepEqual([board.media.width, board.media.height, board.layers], [303, 65, 2])
  const initial = count()
  const psd = await ok('project_export', { projectId, format: 'psd', includeHidden: true })
  const bytes = Buffer.from(psd.base64, 'base64')
  assert.equal(bytes.length, psd.bytes)
  assert.equal(bytes.toString('ascii', 0, 4), '8BPS')
  assert.equal(bytes.readInt16BE(42), -3)
  assert.equal(bytes.readUInt32BE(18), 303)
  assert.equal(count(), initial)
})

test('full-account imaging rejects unknown fields, unavailable sources, limits, owner mismatch, stale revision and revoked grant', async (t) => {
  const { projectId, otherProject, original, foreign, call, core, revoke, count } = await fixture(t)
  const initial = count()
  for (const patch of [
    { mediaId: foreign.id },
    { mediaId: 'https://example.invalid/' },
    { url: 'bad' },
    { crop: { left: 1, top: 0, width: 3, height: 1 } },
    { resize: { width: 8192, height: 8192 } },
    { extend: { right: 8192 } },
    { tone: { bogus: 1 } },
    { rotate: 45 },
  ]) {
    assert.ok((await call('image_edit', { mediaId: original.id, ...patch })).isError)
  }
  for (const patch of [
    { projectId: otherProject },
    { itemIds: ['draft'] },
    { itemIds: ['hidden'] },
    { itemIds: ['missing'] },
    { revision: 2 },
    { scale: 100, format: 'psd' },
  ]) {
    assert.ok((await call('project_export', { projectId, ...patch })).isError)
  }
  const store = core.store
  core.store = async (...args) => {
    const m = await store(...args)
    revoke()
    return m
  }
  assert.ok((await call('image_edit', { mediaId: original.id })).isError)
  assert.ok((await call('project_export', { projectId })).isError)
  assert.equal(count(), initial)
})
