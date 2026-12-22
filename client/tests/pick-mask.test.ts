import { test } from 'node:test'
import assert from 'node:assert/strict'
import { binaryMask, neutral, toneFilter } from '../src/lab-math.ts'
import {
  applyMaskedTone,
  pickRegion,
  pointInImage,
  projectPickRegion,
  writePickPixels,
} from '../src/pick-mask.ts'
import type { PickRegion } from '../src/pick-mask.ts'

type Rgba = [number, number, number, number]

function makeSample(width: number, height: number, pixel: (x: number, y: number) => Rgba) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { width, height, data }
}

function has(region: PickRegion, x: number, y: number) {
  const localX = x - region.x,
    localY = y - region.y
  return localX >= 0 && localX < region.w && localY >= 0 && localY < region.h
    ? region.pixels[localY * region.w + localX] === 1
    : false
}

test('selects all pixels inside a color edge, retaining a contrasting hole and excluding matching islands', () => {
  const image = makeSample(10, 7, (x, y) => {
    if (x === 8 && y === 5) return [204, 50, 33, 255]
    if (x >= 1 && x <= 5 && y >= 1 && y <= 5 && !(x === 3 && y === 3)) return [204, 50, 33, 255]
    return [245, 239, 221, 255]
  })
  const mask = pickRegion(image, { x: 2, y: 2 }, 45)!
  assert.deepEqual({ x: mask.x, y: mask.y, w: mask.w, h: mask.h }, { x: 1, y: 1, w: 5, h: 5 })
  assert.equal(mask.pixels.filter(Boolean).length, 24)
  assert.equal(has(mask, 5, 5), true)
  assert.equal(has(mask, 3, 3), false)
  assert.equal(has(mask, 8, 5), false)
})

test('does not wrap between rows or leak diagonally at image boundaries', () => {
  const image = makeSample(4, 4, (x, y) =>
    (x === 3 && y === 0) || (x === 0 && y === 1) || (x === 2 && y === 1)
      ? [230, 30, 55, 255]
      : [12, 170, 203, 255],
  )
  const mask = pickRegion(image, { x: 4, y: 0 }, 100)!
  assert.deepEqual({ x: mask.x, y: mask.y, w: mask.w, h: mask.h }, { x: 3, y: 0, w: 1, h: 1 })
  assert.deepEqual([...mask.pixels], [1])
})

test('seed color limits gradual drift and sensitivity can admit a wider tonal range', () => {
  const image = makeSample(20, 3, (x) => [20 + x * 10, 20 + x * 10, 20 + x * 10, 255])
  const strict = pickRegion(image, { x: 0, y: 1 }, 10)!
  const loose = pickRegion(image, { x: 0, y: 1 }, 70)!
  assert.ok(loose.w > strict.w)
  assert.ok(loose.w < image.width)
  assert.equal(has(strict, 2, 1), true)
  assert.equal(has(loose, 12, 1), true)
  assert.equal(has(loose, 19, 1), false)
})

test('a sharp neighboring contrast blocks expansion even within the clicked color tolerance', () => {
  const image = makeSample(8, 4, (x) => (x < 3 ? [90, 90, 90, 255] : [155, 155, 155, 255]))
  assert.equal(pickRegion(image, { x: 1, y: 1 }, 45)!.w, 3)
})

test('transparent gutters do not join islands; a click on transparent pixels is rejected', () => {
  const image = makeSample(7, 3, (x) => [100, 50, 81, x === 3 ? 0 : 255])
  assert.equal(pickRegion(image, { x: 3, y: 1 }, 100), null)
  assert.equal(pickRegion(image, { x: 1, y: 1 }, 100)!.w, 3)
})

test('maps pointers back to original pixel coordinates after zoom, pan and at clipped edges', () => {
  const source = { w: 1200, h: 800 }
  assert.deepEqual(pointInImage({ x: 150, y: 150 }, { x: 100, y: 100, w: 300, h: 200 }, source), {
    x: 200,
    y: 200,
  })
  assert.deepEqual(pointInImage({ x: 150, y: 150 }, { x: -250, y: -250, w: 2400, h: 1600 }, source), {
    x: 200,
    y: 200,
  })
  assert.deepEqual(pointInImage({ x: -5, y: 1900 }, { x: 100, y: 100, w: 300, h: 200 }, source), {
    x: 0,
    y: 800,
  })
})

test('local tone changes only the pixels included in the exported binary mask threshold', () => {
  const pixels = new Uint8ClampedArray([80, 100, 180, 240, 80, 100, 180, 219, 80, 100, 180, 210])
  const mask = new Uint8ClampedArray([255, 67, 94, 128, 255, 67, 94, 127, 0, 0, 0, 0])
  const untouched = pixels.slice(4)
  assert.equal(applyMaskedTone(pixels, mask, toneFilter({ ...neutral, exposure: 1 })), 1)
  assert.ok(pixels[0] > 80)
  assert.equal(pixels[3], 240)
  assert.deepEqual(pixels.slice(4), untouched)
})

test('projects a downsampled selection into the original canvas and encodes holes as black', () => {
  const image = makeSample(6, 4, (x, y) =>
    x >= 3 && !(x === 4 && y === 2) ? [90, 41, 28, 255] : [225, 238, 220, 255],
  )
  const region = pickRegion(image, { x: 4, y: 0 }, 45)!
  const pixels = new Uint8ClampedArray(region.w * region.h * 4)
  writePickPixels(region, pixels)
  assert.deepEqual(projectPickRegion(region, { w: 1200, h: 1000 }), { x: 600, y: 0, w: 600, h: 1000 })
  assert.equal(binaryMask(pixels), 11)
  assert.deepEqual([...pixels.slice(0, 4)], [255, 255, 255, 255])
  assert.deepEqual([...pixels.slice((2 * 3 + 1) * 4, (2 * 3 + 2) * 4)], [0, 0, 0, 255])
})
