import { grid, keyPixels, type Key, type Size, type Tile } from '../../shared/image-ops.ts'
import { enlarge, stripRows } from './resample.ts'
export { grid, keyPixels, type Key, type Size, type Tile }
export type Resize = {
  kind: 'resize'
  size: Size
  locked: boolean
  smooth: boolean
  detail?: boolean
  format: 'png' | 'jpeg' | 'webp'
  quality: number
}
export type Slice = { kind: 'slice'; rows: number; cols: number; omitted: number[] }
export type Extend = {
  kind: 'extend'
  size: Size
  anchor: number
  fill: 'transparent' | 'solid' | 'mirror' | 'blur'
  color: string
}
export type Edit = Resize | Slice | Extend | Key

// The browser retains the decoded source during export. Bound the output canvas
// separately, even for sources that are too large to save without resizing.
export const maxSide = 16383
const maxPixels = 32 * 1024 * 1024
const MiB = 1024 * 1024
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
export const dimensions = ({ w, h }: Size) => `${w} × ${h} px`
export const sourceSize = (image: HTMLImageElement) => ({ w: image.naturalWidth, h: image.naturalHeight })

export function scaled({ w, h }: Size, factor: number): Size {
  return { w: Math.max(1, Math.round(w * factor)), h: Math.max(1, Math.round(h * factor)) }
}

export function resizeAxis(source: Size, size: Size, axis: keyof Size, value: number, locked: boolean) {
  return locked && positive(value) ? scaled(source, value / source[axis]) : { ...size, [axis]: value }
}

export function expanded(source: Size, a: number, b: number): Size {
  const unit = Math.ceil(Math.max(source.w / a, source.h / b))
  return { w: unit * a, h: unit * b }
}

export function origin(source: Size, frame: Size, anchor: number) {
  return {
    x: Math.floor(((frame.w - source.w) * (anchor % 3)) / 2),
    y: Math.floor(((frame.h - source.h) * Math.floor(anchor / 3)) / 2),
  }
}

export function sizeError({ w, h }: Size) {
  if (!positive(w) || !positive(h)) return '宽度和高度都需要填写正整数。'
  if (w > maxSide || h > maxSide || w * h > maxPixels) {
    return '请减小尺寸或分成更多切片。单张最长边为 16383 px，最多 33,554,432 个像素。'
  }
  return ''
}

export function editError(source: Size, edit: Edit) {
  if (edit.kind === 'slice') {
    const tiles = grid(source, edit.rows, edit.cols)
    if (!tiles.length) return '请填写整数行列，切成 2 至 16 张，每张至少 1 × 1 px。'
    const selected = tiles.filter((t) => !edit.omitted.includes(t.number))
    if (!selected.length) return '请至少选择一张切片。'
    return selected.map(sizeError).find(Boolean) || ''
  }
  const size = edit.kind === 'key' ? source : edit.size
  const error = sizeError(size)
  if (error) return error
  if (edit.kind === 'extend') {
    if (size.w < source.w || size.h < source.h) return '画布尺寸不能小于原图。'
    if (size.w === source.w && size.h === source.h) return '请增大画布宽度或高度。'
  }
  if (
    (edit.kind === 'key' || (edit.kind === 'extend' && edit.fill === 'solid')) &&
    !/^#[\da-f]{6}$/i.test(edit.color)
  ) {
    return '请填写六位十六进制色值，例如 #FFFFFF。'
  }
  return ''
}

export function initialEdits(source: Size): { resize: Resize; slice: Slice; extend: Extend; key: Key } {
  const larger = { w: Math.ceil(source.w * 1.2), h: Math.ceil(source.h * 1.2) }
  return {
    resize: {
      kind: 'resize',
      size: source,
      locked: true,
      smooth: true,
      detail: true,
      format: 'png',
      quality: 90,
    },
    slice: { kind: 'slice', rows: Math.min(3, source.h), cols: Math.min(3, source.w), omitted: [] },
    extend: {
      kind: 'extend',
      size: sizeError(larger) ? source : larger,
      anchor: 4,
      fill: 'transparent',
      color: '#ffffff',
    },
    key: { kind: 'key', color: '#ffffff', tolerance: 5, feather: 10 },
  }
}

// Mirror already-written spans, doubling on each pass. Even a 1 px source can
// cover a large frame without creating a second full canvas or thousands of tiles.
export function reflections(start: number, length: number, total: number) {
  const spans: { from: number; to: number; count: number }[] = []
  if (!positive(length)) return spans
  for (let n = length; start + length > n; n *= 2) {
    const from = start + length - n,
      count = Math.min(from, n)
    spans.push({ from, to: from - count, count })
  }
  for (let n = length; start + n < total; n *= 2) {
    const to = start + n,
      count = Math.min(total - to, n)
    spans.push({ from: to - count, to, count })
  }
  return spans
}

