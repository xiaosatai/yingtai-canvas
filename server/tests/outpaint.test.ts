import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { prepareOutpaint } from '../src/outpaint.ts'
import { RenderError } from '../src/transport.ts'

const { signal } = new AbortController()
const size = (width: number, height: number) => ({ width, height })
const fill = (width: number, height: number, background = '#1770e8') =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer()

async function fixture(width: number, height: number, orientation = 1) {
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = i + 10
    rgba[i + 1] = 140 - i
    rgba[i + 2] = i * 13
    rgba[i + 3] = [0, 1, 131, 255][(i / 4) % 4]
  }
  const data = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .withMetadata({ orientation })
    .png()
    .toBuffer()
  const { autoOrient } = await sharp(data).metadata()
  const meta = { ...autoOrient, id: 'input', mime: 'image/png', name: 'portrait.png', created: 0 }
  return { data, meta }
}

const decode = (data: Buffer) => sharp(data).autoOrient().toColourspace('srgb').ensureAlpha().raw().toBuffer()
async function verify(
  data: Buffer,
  source: Awaited<ReturnType<typeof fixture>>,
  width: number,
  height: number,
  left: number,
  top: number,
  border: Buffer,
) {
  const meta = await sharp(data).metadata()
  assert.deepEqual(
    [meta.width, meta.height, meta.format, meta.orientation],
    [width, height, 'png', undefined],
  )
  const pixels = await decode(data)
  const original = await decode(source.data)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const inside = x >= left && x < left + source.meta.width && y >= top && y < top + source.meta.height
      const p = ((y - top) * source.meta.width + x - left) * 4
      assert.deepEqual(pixels.subarray(i, i + 4), inside ? original.subarray(p, p + 4) : border, `${x},${y}`)
    }
}

test('九宫格按最终尺寸向下取整；透明底图、白选黑保和单字节选区完全对齐', async () => {
  const source = await fixture(5, 3)
  const original = Buffer.from(source.data)
  const work = size(12, 8)
  const answer = await fill(12, 8)
  for (let anchor = 0; anchor < 9; anchor++) {
    const left = [0, 3, 7][anchor % 3],
      top = [0, 2, 5][Math.floor(anchor / 3)]
    const { base, mask, selection, finish } = await prepareOutpaint(source, { ...work, anchor }, work, signal)
    await verify(base.data, source, 12, 8, left, top, Buffer.alloc(4))
    const m = await decode(mask.data)
    assert.equal(selection.length, 96)
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 12; x++) {
        const v = x >= left && x < left + 5 && y >= top && y < top + 3 ? 0 : 255
        const p = y * 12 + x
        assert.equal(selection[p], v)
        assert.deepEqual([...m.subarray(p * 4, p * 4 + 4)], [v, v, v, 255])
      }
    await verify(await finish(answer), source, 12, 8, left, top, Buffer.from([23, 112, 232, 255]))
  }
  assert.deepEqual(source.data, original)
})

test('工作图缩小或放大、模型图仅同幅不同分辨率时，校正原图和返回的 EXIF，逐字节还原 RGBA', async () => {
  const source = await fixture(8, 12, 6)
  const target = { width: 24, height: 16, anchor: 4 }
  const answer = await sharp(await fill(24, 36))
    .withMetadata({ orientation: 8 })
    .jpeg()
    .toBuffer()
  const color = (await decode(answer)).subarray(0, 4)
  for (const factor of [0.5, 2]) {
    const work = size(24 * factor, 16 * factor)
    const { base, mask, selection, finish } = await prepareOutpaint(source, target, work, signal)
    for (const { data, meta } of [base, mask]) {
      assert.deepEqual([meta.width, meta.height, meta.mime], [work.width, work.height, 'image/png'])
      assert.deepEqual((await sharp(data).metadata()).autoOrient, work)
    }
    const pixels = await decode(base.data)
    for (let i = 0; i < selection.length; i++) {
      const x = i % work.width,
        y = Math.floor(i / work.width)
      const selected = x < 6 * factor || x >= 18 * factor || y < 4 * factor || y >= 12 * factor
      assert.equal(selection[i], selected ? 255 : 0)
      if (selected) assert.equal(pixels[i * 4 + 3], 0)
    }
    await verify(await finish(answer), source, 24, 16, 6, 4, color)
  }
})

