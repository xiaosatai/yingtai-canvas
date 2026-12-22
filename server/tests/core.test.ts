import assert from 'node:assert/strict'
import { testServer } from './local-http.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'
import type { JobInput, Media, Project, User } from '../../shared/types.ts'
import { createApp } from '../src/app.ts'

const account = { name: '山海_Studio', password: 'temporary-1234' }
const admin = { name: 'TestAdmin', password: 'local-admin-test' }
const empty = { title: '画板', scene: { items: [] } }

function client(url: string, cookie = '') {
  async function call(path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) {
    const headers = new Headers(extra)
    if (cookie) headers.set('Cookie', cookie)
    if (method !== 'GET' && !headers.has('X-Studio')) headers.set('X-Studio', '1')
    if (body !== undefined && !Buffer.isBuffer(body)) headers.set('Content-Type', 'application/json')
    const response = await fetch(url + path, {
      method,
      headers,
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
    })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    return response
  }
  async function json<T>(...args: Parameters<typeof call>): Promise<T> {
    const response = await call(...args)
    const data = await response.json()
    assert.ok(response.ok, `${response.status} ${JSON.stringify(data)}`)
    return data as T
  }
  return { call, json, token: () => cookie }
}

async function failure(request: Promise<Response>, status: number) {
  const response = await request
  assert.equal(response.status, status)
  const data = (await response.json()) as { error: string }
  assert.deepEqual(Object.keys(data), ['error'])
  assert.ok(data.error)
}

