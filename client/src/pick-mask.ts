import { clamp } from './lab-math.ts'
import type { Point, Rect, Size } from './lab-math.ts'

export type PickMode = 'replace' | 'add' | 'exclude'
export type PickRegion = Rect & { source: Size; pixels: Uint8Array }
type Sample = { width: number; height: number; data: Uint8ClampedArray }

export function pointInImage(pointer: Point, displayed: Rect, source: Size): Point {
  return {
    x: clamp(((pointer.x - displayed.x) / displayed.w) * source.w, 0, source.w),
    y: clamp(((pointer.y - displayed.y) / displayed.h) * source.h, 0, source.h),
  }
}

export function projectPickRegion({ x, y, w, h, source }: PickRegion, target: Size): Rect {
  const sx = target.w / source.w,
    sy = target.h / source.h
  return { x: x * sx, y: y * sy, w: w * sx, h: h * sy }
}

export function writePickPixels(region: PickRegion, rgba: Uint8ClampedArray) {
  for (let i = 0; i < region.pixels.length; i++) {
    if (!region.pixels[i]) continue
    const offset = 4 * i
    rgba[offset] = 255
    rgba[offset + 1] = 67
    rgba[offset + 2] = 94
    rgba[offset + 3] = 255
  }
}

function distance(rgba: Uint8ClampedArray, i: number, j: number) {
  const r = rgba[i] - rgba[j],
    g = rgba[i + 1] - rgba[j + 1],
    b = rgba[i + 2] - rgba[j + 2]
  return (
    0.6 * Math.abs(0.213 * r + 0.715 * g + 0.072 * b) +
    0.43 * Math.abs(r - b) +
    0.39 * Math.abs(g - (r + b) / 2)
  )
}

// Grow only from the clicked pixel. The seed threshold limits drift down gradual
// ramps; the neighbor threshold stops a jump at a contrasting contour, even if
// both sides fall within the seed tolerance. No diagonal corner jumping.
export function pickRegion(sample: Sample, seed: Point, sensitivity: number): PickRegion | null {
  const { data, width: w, height: h } = sample
  if (!w || !h || !Number.isFinite(seed.x) || !Number.isFinite(seed.y)) return null
  const x = clamp(Math.floor(seed.x), 0, w - 1),
    y = clamp(Math.floor(seed.y), 0, h - 1),
    start = y * w + x,
    startPixel = start * 4
  const minimumAlpha = 24
  if (data[startPixel + 3] < minimumAlpha) return null
  const t = clamp(sensitivity, 0, 100) / 100,
    seedLimit = 12 + t * 87,
    edgeLimit = 6 + t * 39

  // 0 = unknown, 1 = queued, 2 = rejected independent of arrival direction.
  const visited = new Uint8Array(w * h)
  const queue = new Int32Array(w * h)
  let tail = 1,
    left = x,
    top = y,
    right = x,
    bottom = y
  visited[start] = 1
  queue[0] = start
  function visit(next: number, from: number) {
    if (visited[next]) return
    const i = next * 4,
      j = from * 4
    if (data[i + 3] < minimumAlpha || distance(data, i, startPixel) > seedLimit) {
      visited[next] = 2
      return
    }
    // An edge rejection is directional, so another traversable route may reach it.
    if (Math.abs(data[i + 3] - data[j + 3]) > 88 || distance(data, i, j) > edgeLimit) return
    visited[next] = 1
    queue[tail++] = next
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head],
      col = i % w,
      row = Math.floor(i / w)
    if (col < left) left = col
    if (col > right) right = col
    if (row < top) top = row
    if (row > bottom) bottom = row
    if (col > 0) visit(i - 1, i)
    if (col + 1 < w) visit(i + 1, i)
    if (row > 0) visit(i - w, i)
    if (row + 1 < h) visit(i + w, i)
  }

  // Store just the bounding rectangle for history, not one full image per click.
  const width = right - left + 1,
    height = bottom - top + 1,
    pixels = new Uint8Array(width * height)
  for (let i = 0; i < tail; i++) {
    const index = queue[i]
    pixels[(Math.floor(index / w) - top) * width + (index % w) - left] = 1
  }
  return { x: left, y: top, w: width, h: height, source: { w, h }, pixels }
}

export function applyMaskedTone(
  data: Uint8ClampedArray,
  mask: Uint8ClampedArray,
  apply: (pixels: Uint8ClampedArray) => void,
) {
  const adjusted = data.slice()
  apply(adjusted)
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (mask[i + 3] < 128) continue
    data[i] = adjusted[i]
    data[i + 1] = adjusted[i + 1]
    data[i + 2] = adjusted[i + 2]
    count++
  }
  return count
}
