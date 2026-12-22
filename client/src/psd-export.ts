import type { Item, Media } from '../../shared/types.ts'
import { asset } from './api.ts'
import { bounds } from './board.ts'
import { isLayerResult, type StackMode } from './layer-stack.ts'
import { noteLayout, wrapNote } from './note-layout.ts'
import { download } from './output.ts'
import { PSD_MAX_DOCUMENT_PIXELS, PSD_MAX_LAYERS, PSD_MAX_SIDE, PsdWriter } from './psd.ts'

type Options = { stackMode?: StackMode }
type Paint = { paper: string; edge: string; ink: string }
type Tone = NonNullable<Item['noteTone']>

function notePaint(tone: Tone): Paint {
  const probe = document.createElement('span')
  probe.className = 'note-paper'
  probe.dataset.tone = tone
  probe.hidden = true
  document.body.append(probe)
  try {
    const style = getComputedStyle(probe)
    return { paper: style.backgroundColor, edge: style.borderTopColor, ink: style.color }
  } finally {
    probe.remove()
  }
}

function drawNote(ctx: CanvasRenderingContext2D, item: Item, width: number, height: number, paint: Paint) {
  const lines = wrapNote(item.text ?? '')
  const box = noteLayout(lines, item.w, item.h)
  const inset = box.stroke / 2
  ctx.save()
  ctx.scale((box.scale * width) / item.w, (box.scale * height) / item.h)
  ctx.fillStyle = paint.paper
  ctx.beginPath()
  ctx.roundRect(0, 0, box.width, box.height, box.radius)
  ctx.fill()
  ctx.clip()
  ctx.beginPath()
  ctx.roundRect(inset, inset, box.width - box.stroke, box.height - box.stroke, box.radius - inset)
  ctx.lineWidth = box.stroke
  ctx.strokeStyle = paint.edge
  ctx.stroke()
  ctx.fillStyle = paint.ink
  ctx.font = box.font
  ctx.textBaseline = 'alphabetic'
  lines.forEach((line, index) => ctx.fillText(line, box.x, box.baseline + index * box.lineHeight))
  ctx.restore()
}

async function readImage(item: Item) {
  const image = new Image()
  image.src = asset(item.media!, item.clip ? 'thumb' : undefined)
  try {
    await image.decode()
  } catch {
    throw Error(`无法读取「${item.name || '未命名图层'}」的原图，请刷新后重试`)
  }
  return image
}

const positive = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** Export in canvas stacking order (bottom first); only drafts have no raster content. */
export async function exportPsd(
  items: readonly Item[],
  title: string,
  meta: ReadonlyMap<string, Media>,
  options: Options = {},
): Promise<void> {
  const layers = items.filter((item) => !item.draft)
  if (!layers.length) throw Error('没有可导出的图片或文字便签')
  if (layers.length > PSD_MAX_LAYERS) throw Error('PSD 图层太多，请分批导出')
  if (layers.some((i) => !Number.isFinite(i.x) || !Number.isFinite(i.y) || !positive(i.w) || !positive(i.h)))
    throw Error('选区中存在无效的图层位置或尺寸')

  await yieldToUi()
  const first = layers.find((item) => !item.hidden) ?? layers[0]
  let firstImage: HTMLImageElement | undefined
  let sx = 1,
    sy = 1
  if (options.stackMode && first.media) {
    // Match the layer panel's composition: restore native dimensions and preserve deliberate offsets.
    const info = meta.get(first.media)
    if (!positive(info?.width) || !positive(info?.height)) firstImage = await readImage(first)
    const width = firstImage?.naturalWidth ?? info!.width
    const height = firstImage?.naturalHeight ?? info!.height
    sx = width / first.w
    sy = isLayerResult(layers) ? height / first.h : sx
  } else {
    for (const layer of layers) {
      const native = layer.media ? meta.get(layer.media)?.width : undefined
      if (positive(native)) sx = Math.max(sx, native / layer.w)
    }
    sy = sx
  }

  const spread = options.stackMode === 'spread'
  const rect = bounds(spread ? layers.map((item) => ({ ...item, x: 0, y: 0 })) : layers)
  const w = rect.w * sx,
    h = rect.h * sy
  if (!positive(w) || !positive(h)) throw Error('PSD 画布尺寸无效，请缩小选区')
  // Keep export within the browser's practical canvas/heap limits, preserving aspect ratio.
  const reduce = Math.min(1, PSD_MAX_SIDE / Math.max(w, h), Math.sqrt(PSD_MAX_DOCUMENT_PIXELS / (w * h)))
  const canvasWidth = Math.max(1, Math.min(PSD_MAX_SIDE, Math.round(w * reduce)))
  const canvasHeight = Math.max(
    1,
    Math.min(PSD_MAX_SIDE, Math.round(h * reduce), Math.floor(PSD_MAX_DOCUMENT_PIXELS / canvasWidth)),
  )
  const writer = new PsdWriter(canvasWidth, canvasHeight)
  const preview = document.createElement('canvas')
  const scratch = document.createElement('canvas')
  preview.width = canvasWidth
  preview.height = canvasHeight

  try {
    const pixels = scratch.getContext('2d', { willReadFrequently: true })
    const merged = preview.getContext('2d', { willReadFrequently: true })
    if (!pixels || !merged) throw Error('浏览器无法创建 PSD 画布，请缩小选区或重试')
    const palette = new Map<Tone, Paint>()
    for (const item of layers) {
      const x = spread ? 0 : item.x - rect.x
      const y = spread ? 0 : item.y - rect.y
      const left = Math.min(canvasWidth - 1, Math.round((x / rect.w) * canvasWidth))
      const top = Math.min(canvasHeight - 1, Math.round((y / rect.h) * canvasHeight))
      const width = Math.max(1, Math.round(((x + item.w) / rect.w) * canvasWidth) - left)
      const height = Math.max(1, Math.round(((y + item.h) / rect.h) * canvasHeight) - top)
      scratch.width = width
      scratch.height = height
      if (item.media) {
        const image = item === first && firstImage ? firstImage : await readImage(item)
        firstImage = item === first ? undefined : firstImage
        pixels.imageSmoothingQuality = 'high'
        pixels.drawImage(image, 0, 0, width, height)
      } else {
        const tone = item.noteTone ?? 'auto'
        const paint = palette.get(tone) ?? notePaint(tone)
        palette.set(tone, paint)
        drawNote(pixels, item, width, height, paint)
      }
      if (!item.hidden) merged.drawImage(scratch, left, top)
      writer.addLayer({
        name: item.name,
        hidden: item.hidden,
        left,
        top,
        width,
        height,
        rgba: pixels.getImageData(0, 0, width, height).data,
      })
      await yieldToUi()
    }
    scratch.width = scratch.height = 0
    const rgba = merged.getImageData(0, 0, canvasWidth, canvasHeight).data
    preview.width = preview.height = 0
    download(writer.finish(rgba), `${title.trim().slice(0, 140) || '映台'}.psd`)
  } catch (error) {
    if (error instanceof RangeError || error instanceof DOMException)
      throw Error('浏览器无法读取图层或分配 PSD 内存，请缩小选区或分批导出')
    throw error
  } finally {
    scratch.width = scratch.height = preview.width = preview.height = 0
  }
}
