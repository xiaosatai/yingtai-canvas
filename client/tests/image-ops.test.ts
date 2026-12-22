import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  editError,
  expanded,
  grid,
  initialEdits,
  keyPixels,
  origin,
  outputs,
  reflections,
  resizeAxis,
  scaled,
  sizeError,
} from '../src/image-ops.ts'

const source = { w: 1001, h: 667 }
const { resize, slice, extend, key } = initialEdits(source)

test('resize derives both axes from the source ratio, not from previously rounded sizes', () => {
  const small = scaled(source, 0.5)
  assert.deepEqual(small, { w: 501, h: 334 })
  assert.deepEqual(resizeAxis(source, small, 'w', source.w, true), source)
  assert.deepEqual(resizeAxis(source, small, 'h', 1334, true), { w: 2002, h: 1334 })
  assert.deepEqual(resizeAxis(source, small, 'h', 200, false), { w: 501, h: 200 })
  assert.deepEqual(scaled({ w: 1, h: 2 }, 0.25), { w: 1, h: 1 })
  assert.equal(outputs('春天.雨.png', source, { ...resize, format: 'jpeg' })[0].name, '春天.雨-1001x667.jpg')
  assert.match(outputs('照片', source, { ...resize, format: 'webp' })[0].name, /\.webp$/)
})

test('rejects invalid sizes before allocating any export surface, but allows downsizing a large source', () => {
  for (const w of [0, NaN, Infinity, 3.4, -100, 16384]) assert.ok(sizeError({ w, h: 20 }))
  assert.ok(sizeError({ w: 8192, h: 4097 }))
  assert.equal(sizeError({ w: 8192, h: 4096 }), '')
  const large = { w: 8192, h: 8192 }
  assert.throws(() => outputs('8k', large, key))
  assert.equal(outputs('8k', large, { ...resize, size: scaled(large, 0.5) }).length, 1)
  assert.equal(outputs('8k', large, { ...slice, rows: 1, cols: 2 }).length, 2)
})

test('all grids with up to 16 pieces cover each odd-sized input pixel exactly once', () => {
  const s = { w: 37, h: 19 }
  for (let rows = 1; rows <= 16; rows++) {
    for (let cols = 1; cols <= 16; cols++) {
      const tiles = grid(s, rows, cols)
      if (rows * cols === 1 || rows * cols > 16) {
        assert.deepEqual(tiles, [])
        continue
      }
      assert.equal(tiles.length, rows * cols)
      const covered = new Uint8Array(s.w * s.h)
      for (const [i, tile] of tiles.entries()) {
        assert.equal(tile.number, i + 1)
        assert.ok(Math.abs(tile.w - s.w / cols) < 1 && Math.abs(tile.h - s.h / rows) < 1)
        for (let y = tile.y; y < tile.y + tile.h; y++) {
          for (let x = tile.x; x < tile.x + tile.w; x++) covered[y * s.w + x]++
        }
      }
      assert.ok(covered.every((n) => n === 1))
    }
  }
})

test('partial grids follow reading order and keep original tile numbers; invalid or empty grids cannot save', () => {
  const edit = { ...slice, rows: 2, cols: 3, omitted: [6, 2, 3] }
  const items = outputs('照片.jpg', source, edit)
  assert.deepEqual(
    items.map((item) => item.name),
    ['照片-切片-01.png', '照片-切片-04.png', '照片-切片-05.png'],
  )
  assert.deepEqual(items[2].job, { kind: 'slice', tile: { number: 5, x: 333, y: 333, w: 334, h: 334 } })
  assert.throws(() => outputs('照片', source, { ...edit, omitted: [1, 2, 3, 4, 5, 6] }))
  assert.deepEqual(grid({ w: 1, h: 2 }, 1, 2), [])
  for (const rows of [-1, NaN, Infinity, 0, 1.5, 1e8]) assert.deepEqual(grid(source, rows, 2), [])
})

test('aspect expansion contains the whole original and all nine anchors remain pixel aligned', () => {
  for (const [a, b] of [
    [1, 1],
    [3, 4],
    [4, 3],
    [9, 16],
    [16, 9],
  ]) {
    const size = expanded(source, a, b)
    assert.equal(size.w * b, size.h * a)
    assert.ok(size.w >= source.w && size.h >= source.h)
    assert.ok(size.w - a < source.w || size.h - b < source.h)
  }
  const frame = { w: 1200, h: 1000 }
  for (let anchor = 0; anchor < 9; anchor++) {
    assert.deepEqual(origin(source, frame, anchor), {
      x: [0, 99, 199][anchor % 3],
      y: [0, 166, 333][Math.floor(anchor / 3)],
    })
  }
  assert.ok(editError(source, { ...extend, size: source }))
  assert.ok(editError(source, { ...extend, size: { w: source.w - 1, h: source.h + 1 } }))
  assert.equal(editError(source, { ...extend, size: frame }), '')
})

test('mirror spans repeat reversed edges without gaps even for a single source pixel or an off-centre anchor', () => {
  for (const length of [1, 2, 3, 19]) {
    for (const start of [0, 1, 5, 25, 71 - length]) {
      const row = new Array<number>(71).fill(-1)
      for (let i = 0; i < length; i++) row[start + i] = i
      for (const { from, to, count } of reflections(start, length, row.length)) {
        row.splice(to, count, ...row.slice(from, from + count).reverse())
      }
      for (const [i, pixel] of row.entries()) {
        const position = (i - start + 2 * length * 71) % (length * 2)
        assert.equal(pixel, Math.min(position, 2 * length - position - 1))
      }
    }
  }
  assert.ok(reflections(1, 1, 16000).length <= 16)
})

test('keying respects the chosen colour, existing alpha, zero feather and smooth transition', () => {
  const samples = new Uint8ClampedArray([255, 255, 255, 255, 204, 204, 204, 100, 0, 0, 0, 220, 50, 40, 20, 0])
  keyPixels(samples, { ...key, tolerance: 10, feather: 20 })
  assert.deepEqual([...samples], [255, 255, 255, 0, 204, 204, 204, 50, 0, 0, 0, 220, 50, 40, 20, 0])
  const hard = new Uint8ClampedArray([4, 160, 99, 255, 4, 160, 98, 99])
  keyPixels(hard, { ...key, color: '#04a063', tolerance: 0, feather: 0 })
  assert.deepEqual([...hard], [4, 160, 99, 0, 4, 160, 98, 99])
  keyPixels(hard, { ...key, tolerance: 100, feather: 0 })
  assert.equal(hard[7], 0)
  assert.ok(editError(source, { ...key, color: '#FFFFFFF' }))
})
