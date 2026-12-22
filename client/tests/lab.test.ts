import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  binaryMask,
  moveCrop,
  neutral,
  originalFrame,
  resizeCrop,
  setPreset,
  toneFilter,
  transformFrame,
} from '../src/lab-math.ts'

const base = originalFrame({ w: 1200, h: 800 })

test('aspect presets center the largest crop, with exact integer bounds for odd and tiny photos', () => {
  const portrait = setPreset(base, '4:5')
  assert.deepEqual(portrait.crop, { x: 280, y: 0, w: 640, h: 800 })
  assert.deepEqual(moveCrop(portrait, 998, -120).crop, { x: 560, y: 0, w: 640, h: 800 })
  assert.deepEqual(setPreset(portrait, '自由').crop, portrait.crop)
  assert.deepEqual(setPreset(portrait, '原图').crop, base.crop)
  const tiny = originalFrame({ w: 1, h: 1 })
  assert.deepEqual(setPreset(tiny, '9:16').crop, tiny.crop)
  assert.deepEqual(setPreset(originalFrame({ w: 601, h: 300 }), '1:1').crop, { x: 150, y: 0, w: 300, h: 300 })
})

test('resize respects the opposite corner, axis edits, free aspect, and bounds', () => {
  const portrait = setPreset(base, '4:5')
  assert.deepEqual(resizeCrop(portrait, 'nw', 200, 800).crop, { x: 720, y: 550, w: 200, h: 250 })
  assert.deepEqual(resizeCrop(portrait, 'se', 640, 200, 'h').crop, { x: 280, y: 0, w: 160, h: 200 })
  assert.deepEqual(resizeCrop(portrait, 'se', 4000, 800, 'w').crop, portrait.crop)
  assert.deepEqual(resizeCrop(base, 'sw', -2, 215.6).crop, { x: 1199, y: 0, w: 1, h: 216 })
})

test('quarter turns and flips retain the same source region and are reversible', () => {
  const frame = moveCrop(resizeCrop(setPreset(base, '4:5'), 'se', 320, 400), 25, 155)
  const turned = transformFrame(frame, 'cw')
  assert.deepEqual(turned.bounds, { w: 800, h: 1200 })
  assert.deepEqual(turned.crop, { x: 245, y: 25, w: 400, h: 320 })
  assert.equal(turned.preset, '5:4')
  assert.deepEqual(transformFrame(turned, 'ccw'), frame)
  assert.deepEqual(transformFrame(transformFrame(frame, 'flipX'), 'cw'), transformFrame(turned, 'flipY'))
  assert.deepEqual(transformFrame(transformFrame(frame, 'flipY'), 'flipY'), frame)
})

test('tone transfer is identity when neutral, changes actual RGB samples and preserves alpha', () => {
  const original = new Uint8ClampedArray([200, 115, 54, 91, 28, 36, 8, 255])
  const samples = original.slice()
  toneFilter(neutral)(samples)
  assert.deepEqual(samples, original)
  toneFilter({ ...neutral, exposure: 1 })(samples)
  assert.ok(samples[1] > original[1])
  toneFilter({ ...neutral, saturation: -100 })(samples)
  assert.equal(samples[0], samples[1])
  assert.equal(samples[1], samples[2])
  assert.equal(samples[3], 91)
  assert.equal(samples[7], 255)
})

test('mask threshold removes antialiasing and transparent pixels, emitting opaque binary RGBA', () => {
  const pixels = new Uint8ClampedArray([255, 1, 3, 0, 255, 0, 5, 127, 0, 9, 9, 128, 1, 1, 1, 255])
  assert.equal(binaryMask(pixels), 2)
  assert.deepEqual([...pixels], [0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255])
  assert.equal(binaryMask(new Uint8ClampedArray(256)), 0)
})