function mirror(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  const canvas = ctx.canvas
  ctx.imageSmoothingEnabled = false
  for (const { from, to, count } of reflections(x, w, canvas.width)) {
    ctx.setTransform(-1, 0, 0, 1, from + to + count, 0)
    ctx.drawImage(canvas, from, y, count, h, from, y, count, h)
  }
  for (const { from, to, count } of reflections(y, h, canvas.height)) {
    ctx.setTransform(1, 0, 0, -1, 0, from + to + count)
    ctx.drawImage(canvas, 0, from, canvas.width, count, 0, from, canvas.width, count)
  }
  ctx.resetTransform()
}

function context(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('浏览器无法创建画布，请减小尺寸后重试。')
  return ctx
}

function backdrop(ctx: CanvasRenderingContext2D, image: HTMLImageElement) {
  const { width, height } = ctx.canvas
  const layer = document.createElement('canvas')
  const back = context(layer)
  try {
    // Blur a small overscanned cover crop: transparent filter edges stay outside the frame.
    const scale = ('filter' in back ? 512 : 32) / Math.max(width, height)
    const w = (layer.width = Math.max(1, Math.round(width * scale)))
    const h = (layer.height = Math.max(1, Math.round(height * scale)))
    const pad = 'filter' in back ? 36 : 0
    const { w: sw, h: sh } = sourceSize(image)
    const k = Math.min(sw / (w + pad * 2), sh / (h + pad * 2))
    const cw = (w + pad * 2) * k,
      ch = (h + pad * 2) * k
    if (pad) back.filter = 'blur(12px)'
    back.drawImage(image, (sw - cw) / 2, (sh - ch) / 2, cw, ch, -pad, -pad, w + pad * 2, h + pad * 2)
    ctx.drawImage(layer, 0, 0, width, height)
  } finally {
    layer.width = layer.height = 0
  }
}

function extend(ctx: CanvasRenderingContext2D, image: HTMLImageElement, edit: Extend) {
  const { width, height } = ctx.canvas
  const source = sourceSize(image)
  const point = origin(source, edit.size, edit.anchor)
  const x = Math.min(width - 1, Math.round((point.x * width) / edit.size.w))
  const y = Math.min(height - 1, Math.round((point.y * height) / edit.size.h))
  const w = Math.max(1, Math.round(((point.x + source.w) * width) / edit.size.w) - x)
  const h = Math.max(1, Math.round(((point.y + source.h) * height) / edit.size.h) - y)
  if (edit.fill === 'solid') {
    ctx.fillStyle = edit.color
    ctx.fillRect(0, 0, width, height)
  } else if (edit.fill === 'blur') backdrop(ctx, image)
  ctx.drawImage(image, x, y, w, h)
  if (edit.fill === 'mirror') mirror(ctx, x, y, w, h)
}

export function sample(image: HTMLImageElement, x: number, y: number) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = context(canvas)
  ctx.drawImage(image, x, y, 1, 1, 0, 0, 1, 1)
  const [r, g, b, alpha] = ctx.getImageData(0, 0, 1, 1).data
  if (!alpha) throw new Error('这里已经透明，请在原图有颜色的位置取色。')
  return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')
}

type Render = Resize | Extend | Key | { kind: 'slice'; tile: Tile }

export function usesDetail(source: Size, edit: Resize) {
  const { w, h } = edit.size
  return edit.smooth && !!edit.detail && w >= source.w && h >= source.h && (w > source.w || h > source.h)
}

async function renderDetail(canvas: HTMLCanvasElement, image: HTMLImageElement, edit: Resize) {
  const source = sourceSize(image)
  canvas.width = edit.size.w
  canvas.height = edit.size.h
  const output = context(canvas)
  const strip = document.createElement('canvas')
  strip.width = source.w
  strip.height = stripRows(source)
  try {
    const input = context(strip)
    input.globalCompositeOperation = 'copy'
    await enlarge(
      source,
      edit.size,
      (y, height) => {
        input.drawImage(image, 0, y, source.w, height, 0, 0, source.w, height)
        return input.getImageData(0, 0, source.w, height).data
      },
      (y, rgba) => output.putImageData(new ImageData(rgba, edit.size.w), 0, y),
      edit.format === 'jpeg',
    )
  } finally {
    strip.width = strip.height = 0
  }
}

