import assert from 'node:assert/strict'
import { test } from 'node:test'
import { enlarge } from '../src/resample.ts'
import { initialEdits, outputs, usesDetail, type Size } from '../src/image-ops.ts'

async function resize(input: Uint8ClampedArray, width: number, size: Size, white = false) {
  const source = { w: width, h: input.length / (4 * width) }
  const result = new Uint8ClampedArray(4 * size.w * size.h)
  let rowsRead = 0,
    rowsWritten = 0
  await enlarge(
    source,
    size,
    (y, h) => {
      assert.equal(y, rowsRead)
      assert.ok(width * h <= 65536)
      rowsRead += h
      return input.subarray(y * width * 4, rowsRead * width * 4)
    },
    (y, pixels) => {
      assert.equal(y, rowsWritten)
      assert.ok(pixels.length <= 4 * 65536)
      result.set(pixels, y * size.w * 4)
      rowsWritten += pixels.length / (size.w * 4)
    },
    white,
  )
  assert.equal(rowsRead, source.h)
  assert.equal(rowsWritten, size.h)
  return result
}

test('detail is enabled for new enlargements only; legacy, nearest, mixed and shrink retain the original path', () => {
  const source = { w: 5, h: 4 }
  const { resize: initial } = initialEdits(source)
  const edit = { ...initial, size: { w: 10, h: 8 } }
  assert.equal(initial.detail, true)
  assert.equal(usesDetail(source, initial), false)
  assert.equal(usesDetail(source, edit), true)
  assert.equal(usesDetail(source, { ...edit, detail: undefined }), false)
  assert.equal(usesDetail(source, { ...edit, detail: false }), false)
  assert.equal(usesDetail(source, { ...edit, smooth: false }), false)
  assert.equal(usesDetail(source, { ...edit, size: { w: 10, h: 4 } }), true)
  assert.equal(usesDetail(source, { ...edit, size: { w: 3, h: 8 } }), false)
  assert.equal(usesDetail(source, { ...edit, size: { w: 2, h: 2 } }), false)
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const [file] = outputs('a.png', source, { ...edit, format })
    assert.equal(file.name, `a-10x8.${format === 'jpeg' ? 'jpg' : format}`)
    assert.equal(file.job.kind, 'resize')
  }
})

test('enlarged edges are sharper than bilinear without dark or bright rings, on either axis', async () => {
  const step = new Uint8ClampedArray([
    30, 30, 30, 255, 30, 30, 30, 255, 230, 230, 230, 255, 230, 230, 230, 255,
  ])
  const row = await resize(step, 4, { w: 16, h: 1 })
  const col = await resize(step, 1, { w: 1, h: 16 })
  assert.deepEqual(row, col)
  const values = [...row.filter((_, i) => i % 4 === 0)]
  assert.deepEqual(values.slice(0, 6), Array(6).fill(30))
  assert.deepEqual(values.slice(-6), Array(6).fill(230))
  // Bilinear at x=6/9: 12.5% and 87.5%. Sharper, but not nearest-neighbour.
  assert.ok(values[6] > 30 && values[6] < 55)
  assert.ok(values[9] < 230 && values[9] > 205)
  assert.deepEqual(
    values,
    values.toSorted((a, b) => a - b),
  )
})

test('transparent pixels never leak hidden colour; JPEG composites onto white after filtering', async () => {
  const input = new Uint8ClampedArray([255, 0, 255, 0, 10, 245, 22, 255])
  const size = { w: 9, h: 3 }
  const rgba = await resize(input, 2, size)
  const jpeg = await resize(input, 2, size, true)
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 0])
  assert.deepEqual([...jpeg.slice(0, 4)], [255, 255, 255, 255])
  assert.ok(Math.abs(rgba[19] - 127.5) <= 0.5)
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = rgba[i + 3]
    if (alpha) assert.deepEqual([...rgba.slice(i, i + 3)], [10, 245, 22])
    assert.equal(jpeg[i + 3], 255)
    for (let c = 0; c < 3; c++)
      assert.ok(Math.abs(jpeg[i + c] - (255 - alpha + (rgba[i + c] * alpha) / 255)) <= 1)
  }
})

test('constant translucent colours and odd-factor original pixel centres are preserved', async () => {
  const flat = new Uint8ClampedArray([14, 55, 91, 37])
  const enlarged = await resize(flat, 1, { w: 19, h: 23 })
  assert.ok(enlarged.every((channel, i) => channel === flat[i % 4]))
  const source = new Uint8ClampedArray(7 * 9 * 4).map((_, i) => 1 + ((i * 97) % 255))
  const result = await resize(source, 7, { w: 21, h: 27 })
  for (let y = 0; y < 9; y++)
    for (let x = 0; x < 7; x++) {
      const src = 4 * (7 * y + x),
        dst = 4 * ((3 * y + 1) * 21 + 3 * x + 1)
      assert.deepEqual(result.subarray(dst, dst + 4), source.subarray(src, src + 4))
    }
})

test('stripe and ring-buffer boundaries match uninterrupted vertical filtering at fractional scales', async () => {
  const w = 353,
    h = 193
  const column = new Uint8ClampedArray(h * 4).map((_, i) => 1 + ((i * 43) % 255))
  const source = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) source.set(column.subarray(y * 4, y * 4 + 4), (y * w + x) * 4)
  const reference = await resize(column, 1, { w: 1, h: 501 })
  const result = await resize(source, w, { w: 439, h: 501 })
  assert.ok(result.every((channel, i) => channel === reference[Math.floor(i / (4 * 439)) * 4 + (i % 4)]))
})