/** Real HTTP and SQLite; no upstream or persistent developer data. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-web-core-'))
  let stop: (() => Promise<void>) | undefined
  t.after(async () => {
    await stop?.()
    rmSync(dir, { recursive: true, force: true })
  })

  return async function start(bootstrap?: typeof admin) {
    await stop?.()
    stop = undefined
    const saved = process.env
    process.env = {
      ...saved,
      STUDIO_ADMIN_NAME: bootstrap?.name ?? '',
      STUDIO_ADMIN_PASSWORD: bootstrap?.password ?? '',
      STUDIO_ORIGIN: '',
      STUDIO_COOKIE_SECURE: bootstrap ? '1' : '',
    }
    let runtime: ReturnType<typeof createApp>
    try {
      runtime = createApp(dir)
    } finally {
      process.env = saved
    }
    const server = await testServer(runtime.app)
    stop = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      runtime.close()
    }
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const url = `http://127.0.0.1:${address.port}/api`
    return { core: runtime.core, browser: (cookie?: string) => client(url, cookie), url }
  }
}

test('ordered references and note tones survive reload, invalid links are rejected', async (t) => {
  const { browser } = await fixture(t)()
  const c = browser()
  await c.json('/me')
  const pos = { x: 10, y: 20, w: 120, h: 70, name: '来源' }
  const items = [
    { ...pos, id: 'text', text: '1', noteTone: 'yellow' },
    { ...pos, id: 'photo', media: 'sample-sun' },
    { ...pos, id: 'combo', draft: true, inputs: ['photo', 'text'], prompt: '背景参考' },
  ]
  const project = await c.json<Project>('/projects', 'POST', { title: '有序引用', scene: { items } })
  const again = await c.json<Project>('/projects/' + project.id)
  assert.deepEqual(again.scene.items, items)
  for (const inputs of [['text', 'text'], ['unknown'], ['combo']]) {
    await failure(
      c.call('/projects', 'POST', {
        title: '无效引用',
        scene: { items: [...items, { ...pos, id: 'dest', inputs }] },
      }),
      400,
    )
  }
  await failure(
    c.call('/projects', 'POST', {
      title: '循环引用',
      scene: {
        items: [
          { ...items[0], inputs: ['photo'] },
          { ...items[1], inputs: ['text'] },
        ],
      },
    }),
    400,
  )
})

test('guest upgrade retains data, rotates credentials and never trusts a submitted role', async (t) => {
  const { core, browser } = await fixture(t)()
  const a = browser(),
    b = browser()
  await failure(a.call('/projects'), 401)
  const me = await a.call('/me')
  const guest = (await me.json()) as User
  assert.equal(guest.role, 'guest')
  const set = me.headers.get('set-cookie')!
  assert.match(set, /HttpOnly/i)
  assert.match(set, /SameSite=Lax/i)
  assert.match(set, /Path=\/api/i)
  assert.deepEqual(await a.json('/me'), guest)
  assert.notEqual((await b.json<User>('/me')).id, guest.id)
  const oldGuest = browser(a.token())
  const item = await a.json<Project>('/projects', 'POST', empty)
  await failure(a.call('/register', 'POST', { ...account, password: 'short' }), 400)
  const member = await a.json<User>('/register', 'POST', { ...account, role: 'admin' })
  assert.deepEqual(member, { id: guest.id, name: account.name, role: 'member' })
  assert.deepEqual(await a.json(`/projects/${item.id}`), item)
  await failure(a.call('/admin'), 403)
  await failure(oldGuest.call('/projects'), 401)
  await failure(b.call('/register', 'POST', { ...account, name: account.name.toLowerCase() }), 409)
  assert.equal((await b.json<User>('/me')).role, 'guest')
  const password = core.db.prepare('SELECT password FROM users WHERE id=?').get(member.id)!.password
  assert.notEqual(password, account.password)
  const oldLogin = browser(a.token())
  assert.equal((await a.call('/logout', 'POST')).status, 204)
  await failure(oldLogin.call('/projects'), 401)
  await failure(a.call('/login', 'POST', { ...account, password: 'not-the-password' }), 401)
  assert.deepEqual(await a.json('/login', 'POST', account), member)
  assert.deepEqual(await a.json(`/projects/${item.id}`), item)
})

test('projects, prompt library and concurrent edits are isolated by owner and revision', async (t) => {
  const { browser } = await fixture(t)()
  const a = browser(),
    b = browser()
  await Promise.all([a.json('/me'), b.json('/me')])
  const created = await a.json<Project>('/projects', 'POST', empty)
  const path = `/projects/${created.id}`
  const generation: JobInput = {
    channel: 'preview',
    prompt: '海浪',
    count: 1,
    refs: ['sample-sun'],
    ratio: '1:1',
    tier: '1K',
    action: 'create',
    format: 'png',
    project: created.id,
    key: 'r1',
    sources: [],
  }
  const item = { id: 'i', name: '示例', x: 1, y: 2, w: 300, h: 200, media: 'sample-ocean', generation }
  const scene = { items: [item], received: ['job-1'], links: true, view: { x: 10, y: 20, k: 1.25 } }
  const edit = { ...empty, scene, rev: created.rev }
  assert.deepEqual(await b.json('/projects'), [])
  await failure(b.call(path), 404)
  await failure(b.call(path, 'PUT', edit), 404)
  await failure(b.call(path, 'DELETE'), 404)
  await failure(a.call(path, 'PUT', { ...edit, scene: { items: [item, item] } }), 400)
  await failure(
    a.call(path, 'PUT', { ...edit, scene: { items: [{ ...item, media: 'https://invalid.test/x' }] } }),
    400,
  )
  const writes = await Promise.all([a.call(path, 'PUT', edit), a.call(path, 'PUT', edit)])
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409])
  const saved = await a.json<Project>(path)
  assert.equal(saved.rev, created.rev + 1)
  assert.deepEqual(saved.scene, scene)
  const [summary] = await a.json<object[]>('/projects')
  assert.equal('scene' in summary, false)

  const prompt = await a.json<{ id: string }>('/prompts', 'POST', { title: '光影', text: '黄昏，逆光' })
  assert.deepEqual(await a.json('/prompts'), [prompt])
  assert.deepEqual(await b.json('/prompts'), [])
  await failure(b.call(`/prompts/${prompt.id}`, 'DELETE'), 404)
  assert.equal((await a.call(`/prompts/${prompt.id}`, 'DELETE')).status, 204)
  assert.equal((await a.call(path, 'DELETE')).status, 204)
  await failure(a.call(path), 404)
})

test('private media round trips, normalizes names and orientation, and rejects foreign refs', async (t) => {
  const { core, browser } = await fixture(t)()
  const a = browser(),
    b = browser()
  const owner = await a.json<User>('/me'),
    other = await b.json<User>('/me')
  const source = sharp({ create: { width: 800, height: 400, channels: 3, background: '#4488ff' } })
  const jpeg = await source.jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const media = await a.json<Media>('/media', 'POST', jpeg, {
    'Content-Type': 'image/jpeg',
    'X-Name': encodeURIComponent('..\\恶意/小海\r\n.jpg'),
  })
  const path = `/media/${media.id}`
  assert.equal(media.name, '小海.jpg')
  assert.deepEqual([media.width, media.height], [400, 800])
  assert.deepEqual(core.read(owner.id, media.id), { meta: media, data: jpeg })
  assert.throws(() => core.read(other.id, media.id), { status: 404 })
  const download = await a.call(path + '?download=1')
  assert.match(download.headers.get('content-disposition')!, /^attachment;.*filename\*=/i)
  assert.match(download.headers.get('cache-control')!, /no-store/)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), jpeg)
  const thumb = await a.call(path + '?thumb=1')
  assert.equal(thumb.headers.get('content-type'), 'image/webp')
  const info = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()
  assert.deepEqual([info.width, info.height], [256, 512])
  assert.deepEqual(await a.json('/media'), [media])
  for (const query of ['', '?thumb=1', '?download=1']) await failure(b.call(path + query), 404)
  const item = { id: 'x', name: 'x', x: 1, y: 1, w: 10, h: 10, media: media.id }
  await failure(b.call('/projects', 'POST', { title: 'x', scene: { items: [item] } }), 400)
  assert.deepEqual(await b.json('/media'), [])
  for (const id of ['sample-ocean', 'sample-hills', 'sample-sun']) {
    const sample = core.read(other.id, id)
    const actual = await sharp(sample.data).metadata()
    assert.deepEqual([sample.meta.width, sample.meta.height], [actual.width, actual.height])
    for (const suffix of ['', '?thumb=1']) {
      const response = await b.call(`/media/${id}${suffix}`)
      assert.equal(response.headers.get('content-type'), 'image/webp')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), sample.data)
    }
  }
  assert.deepEqual(await b.json('/media'), [])
  await failure(b.call('/media/sample-unknown'), 404)
  await failure(a.call('/media', 'POST', jpeg, { 'Content-Type': 'image/png' }), 415)
  await assert.rejects(core.store(owner.id, Buffer.alloc(32 * 1024 * 1024 + 1), 'big.png'), { status: 413 })
})

test('only internal SVG output may be stored; isolated display with raster thumbnail', async (t) => {
  const { core, browser } = await fixture(t)()
  const a = browser()
  const user = await a.json<User>('/me')
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="20"><rect width="32" height="20"/></svg>',
  )
  for (const mime of ['image/svg+xml', 'image/png']) {
    await failure(a.call('/media', 'POST', svg, { 'Content-Type': mime }), 415)
  }
  const bad = Buffer.from('<svg width="10" height="10"><image href="https://invalid.test/test.png"/></svg>')
  await assert.rejects(core.store(user.id, bad, 'bad.svg'), { status: 400 })
  const media = await core.store(user.id, svg, '输出.svg')
  const original = await a.call(`/media/${media.id}`)
  assert.match(original.headers.get('content-security-policy')!, /sandbox; default-src 'none'/)
  assert.equal(original.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(original.headers.get('content-type'), 'image/svg+xml')
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), svg)
  const thumb = await a.call(`/media/${media.id}?thumb=1`)
  assert.equal(thumb.headers.get('content-type'), 'image/webp')
  const info = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()
  assert.deepEqual([info.format, info.width, info.height], ['webp', 32, 20])
  assert.deepEqual(await a.json('/media'), [media])
})

test('admin bootstrap is explicit, idempotent and cannot elevate existing users; key and data persist', async (t) => {
  const start = fixture(t)
  const first = await start(admin)
  const a = first.browser()
  const login = await a.call('/login', 'POST', admin)
  assert.match(login.headers.get('set-cookie')!, /Secure/i)
  assert.equal(((await login.json()) as User).role, 'admin')
  const project = await a.json<Project>('/projects', 'POST', empty)
  const key = first.core.key
  assert.equal(key.length, 32)
  const second = await start({ ...admin, password: 'changed-but-not-applied' })
  assert.deepEqual(second.core.key, key)
  assert.deepEqual(await second.browser(a.token()).json(`/projects/${project.id}`), project)
  const b = second.browser()
  await b.json('/me')
  await b.json('/register', 'POST', account)
  await assert.rejects(start(account), /普通用户/)
  const third = await start()
  assert.equal((await third.browser().json<User>('/login', 'POST', admin)).role, 'admin')
  assert.equal((await third.browser().json<User>('/login', 'POST', account)).role, 'member')
})

test('write header, same-origin checks, request sizes, guest quotas and session throttling', async (t) => {
  const { browser, url } = await fixture(t)()
  const a = browser()
  await a.json('/me')
  await failure(fetch(url + '/logout', { method: 'POST', headers: { Cookie: a.token() } }), 403)
  await failure(a.call('/projects', 'POST', empty, { Origin: 'https://invalid.test' }), 403)
  await failure(a.call('/projects', 'POST', { ...empty, title: 'x'.repeat(2 * 1024 * 1024) }), 413)
  for (let i = 0; i < 20; i++) await a.json('/projects', 'POST', empty)
  await failure(a.call('/projects', 'POST', empty), 413)
  for (let i = 1; i < 20; i++) await browser().json('/me')
  await failure(browser().call('/me'), 429)
  assert.equal((await a.json<Project[]>('/projects')).length, 20)
})
