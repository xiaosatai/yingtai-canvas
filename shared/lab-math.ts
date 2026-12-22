// Pure geometry and pixel operations for web and offline exports.
// Crop coordinates are integer pixels in the *oriented* image. Mask points always
// stay in the source image's coordinates, independent of crop, zoom and display DPI.
export type Size = { w: number; h: number }
export type Point = { x: number; y: number }
export type Rect = Point & Size
export type Corner = 'nw' | 'ne' | 'sw' | 'se'
export type Frame = {
  bounds: Size
  crop: Rect
  preset: string
  turns: number
  flipX: boolean
  flipY: boolean
}
export type Tone = {
  exposure: number
  contrast: number
  shadows: number
  highlights: number
  saturation: number
  warmth: number
}
export const neutral: Tone = { exposure: 0, contrast: 0, shadows: 0, highlights: 0, saturation: 0, warmth: 0 }
export const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n))

export function originalFrame(bounds: Size): Frame {
  return { bounds, crop: { ...bounds, x: 0, y: 0 }, preset: '自由', turns: 0, flipX: false, flipY: false }
}

function ratio({ preset, bounds }: Frame) {
  if (preset === '自由') return 0
  if (preset === '原图') return bounds.w / bounds.h
  const [w, h] = preset.split(':').map(Number)
  return w / h
}

function fitRatio(w: number, h: number, r: number): Size {
  return { w: Math.max(1, Math.round(Math.min(w, h * r))), h: Math.max(1, Math.round(Math.min(h, w / r))) }
}

export function setPreset(frame: Frame, preset: string): Frame {
  const next = { ...frame, preset }
  const r = ratio(next)
  if (!r) return next
  const { w, h } = frame.bounds
  const size = fitRatio(w, h, r)
  return { ...next, crop: { ...size, x: Math.floor((w - size.w) / 2), y: Math.floor((h - size.h) / 2) } }
}

export function moveCrop(frame: Frame, x: number, y: number): Frame {
  const { crop, bounds } = frame
  return {
    ...frame,
    crop: {
      ...crop,
      x: clamp(Math.round(x), 0, bounds.w - crop.w),
      y: clamp(Math.round(y), 0, bounds.h - crop.h),
    },
  }
}

// For any corner, keep the opposite corner fixed. Numeric width and height edits
// reuse this path (SE handle), so they obey the same bounds and aspect locks.
export function resizeCrop(
  frame: Frame,
  corner: Corner,
  width: number,
  height: number,
  axis?: 'w' | 'h',
): Frame {
  const { crop, bounds } = frame
  const left = corner.endsWith('w'),
    top = corner.startsWith('n')
  const x = left ? crop.x + crop.w : crop.x,
    y = top ? crop.y + crop.h : crop.y
  const maxW = left ? x : bounds.w - x,
    maxH = top ? y : bounds.h - y
  const r = ratio(frame)
  let w = clamp(Math.round(width), 1, maxW),
    h = clamp(Math.round(height), 1, maxH)
  if (r) {
    const byWidth = axis ? axis === 'w' : Math.abs(width - crop.w) >= Math.abs(height - crop.h) * r
    const size = fitRatio(byWidth ? w : maxW, byWidth ? maxH : h, r)
    w = size.w
    h = size.h
  }
  return { ...frame, crop: { w, h, x: left ? x - w : x, y: top ? y - h : y } }
}

export function transformFrame(frame: Frame, action: 'cw' | 'ccw' | 'flipX' | 'flipY'): Frame {
  const { bounds, crop, turns, flipX, flipY, preset } = frame
  const { x, y, w, h } = crop
  if (action === 'flipX') return { ...frame, flipX: !flipX, crop: { ...crop, x: bounds.w - x - w } }
  if (action === 'flipY') return { ...frame, flipY: !flipY, crop: { ...crop, y: bounds.h - y - h } }
  const cw = action === 'cw'
  return {
    bounds: { w: bounds.h, h: bounds.w },
    turns: (turns + (cw ? 1 : 3)) % 4,
    flipX: flipY,
    flipY: flipX,
    preset: preset.split(':').reverse().join(':'),
    crop: { w: h, h: w, x: cw ? bounds.h - y - h : y, y: cw ? x : bounds.w - x - w },
  }
}

// Build the transfer curve once per preview/export. Process scanline batches to
// avoid retaining another full-size bitmap when exporting a high-resolution file.
export function toneFilter(tone: Tone) {
  const gain = 2 ** (tone.exposure / 2.2)
  const contrast = 2 ** (tone.contrast / 80)
  const saturation = tone.saturation / 100 + 1
  const curve = new Float32Array(256)
  for (let i = 0; i < 256; i++) {
    const t = clamp(((i / 255) * gain - 0.5) * contrast + 0.5, 0, 1)
    const shift = ((1 - t) * tone.shadows + t * tone.highlights) / 100
    curve[i] = clamp(t + 1.6 * t * (1 - t) * shift, 0, 1) * 255
  }
  const warm = tone.warmth * 0.32
  return (data: Uint8ClampedArray) => {
    for (let i = 0; i < data.length; i += 4) {
      const r = curve[data[i]] + warm,
        g = curve[data[i + 1]],
        b = curve[data[i + 2]] - warm
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
      data[i] = luma + (r - luma) * saturation
      data[i + 1] = luma + (g - luma) * saturation
      data[i + 2] = luma + (b - luma) * saturation
    }
  }
}

export function binaryMask(data: Uint8ClampedArray) {
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    const selected = data[i + 3] >= 128
    if (selected) count++
    data[i] = data[i + 1] = data[i + 2] = selected ? 255 : 0
    data[i + 3] = 255
  }
  return count
}
