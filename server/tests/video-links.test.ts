import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import express, { type Express, type Request, type RequestHandler, type Response } from 'express'
import sharp from 'sharp'
import { request as httpRequest } from 'undici'
import { RenderError } from '../src/transport.ts'
import { createVideoLinks } from '../src/video-links.ts'

const ROOT = 'https://studio-links.openai.com'
const JPEG = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#1457af' } })
  .jpeg()
  .toBuffer()

async function fixture(t: TestContext, links = createVideoLinks(ROOT)) {
  const app = express()
  links.install(app)
  // Model-side requests do not carry a user session.
  app.use((_req, res) => res.status(401).end())
  const server = createServer(app)
  t.after(() => {
    links.close()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    links,
    // The OS may assign a port on Fetch's browser blocklist. Always dial only this loopback fixture.
    async request(url: string, options?: { method?: 'HEAD' | 'POST'; headers?: Record<string, string> }) {
      const path = url.startsWith('/') ? url : new URL(url).pathname
      const { statusCode, headers, body } = await httpRequest(
        `http://127.0.0.1:${address.port}${path}`,
        options,
      )
      const bytes = await body.arrayBuffer()
      return {
        status: statusCode,
        headers: { get: (key: string) => headers[key] ?? null },
        arrayBuffer: () => bytes,
      }
    },
  }
}

test('video links are disabled by default and accept only a public HTTPS root', async (t) => {
  const disabled = createVideoLinks()
  const { request } = await fixture(t, disabled)
  assert.equal(disabled.enabled, false)
  assert.equal(createVideoLinks('').enabled, false)
  assert.throws(() => disabled.publish([JPEG], new AbortController().signal), RenderError)
  assert.equal((await request(`/api/video-reference/${'a'.repeat(64)}.jpg`)).status, 401)

  for (const origin of [
    'http://studio-links.openai.com',
    'https://127.0.0.1',
    'https://studio.internal',
    `${ROOT}:444`,
    `${ROOT}/path`,
    `${ROOT}/path/..`,
    `${ROOT}/?`,
    `${ROOT}/#`,
    'https://private-token@studio-links.openai.com',
  ]) {
    assert.throws(
      () => createVideoLinks(origin),
      (error: unknown) => {
        return error instanceof RenderError && !error.message.includes(origin)
      },
    )
  }
  assert.equal(createVideoLinks(`${ROOT}:443/`).enabled, true)
})

test('only exact GET and HEAD requests return ordered JPEG copies; release and abort revoke them', async (t) => {
  const { links, request } = await fixture(t)
  const controller = new AbortController()
  const input = Buffer.from(JPEG)
  const second = await sharp(JPEG).flop().resize(3, 2).jpeg().toBuffer()
  const { urls, release } = links.publish([input, second], controller.signal)
  assert.equal(urls.length, 2)
  assert.notEqual(urls[0], urls[1])
  assert(
    urls.every((url) =>
      /^https:\/\/studio-links\.openai\.com\/api\/video-reference\/[a-f0-9]{64}\.jpg$/.test(url),
    ),
  )
  input.fill(0)

  const get = await request(urls[0], {
    headers: { range: 'bytes=0-1', 'if-none-match': '*', authorization: 'Bearer dummy' },
  })
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('content-type'), 'image/jpeg')
  assert.equal(get.headers.get('content-length'), String(JPEG.length))
  assert.equal(get.headers.get('cache-control'), 'private, no-store')
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(get.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(get.headers.get('etag'), null)
  assert.equal(get.headers.get('set-cookie'), null)
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), JPEG)

  const head = await request(urls[1], { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(second.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  assert.deepEqual(Buffer.from(await (await request(urls[1])).arrayBuffer()), second)
  assert.equal((await request(urls[0], { method: 'POST' })).status, 401)
  const path = new URL(urls[0]).pathname
  assert.equal((await request(`${path}?test=1`)).status, 404)
  assert.equal((await request(`${path}/`)).status, 401)
  const unknown = await request(`/api/video-reference/${'0'.repeat(64)}.jpg`)
  assert.equal(unknown.status, 404)
  assert.equal(unknown.headers.get('cache-control'), 'private, no-store')

  const other = links.publish([JPEG], controller.signal)
  release()
  release()
  assert.equal((await request(urls[0])).status, 404)
  assert.equal((await request(urls[1])).status, 404)
  assert.equal((await request(other.urls[0], { method: 'HEAD' })).status, 200)
  controller.abort(new Error('fake private abort detail'))
  assert.equal((await request(other.urls[0])).status, 404)
  assert.throws(
    () => links.publish([JPEG], controller.signal),
    (error: unknown) => {
      return error instanceof RenderError && error.message === '视频任务已停止，无法创建参考图链接'
    },
  )
})

test('video references enforce an absolute 15-minute lease and close revokes active URLs', async (t) => {
  const { links, request } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signal = new AbortController().signal
  const { urls } = links.publish([JPEG], signal)
  t.mock.timers.tick(15 * 60_000 - 1)
  assert.equal((await request(urls[0], { method: 'HEAD' })).status, 200)
  t.mock.timers.tick(1)
  assert.equal((await request(urls[0])).status, 404)

  const active = links.publish([JPEG], signal)
  links.close()
  links.close()
  assert.equal(links.enabled, false)
  assert.equal((await request(active.urls[0])).status, 404)
  assert.throws(() => links.publish([JPEG], signal), RenderError)
})

test('video references enforce per-URL reads and image/byte/count capacity', async (t) => {
  const { links, request } = await fixture(t)
  const signal = new AbortController().signal
  assert.throws(() => links.publish([], signal), RenderError)
  assert.throws(() => links.publish([Buffer.from('not a JPEG')], signal), RenderError)
  assert.throws(() => links.publish(Array(17).fill(JPEG), signal), RenderError)
  assert.throws(() => links.publish([Buffer.alloc(2 * 1024 ** 2 + 1)], signal), RenderError)

  const { urls } = links.publish([JPEG], signal)
  for (let i = 0; i < 32; i++) assert.equal((await request(urls[0], { method: 'HEAD' })).status, 200)
  assert.equal((await request(urls[0])).status, 404)

  const fullImage = Buffer.alloc(2 * 1024 ** 2)
  JPEG.copy(fullImage)
  fullImage.writeUInt16BE(0xffd9, fullImage.length - 2)
  const batch = Array(16).fill(fullImage)
  const first = links.publish(batch, signal)
  const second = links.publish(batch, signal)
  assert.throws(() => links.publish([JPEG], signal), RenderError)
  first.release()
  second.release()
  const leases = Array.from({ length: 16 }, () => links.publish(Array(16).fill(JPEG), signal))
  assert.throws(() => links.publish([JPEG], signal), RenderError)
  leases[0].release()
  assert.equal(links.publish([JPEG], signal).urls.length, 1)
})

test('unfinished downloads are bounded and revoked data stays charged until its write finishes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const links = createVideoLinks(ROOT)
  t.after(() => links.close())
  let serve!: RequestHandler
  const route = {
    head: () => route,
    get: (handler: RequestHandler) => {
      serve = handler
    },
  }
  links.install({ route: () => route } as unknown as Express)
  function request(url: string) {
    const events = new EventEmitter()
    const response = Object.assign(events, {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code
        return this
      },
      set() {
        return this
      },
      end() {},
      destroy() {
        events.emit('close')
      },
    })
    serve({ url: new URL(url).pathname, method: 'GET' } as Request, response as unknown as Response, () => {})
    return response
  }

  const signal = new AbortController().signal
  const fullImage = Buffer.alloc(2 * 1024 ** 2)
  JPEG.copy(fullImage)
  fullImage.writeUInt16BE(0xffd9, fullImage.length - 2)
  const active = links.publish([fullImage], signal)
  const unfinished = request(active.urls[0])
  active.release()
  assert.equal(request(active.urls[0]).statusCode, 404)
  const first = links.publish(Array(16).fill(fullImage), signal)
  const second = links.publish(Array(15).fill(fullImage), signal)
  assert.throws(() => links.publish([JPEG], signal), RenderError)
  unfinished.emit('finish')
  unfinished.emit('close')

  const small = links.publish([JPEG, JPEG, JPEG], signal)
  first.release()
  second.release()
  for (const [index, n] of [31, 31, 2].entries()) {
    for (let i = 0; i < n; i++) assert.equal(request(small.urls[index]).statusCode, 200)
  }
  assert.equal(request(small.urls[2]).statusCode, 503)
  t.mock.timers.tick(30_000)
  const allowed = request(small.urls[2])
  assert.equal(allowed.statusCode, 200)
  allowed.emit('finish')
})
