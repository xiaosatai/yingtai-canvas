import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'
import type { Drawing, Media, Project, User } from '../../shared/types.ts'
import { createApp } from '../src/app.ts'
import { testServer } from './local-http.ts'

const preferences = '/account/preferences'
const account = { name: 'SyncOwner', password: 'test-only-owner-123' }
const drawing: Drawing = {
  channel: 'preview',
  model: 'preview',
  kind: 'preview',
  count: 2,
  ratio: '3:2',
  tier: '1K',
  format: 'png',
}
const credentials = (id: string) => ({ 'X-Studio-Account': id })

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-account-sync-'))
  let stop: (() => Promise<void>) | undefined
  t.after(async () => {
    await stop?.()
    rmSync(dir, { recursive: true, force: true })
  })

  async function start() {
    await stop?.()
    stop = undefined
    const saved = process.env
    let runtime: ReturnType<typeof createApp>
    process.env = { ...saved, STUDIO_ADMIN_NAME: '', STUDIO_ADMIN_PASSWORD: '', STUDIO_ORIGIN: '' }
    try {
      runtime = createApp(dir)
    } finally {
      process.env = saved
    }
    stop = async () => runtime.close()
    const server = await testServer(runtime.app)
    stop = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      runtime.close()
    }
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const root = `http://127.0.0.1:${address.port}/api`
    return function browser() {
      let cookie = ''
      async function request(
        path: string,
        method = 'GET',
        body?: unknown,
        headers: Record<string, string> = {},
      ) {
        const buffer = Buffer.isBuffer(body)
        const res = await fetch(root + path, {
          method,
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            ...(body !== undefined && !buffer ? { 'Content-Type': 'application/json' } : {}),
            'X-Studio': '1',
            ...headers,
          },
          body: buffer ? new Uint8Array(body) : JSON.stringify(body),
        })
        const setCookie = res.headers.get('set-cookie')
        if (setCookie) cookie = setCookie.split(';')[0]
        return res
      }
      async function json<T>(...args: Parameters<typeof request>): Promise<T> {
        const res = await request(...args)
        const result = await res.json()
        assert.ok(res.ok, `${res.status} ${JSON.stringify(result)}`)
        return result as T
      }
      return { request, json }
    }
  }
  return start
}

