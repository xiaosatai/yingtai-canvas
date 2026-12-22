// Run from the repo root: node --experimental-test-module-mocks tools/drawing-fixture.mjs
// Local QA only. No real account, model transport, or provider credential.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import * as transport from '../server/src/transport.ts'
import * as objectStore from '../server/src/object-store.ts'
import { sampleVideo } from '../server/tests/fixtures/video.ts'

const host = 'https://api.wukong.support'
const model = 'gemini-nano-banana-3'
const json = (object) => Buffer.from(JSON.stringify(object))
const data = await sharp({ create: { width: 960, height: 640, channels: 3, background: '#386661' } })
  .composite([
    {
      input: Buffer.from(
        '<svg width="960" height="640"><circle cx="480" cy="310" r="146" fill="#f4c270"/><path d="M0 540L320 336 620 510 790 390 960 470V640H0Z" fill="#183435"/></svg>',
      ),
    },
  ])
  .jpeg()
  .toBuffer()
let seq = 0
const exchangeModelCatalog = async (url, signal, headers) => {
  assert.equal(url, host + '/v1/models')
  assert.ok(headers.authorization?.startsWith('Bearer '))
  signal.throwIfAborted()
  return json({
    data: [
      { id: 'gpt-image-2' },
      { id: model },
      { id: 'fixture-vision' },
      { id: 'happywan' },
      { id: 'seedance-2.0-mini' },
    ],
  })
}
const inline = (data, mimeType = 'image/png') => ({ inlineData: { mimeType, data: data.toString('base64') } })
const nativeResult = (...parts) => json({ candidates: [{ content: { parts }, finishReason: 'STOP' }] })
const videos = new Map()
// No real object service or external HTTPS request, even if a different origin is entered.
const blobs = new Map()
const relayHost = 'relay.openai.com'
const bucketHost = 'synthetic.s3.us-east-1.amazonaws.com'
const offlineStorage = async ({ url, method, headers, data }) => {
  if (url.hostname === relayHost) {
    assert.equal(method, 'GET')
    assert.match(url.pathname, /^\/api\/video-reference\/[a-f0-9]{64}\.jpg$/)
    assert.equal(url.search, '')
    const read = await fetch('http://127.0.0.1:17427' + url.pathname, { redirect: 'error' })
    return { status: read.status, data: Buffer.from(await read.arrayBuffer()) }
  }
  const answer = (status, data = Buffer.alloc(0)) => ({ status, data })
  if (url.hostname !== bucketHost) return answer(404)
  const key = url.pathname
  if (!headers.authorization && !url.searchParams.has('X-Amz-Signature')) return answer(403)
  if (method === 'PUT') {
    blobs.set(key, data)
    return answer(200)
  }
  if (method === 'DELETE') {
    blobs.delete(key)
    return answer(204)
  }
  return blobs.has(key) ? answer(200, blobs.get(key)) : answer(404)
}
const exchange = async (url, signal, upload, video) => {
  if (url === host + '/v1/videos') {
    assert.ok(upload.headers.authorization?.startsWith('Bearer '))
    const body = JSON.parse(upload.body.toString())
    const id = randomUUID()
    assert.match(upload.headers['idempotency-key'], /^[0-9a-f-]{36}$/)
    assert.equal(body.resolution, '720p')
    assert.equal(body.images, undefined)
    assert.equal(body.media, undefined)
    assert.equal(body.seconds, undefined)
    assert.doesNotMatch(upload.body.toString(), /base64|sample-sun|sample-hills/)
    if (body.model === 'happywan') {
      assert.equal(body.duration, 6)
      assert.equal(body.aspect_ratio, '16:9')
      assert.equal(body.first_frame, 'https://cdn.openai.com/first.jpg')
      assert.equal(body.last_frame, 'https://cdn.openai.com/last.jpg')
      assert.equal(body.reference_images, undefined)
      assert.equal(body.prompt, '薄雾掠过山脊，晨光渐暖。\n镜头缓慢向前推进。')
    } else {
      assert.equal(body.model, 'seedance-2.0-mini')
      assert.equal(body.aspect_ratio, '1:1')
      assert.equal(body.duration, 5)
      assert.equal(body.first_frame, undefined)
      assert.equal(body.last_frame, undefined)
      if (body.prompt === '山间的云缓缓飘过。') {
        assert.equal(body.reference_images.length, 1)
        const url = new URL(body.reference_images[0])
        assert.ok([relayHost, bucketHost].includes(url.hostname))
        if (url.hostname === bucketHost) assert.equal(url.searchParams.get('X-Amz-Expires'), '900')
        const result = await offlineStorage({ url, method: 'GET', headers: { host: url.host } })
        assert.equal(result.status, 200)
        const info = await sharp(result.data).metadata()
        assert.equal(info.format, 'jpeg')
        assert.ok(info.width > 16)
      } else {
        assert.deepEqual(body.reference_images, [
          'https://cdn.openai.com/first.jpg',
          'https://cdn.openai.com/last.jpg',
        ])
      }
    }
    videos.set(id, 0)
    return json({ id })
  }
  if (video?.kind === 'video-query') {
    assert.ok(video.authorization?.startsWith('Bearer '))
    const id = url.split('/').at(-1)
    assert.equal(url, host + '/v1/videos/' + id)
    assert.ok(videos.has(id))
    const count = videos.get(id) + 1
    videos.set(id, count)
    if (count < 3) return json({ id, status: 'in_progress', progress: count * 32 + '%' })
    return json({ data: { task_id: id, status: 'completed', url: 'https://cdn.openai.com/fixture.mp4' } })
  }
  if (video?.kind === 'video-media') {
    assert.equal(upload, undefined)
    assert.equal(video.authorization, undefined)
    assert.equal(url, 'https://cdn.openai.com/fixture.mp4')
    return sampleVideo(true)
  }
  if (url === host + '/v1/images/edits') {
    const form = await new Response(upload.body, {
      headers: { 'content-type': upload.headers['content-type'] },
    }).formData()
    assert.equal(form.get('model'), 'gpt-image-2')
    const [width, height] = form.get('size').split('x').map(Number)
    const source = Buffer.from(await form.get('image').arrayBuffer())
    const isPaint = form.has('mask')
    assert.ok(form.get('prompt').startsWith(isPaint ? 'Outpaint' : 'Upscale'))
    await delay(450, undefined, { signal })
    const png = await sharp(isPaint ? data : source)
      .resize(width, height, { fit: 'fill' })
      .png()
      .toBuffer()
    return json({ data: [{ b64_json: png.toString('base64') }] })
  }
  const body = JSON.parse(upload.body.toString())
  if (url === host + '/v1/chat/completions') {
    assert.equal(body.model, 'fixture-vision')
    assert.equal(body.messages[0].content[1].type, 'image_url')
    return json({
      choices: [{ message: { content: '山峰与湖面，柔和的日落光线。' }, finish_reason: 'stop' }],
    })
  }
  const native = url === `${host}/v1beta/models/${model}:generateContent`
  if (native) {
    assert.ok(upload.headers['x-goog-api-key'])
    const { imageConfig, thinkingConfig } = body.generationConfig
    assert.ok(imageConfig)
    const parts = body.contents[0].parts
    if (imageConfig.task === 'UPSCALE' || parts.some((p) => p.imageMetadata?.referenceType === 'MASK')) {
      const src = Buffer.from(parts[0].inlineData.data, 'base64')
      const { width, height } = await sharp(src).metadata()
      await delay(450, undefined, { signal })
      if (imageConfig.task === 'UPSCALE') {
        assert.equal(parts.length, 1)
        assert.equal(imageConfig.aspectRatio, undefined)
        return nativeResult(
          inline(
            await sharp(src)
              .resize(width * 2, height * 2)
              .png()
              .toBuffer(),
          ),
        )
      }
      assert.equal(parts[0].imageMetadata.referenceType, 'BASE_IMAGE')
      assert.ok(parts[2].text.startsWith('Outpaint'))
      return nativeResult(inline(await sharp(data).resize(width, height, { fit: 'fill' }).png().toBuffer()))
    }
    if (
      imageConfig.task === 'SVG_LAYERING' ||
      body.contents[0].parts.some((p) => p.text?.startsWith('Decompose the supplied image'))
    ) {
      assert.equal(imageConfig.imageSize, '2K')
      const original = Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64')
      const { width, height } = await sharp(original).metadata()
      const w = width >= height ? 2048 : Math.round((2048 * width) / height),
        h = height >= width ? 2048 : Math.round((2048 * height) / width)
      await delay(1800, undefined, { signal })
      const solid = await sharp({ create: { width: w, height: h, channels: 4, background: '#286457' } })
        .png()
        .toBuffer()
      const scene = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g id="sun"><circle cx="50%" cy="50%" r="18%" fill="#e7be79"/></g></svg>`,
      )
      const overlay = await sharp(scene).png().toBuffer()
      if (imageConfig.task === 'SVG_LAYERING')
        return nativeResult(inline(scene, 'image/svg+xml'), inline(overlay))
      assert.equal(thinkingConfig.thinkingLevel, 'HIGH')
      assert.deepEqual(imageConfig, { imageSize: '2K', background: 'AUTO' })
      return nativeResult(inline(solid), inline(overlay))
    }
  } else {
    assert.equal(url, host + '/v1/images/generations')
    assert.equal(body.model, 'gpt-image-2')
    assert.ok(upload.headers.authorization?.startsWith('Bearer '))
  }
  const n = ++seq
  console.log('Offline request', n, native ? model : body.size)
  await delay(3200, undefined, { signal })
  if (body.prompt === '模拟失败') throw transport.providerFailure(n % 2 ? 401 : 429)
  const b64 = data.toString('base64')
  return json(
    native
      ? { candidates: [{ content: { parts: [{ inlineData: { data: b64, mimeType: 'image/jpeg' } }] } }] }
      : { data: [{ b64_json: b64 }] },
  )
}
mock.module('../server/src/transport.ts', { exports: { ...transport, exchange, exchangeModelCatalog } })
mock.module('../server/src/object-store.ts', {
  exports: { ...objectStore, httpsObjectTransport: offlineStorage },
})
assert.equal((await import('../server/src/object-store.ts')).httpsObjectTransport, offlineStorage)
const replaced = await import('../server/src/transport.ts')
assert.equal(replaced.exchange, exchange)
assert.equal(replaced.exchangeModelCatalog, exchangeModelCatalog)
process.env.STUDIO_ADMIN_NAME = 'DrawFixtureQA'
delete process.env.STUDIO_VIDEO_PUBLIC_ORIGIN
process.env.STUDIO_ADMIN_PASSWORD = randomUUID()
const { createApp } = await import('../server/src/app.ts')
mkdirSync('output/playwright', { recursive: true })
const { app, close } = createApp(`output/draw-qa-${randomUUID()}`)
const server = app.listen(17427, '127.0.0.1', () => console.log('Drawing fixture API on 17427'))
// The test-only login is accessible only from the isolated Vite origin.
const web = await import('vite')
process.env.STUDIO_API = 'http://127.0.0.1:17427'
process.env.STUDIO_WEB_PORT = '17426'
const vite = await web.createServer({
  root: 'client',
  plugins: [
    {
      name: 'fixture-login',
      configureServer(instance) {
        instance.middlewares.use('/__drawing_login', async (req, res) => {
          if (
            req.method !== 'POST' ||
            req.headers.origin !== 'http://127.0.0.1:17426' ||
            req.headers['x-studio'] !== '1'
          ) {
            res.writeHead(403)
            res.end()
            return
          }
          const login = await fetch('http://127.0.0.1:17427/api/login', {
            method: 'POST',
            headers: { 'x-studio': '1', 'content-type': 'application/json' },
            body: JSON.stringify({
              name: process.env.STUDIO_ADMIN_NAME,
              password: process.env.STUDIO_ADMIN_PASSWORD,
            }),
          })
          res.writeHead(login.status, { 'set-cookie': login.headers.getSetCookie() })
          res.end()
        })
      },
    },
  ],
})
await vite.listen()
console.log('Drawing fixture web on 17426')
process.once('SIGINT', async () => {
  await vite.close()
  server.close(close)
})
