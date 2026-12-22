import { asset } from './api.ts'
import type { Item, Media } from '../../shared/types.ts'
import { bounds } from './board.ts'
import { noteLayout, wrapNote } from './note-layout.ts'

export function download(file: Blob, name: string) {
  const url = URL.createObjectURL(file),
    a = document.createElement('a')
  a.href = url
  a.download = clean(name)
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
function clean(s: string) {
  return (
    s
      .replace(/[\\/:*?"<>|]/g, '-')
      .trim()
      .slice(0, 145) || '映台'
  )
}
async function original(id: string) {
  const res = await fetch(asset(id))
  if (!res.ok) throw Error('原图读取失败，请刷新后重试')
  return res.blob()
}
export async function originals(items: Item[], title: string) {
  const files: Record<string, Uint8Array> = {}
  let bytes = 0
  for (const [i, item] of items.entries()) {
    const blob = await original(item.media!)
    bytes += blob.size
    if (bytes > 400 * 1024 * 1024) throw Error('文件过大，请分批导出')
    const ext = blob.type.split('/')[1].split(/[+;]/)[0],
      name = clean(item.name).slice(0, 100) + '.' + ext
    if (items.length === 1) return download(blob, name)
    files[`${String(i + 1).padStart(2, '0')}-${name}`] = new Uint8Array(await blob.arrayBuffer())
  }
  const { zipSync } = await import('fflate')
  download(new Blob([new Uint8Array(zipSync(files, { level: 0 }))]), title + '.zip')
}

// An off-screen note may be culled by Stage. Resolve its CSS without needing a mounted item.
function notePaint(tone: NonNullable<Item['noteTone']>) {
  const probe = document.createElement('span')
  probe.className = 'note-paper'
  probe.dataset.tone = tone
  probe.hidden = true
  document.body.append(probe)
  const style = getComputedStyle(probe)
  const paint = { paper: style.backgroundColor, edge: style.borderTopColor, ink: style.color }
  probe.remove()
  return paint
}

export async function composite(items: Item[], title: string, meta: Map<string, Media>, copy = false) {
  const b = bounds(items),
    canvas = document.createElement('canvas')
  const factor = Math.min(
    8192 / Math.max(b.w, b.h),
    Math.sqrt(32e6 / (b.w * b.h)),
    Math.max(1, ...items.map((i) => (i.media ? (meta.get(i.media)?.width || i.w) / i.w : 1))),
  )
  canvas.width = Math.max(1, Math.round(b.w * factor))
  canvas.height = Math.max(1, Math.round(b.h * factor))
  const ctx = canvas.getContext('2d')!
  ctx.scale(factor, factor)
  ctx.translate(-b.x, -b.y)
  const palette = new Map<Item['noteTone'], ReturnType<typeof notePaint>>()
  for (const i of items) {
    if (i.media) {
      const img = new Image()
      img.src = asset(i.media, i.clip ? 'thumb' : undefined)
      await img.decode()
      ctx.drawImage(img, i.x, i.y, i.w, i.h)
    } else if (!i.draft) {
      const tone = i.noteTone ?? 'auto'
      const paint = palette.get(tone) ?? notePaint(tone)
      palette.set(tone, paint)
      const lines = wrapNote(i.text ?? '')
      const box = noteLayout(lines, i.w, i.h)
      const inset = box.stroke / 2
      ctx.save()
      ctx.translate(i.x, i.y)
      ctx.scale(box.scale, box.scale)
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
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(Error('导出失败，请缩小选区')))),
  )
  if (copy) {
    if (!navigator.clipboard?.write) throw Error('当前环境无法使用剪贴板，请下载原图')
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    return
  }
  download(blob, clean(title) + '.png')
}
