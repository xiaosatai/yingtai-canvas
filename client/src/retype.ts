import {
  RETYPE_LIMIT,
  RETYPE_SIZE_LIMIT,
  type RetypeBox,
  type RetypeFont,
  type RetypeText,
} from '../../shared/retype.ts'
import { uuid } from './uuid.ts'

type Point = { x: number; y: number }
export type RetypeSize = { w: number; h: number }

export const retypeFonts: Record<RetypeFont, { label: string; css: string }> = {
  sans: { label: '黑体 / 无衬线', css: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif' },
  serif: { label: '宋体 / 衬线', css: '"SimSun", "Songti SC", "Noto Serif CJK SC", serif' },
  mono: { label: '等宽', css: 'Consolas, "Liberation Mono", "Microsoft YaHei", monospace' },
  kai: { label: '楷体', css: '"KaiTi", "Kaiti SC", "Noto Serif CJK SC", serif' },
}

export const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value))
export const boxBetween = (a: Point, b: Point): RetypeBox => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
})

export const oldTextSize = (height: number, text: string) =>
  clamp(Math.round(height / (1.16 * text.split('\n').length)), 1, RETYPE_SIZE_LIMIT)

export function manualText(box: RetypeBox, size: RetypeSize, id: string = uuid()): RetypeText {
  return {
    id,
    box,
    x: box.x,
    y: box.y,
    original: '',
    text: '',
    size: oldTextSize(box.h * size.h, ''),
    font: 'sans',
    color: '#171717',
  }
}

function overlap(a: RetypeBox, b: RetypeBox) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  const intersection = Math.max(0, w) * Math.max(0, h)
  return intersection / (a.w * a.h + b.w * b.h - intersection)
}

/** A new OCR pass must not move or replace existing edits when it recognizes them again. */
export function mergeRetype(existing: RetypeText[], recognized: RetypeText[]) {
  const out = [...existing]
  if (out.length < RETYPE_LIMIT) {
    for (const text of recognized) {
      if (out.some((prev) => prev.id === text.id || overlap(prev.box, text.box) >= 0.65)) continue
      out.push(text)
      if (out.length === RETYPE_LIMIT) break
    }
  }
  return out.length !== existing.length ? out : existing
}

export type RetypeHistory = {
  past: RetypeText[][]
  present: RetypeText[]
  future: RetypeText[][]
  group?: string
}
type HistoryAction =
  | { type: 'change'; update: (texts: RetypeText[]) => RetypeText[]; group?: string }
  | { type: 'undo' | 'redo' | 'break' }

export function retypeHistory(initial: RetypeText[]): RetypeHistory {
  return { past: [], present: initial, future: [] }
}

export function trackRetype(history: RetypeHistory, action: HistoryAction): RetypeHistory {
  if (action.type === 'change') {
    const present = action.update(history.present)
    if (present === history.present) return history
    return {
      past:
        action.group && action.group === history.group
          ? history.past
          : [...history.past.slice(-59), history.present],
      present,
      future: [],
      group: action.group,
    }
  }
  if (action.type === 'undo' && history.past.length) {
    return {
      past: history.past.slice(0, -1),
      present: history.past.at(-1)!,
      future: [history.present, ...history.future],
    }
  }
  if (action.type === 'redo' && history.future.length) {
    return {
      past: [...history.past, history.present],
      present: history.future[0],
      future: history.future.slice(1),
    }
  }
  return action.type === 'break' && history.group ? { ...history, group: undefined } : history
}

type PixelBox = { x: number; y: number; w: number; h: number }
type Edge = (readonly [r: number, g: number, b: number, a: number] | undefined)[]
type Edges = { top: Edge; right: Edge; bottom: Edge; left: Edge }

