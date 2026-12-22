import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  ArrowsLeftRightIcon,
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  CheckIcon,
  ColumnsIcon,
  CornersOutIcon,
  CropIcon,
  CursorClickIcon,
  EraserIcon,
  EyeIcon,
  FilePlusIcon,
  FlipHorizontalIcon,
  FlipVerticalIcon,
  HandPalmIcon,
  MinusIcon,
  PaintBrushIcon,
  PaperPlaneTiltIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  SquareHalfIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  binaryMask,
  clamp,
  moveCrop,
  neutral,
  originalFrame,
  resizeCrop,
  setPreset,
  toneFilter,
  transformFrame,
} from './lab-math.ts'
import type { Corner, Frame, Point, Rect, Size, Tone } from './lab-math.ts'
import { applyMaskedTone, pickRegion, pointInImage, projectPickRegion, writePickPixels } from './pick-mask.ts'
import type { PickMode, PickRegion } from './pick-mask.ts'
import './photo-lab.css'
import './pick-mask.css'

type PhotoLabProps = {
  maskProvider?: string
  maskMode?: 'preview' | 'online' | 'unavailable'
  mode: 'compare' | 'crop' | 'adjust' | 'mask' | 'click' | 'view'
  images: { name: string; url: string }[]
  onClose: () => void
  onSave: (file: Blob, name: string) => Promise<void>
  onMask: (mask: Blob, prompt: string) => Promise<void>
}
type Photo = { image: HTMLImageElement; name: string; size: Size }
type Stroke = { erase: boolean; diameter: number; points: Point[] }
type MaskEdit = Stroke | { mode: PickMode; region: PickRegion }
type MaskTool = 'pick' | 'brush' | 'erase'
type SetFrame = (frame: Frame) => void
const dimensions = ({ w, h }: Size) => `${w} × ${h} px`
const editedTone = (tone: Tone) => Object.values(tone).some((n) => n !== 0)
const readError = (error: unknown) =>
  error instanceof Error && error.message ? error.message : '操作失败，请重试。'

function Modal({
  title,
  cancel,
  children,
  small = false,
}: {
  title: string
  cancel: () => void
  children: ReactNode
  small?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const opener = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className={small ? 'lab-confirm' : 'lab-dialog'}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        cancel()
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {children}
    </dialog>
  )
}

function loadPhoto(url: string, name: string): Promise<Photo> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve({ image, name, size: { w: image.naturalWidth, h: image.naturalHeight } })
    image.onerror = () => reject(new Error(`无法读取「${name}」，请检查网络后重试。`))
    image.src = url
  })
}

function context(canvas: HTMLCanvasElement, size: Size, preview = false) {
  const scale = preview ? Math.min(1, 1920 / Math.max(size.w, size.h)) : 1
  canvas.width = Math.max(1, Math.round(size.w * scale))
  canvas.height = Math.max(1, Math.round(size.h * scale))
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('浏览器无法处理此尺寸，请换用较小的图片。')
  ctx.scale(canvas.width / size.w, canvas.height / size.h)
  return ctx
}

function processPixels(ctx: CanvasRenderingContext2D, apply: (data: Uint8ClampedArray) => void) {
  const { width, height } = ctx.canvas
  for (let y = 0; y < height; y += 256) {
    const strip = ctx.getImageData(0, y, width, Math.min(256, height - y))
    apply(strip.data)
    ctx.putImageData(strip, 0, y)
  }
}

function renderPhoto(
  canvas: HTMLCanvasElement,
  photo: Photo,
  frame: Frame,
  tone: Tone,
  crop?: Rect,
  preview = false,
) {
  const { bounds, flipX, flipY, turns } = frame
  const ctx = context(canvas, crop ?? bounds, preview)
  ctx.translate(bounds.w / 2 - (crop?.x ?? 0), bounds.h / 2 - (crop?.y ?? 0))
  ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1)
  ctx.rotate((turns * Math.PI) / 2)
  ctx.drawImage(photo.image, -photo.size.w / 2, -photo.size.h / 2)
  if (editedTone(tone)) processPixels(ctx, toneFilter(tone))
}

function paint(ctx: CanvasRenderingContext2D, stroke: Stroke, from = 0) {
  const { points, erase, diameter } = stroke
  ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
  ctx.fillStyle = ctx.strokeStyle = '#ff435e'
  ctx.lineJoin = ctx.lineCap = 'round'
  ctx.lineWidth = diameter
  ctx.beginPath()
  if (points.length === 1) {
    ctx.arc(points[0].x, points[0].y, diameter / 2, 0, Math.PI * 2)
    ctx.fill()
  } else {
    ctx.moveTo(points[from].x, points[from].y)
    for (let i = from + 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y)
    ctx.stroke()
  }
}

function renderMask(
  canvas: HTMLCanvasElement,
  size: Size,
  edits: MaskEdit[],
  preview = false,
  binary = false,
) {
  const ctx = context(canvas, size, preview)
  let tile: HTMLCanvasElement | null = null
  try {
    for (const edit of edits) {
      if ('points' in edit) {
        paint(ctx, edit)
        continue
      }
      const { w, h } = edit.region
      tile ??= document.createElement('canvas')
      const tileCtx = context(tile, { w, h })
      const bitmap = tileCtx.createImageData(w, h)
      writePickPixels(edit.region, bitmap.data)
      tileCtx.putImageData(bitmap, 0, 0)
      if (edit.mode === 'replace') ctx.clearRect(0, 0, size.w, size.h)
      ctx.globalCompositeOperation = edit.mode === 'exclude' ? 'destination-out' : 'source-over'
      ctx.imageSmoothingEnabled = false
      const destination = projectPickRegion(edit.region, size)
      ctx.drawImage(tile, destination.x, destination.y, destination.w, destination.h)
    }
  } finally {
    if (tile) tile.width = tile.height = 0
  }
  if (binary) {
    let selected = 0
    processPixels(ctx, (data) => {
      selected += binaryMask(data)
    })
    if (!selected) throw new Error('选区为空，请点选或用画笔标记需要修改的位置。')
  }
}