test('account data, canvas and image survive a server restart and fresh session; other accounts cannot read them', async (t) => {
  const start = fixture(t)
  const first = (await start())()
  assert.equal((await first.request(preferences)).status, 401)
  const guest = await first.json<User>('/me')
  assert.equal((await first.request(preferences, 'GET', undefined, credentials(guest.id))).status, 403)
  assert.equal(
    (await first.request(preferences, 'PATCH', { theme: 'blue' }, credentials(guest.id))).status,
    403,
  )
  const owner = await first.json<User>('/register', 'POST', account)
  const expected = credentials(owner.id)
  assert.deepEqual(await first.json(preferences, 'GET', undefined, expected), {})

  const pixels = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#5841db' } })
    .png()
    .toBuffer()
  const asset = await first.json<Media>('/media', 'POST', pixels, {
    'Content-Type': 'image/png',
    'X-Name': 'sync-fixture.png',
  })
  const canvas = await first.json<Project>('/projects', 'POST', {
    title: '跨设备素材画板',
    scene: { items: [{ id: 'asset', name: '照片', x: 3, y: 7, w: 64, h: 64, media: asset.id }] },
  })
  const newer = await first.json<Project>('/projects', 'POST', { title: '最近修改', scene: { items: [] } })
  const saved = { lastProject: canvas.id, theme: 'midnight', drawing }
  // Independent patches preserve the fields written by other windows.
  await Promise.all([
    first.json(preferences, 'PATCH', { lastProject: canvas.id }, expected),
    first.json(preferences, 'PATCH', { theme: saved.theme }, expected),
    first.json(preferences, 'PATCH', { drawing }, expected),
  ])
  for (const invalid of [
    {},
    { theme: 'unknown' },
    { owner: owner.id },
    { drawing: { ...drawing, apiKey: 'fixture' } },
  ]) {
    assert.equal((await first.request(preferences, 'PATCH', invalid, expected)).status, 400)
  }
  assert.equal(
    (
      await first.request(
        preferences,
        'PATCH',
        { theme: 'blue' },
        { ...expected, Origin: 'https://invalid.example' },
      )
    ).status,
    403,
  )
  assert.deepEqual(await first.json(preferences, 'GET', undefined, expected), saved)

  const browser = await start()
  const second = browser()
  const otherGuest = await second.json<User>('/me')
  assert.notEqual(otherGuest.id, owner.id)
  assert.deepEqual(await second.json('/projects'), [])
  assert.equal((await second.request(`/media/${asset.id}`)).status, 404)
  assert.deepEqual(await second.json('/login', 'POST', account), owner)
  const response = await second.request(preferences, 'GET', undefined, expected)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control')!, /no-store/)
  assert.deepEqual(await response.json(), saved)
  assert.deepEqual(
    (await second.json<Project[]>('/projects')).map(({ id }) => id),
    [newer.id, canvas.id],
  )
  assert.deepEqual(await second.json(`/projects/${canvas.id}`), canvas)
  assert.deepEqual(Buffer.from(await (await second.request(`/media/${asset.id}`)).arrayBuffer()), pixels)

  const stranger = browser()
  await stranger.json('/me')
  const other = await stranger.json<User>('/register', 'POST', { ...account, name: 'SyncOther' })
  assert.equal((await stranger.request(preferences, 'PATCH', { theme: 'pine' }, expected)).status, 409)
  assert.deepEqual(await stranger.json(preferences, 'GET', undefined, credentials(other.id)), {})
  assert.equal(
    (await stranger.request(preferences, 'PATCH', { lastProject: canvas.id }, credentials(other.id))).status,
    404,
  )
  assert.equal((await stranger.request(`/projects/${canvas.id}`)).status, 404)
  assert.equal((await stranger.request(`/media/${asset.id}`)).status, 404)
  assert.equal((await second.request(`/projects/${canvas.id}`, 'DELETE')).status, 204)
  assert.deepEqual(await second.json(preferences, 'GET', undefined, expected), {
    theme: saved.theme,
    drawing,
  })
  assert.deepEqual(await second.json(preferences, 'PATCH', { drawing: null }, expected), {
    theme: saved.theme,
  })
})

test('note mentions store UTF-16 spans, including dangling refs, and reject malformed ranges', async (t) => {
  const browser = (await fixture(t)())()
  await browser.json('/me')
  const text = '🌊@图2 与 @图1'
  const mentions = [
    { start: 2, end: 5, itemId: 'disconnected' },
    { start: 8, end: 11, itemId: 'removed' },
  ]
  const note = { id: 'text', name: '参照', x: 3, y: 7, w: 160, h: 80, text, mentions }
  const project = await browser.json<Project>('/projects', 'POST', {
    title: '图片提及',
    scene: { items: [note] },
  })
  const path = '/projects/' + project.id
  assert.deepEqual((await browser.json<Project>(path)).scene.items, [note])

  const bad = [
    { ...note, mentions: [...mentions].reverse() },
    { ...note, mentions: [mentions[0], mentions[0]] },
    { ...note, mentions: [{ ...mentions[0], start: 1 }] },
    { ...note, mentions: [{ ...mentions[0], end: 4 }] },
    { ...note, mentions: [{ ...mentions[0], end: 4001 }] },
    { ...note, media: 'sample-sun' },
    { ...note, text: undefined, draft: true },
    {
      ...note,
      text: '@图1'.repeat(129),
      mentions: Array.from({ length: 129 }, (_, i) => ({ start: i * 3, end: i * 3 + 3, itemId: 'image' })),
    },
  ]
  for (const item of bad) {
    const response = await browser.request(path, 'PUT', { ...project, scene: { items: [item] } })
    assert.equal(response.status, 400, JSON.stringify(item.mentions?.slice(0, 2)))
  }
  assert.deepEqual(await browser.json(path), project)
})