// Vision models occasionally report a short line a fraction of its height too low.
// Only adjust a high-confidence, isolated band of ink. Never cross into a nearby
// line or change a manual box, and never infer a new width from cropped pixels.
export function alignLine(text: RetypeText, rgba: Uint8ClampedArray, w: number, h: number): RetypeText {
  if (
    text.edited ||
    !text.original ||
    text.original.includes('\n') ||
    text.box.h * h < 10 ||
    text.box.h > 0.22
  )
    return text
  const { box } = text,
    height = box.h * h,
    start = Math.round(box.y * h),
    end = Math.round((box.y + box.h) * h)
  const left = Math.floor(box.x * w),
    right = Math.min(w, Math.ceil((box.x + box.w) * w))
  const above = Math.max(0, Math.floor(start - height * 0.65)),
    below = Math.min(h, Math.ceil(end + height * 0.65))
  const rgb = Number.parseInt(text.color.slice(1), 16),
    r = rgb >> 16,
    g = (rgb >> 8) & 255,
    b = rgb & 255
  const rows: number[] = []
  for (let y = above; y < below; y++) {
    let ink = 0
    for (let x = left; x < right; x++) {
      const p = 4 * (w * y + x)
      if (
        rgba[p + 3] > 192 &&
        Math.abs(rgba[p] - r) + Math.abs(rgba[p + 1] - g) + Math.abs(rgba[p + 2] - b) < 95
      )
        ink++
    }
    // Ignore full-width rules bordering a caption, not individual letters.
    if (ink >= Math.max(2, (right - left) * 0.024) && ink < (right - left) * 0.94) rows.push(y)
  }
  if (!rows.length || rows.some((y, i) => i && y - rows[i - 1] > Math.max(4, height * 0.18))) return text
  const top = rows[0],
    bottom = rows.at(-1)! + 1,
    span = bottom - top
  if (top === above || bottom === below || span < height * 0.65 || span > height * 1.17) return text
  const delta = Math.round((top + bottom - start - end) / 2)
  if (Math.abs(delta) < height * 0.08 || Math.abs(delta) > height * 0.6) return text
  const y = clamp(box.y + delta / h, 0, 1 - box.h)
  return { ...text, y, box: { ...box, y } }
}

export function alignOcr(image: HTMLImageElement, texts: RetypeText[]) {
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, 1536 / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const ctx = context(canvas)
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    return texts.map((text) => alignLine(text, data, canvas.width, canvas.height))
  } finally {
    canvas.width = canvas.height = 1
  }
}

export function repairBox(box: RetypeBox, w: number, h: number): PixelBox {
  const pad = Math.min(8, Math.round(box.h * h * 0.035))
  const x = Math.max(0, Math.floor(box.x * w + 1e-7) - pad)
  const y = Math.max(0, Math.floor(box.y * h + 1e-7) - pad)
  const x2 = Math.min(w, Math.ceil((box.x + box.w) * w - 1e-7) + pad)
  const y2 = Math.min(h, Math.ceil((box.y + box.h) * h - 1e-7) + pad)
  return { x, y, w: x2 - x, h: y2 - y }
}

/** Fill from nearby clean edges, weighting by distance and interpolating premultiplied RGBA. */
export function repairRows(
  box: PixelBox,
  { top, right, bottom, left }: Edges,
  first: number,
  output: Uint8ClampedArray,
) {
  const count = output.length / (4 * box.w)
  const edges = [top, right, bottom, left]
  let fallback: number[] | undefined
  for (let row = 0; row < count; row++) {
    const y = row + first
    for (let x = 0; x < box.w; x++) {
      let r = 0,
        g = 0,
        b = 0,
        alpha = 0,
        weight = 0
      for (let i = 0; i < 4; i++) {
        const pixel = edges[i][i % 2 ? y : x]
        if (!pixel) continue
        const distance = i === 0 ? y + 1 : i === 1 ? box.w - x : i === 2 ? box.h - y : x + 1
        const influence = 1 / distance
        const opacity = pixel[3] * influence
        r += pixel[0] * opacity
        g += pixel[1] * opacity
        b += pixel[2] * opacity
        alpha += opacity
        weight += influence
      }
      const i = (row * box.w + x) * 4
      if (!weight) {
        // Overlapping erase areas can hide every exactly aligned edge sample. Use the
        // remaining perimeter instead of making an accidental transparent hole.
        fallback ??= meanEdge(edges)
        output.set(fallback, i)
        continue
      }
      output[i] = alpha ? r / alpha : 0
      output[i + 1] = alpha ? g / alpha : 0
      output[i + 2] = alpha ? b / alpha : 0
      output[i + 3] = weight ? alpha / weight : 0
    }
  }
}

function meanEdge(edges: Edge[]) {
  let red = 0,
    green = 0,
    blue = 0,
    alpha = 0,
    samples = 0
  for (const edge of edges) {
    for (const pixel of edge) {
      if (!pixel) continue
      const a = pixel[3]
      red += pixel[0] * a
      green += pixel[1] * a
      blue += pixel[2] * a
      alpha += a
      samples++
    }
  }
  return alpha ? [red / alpha, green / alpha, blue / alpha, alpha / samples] : [0, 0, 0, 0]
}

function context(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('浏览器无法处理这张图片，请缩小尺寸后再试。')
  return ctx
}

