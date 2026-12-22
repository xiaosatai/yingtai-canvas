import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import sharp from 'sharp'
import type { JobInput } from '../../shared/types.ts'
import { render, type RenderArgs } from '../src/render.ts'

type Source = RenderArgs['refs'][number]
async function source(id: string, width: number, height: number, rgba: Buffer): Promise<Source> {
  const data = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
  return { data, meta: { id, width, height, name: id + '.png', mime: 'image/png', created: 0 } }
}

// Decode the actual asset. A PNG with a fully opaque alpha channel is not proof
// of transparency, nor are different file lengths proof of different pixels.
async function draw(options: Partial<JobInput>, refs: Source[] = [], mask?: Source) {
  const input: JobInput = {
    project: 'p',
    key: 'k',
    channel: 'preview',
    count: 1,
    action: 'create',
    format: 'png',
    ratio: 'auto',
    tier: '1K',
    prompt: '冬夜月色',
    refs: refs.map((r) => r.meta.id),
    sources: [],
    mask: mask?.meta.id,
    ...options,
  }
  const [asset] = await render({
    channel: { id: 'preview', kind: 'preview', url: '', model: '试绘', name: '试绘', shared: true },
    secret: '',
    index: 0,
    input,
    refs,
    mask,
    signal: new AbortController().signal,
  })
  const image = sharp(asset.data)
  const { format, width, height, hasAlpha } = await image.metadata()
  assert.equal(format, input.format)
  assert.ok(asset.name.endsWith('.' + format))
  const data = await image.ensureAlpha().raw().toBuffer()
  const pixel = (x: number, y: number) => {
    const offset = (y * width + x) * 4
    return [...data.subarray(offset, offset + 4)]
  }
  return { width, height, hasAlpha, data, pixel, hash: createHash('sha256').update(data).digest('hex') }
}

test('非 AI 版画四档采样改变实际像素，自动画幅与相同种子可复现', async () => {
  const hashes = new Set<string>()
  for (const quality of ['low', 'medium', 'high', 'auto'] as const) {
    const result = await draw({ quality })
    assert.deepEqual([result.width, result.height, result.hasAlpha], [1024, 683, false])
    hashes.add(result.hash)
    if (quality === 'auto') assert.equal(result.hash, (await draw({})).hash)
  }
  assert.equal(hashes.size, 4)
})

test('透明版画移除天幕，保留同一月亮、山水、镂空轮廓和半透明像素', async () => {
  const opts = { ratio: '4:5', quality: 'high' } as const
  const paper = await draw(opts)
  const { width, height, data, hasAlpha, pixel } = await draw({ ...opts, transparent: true })
  assert.deepEqual([width, height, hasAlpha], [819, 1024, true])
  assert.deepEqual(pixel(0, 0), [0, 0, 0, 0])
  let transparent = 0,
    partial = 0,
    subject = 0
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) transparent++
    else if (data[i] !== 255) partial++
    else if (i < data.length * 0.38 && data[i - 3] > 210 && data[i - 2] > 210) subject++
  }
  assert.ok(transparent > width * height * 0.15)
  assert.ok(partial > width)
  assert.ok(subject > 1000, '月亮主体仍应可见')
  // Switching off the sky must not randomise the scene, move the shoreline,
  // or modify pixels where the artwork is already completely opaque.
  const bottom = width * (height - 80) * 4
  assert.ok(data.subarray(bottom).equals(paper.data.subarray(bottom)))
})

test('2K 竖向八图拼版：间距透明，保留素材原有的半透明度及顺序', async () => {
  const refs = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      source(
        'ref' + i,
        32,
        32,
        Buffer.alloc(32 * 32 * 4, Buffer.from([25 + i * 25, 68, 101, i === 0 ? 128 : 255])),
      ),
    ),
  )
  const { width, height, pixel, hasAlpha } = await draw(
    { ratio: '9:21', tier: '2K', transparent: true, quality: 'high' },
    refs,
  )
  assert.deepEqual([width, height, hasAlpha], [878, 2048, true])
  assert.equal(pixel(0, 0)[3], 0)
  assert.equal(pixel(width / 2, height / 2)[3], 0)
  for (const [i] of refs.entries()) {
    const [red, , , alpha] = pixel(
      Math.floor((width * ((i % 2) + 0.5)) / 2),
      Math.floor((height * (Math.floor(i / 2) + 0.5)) / 4),
    )
    assert.ok(Math.abs(red - (25 + i * 25)) <= 2)
    assert.equal(alpha, i === 0 ? 128 : 255)
  }
})