// Previews stay responsive while dragging: full-detail filtering is export-only.
function render(canvas: HTMLCanvasElement, image: HTMLImageElement, edit: Render | null, preview: boolean) {
  const size = edit?.kind === 'slice' ? edit.tile : edit && 'size' in edit ? edit.size : sourceSize(image)
  const { w, h } = preview ? scaled(size, Math.min(1, 1280 / Math.max(size.w, size.h))) : size
  canvas.width = w
  canvas.height = h
  const ctx = context(canvas)
  ctx.imageSmoothingQuality = 'high'
  if (edit?.kind === 'slice') {
    const t = edit.tile
    ctx.drawImage(image, t.x, t.y, t.w, t.h, 0, 0, w, h)
  } else if (edit?.kind === 'extend') {
    extend(ctx, image, edit)
  } else {
    if (edit?.kind === 'resize') {
      ctx.imageSmoothingEnabled = edit.smooth
      if (edit.format === 'jpeg') {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, w, h)
      }
    }
    ctx.drawImage(image, 0, 0, w, h)
    if (edit?.kind === 'key') {
      for (let y = 0; y < h; y += 128) {
        const strip = ctx.getImageData(0, y, w, Math.min(128, h - y))
        keyPixels(strip.data, edit)
        ctx.putImageData(strip, 0, y)
      }
    }
  }
}

function exportBlob(canvas: HTMLCanvasElement, edit: Edit) {
  const mime = edit.kind === 'resize' ? `image/${edit.format}` : 'image/png'
  const quality = edit.kind === 'resize' ? edit.quality / 100 : undefined
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (file) => {
        if (!file) reject(new Error('导出失败，请减小尺寸或选择其他格式后重试。'))
        else if (file.type !== mime) reject(new Error('浏览器不支持此格式，请改用 PNG。'))
        else resolve(file)
      },
      mime,
      quality,
    )
  })
}

export async function preview(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  edit: Edit | null,
  signal: AbortSignal,
) {
  render(canvas, image, edit?.kind === 'slice' ? null : edit, true)
  // Apply the chosen lossy codec to the small preview only. A later slider
  // movement or a switch back to the original supersedes any pending decode.
  if (edit?.kind !== 'resize' || edit.format === 'png') return
  await new Promise<void>((resolve) => setTimeout(resolve, 120))
  if (signal.aborted) return
  const blob = await exportBlob(canvas, edit)
  if (signal.aborted) return
  const bitmap = await createImageBitmap(blob)
  try {
    if (signal.aborted) return
    const ctx = context(canvas)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0)
  } finally {
    bitmap.close()
  }
}

export function outputs(name: string, source: Size, edit: Edit) {
  const error = editError(source, edit)
  if (error) throw new Error(error)
  const stem =
    Array.from(name.replace(/\.[^.]+$/, '').trim())
      .slice(0, 78)
      .join('') || '图片'
  if (edit.kind === 'slice') {
    return grid(source, edit.rows, edit.cols)
      .filter((tile) => !edit.omitted.includes(tile.number))
      .map((tile) => ({
        name: `${stem}-切片-${String(tile.number).padStart(2, '0')}.png`,
        job: { kind: 'slice' as const, tile },
      }))
  }
  const suffix =
    edit.kind === 'resize' ? `${edit.size.w}x${edit.size.h}` : edit.kind === 'key' ? '抠图' : '扩边'
  const format = edit.kind === 'resize' ? edit.format : 'png'
  return [{ name: `${stem}-${suffix}.${format === 'jpeg' ? 'jpg' : format}`, job: edit }]
}

export async function encode(image: HTMLImageElement, name: string, edit: Edit) {
  const jobs = outputs(name, sourceSize(image), edit)
  const canvas = document.createElement('canvas')
  const images: { file: Blob; name: string }[] = []
  let bytes = 0
  try {
    for (const output of jobs) {
      const { job } = output
      if (job.kind === 'resize' && usesDetail(sourceSize(image), job)) await renderDetail(canvas, image, job)
      else render(canvas, image, job, false)
      const file = await exportBlob(canvas, edit)
      if (file.size > 32 * MiB) throw new Error('单张图片超过 32 MiB，请缩小尺寸或改用压缩格式。')
      bytes += file.size
      if (bytes > 96 * MiB) throw new Error('切片总计超过 96 MiB，请减少勾选数量，分批保存。')
      images.push({ file, name: output.name })
    }
    return images
  } finally {
    canvas.width = canvas.height = 0
  }
}