export function drawRetypeBackground(
  target: HTMLCanvasElement,
  image: HTMLImageElement,
  texts: RetypeText[],
  limit = Infinity,
) {
  const { naturalWidth, naturalHeight } = image
  const scale = Math.min(1, limit / Math.max(naturalWidth, naturalHeight))
  const w = Math.max(1, Math.round(naturalWidth * scale))
  const h = Math.max(1, Math.round(naturalHeight * scale))
  const boxes = texts.filter((text) => text.edited).map(({ box }) => repairBox(box, w, h))
  if (boxes.reduce((sum, box) => sum + box.w * box.h, 0) > w * h * 2) {
    throw new Error('文字框重叠区域过多，请删除多余文字框或缩小选区。')
  }
  target.width = w
  target.height = h
  const ctx = context(target)
  ctx.drawImage(image, 0, 0, w, h)
  if (!boxes.length) return

  const scratch = document.createElement('canvas')
  function sample(x: number, y: number, horizontal: boolean, length: number): Edge {
    if (x < 0 || y < 0 || x >= w || y >= h) return []
    scratch.width = horizontal ? length : 1
    scratch.height = horizontal ? 1 : length
    const sampleCtx = context(scratch)
    sampleCtx.drawImage(image, -x, -y, w, h)
    const { data } = sampleCtx.getImageData(0, 0, scratch.width, scratch.height)
    return Array.from({ length }, (_, i) => {
      const px = x + (horizontal ? i : 0)
      const py = y + (horizontal ? 0 : i)
      if (boxes.some((b) => px >= b.x && px < b.x + b.w && py >= b.y && py < b.y + b.h)) return
      return [data[i * 4], data[i * 4 + 1], data[i * 4 + 2], data[i * 4 + 3]]
    })
  }
  for (const box of boxes) {
    const edges = {
      top: sample(box.x, box.y - 1, true, box.w),
      right: sample(box.x + box.w, box.y, false, box.h),
      bottom: sample(box.x, box.y + box.h, true, box.w),
      left: sample(box.x - 1, box.y, false, box.h),
    }
    if (!Object.values(edges).some((edge) => edge.some(Boolean))) {
      throw new Error('文字框周围没有可用于补底的像素，请缩小或分开文字框。')
    }
    for (let row = 0; row < box.h; row += 128) {
      const strip = ctx.createImageData(box.w, Math.min(128, box.h - row))
      repairRows(box, edges, row, strip.data)
      ctx.putImageData(strip, box.x, box.y + row)
    }
  }
}

export function paintRetype(target: HTMLCanvasElement, image: HTMLImageElement, texts: RetypeText[]) {
  const { width, height } = target
  const ctx = context(target)
  ctx.save()
  ctx.scale(width / image.naturalWidth, height / image.naturalHeight)
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  for (const text of texts) {
    if (!text.edited || !text.text) continue
    ctx.font = `${text.size}px ${retypeFonts[text.font].css}`
    ctx.fillStyle = text.color
    const { x, y } = text
    const lines = text.text.replace(/\t/g, '    ').split('\n')
    lines.forEach((line, i) => {
      ctx.fillText(line, x * image.naturalWidth, y * image.naturalHeight + i * text.size * 1.16)
    })
  }
  ctx.restore()
}

export function compositeRetype(
  target: HTMLCanvasElement,
  bg: HTMLCanvasElement,
  image: HTMLImageElement,
  texts: RetypeText[],
) {
  if (target.width !== bg.width) target.width = bg.width
  if (target.height !== bg.height) target.height = bg.height
  const ctx = context(target)
  ctx.clearRect(0, 0, target.width, target.height)
  ctx.drawImage(bg, 0, 0)
  paintRetype(target, image, texts)
}

export async function exportRetype(image: HTMLImageElement, name: string, texts: RetypeText[]) {
  const target = document.createElement('canvas')
  try {
    drawRetypeBackground(target, image, texts)
    paintRetype(target, image, texts)
    const blob = await new Promise<Blob>((resolve, reject) => {
      target.toBlob(
        (result) => (result ? resolve(result) : reject(new Error('浏览器无法导出此尺寸的 PNG。'))),
        'image/png',
      )
    })
    if (blob.size > 32 * 1024 * 1024) throw new Error('导出的 PNG 超过 32 MiB，请先缩小原图。')
    return new File([blob], `${name.replace(/\.(png|jpe?g|webp)$/i, '')} · 改字.png`, { type: 'image/png' })
  } finally {
    target.width = target.height = 1
  }
}
