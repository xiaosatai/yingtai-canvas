import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import type { JobInput, VideoOptions } from '../../shared/types.ts'
import { videoMultipart } from '../src/video-multipart.ts'

const model = 'provider-video-alias'
const signal = new AbortController().signal

function input(ratio = '16:9', seconds = 8, resolution: VideoOptions['resolution'] = '720p'): JobInput {
  return {
    key: 'internal-job-key',
    project: 'internal-project',
    channel: 'internal-channel',
    sources: ['internal-source'],
    refs: ['internal-reference'],
    prompt: '让相机缓慢拉远',
    ratio,
    action: 'video',
    count: 1,
    tier: '1K',
    format: 'png',
    video: { seconds, resolution, mode: 'frames' },
  }
}

function jpeg(background: string) {
  return sharp({ create: { width: 48, height: 48, channels: 3, background } })
    .jpeg()
    .toBuffer()
}

async function decode({ body, contentType }: Awaited<ReturnType<typeof videoMultipart>>) {
  assert.ok(Buffer.isBuffer(body))
  assert.match(contentType, /^multipart\/form-data; boundary=\S+$/)
  return new Response(Uint8Array.from(body), { headers: { 'content-type': contentType } }).formData()
}

async function reference(entry: FormDataEntryValue) {
  assert.ok(entry instanceof File)
  assert.equal(entry.name, 'reference.jpg')
  assert.equal(entry.type, 'image/jpeg')
  return Buffer.from(await entry.arrayBuffer())
}

test('Veo keeps the actual alias and orders repeated input_reference parts without seconds', async () => {
  const images = await Promise.all(['red', 'green', 'blue'].map(jpeg))
  for (const [profile, count] of [
    ['veo3.1', 2],
    ['veo3.1-pro', 2],
    ['veo3.1-pro-4k', 2],
    ['veo3.1-components', 3],
  ] as const) {
    const job = input('9:16')
    const form = await decode(await videoMultipart(model, profile, job, images.slice(0, count), signal))
    assert.deepEqual([...form.keys()], ['model', 'prompt', 'size', ...Array(count).fill('input_reference')])
    assert.equal(form.get('model'), model)
    assert.equal(form.get('prompt'), job.prompt)
    assert.equal(form.get('size'), '9x16')
    assert.deepEqual(await Promise.all(form.getAll('input_reference').map(reference)), images.slice(0, count))
  }
})

test('text-only profiles never send a reference placeholder', async () => {
  for (const profile of ['veo3.1', 'veo3.1-pro', 'veo3.1-pro-4k', 'sora-2', 'sora-2-pro']) {
    const form = await decode(await videoMultipart(model, profile, input(), [], signal))
    assert.equal(form.has('input_reference'), false)
    assert.equal(form.get('size'), profile.startsWith('sora') ? '1280x720' : '16x9')
  }
})

test('Sora sends selected seconds and fits JPEG to canvas without cropping or stretching', async () => {
  const image = await jpeg('red')
  for (const [profile, ratio, resolution, seconds, width, height] of [
    ['sora-2', '16:9', '720p', 4, 1280, 720],
    ['sora-2', '9:16', '720p', 8, 720, 1280],
    ['sora-2-pro', '16:9', '720p', 12, 1280, 720],
    ['sora-2-pro', '16:9', '1024p', 8, 1792, 1024],
    ['sora-2-pro', '9:16', '1024p', 12, 1024, 1792],
    ['sora-2-pro', '9:16', '720p', 25, 720, 1280],
  ] as const) {
    const form = await decode(
      await videoMultipart(model, profile, input(ratio, seconds, resolution), [image], signal),
    )
    assert.deepEqual([...form.keys()], ['model', 'prompt', 'seconds', 'size', 'input_reference'])
    assert.equal(form.get('model'), model)
    assert.equal(form.get('seconds'), String(seconds))
    assert.equal(form.get('size'), `${width}x${height}`)
    const encoded = await reference(form.getAll('input_reference')[0])
    const { data, info } = await sharp(encoded).raw().toBuffer({ resolveWithObject: true })
    assert.equal(info.width, width)
    assert.equal(info.height, height)
    const pixel = (x: number, y: number) => {
      const offset = (y * width + x) * info.channels
      return [...data.subarray(offset, offset + 3)]
    }
    assert.ok(pixel(0, 0).every((v) => v > 245))
    assert.ok(pixel(width - 1, height - 1).every((v) => v > 245))
    const [r, g, b] = pixel(Math.floor(width / 2), Math.floor(height / 2))
    assert.ok(r > 245 && g < 10 && b < 10)
  }
})

test('rejects unsupported profiles and unsafe reference counts', async () => {
  const image = await jpeg('red')
  for (const profile of ['happywan', '__proto__']) {
    await assert.rejects(videoMultipart(model, profile, input(), [], signal), /不支持此视频上传规格/)
  }
  for (const [profile, count] of [
    ['veo3.1', 3],
    ['veo3.1-pro-4k', 3],
    ['veo3.1-components', 0],
    ['veo3.1-components', 4],
    ['sora-2', 2],
  ] as const) {
    await assert.rejects(
      videoMultipart(model, profile, input(), Array(count).fill(image), signal),
      /不支持此参考图数量/,
    )
  }
})

test('honors cancellation before and during multipart preparation', async () => {
  const reason = new Error('fixture cancelled')
  await assert.rejects(videoMultipart(model, 'veo3.1', input(), [], AbortSignal.abort(reason)), reason)
  const controller = new AbortController()
  const image = await jpeg('red')
  const pending = videoMultipart(model, 'sora-2', input(), [image], controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, reason)
})