function samplePhoto(photo: Photo) {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1536 / Math.max(photo.size.w, photo.size.h))
  const sample = {
    w: Math.max(1, Math.round(photo.size.w * scale)),
    h: Math.max(1, Math.round(photo.size.h * scale)),
  }
  try {
    const ctx = context(canvas, sample)
    ctx.drawImage(photo.image, 0, 0, sample.w, sample.h)
    return ctx.getImageData(0, 0, sample.w, sample.h)
  } finally {
    canvas.width = canvas.height = 0
  }
}

function renderLocalTone(
  canvas: HTMLCanvasElement,
  photo: Photo,
  tone: Tone,
  mask: HTMLCanvasElement,
  preview = false,
) {
  const ctx = context(canvas, photo.size, preview)
  ctx.drawImage(photo.image, 0, 0, photo.size.w, photo.size.h)
  if (!editedTone(tone)) return
  const apply = toneFilter(tone),
    maskCtx = mask.getContext('2d')!,
    { width, height } = canvas
  let selected = 0
  for (let y = 0; y < height; y += 256) {
    const rows = Math.min(256, height - y)
    const source = ctx.getImageData(0, y, width, rows)
    const selection = maskCtx.getImageData(0, y, width, rows)
    selected += applyMaskedTone(source.data, selection.data, apply)
    ctx.putImageData(source, 0, y)
  }
  if (!preview && !selected) throw new Error('选区为空，请点选或用画笔标记需要调色的位置。')
}

async function png(draw: (canvas: HTMLCanvasElement) => void) {
  const canvas = document.createElement('canvas')
  try {
    draw(canvas)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('无法导出 PNG，请减小图片尺寸后重试。'))),
        'image/png',
      )
    })
  } finally {
    canvas.width = canvas.height = 0
  }
}

function Viewer({ photo }: { photo: Photo }) {
  const area = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const offset = useRef({ x: 0, y: 0 })
  const drag = useRef<Point | null>(null)
  const [fit, setFit] = useState(1)
  const [zoom, setZoom] = useState<number | null>(null)
  const k = zoom ?? fit,
    min = Math.min(fit, 0.05),
    max = Math.max(fit, 8)
  const scale = (n: number) => setZoom(clamp(n, min, max))
  const reset = () => {
    offset.current = { x: 0, y: 0 }
    setZoom(null)
  }
  function pan(x: number, y: number) {
    const dx = Math.max(0, (photo.size.w * k - area.current!.clientWidth) / 2)
    const dy = Math.max(0, (photo.size.h * k - area.current!.clientHeight) / 2)
    offset.current = { x: clamp(x, -dx, dx), y: clamp(y, -dy, dy) }
    image.current!.style.transform = `translate(${offset.current.x}px, ${offset.current.y}px)`
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => {
      setFit(Math.min(contentRect.width / photo.size.w, contentRect.height / photo.size.h))
    })
    observer.observe(area.current!)
    return () => observer.disconnect()
  }, [photo])
  useLayoutEffect(() => {
    pan(offset.current.x, offset.current.y)
  }, [k, fit, photo])
  function key(e: KeyboardEvent) {
    const { x, y } = offset.current
    if (e.key === '+' || e.key === '=') scale(k * 1.25)
    else if (e.key === '-') scale(k / 1.25)
    else if (e.key === '0') reset()
    else if (e.key === 'ArrowLeft') pan(x + 48, y)
    else if (e.key === 'ArrowRight') pan(x - 48, y)
    else if (e.key === 'ArrowDown') pan(x, y - 48)
    else if (e.key === 'ArrowUp') pan(x, y + 48)
    else return
    e.preventDefault()
  }
  return (
    <div className="lab-stage">
      <div
        className="lab-view"
        ref={area}
        tabIndex={0}
        role="group"
        aria-label="滚轮或加减键缩放，拖动或方向键平移，0 适应窗口"
        onKeyDown={key}
        onDoubleClick={() => (zoom === null ? scale(1) : reset())}
        onWheel={(e) => {
          if (e.ctrlKey || !e.deltaY) return
          const next = clamp(k * Math.exp(-clamp(e.deltaY, -200, 200) / 550), min, max)
          const rect = e.currentTarget.getBoundingClientRect()
          const x = e.clientX - rect.left - rect.width / 2,
            y = e.clientY - rect.top - rect.height / 2
          offset.current = {
            x: x - ((x - offset.current.x) * next) / k,
            y: y - ((y - offset.current.y) * next) / k,
          }
          scale(next)
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          drag.current = { x: e.clientX - offset.current.x, y: e.clientY - offset.current.y }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId))
            pan(e.clientX - drag.current.x, e.clientY - drag.current.y)
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
      >
        <img
          ref={image}
          draggable={false}
          src={photo.image.src}
          alt={photo.name}
          style={{ width: photo.size.w * k, height: photo.size.h * k }}
        />
      </div>
      <div className="lab-zoom" role="group" aria-label="缩放控制">
        <button
          type="button"
          aria-label="缩小"
          title="缩小"
          disabled={k <= min}
          onClick={() => scale(k / 1.25)}
        >
          <MinusIcon />
        </button>
        <output aria-label="当前缩放">{Math.round(k * 100)}%</output>
        <button
          type="button"
          aria-label="放大"
          title="放大"
          disabled={k >= max}
          onClick={() => scale(k * 1.25)}
        >
          <PlusIcon />
        </button>
        <button type="button" onClick={() => scale(1)} title="100%">
          实际大小
        </button>
        <button type="button" onClick={reset} aria-pressed={zoom === null}>
          <CornersOutIcon />
          适应窗口
        </button>
      </div>
    </div>
  )
}