test('单边仅一像素的极长素材在横竖拼版均不消失，且八张图互不覆盖', async () => {
  for (const vertical of [true, false]) {
    const [w, h] = vertical ? [1, 24576] : [24576, 1]
    const photo = await source('stripe', w, h, Buffer.alloc(w * h * 4, 255))
    const refs = Array.from({ length: 8 }, (_, i) => ({
      ...photo,
      meta: { ...photo.meta, id: `stripe-${i}` },
    }))
    const { width, height, pixel } = await draw(
      { ratio: vertical ? '9:21' : '21:9', transparent: true },
      refs,
    )
    const line = Array.from({ length: vertical ? width : height }, (_, i) =>
      vertical ? pixel(i, height / 2) : pixel(width / 2, i),
    )
    assert.equal(line.filter((rgba) => rgba[3] === 255).length, 8)
  }
})

test('拼版按画质重采样，JPEG 与 WebP 实际编码及 5:4 画幅生效', async () => {
  const data = Buffer.alloc(701 * 541 * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = (i >> 2) % 256
    data[i + 1] = (i >> 6) % 256
    data[i + 2] = (i >> 3) % 256
    data[i + 3] = 255
  }
  const img = await source('纹理', 701, 541, data)
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const opts = { format, ratio: '5:4' }
    const low = await draw({ ...opts, quality: 'low' }, [img, img])
    const high = await draw({ ...opts, quality: 'high' }, [img, img])
    assert.deepEqual([low.width, low.height, high.width, high.height], [1024, 819, 1024, 819])
    assert.notEqual(low.hash, high.hash)
  }
})

test('单图调色、局部选区和插值放大不会抠掉原背景，JPEG 将透明区域合成到白底', async () => {
  const bytes = Buffer.alloc(64 * 8 * 4, Buffer.from([140, 79, 41, 128]))
  bytes.fill(0, 0, 64 * 4 * 4)
  const img = await source('photo', 64, 8, bytes)
  const mask = await source('mask', 64, 8, Buffer.alloc(64 * 8 * 4, 255))
  const opts = { prompt: '冷色' }
  for (const output of [
    await draw(opts, [img]),
    await draw({ ...opts, format: 'webp' }, [img]),
    await draw({ ...opts, action: 'mask' }, [img], mask),
  ]) {
    assert.deepEqual([output.width, output.height, output.hasAlpha], [64, 8, true])
    assert.equal(output.pixel(0, 0)[3], 0)
    assert.equal(output.pixel(30, 6)[3], 128)
  }
  const big = await draw({ action: 'upscale', tier: '2K' }, [img])
  assert.deepEqual([big.width, big.height, big.hasAlpha], [2048, 256, true])
  assert.equal(big.pixel(0, 0)[3], 0)
  assert.equal(big.pixel(960, 212)[3], 128)
  const jpeg = await draw({ ...opts, format: 'jpeg', quality: 'high' }, [img])
  assert.equal(jpeg.hasAlpha, false)
  assert.ok(
    jpeg
      .pixel(2, 0)
      .slice(0, 3)
      .every((c) => c > 245),
  )
})

test('主动透明仅面向无参考和多图拼版的 PNG，不把单图编辑当作自动抠图', async () => {
  const photo = await source('photo', 2, 2, Buffer.alloc(16, 255))
  await assert.rejects(draw({ transparent: true, format: 'jpeg' }), /PNG/)
  await assert.rejects(draw({ transparent: true, format: 'webp' }, [photo, photo]), /PNG/)
  await assert.rejects(draw({ transparent: true }, [photo]), /透明/)
  await assert.rejects(draw({ transparent: true, action: 'upscale', tier: '2K' }, [photo]), /透明/)
})
