import type { Size } from '../../shared/image-ops.ts'

// Pixel-centred Lanczos3, extended at the image boundary. A small boost of
// the difference from linear interpolation adds local contrast on enlargement.
const taps = 6
function axis(input: number, output: number) {
  const indices = new Uint16Array(output * taps)
  const weights = new Float32Array(output * taps)
  const boost = 0.12 * Math.min(1, output / input - 1)
  for (let p = 0; p < output; p++) {
    const position = ((p + 0.5) * input) / output - 0.5
    const left = Math.floor(position)
    const start = p * taps
    let sum = 0
    for (let k = 0; k < taps; k++) {
      const sample = left + k - 2
      indices[start + k] = Math.min(input - 1, Math.max(0, sample))
      const x = Math.PI * (position - sample)
      const weight = x === 0 ? 1 : (3 * Math.sin(x) * Math.sin(x / 3)) / (x * x)
      weights[start + k] = weight
      sum += weight
    }
    for (let k = 0; k < taps; k++) weights[start + k] *= (1 + boost) / sum
    weights[start + 2] -= boost * (1 - (position - left))
    weights[start + 3] -= boost * (position - left)
  }
  return { indices, weights }
}

function limit(value: number, a: number, b: number) {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), value))
}

type Pixels = Uint8ClampedArray | Float32Array

// Convolve premultiplied colours but limit overshoot in straight RGBA. A
// transparent neighbour's (arbitrary) RGB must never tint the visible edge.
function pixel(
  source: Pixels,
  offsets: Uint16Array,
  step: number,
  base: number,
  weights: Float32Array,
  start: number,
  target: Pixels,
  dest: number,
  white: boolean,
) {
  let r = 0,
    g = 0,
    b = 0,
    a = 0
  for (let k = start; k < start + taps; k++) {
    const i = base + offsets[k] * step
    const weight = weights[k] * source[i + 3]
    r += weight * source[i]
    g += weight * source[i + 1]
    b += weight * source[i + 2]
    a += weight
  }
  let left = base + offsets[start + 2] * step
  let right = base + offsets[start + 3] * step
  const alpha = limit(a, source[left + 3], source[right + 3])
  // Keep sub-byte coverage between passes; only the final surface is 8-bit.
  if (alpha <= 0 || (target.BYTES_PER_ELEMENT === 1 && alpha < 0.5)) {
    target[dest] = target[dest + 1] = target[dest + 2] = target[dest + 3] = white ? 255 : 0
    return
  }
  if (!source[left + 3]) left = right
  if (!source[right + 3]) right = left
  const scale = white ? alpha / 255 : 1
  const background = white ? 255 - alpha : 0
  // Negative lobes can push a very small alpha below zero; never divide by it.
  target[dest] = background + scale * limit(a > 0 ? r / a : source[left], source[left], source[right])
  target[dest + 1] =
    background + scale * limit(a > 0 ? g / a : source[left + 1], source[left + 1], source[right + 1])
  target[dest + 2] =
    background + scale * limit(a > 0 ? b / a : source[left + 2], source[left + 2], source[right + 2])
  target[dest + 3] = white ? 255 : alpha
}

// Keep the intermediate to six float rows, not a second full image. Each
// callback consumes a contiguous strip immediately, before its buffer is reused.
export const stripRows = ({ w, h }: Size) => Math.min(h, Math.floor(65536 / w))

export async function enlarge(
  source: Size,
  target: Size,
  read: (y: number, height: number) => Uint8ClampedArray,
  write: (y: number, rgba: Uint8ClampedArray<ArrayBuffer>) => void,
  white: boolean,
) {
  const { w, h } = target
  const xAxis = axis(source.w, w)
  const yAxis = axis(source.h, h)
  const stride = w * 4
  const rows = new Float32Array(stride * taps)
  const inputHeight = stripRows(source),
    outputHeight = stripRows(target)
  const output = new Uint8ClampedArray(outputHeight * stride)
  let input = read(0, inputHeight),
    first = 0,
    next = 0
  let resume = performance.now()
  for (let y = 0; y < h; y++) {
    const start = y * taps
    for (let k = start; k < start + taps; k++) {
      const row = yAxis.indices[k]
      const slot = row % taps
      yAxis.indices[k] = slot
      if (row < next) continue
      if (row >= first + inputHeight) {
        first = row
        input = read(first, Math.min(inputHeight, source.h - first))
      }
      const offset = (row - first) * source.w * 4
      for (let x = 0; x < w; x++) {
        pixel(input, xAxis.indices, 4, offset, xAxis.weights, x * taps, rows, slot * stride + x * 4, false)
      }
      next = row + 1
    }
    const dest = (y % outputHeight) * stride
    for (let i = 0; i < stride; i += 4) {
      pixel(rows, yAxis.indices, stride, i, yAxis.weights, start, output, dest + i, white)
    }
    if (dest + stride === output.length || y + 1 === h) {
      write(y - (y % outputHeight), output.subarray(0, dest + stride))
    }
    if (performance.now() - resume >= 8 && y + 1 < h) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      resume = performance.now()
    }
  }
}