function Compare({ photos }: { photos: Photo[] }) {
  const [layout, setLayout] = useState('滑动对比')
  const [reverse, setReverse] = useState(false)
  const first = reverse ? 1 : 0
  const slider = layout === '滑动对比'
  const solo = layout === '原图 A' ? 0 : layout === '原图 B' ? 1 : null
  const wrap = useRef<HTMLDivElement>(null)
  return (
    <div className="lab-compare">
      <div className="lab-comparison-tools" role="group" aria-label="对比方式">
        <div className="lab-segment">
          {['滑动对比', '并排查看', '原图 A', '原图 B'].map((name) => (
            <button type="button" key={name} aria-pressed={name === layout} onClick={() => setLayout(name)}>
              {name === '滑动对比' ? <SquareHalfIcon /> : name === '并排查看' ? <ColumnsIcon /> : null}
              {name}
            </button>
          ))}
        </div>
        {solo === null && (
          <button
            type="button"
            aria-label="交换左右位置"
            title="交换左右位置"
            onClick={() => setReverse(!reverse)}
          >
            <ArrowsLeftRightIcon />
          </button>
        )}
      </div>
      {solo !== null ? (
        <Viewer key={solo} photo={photos[solo]} />
      ) : (
        <div className="lab-stage">
          <div className="lab-legend">
            {[first, 1 - first].map((i) => (
              <div key={i}>
                <b>{i ? 'B' : 'A'}</b>
                <span title={photos[i].name}>{photos[i].name}</span>
                <small>{dimensions(photos[i].size)}</small>
              </div>
            ))}
          </div>
          <div ref={wrap} key={layout} className={slider ? 'lab-wipe' : 'lab-pair'}>
            {[first, 1 - first].map((i) => (
              <img key={i} draggable={false} src={photos[i].image.src} alt={photos[i].name} />
            ))}
            {slider && (
              <>
                <input
                  className="lab-divider"
                  type="range"
                  aria-label="对比分界，左右方向键移动"
                  min="0"
                  max="100"
                  defaultValue="50"
                  onChange={(e) => wrap.current!.style.setProperty('--lab-split', `${e.target.value}%`)}
                />
                <div className="lab-rule" aria-hidden="true">
                  <ArrowsLeftRightIcon />
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const corners: Corner[] = ['nw', 'ne', 'sw', 'se']

function CropBox({ frame, update }: { frame: Frame; update: SetFrame }) {
  const drag = useRef<{ start: Frame; point: Point; corner?: Corner; scale: Point } | null>(null)
  const { crop, bounds } = frame
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const dx = (e.clientX - d.point.x) * d.scale.x,
      dy = (e.clientY - d.point.y) * d.scale.y
    const { x, y, w, h } = d.start.crop
    update(
      d.corner
        ? resizeCrop(
            d.start,
            d.corner,
            w + (d.corner.endsWith('w') ? -dx : dx),
            h + (d.corner.startsWith('n') ? -dy : dy),
          )
        : moveCrop(d.start, x + dx, y + dy),
    )
  }
  return (
    <div
      className="lab-crop-box"
      aria-hidden="true"
      style={{
        left: `${(crop.x / bounds.w) * 100}%`,
        top: `${(crop.y / bounds.h) * 100}%`,
        width: `${(crop.w / bounds.w) * 100}%`,
        height: `${(crop.h / bounds.h) * 100}%`,
      }}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        const rect = e.currentTarget.parentElement!.getBoundingClientRect()
        drag.current = {
          start: frame,
          corner: (e.target as HTMLElement).dataset.corner as Corner | undefined,
          point: { x: e.clientX, y: e.clientY },
          scale: { x: bounds.w / rect.width, y: bounds.h / rect.height },
        }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={move}
      onPointerUp={move}
      onLostPointerCapture={() => {
        drag.current = null
      }}
    >
      {corners.map((corner) => (
        <span key={corner} data-corner={corner} />
      ))}
    </div>
  )
}

function Preview({
  photo,
  frame,
  tone,
  cropping,
  update,
  onError,
}: {
  photo: Photo
  frame: Frame
  tone: Tone
  cropping: boolean
  update: SetFrame
  onError: (message: string) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const crop = cropping ? undefined : frame.crop
  const { bounds, flipX, flipY, turns } = frame
  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => {
      try {
        renderPhoto(canvas.current!, photo, frame, tone, crop, true)
      } catch (error) {
        onError(readError(error))
      }
    })
    return () => cancelAnimationFrame(id)
    // A crop drag changes only the overlay, not the underlying full image.
  }, [photo, bounds, flipX, flipY, turns, tone, crop, onError])
  return (
    <>
      <canvas className="lab-preview" ref={canvas} role="img" aria-label={`精修预览：${photo.name}`} />
      {cropping && <CropBox frame={frame} update={update} />}
    </>
  )
}

function MaskSurface({
  photo,
  edits,
  tool,
  diameter,
  pan,
  tone,
  showTone,
  commit,
  select,
  reveal,
  onError,
}: {
  photo: Photo
  edits: MaskEdit[]
  tool: MaskTool
  diameter: number
  pan: boolean
  tone?: Tone
  showTone: boolean
  commit: (stroke: Stroke) => void
  select: (point: Point, mode?: PickMode) => void
  reveal: (point: Point) => void
  onError: (message: string) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const toneCanvas = useRef<HTMLCanvasElement>(null)
  const cursor = useRef<HTMLSpanElement>(null)
  const active = useRef<Stroke | null>(null)
  const candidate = useRef<Point | null>(null)
  const { w, h } = photo.size
  const picking = tool === 'pick'
  const alternate = (shift: boolean, alt: boolean): PickMode | undefined =>
    alt ? 'exclude' : shift ? 'add' : undefined
  const point = useRef({ x: w / 2, y: h / 2 })
  useLayoutEffect(() => {
    try {
      renderMask(canvas.current!, photo.size, edits, true)
    } catch (error) {
      onError(readError(error))
    }
  }, [photo, edits, onError])
  useLayoutEffect(() => {
    if (!tone || !showTone) return
    const id = requestAnimationFrame(() => {
      try {
        renderLocalTone(toneCanvas.current!, photo, tone, canvas.current!, true)
      } catch (error) {
        onError(readError(error))
      }
    })
    return () => cancelAnimationFrame(id)
  }, [photo, tone, showTone, edits, onError])
  function position(x: number, y: number) {
    point.current = { x: clamp(x, 0, w), y: clamp(y, 0, h) }
    cursor.current!.style.left = `${(point.current.x / w) * 100}%`
    cursor.current!.style.top = `${(point.current.y / h) * 100}%`
    return point.current
  }
  function track(e: PointerEvent<HTMLCanvasElement>) {
    const { x, y, width, height } = e.currentTarget.getBoundingClientRect()
    const p = pointInImage({ x: e.clientX, y: e.clientY }, { x, y, w: width, h: height }, photo.size)
    return position(p.x, p.y)
  }
  function finish(e: PointerEvent<HTMLCanvasElement>) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    if (candidate.current) {
      const start = candidate.current
      candidate.current = null
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 6)
        select(track(e), alternate(e.shiftKey, e.altKey))
    }
    const stroke = active.current
    active.current = null
    if (stroke) {
      const last = stroke.points.at(-1)!,
        end = track(e)
      if (last.x !== end.x || last.y !== end.y) stroke.points.push(end)
      commit(stroke)
    }
  }
  function cancel() {
    candidate.current = null
    if (!active.current) return
    active.current = null
    renderMask(canvas.current!, photo.size, edits, true)
  }
  function key(e: KeyboardEvent) {
    if (pan || e.ctrlKey || e.metaKey || (e.altKey && e.key.startsWith('Arrow'))) return
    const { x, y } = point.current
    const step = e.shiftKey ? 1 : Math.max(1, Math.round(picking ? Math.min(w, h) / 60 : diameter / 3))
    if (e.key === 'ArrowLeft') position(x - step, y)
    else if (e.key === 'ArrowRight') position(x + step, y)
    else if (e.key === 'ArrowUp') position(x, y - step)
    else if (e.key === 'ArrowDown') position(x, y + step)
    else if (e.key === ' ' || e.key === 'Enter') {
      if (picking) select(point.current, alternate(e.shiftKey, e.altKey))
      else commit({ diameter, erase: tool === 'erase', points: [point.current] })
    } else return
    if (e.key.startsWith('Arrow')) reveal(point.current)
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <>
      <img src={photo.image.src} alt={photo.name} draggable={false} />
      {showTone && <canvas className="lab-mask-tone" ref={toneCanvas} aria-hidden="true" />}
      <canvas
        className="lab-mask"
        data-tool={pan ? 'pan' : tool}
        data-tone-preview={showTone}
        ref={canvas}
        tabIndex={pan ? -1 : 0}
        aria-label={
          picking
            ? '点选区域，方向键移动定位点，Shift 配合方向键微调，回车键点选'
            : '涂抹选区，方向键移动画笔，Shift 配合方向键微调，空格键落笔'
        }
        onKeyDown={key}
        onPointerDown={(e) => {
          if (pan || e.button !== 0 || !e.isPrimary) return
          e.currentTarget.setPointerCapture(e.pointerId)
          if (picking) {
            candidate.current = { x: e.clientX, y: e.clientY }
            track(e)
            return
          }
          active.current = { diameter, erase: tool === 'erase', points: [track(e)] }
          paint(e.currentTarget.getContext('2d')!, active.current)
        }}
        onPointerMove={(e) => {
          if (pan || !e.isPrimary) return
          const next = track(e),
            stroke = active.current
          if (stroke && e.currentTarget.hasPointerCapture(e.pointerId)) {
            stroke.points.push(next)
            paint(e.currentTarget.getContext('2d')!, stroke, stroke.points.length - 2)
          }
        }}
        onLostPointerCapture={cancel}
        onPointerUp={finish}
        onPointerCancel={cancel}
      />
      <span
        ref={cursor}
        className={`lab-brush${picking ? ' lab-pick-point' : ''}`}
        style={picking ? undefined : { width: `${(diameter / w) * 100}%` }}
        aria-hidden="true"
      />
    </>
  )
}

function MaskViewport({
  photo,
  original,
  check,
  pan,
  setPan,
  children,
}: {
  photo: Photo
  original: boolean
  check: boolean
  pan: boolean
  setPan: (pan: boolean) => void
  children: (pan: boolean, reveal: (point: Point) => void) => ReactNode
}) {
  const area = useRef<HTMLDivElement>(null)
  const drag = useRef<(Point & { id: number }) | null>(null)
  const [viewport, setViewport] = useState<Size>({ w: 0, h: 0 })
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const { w, h } = photo.size
  const fit = Math.min(viewport.w / w, viewport.h / h)
  const maxZoom = Math.max(8, Math.min(24, 2 / fit))
  const scale = fit * view.zoom
  const limits = (zoom: number) => ({
    x: Math.max(0, (w * fit * zoom - viewport.w) / 2),
    y: Math.max(0, (h * fit * zoom - viewport.h) / 2),
  })
  const bound = (p: Point, zoom: number) => {
    const limit = limits(zoom)
    return { x: clamp(p.x, -limit.x, limit.x), y: clamp(p.y, -limit.y, limit.y) }
  }
  const offset = bound(view, view.zoom)
  useLayoutEffect(() => {
    const node = area.current!
    const observer = new ResizeObserver(([{ contentRect }]) => {
      setViewport({ w: contentRect.width, h: contentRect.height })
    })
    setViewport({ w: node.clientWidth, h: node.clientHeight })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  function move(next: Point) {
    setView({ zoom: view.zoom, ...bound(next, view.zoom) })
  }
  function reveal(point: Point) {
    const screenX = (point.x - w / 2) * scale + offset.x,
      screenY = (point.y - h / 2) * scale + offset.y,
      edgeX = Math.max(0, viewport.w / 2 - 12),
      edgeY = Math.max(0, viewport.h / 2 - 12)
    const dx = screenX - clamp(screenX, -edgeX, edgeX),
      dy = screenY - clamp(screenY, -edgeY, edgeY)
    if (dx || dy) move({ x: offset.x - dx, y: offset.y - dy })
  }
  function zoomBy(factor: number, anchor: Point = { x: 0, y: 0 }) {
    setView((previous) => {
      const zoom = clamp(previous.zoom * factor, 1, maxZoom)
      if (zoom === previous.zoom) return previous
      const ratio = zoom / previous.zoom,
        start = bound(previous, previous.zoom)
      return {
        zoom,
        ...bound(
          { x: anchor.x - (anchor.x - start.x) * ratio, y: anchor.y - (anchor.y - start.y) * ratio },
          zoom,
        ),
      }
    })
  }
  const fitWindow = () => setView({ zoom: 1, x: 0, y: 0 })
  function key(e: KeyboardEvent) {
    const { x, y } = offset
    if (e.ctrlKey || e.metaKey) return
    if (e.key === '+' || e.key === '=') zoomBy(1.25)
    else if (e.key === '-') zoomBy(1 / 1.25)
    else if (e.key === '0') fitWindow()
    else if (e.key === 'ArrowLeft') move({ x: x + 48, y })
    else if (e.key === 'ArrowRight') move({ x: x - 48, y })
    else if (e.key === 'ArrowUp') move({ x, y: y + 48 })
    else if (e.key === 'ArrowDown') move({ x, y: y - 48 })
    else return
    e.preventDefault()
  }
  return (
    <>
      <div
        className="lab-screen lab-mask-view"
        ref={area}
        role="group"
        aria-label="选区画布：滚轮或加减键缩放，0 适应窗口。使用平移工具或按住鼠标中键拖动。"
        tabIndex={0}
        data-pan={pan || original}
        data-dragging={dragging}
        onKeyDown={key}
        onWheel={(e) => {
          if (e.ctrlKey || !e.deltaY || drag.current) return
          const { left, top, width, height } = e.currentTarget.getBoundingClientRect()
          const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
          zoomBy(Math.exp(-clamp(delta, -200, 200) / 480), {
            x: e.clientX - left - width / 2,
            y: e.clientY - top - height / 2,
          })
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || !(e.button === 1 || (e.button === 0 && (pan || original)))) return
          e.preventDefault()
          drag.current = { id: e.pointerId, x: e.clientX - offset.x, y: e.clientY - offset.y }
          e.currentTarget.setPointerCapture(e.pointerId)
          setDragging(true)
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (start?.id === e.pointerId) move({ x: e.clientX - start.x, y: e.clientY - start.y })
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.id !== e.pointerId) return
          drag.current = null
          setDragging(false)
        }}
      >
        <div
          className="lab-fit lab-mask-fit"
          data-mask-check={check && !original}
          style={{
            width: w * scale,
            height: h * scale,
            transform: `translate(${offset.x}px, ${offset.y}px)`,
          }}
        >
          {original ? (
            <img src={photo.image.src} alt={photo.name} draggable={false} />
          ) : (
            children(pan, reveal)
          )}
        </div>
      </div>
      <div className="lab-zoom lab-mask-zoom" role="group" aria-label="选区画布缩放">
        <button
          type="button"
          aria-label="缩小"
          title="缩小"
          disabled={view.zoom <= 1}
          onClick={() => zoomBy(1 / 1.25)}
        >
          <MinusIcon />
        </button>
        <output aria-label="当前缩放">{Math.round(scale * 100)}%</output>
        <button
          type="button"
          aria-label="放大"
          title="放大"
          disabled={view.zoom >= maxZoom}
          onClick={() => zoomBy(1.25)}
        >
          <PlusIcon />
        </button>
        <button type="button" onClick={fitWindow} title="适应窗口 (0)" disabled={view.zoom === 1}>
          <CornersOutIcon />
          适应窗口
        </button>
        <button type="button" aria-pressed={pan} onClick={() => setPan(!pan)} title="拖动平移画布">
          <HandPalmIcon />
          平移
        </button>
      </div>
    </>
  )
}

function NumberField({
  title,
  value,
  min,
  max,
  set,
}: {
  title: string
  value: number
  min: number
  max: number
  set: (v: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <label className="lab-number">
      {title}
      <input
        type="number"
        min={min}
        max={max}
        value={draft ?? value}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        onBlur={(e) => {
          const n = e.currentTarget.valueAsNumber
          if (Number.isFinite(n) && draft !== null) set(clamp(Math.round(n), min, max))
          setDraft(null)
        }}
      />
    </label>
  )
}

function CropPanel({ frame, update, source }: { frame: Frame; update: SetFrame; source: Size }) {
  const {
    bounds,
    crop: { x, y, w, h },
  } = frame
  return (
    <>
      <div className="lab-row">
        <h3>裁剪比例</h3>
        <button type="button" onClick={() => update(originalFrame(source))}>
          重置裁剪
        </button>
      </div>
      <div className="lab-presets">
        {['自由', '原图', '1:1', '4:5', '5:4', '3:4', '4:3', '9:16', '16:9'].map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={frame.preset === name}
            onClick={() => update(setPreset(frame, name))}
          >
            {frame.preset === name && <CheckIcon />}
            {name}
          </button>
        ))}
      </div>
      <section>
        <h3>
          位置和尺寸 <small>像素</small>
        </h3>
        <div className="lab-grid">
          <NumberField
            title="左侧"
            value={x}
            min={0}
            max={bounds.w - w}
            set={(v) => update(moveCrop(frame, v, y))}
          />
          <NumberField
            title="顶部"
            value={y}
            min={0}
            max={bounds.h - h}
            set={(v) => update(moveCrop(frame, x, v))}
          />
          <NumberField
            title="宽度"
            value={w}
            min={1}
            max={bounds.w - x}
            set={(v) => update(resizeCrop(frame, 'se', v, h, 'w'))}
          />
          <NumberField
            title="高度"
            value={h}
            min={1}
            max={bounds.h - y}
            set={(v) => update(resizeCrop(frame, 'se', w, v, 'h'))}
          />
        </div>
      </section>
      <section>
        <h3>旋转和翻转</h3>
        <div className="lab-grid">
          <button type="button" onClick={() => update(transformFrame(frame, 'ccw'))}>
            <ArrowCounterClockwiseIcon />
            左转 90°
          </button>
          <button type="button" onClick={() => update(transformFrame(frame, 'cw'))}>
            <ArrowClockwiseIcon />
            右转 90°
          </button>
          <button type="button" onClick={() => update(transformFrame(frame, 'flipX'))}>
            <FlipHorizontalIcon />
            水平翻转
          </button>
          <button type="button" onClick={() => update(transformFrame(frame, 'flipY'))}>
            <FlipVerticalIcon />
            垂直翻转
          </button>
        </div>
      </section>
    </>
  )
}

const toneControls = [
  ['exposure', '曝光'],
  ['contrast', '对比度'],
  ['highlights', '高光'],
  ['shadows', '阴影'],
  ['saturation', '饱和度'],
  ['warmth', '色温'],
] as const

function TonePanel({ tone, update }: { tone: Tone; update: (t: Tone) => void }) {
  return (
    <>
      <div className="lab-row">
        <h3>光线和色彩</h3>
        <button type="button" disabled={!editedTone(tone)} onClick={() => update(neutral)}>
          重置调色
        </button>
      </div>
      {toneControls.map(([key, label]) => {
        const ev = key === 'exposure',
          limit = ev ? 3 : 100
        return (
          <label className="lab-slider" key={key}>
            <span>{label}</span>
            <span>
              {tone[key] > 0 ? '+' : ''}
              {ev ? `${tone[key].toFixed(1)} EV` : tone[key]}
            </span>
            <input
              aria-label={label}
              type="range"
              min={-limit}
              max={limit}
              step={ev ? 0.1 : 1}
              value={tone[key]}
              onDoubleClick={() => update({ ...tone, [key]: 0 })}
              onChange={(e) => update({ ...tone, [key]: e.target.valueAsNumber })}
            />
          </label>
        )
      })}
    </>
  )
}

const editTools = [
  ['crop', '裁剪', CropIcon],
  ['adjust', '调色', SlidersHorizontalIcon],
  ['mask', '局部编辑', CursorClickIcon],
] as const

const maskTools = [
  ['pick', '点选', CursorClickIcon],
  ['brush', '画笔', PaintBrushIcon],
  ['erase', '橡皮擦', EraserIcon],
] as const

const pickModes = [
  ['replace', '新建选区'],
  ['add', '添加'],
  ['exclude', '排除'],
] as const

function Session({ mode, images, onClose, onSave, onMask, maskProvider, maskMode }: PhotoLabProps) {
  const title = mode === 'view' ? '查看原图' : mode === 'compare' ? '图片对比' : '图片精修'
  const [photos, setPhotos] = useState<Photo[]>([])
  const [attempt, setAttempt] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState(mode === 'click' ? 'mask' : mode)
  const [frame, setFrame] = useState(() => originalFrame({ w: 1, h: 1 }))
  const [tone, setTone] = useState(neutral)
  const [original, setOriginal] = useState(false)
  const [diameter, setDiameter] = useState(40)
  const [maskTool, setMaskTool] = useState<MaskTool>(mode === 'mask' ? 'brush' : 'pick')
  const [pickMode, setPickMode] = useState<PickMode>('replace')
  const [sensitivity, setSensitivity] = useState(45)
  const [maskPan, setMaskPan] = useState(false)
  const [maskAction, setMaskAction] = useState<'ai' | 'tone'>('ai')
  const [localTone, setLocalTone] = useState(neutral)
  const [showTone, setShowTone] = useState(false)
  const [checkMask, setCheckMask] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [history, setHistory] = useState<MaskEdit[][]>([[]])
  const [cursor, setCursor] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<'leave' | 'save' | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const sample = useRef<ImageData | null>(null)
  const edits = history[cursor]
  const hasMask = edits.some((edit) => ('points' in edit ? !edit.erase : edit.mode !== 'exclude'))
  const masking = tab === 'mask',
    recoloring = masking && maskAction === 'tone',
    repainting = masking && maskAction === 'ai',
    editing = mode !== 'compare' && mode !== 'view'
  const photo = photos[0],
    urls = images.slice(0, mode === 'compare' ? 2 : 1)
  useEffect(() => {
    let active = true
    setLoadError('')
    if (!urls[0]?.url || (mode === 'compare' && !urls[1]?.url)) {
      setLoadError(mode === 'compare' ? '请返回画板选择两张图片再对比。' : '请返回画板选择一张图片。')
      return
    }
    Promise.all(urls.map(({ url, name }) => loadPhoto(url, name)))
      .then((result) => {
        if (!active) return
        const size = result[0].size
        setFrame(originalFrame(size))
        setDiameter(Math.max(2, Math.round(Math.min(size.w, size.h) / 18)))
        setPhotos(result)
      })
      .catch((err) => {
        if (active) setLoadError(readError(err))
      })
    return () => {
      active = false
    }
    // The session key is tied to source URLs, not to the parent's array identity.
  }, [attempt])

  const { w, h } = frame.crop
  const changed =
    editedTone(tone) ||
    frame.turns !== 0 ||
    frame.flipX ||
    frame.flipY ||
    w !== frame.bounds.w ||
    h !== frame.bounds.h
  const toneDraft = editedTone(localTone)
  const maskDraft = edits.length > 0 || !!prompt.trim() || toneDraft
  const output = masking && photo ? photo.size : frame.crop
  const display = (masking || original) && photo ? photo.size : tab === 'crop' ? frame.bounds : frame.crop
  const close = () => {
    if (busy) return
    if (changed || maskDraft) setConfirm('leave')
    else onClose()
  }
  function record(next: MaskEdit[]) {
    setHistory([...history.slice(0, cursor + 1), next])
    setCursor(cursor + 1)
    setError('')
  }
  function select(point: Point, override?: PickMode) {
    const operation = override ?? pickMode
    if (operation === 'exclude' && !hasMask) {
      setError('当前没有选区可排除，请先创建选区。')
      return
    }
    sample.current ??= (() => {
      try {
        return samplePhoto(photo)
      } catch {
        setError('无法读取图片像素，请用画笔标记选区，或换用本地图片。')
        return null
      }
    })()
    if (!sample.current) return
    const { width, height } = sample.current
    const region = pickRegion(
      sample.current,
      {
        x: (point.x * width) / photo.size.w,
        y: (point.y * height) / photo.size.h,
      },
      sensitivity,
    )
    if (!region) {
      setError('这里没有足够可见的像素，请点击物体内部或用画笔标记选区。')
      return
    }
    const next = { region, mode: operation }
    record(operation === 'replace' ? [next] : [...edits, next])
  }
  function changeFrame(next: Frame) {
    setOriginal(false)
    setFrame(next)
  }
  async function save() {
    setConfirm(null)
    setBusy(true)
    setError('')
    try {
      // Paint the pending state before processing a full-resolution image.
      await new Promise<void>((resolve) => setTimeout(resolve, 24))
      const baseName = photo.name.replace(/\.[^.]+$/, '') || '图片'
      if (repainting) {
        const blob = await png((canvas) => renderMask(canvas, photo.size, edits, false, true))
        await onMask(blob, prompt.trim())
      } else if (recoloring) {
        const mask = document.createElement('canvas')
        try {
          renderMask(mask, photo.size, edits)
          const blob = await png((canvas) => renderLocalTone(canvas, photo, localTone, mask))
          await onSave(blob, `${baseName}-局部调色.png`)
        } finally {
          mask.width = mask.height = 0
        }
      } else {
        const blob = await png((canvas) => renderPhoto(canvas, photo, frame, tone, frame.crop))
        await onSave(blob, `${baseName}-精修.png`)
      }
      onClose()
    } catch (err) {
      setError(readError(err))
      setBusy(false)
    }
  }
  function submit() {
    if (busy || !photo) return
    if (masking && !hasMask) {
      setOriginal(false)
      setError('请先点选或用画笔标记需要修改的位置。')
      return
    }
    if (repainting && !prompt.trim()) {
      setError('请描述选区内需要做的修改。')
      field.current?.focus()
      return
    }
    if (recoloring && !toneDraft) {
      setError('请先调整一项局部调色参数。')
      return
    }
    if (masking ? changed || (repainting ? toneDraft : !!prompt.trim()) : maskDraft) setConfirm('save')
    else void save()
  }
  const action = repainting ? (maskMode === 'preview' ? '提交试绘' : '提交重绘') : '保存为新图'
  return (
    <Modal title={title} cancel={close}>
      <header className="lab-header">
        <h2>{title}</h2>
        {mode !== 'compare' && (
          <span className="lab-file" title={images[0]?.name}>
            {images[0]?.name}
          </span>
        )}
        {photo && mode === 'view' && <small>{dimensions(photo.size)}</small>}
        {editing && photo && (
          <>
            <button
              type="button"
              disabled={busy}
              aria-pressed={original}
              onClick={() => setOriginal(!original)}
            >
              <EyeIcon />
              {original ? '返回编辑' : '查看原图'}
            </button>
            <button type="button" disabled={busy} className="lab-primary" onClick={submit}>
              {repainting ? <PaperPlaneTiltIcon /> : <FilePlusIcon />}
              {busy ? (repainting ? '正在提交…' : '正在保存…') : action}
            </button>
          </>
        )}
        <button
          type="button"
          className="lab-close"
          disabled={busy}
          aria-label="关闭"
          title="关闭 (Esc)"
          onClick={close}
        >
          <XIcon />
        </button>
      </header>
      {error && (
        <div className="lab-error" role="alert">
          <WarningCircleIcon />
          {error}
        </div>
      )}
      {!photo ? (
        <div className="lab-loading">
          {loadError ? (
            <>
              <p role="alert">{loadError}</p>
              {urls.length === (mode === 'compare' ? 2 : 1) && (
                <button type="button" onClick={() => setAttempt(attempt + 1)}>
                  重新加载
                </button>
              )}
            </>
          ) : (
            <span role="status">正在读取原图…</span>
          )}
        </div>
      ) : mode === 'view' ? (
        <Viewer photo={photo} />
      ) : mode === 'compare' ? (
        <Compare photos={photos} />
      ) : (
        <div className="lab-workspace" inert={busy} aria-busy={busy}>
          <div className="lab-stage">
            {masking ? (
              <MaskViewport
                photo={photo}
                original={original}
                check={checkMask}
                pan={maskPan}
                setPan={setMaskPan}
              >
                {(pan, reveal) => (
                  <MaskSurface
                    photo={photo}
                    edits={edits}
                    tool={maskTool}
                    diameter={diameter}
                    pan={pan}
                    tone={recoloring ? localTone : undefined}
                    showTone={recoloring && showTone && !checkMask}
                    commit={(stroke) => record([...edits, stroke])}
                    select={select}
                    reveal={reveal}
                    onError={setError}
                  />
                )}
              </MaskViewport>
            ) : (
              <div className="lab-screen">
                <div
                  className="lab-fit"
                  style={{
                    width: `min(100%, ${(100 * display.w) / display.h}cqh)`,
                    aspectRatio: `${display.w} / ${display.h}`,
                  }}
                >
                  {original ? (
                    <img src={photo.image.src} alt={photo.name} draggable={false} />
                  ) : (
                    <Preview
                      photo={photo}
                      frame={frame}
                      tone={tone}
                      cropping={tab === 'crop'}
                      update={changeFrame}
                      onError={setError}
                    />
                  )}
                </div>
              </div>
            )}
            <div className="lab-status">
              <span>
                {original
                  ? '原图'
                  : masking
                    ? checkMask
                      ? '白色表示选区'
                      : recoloring && showTone
                        ? '局部调色预览'
                        : hasMask
                          ? '红色表示选区'
                          : maskTool === 'pick'
                            ? '点击物体内部，建立选区'
                            : '用画笔和橡皮标记选区'
                    : tab === 'crop'
                      ? '拖动裁剪框或四角调整范围'
                      : '调色预览'}
              </span>
              <span>
                {!original && !masking && 'PNG · '}
                {dimensions(original ? photo.size : output)}
              </span>
            </div>
          </div>
          <aside className="lab-panel" aria-label="精修工具">
            <div className="lab-tools" role="group" aria-label="切换工具">
              {editTools.map(([id, label, Icon]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={tab === id}
                  onClick={() => {
                    setTab(id)
                    setOriginal(false)
                    setError('')
                  }}
                >
                  <Icon />
                  {label}
                </button>
              ))}
            </div>
            <div className="lab-settings" key={tab}>
              {tab === 'crop' ? (
                <CropPanel frame={frame} update={changeFrame} source={photo.size} />
              ) : tab === 'adjust' ? (
                <TonePanel
                  tone={tone}
                  update={(next) => {
                    setOriginal(false)
                    setTone(next)
                  }}
                />
              ) : (
                <>
                  <div className="lab-row">
                    <h3>标记选区</h3>
                    <button
                      type="button"
                      aria-pressed={checkMask}
                      onClick={() => {
                        setOriginal(false)
                        setCheckMask(!checkMask)
                      }}
                    >
                      <SquareHalfIcon />
                      黑白选区
                    </button>
                  </div>
                  <div className="lab-grid lab-pick-tools" role="group" aria-label="选区工具">
                    {maskTools.map(([id, name, Icon]) => (
                      <button
                        type="button"
                        key={id}
                        aria-pressed={maskTool === id}
                        onClick={() => {
                          setOriginal(false)
                          setMaskTool(id)
                          setMaskPan(false)
                          setShowTone(false)
                          setError('')
                        }}
                      >
                        <Icon />
                        {name}
                      </button>
                    ))}
                  </div>
                  {maskTool === 'pick' ? (
                    <>
                      <p className="lab-pick-note">
                        点击物体内部，按相邻颜色和边缘选取，不识别物体。可用画笔和橡皮修边。
                      </p>
                      <div className="lab-grid lab-pick-modes" role="group" aria-label="点选方式">
                        {pickModes.map(([id, label]) => (
                          <button
                            type="button"
                            key={id}
                            title={
                              id === 'add'
                                ? '添加区域（Shift + 点击）'
                                : id === 'exclude'
                                  ? '排除区域（Alt + 点击）'
                                  : '替换当前选区'
                            }
                            aria-pressed={pickMode === id}
                            onClick={() => {
                              setOriginal(false)
                              setPickMode(id)
                              setMaskPan(false)
                              setError('')
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <label className="lab-slider lab-pick-sensitivity">
                        <span>选区灵敏度</span>
                        <span>{sensitivity}%</span>
                        <input
                          type="range"
                          aria-label="选区灵敏度"
                          aria-describedby="lab-pick-sensitivity-hint"
                          min="0"
                          max="100"
                          value={sensitivity}
                          onChange={(e) => setSensitivity(e.target.valueAsNumber)}
                        />
                      </label>
                      <p className="lab-pick-note" id="lab-pick-sensitivity-hint">
                        数值越高，选区越宽。设置在下次点选时生效。
                      </p>
                    </>
                  ) : (
                    <label className="lab-slider">
                      <span>笔刷大小</span>
                      <span>{diameter} px</span>
                      <input
                        type="range"
                        aria-label="笔刷大小"
                        min="2"
                        max={Math.max(4, Math.ceil(Math.min(photo.size.w, photo.size.h) / 2))}
                        value={diameter}
                        onChange={(e) => {
                          setOriginal(false)
                          setDiameter(e.target.valueAsNumber)
                        }}
                      />
                    </label>
                  )}
                  <div className="lab-history">
                    <button
                      type="button"
                      disabled={!cursor}
                      onClick={() => {
                        setOriginal(false)
                        setCursor(cursor - 1)
                        setError('')
                      }}
                    >
                      <ArrowUUpLeftIcon />
                      撤销
                    </button>
                    <button
                      type="button"
                      disabled={cursor + 1 === history.length}
                      onClick={() => {
                        setOriginal(false)
                        setCursor(cursor + 1)
                        setError('')
                      }}
                    >
                      <ArrowUUpRightIcon />
                      重做
                    </button>
                    <button
                      type="button"
                      disabled={!edits.length}
                      title="清空选区，之后可以撤销恢复"
                      onClick={() => {
                        setOriginal(false)
                        record([])
                      }}
                    >
                      <TrashIcon />
                      清空
                    </button>
                  </div>
                  <section aria-label="选区编辑方式">
                    <h3>编辑选区</h3>
                    <div className="lab-grid lab-mask-actions" role="group" aria-label="选择对选区执行的编辑">
                      <button
                        type="button"
                        aria-pressed={repainting}
                        onClick={() => {
                          setOriginal(false)
                          setMaskAction('ai')
                          setError('')
                        }}
                      >
                        {maskMode === 'preview' ? '指令试绘' : 'AI 重绘'}
                      </button>
                      <button
                        type="button"
                        aria-pressed={recoloring}
                        onClick={() => {
                          setOriginal(false)
                          setMaskAction('tone')
                          setShowTone(editedTone(localTone))
                          setError('')
                        }}
                      >
                        局部调色
                      </button>
                    </div>
                    {recoloring ? (
                      <>
                        <button
                          type="button"
                          aria-pressed={showTone && !checkMask}
                          onClick={() => {
                            setOriginal(false)
                            setShowTone(!(showTone && !checkMask))
                            setCheckMask(false)
                          }}
                        >
                          <EyeIcon />
                          预览调色
                        </button>
                        <TonePanel
                          tone={localTone}
                          update={(next) => {
                            setOriginal(false)
                            setCheckMask(false)
                            setShowTone(editedTone(next))
                            setLocalTone(next)
                            setError('')
                          }}
                        />
                      </>
                    ) : (
                      <label className="lab-prompt">
                        <small>
                          {maskMode === 'preview'
                            ? '当前为本地试绘，只能按关键词调整选区色调，不会生成新内容。'
                            : maskMode === 'unavailable'
                              ? '当前模型未连接或不支持重绘，可先使用局部调色。'
                              : `${maskProvider} · 提交会发送原图和选区，可能计费。`}
                        </small>
                        重绘指令
                        <textarea
                          ref={field}
                          rows={4}
                          required
                          value={prompt}
                          placeholder="例如：将选中的杯子改为白瓷，保留原有光影。"
                          onChange={(e) => {
                            setPrompt(e.target.value)
                            setError('')
                          }}
                        />
                      </label>
                    )}
                  </section>
                </>
              )}
              <p className="lab-note">
                {repainting
                  ? '重绘提交原图、选区和指令，不包含裁剪或调色。清空后可以撤销恢复。'
                  : recoloring
                    ? '只调整选区里的像素，保存为新的 PNG 图片，不会提交 AI 重绘。'
                    : '裁剪和调色会一起保存为新的 PNG 图片，原图不变。'}
              </p>
            </div>
          </aside>
        </div>
      )}
      {confirm && (
        <Modal small title="确认放弃未保存的修改" cancel={() => setConfirm(null)}>
          <h3>{confirm === 'leave' ? '放弃未保存的修改？' : '放弃未用于本次输出的修改？'}</h3>
          <p>
            {confirm === 'leave'
              ? '关闭后将无法恢复本次修改，原图不受影响。'
              : repainting
                ? '重绘只提交原图、选区和指令。'
                : recoloring
                  ? '本次只保存局部调色，不包括裁剪、全图调色或重绘指令。'
                  : '本次只保存裁剪和全图调色，不包括选区、局部调色或重绘指令。'}
          </p>
          <div className="lab-actions">
            <button type="button" onClick={() => setConfirm(null)}>
              继续编辑
            </button>
            <button type="button" className="lab-discard" onClick={confirm === 'leave' ? onClose : save}>
              {confirm === 'leave' ? '放弃修改' : `放弃并${action}`}
            </button>
          </div>
        </Modal>
      )}
    </Modal>
  )
}

export function PhotoLab(props: PhotoLabProps) {
  return <Session key={JSON.stringify([props.mode, props.images[0]?.url, props.images[1]?.url])} {...props} />
}