test('仅一侧增加 1 像素时，工作图缩小仍有选区，最后仅替换新的一列', async () => {
  const source = await fixture(31, 16)
  const { selection, finish } = await prepareOutpaint(
    source,
    { width: 32, height: 16, anchor: 4 },
    size(8, 4),
    signal,
  )
  assert.deepEqual([...selection], Array(4).fill([0, 0, 0, 0, 0, 0, 0, 255]).flat())
  await verify(await finish(await fill(8, 4)), source, 32, 16, 0, 0, Buffer.from([23, 112, 232, 255]))
})

test('拒绝模型原样回显透明底图、白底副本、黑白选区、无效文件及不匹配比例；不误拒纯白背景', async () => {
  const source = await fixture(5, 6)
  const work = size(100, 80)
  const { base, mask, finish } = await prepareOutpaint(source, { ...work, anchor: 0 }, work, signal)
  const white = await sharp(base.data).flatten({ background: '#fff' }).png().toBuffer()
  for (const bad of [
    base.data,
    mask.data,
    await sharp(base.data)
      .composite([{ input: await fill(100, 20), left: 0, top: 20 }])
      .png()
      .toBuffer(),
    white,
    await fill(80, 100),
    await fill(103, 80),
    Buffer.from('<svg/>'),
    Buffer.from([255, 216, 255]),
  ])
    await assert.rejects(finish(bad), RenderError)
  await finish(await fill(102, 80))
  await finish(await fill(100, 80, '#ffffff'))
})

test('同宽高比的原图回显不能当扩图，旋转 JPEG 的保护区完整保留，接受 WebP 回包', async () => {
  const data = await sharp((await fixture(14, 20)).data)
    .flatten()
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer()
  const source = {
    data,
    meta: { id: 'jpg', name: '横图.jpg', width: 20, height: 14, mime: 'image/jpeg', created: 0 },
  }
  const { finish } = await prepareOutpaint(source, { width: 60, height: 42, anchor: 8 }, size(40, 28), signal)
  await assert.rejects(finish(data), /原样返回/)
  const answer = await sharp(await fill(40, 28))
    .webp({ lossless: true })
    .toBuffer()
  await verify(await finish(answer), source, 60, 42, 40, 28, Buffer.from([23, 112, 232, 255]))
})

test('不合法的画布、锚点、尺寸记录和超预算工作图在分配前拦截；准备和合成均可取消', async () => {
  const source = await fixture(10, 8)
  const target = { width: 20, height: 16, anchor: 0 }
  for (const invalid of [
    size(9, 10),
    size(10, 8),
    size(16384, 10),
    size(8192, 4097),
    size(15.5, 10),
    { anchor: 9 },
    { anchor: -1 },
    { anchor: 2.5 },
  ])
    await assert.rejects(prepareOutpaint(source, { ...target, ...invalid }, target, signal), RenderError)
  for (const work of [size(0, 123), size(3840, 2161), size(1, 1)])
    await assert.rejects(prepareOutpaint(source, target, work, signal), RenderError)
  const bad = { ...source, meta: { ...source.meta, width: 9 } }
  await assert.rejects(prepareOutpaint(bad, target, target, signal), RenderError)
  const controller = new AbortController()
  const { finish } = await prepareOutpaint(source, target, target, controller.signal)
  controller.abort()
  await assert.rejects(prepareOutpaint(source, target, target, controller.signal), { name: 'AbortError' })
  await assert.rejects(finish(Buffer.alloc(0)), { name: 'AbortError' })
})
