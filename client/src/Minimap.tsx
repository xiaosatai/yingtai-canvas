import { ArrowsOutSimple, CaretDown, MapTrifold, Minus, Plus } from '@phosphor-icons/react'
import { useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { Item, View } from '../../shared/types.ts'
import { asset } from './api.ts'
import { bounds, clamp, type GenerationFrame, type Point, type Rect } from './board.ts'
import { cameraRect, focusCamera, mapDestination, mapProjection, mapRect, mapSize } from './minimap.ts'
import type { Region } from './regions.ts'
import { Tool } from './ui.tsx'
import './minimap.css'

type Props = {
  items: Item[]
  frames: GenerationFrame[]
  regions: Region[]
  selected: string[]
  selectedRegion?: string
  view: View
  area: Pick<Rect, 'w' | 'h'>
  compact: boolean
  move: (view: View, persist?: boolean) => void
  zoom: (factor: number) => void
  fit: () => void
  begin: () => boolean
}

type Drag = { pointer: number; at: Point; projection: View; camera: Rect; start: View; moved: boolean }

function position(e: PointerEvent<HTMLButtonElement>) {
  const rect = e.currentTarget.getBoundingClientRect()
  return {
    x: clamp((e.clientX - rect.left) / rect.width, 0, 1) * mapSize.w,
    y: clamp((e.clientY - rect.top) / rect.height, 0, 1) * mapSize.h,
  }
}

const svgRect = ({ x, y, w, h }: Rect) => ({ x, y, width: w, height: h })

export function Minimap({
  items,
  regions,
  selected,
  selectedRegion,
  frames,
  view,
  area,
  compact,
  move,
  zoom,
  fit,
  begin,
}: Props) {
  const id = useId()
  const navigator = useRef<HTMLButtonElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const drag = useRef<Drag | null>(null)
  // Moving between full and narrow workspaces should not forget the desktop choice.
  const [wide, setWide] = useState(true)
  const [small, setSmall] = useState(false)
  const open = compact ? small : wide
  const camera = cameraRect(view, area)
  const content = useMemo(() => {
    if (!open) return
    const rects = [...items, ...regions.map((r) => r.rect), ...frames]
    if (rects.length) return bounds(rects)
  }, [items, regions, frames, open])
  const projection = drag.current?.projection ?? mapProjection(content, camera)
  const viewport = svgRect(mapRect(camera, projection, 4))

  // Panning normally changes only the translation and viewport. Avoid rebuilding
  // thousands of SVG nodes or fetching a separate image for every distant item.
  const scale = projection.k
  const shapes = useMemo(() => {
    if (!open) return null
    const box = (rect: Rect) => svgRect(mapRect(rect, { x: 0, y: 0, k: scale }, 1.5))
    const selection = new Set(selected)
    let thumbnails = 0
    return (
      <>
        {regions.map(({ meta, rect }) => (
          <rect
            key={meta.id}
            className="map-region"
            data-folded={meta.collapsed || undefined}
            data-selected={meta.id === selectedRegion || undefined}
            {...box(rect)}
            rx="2"
          />
        ))}
        {items.map((item) => {
          const rect = box(item)
          const thumbnail = item.media && Math.min(rect.width, rect.height) >= 10 && thumbnails++ < 24
          return (
            <g key={item.id} data-map-node={item.media ? 'image' : item.draft ? 'draft' : 'text'}>
              <rect {...rect} rx="1" />
              {thumbnail && <image {...rect} href={asset(item.media!, 'thumb')} preserveAspectRatio="none" />}
              {selection.has(item.id) && <rect {...rect} data-selected="true" rx="1" />}
            </g>
          )
        })}
        {frames.map((slot) => (
          <rect key={`${slot.key}:${slot.index}`} data-map-frame={slot.status} {...box(slot)} rx="1" />
        ))}
      </>
    )
  }, [items, regions, frames, selected, selectedRegion, scale, open])

  function show(next: boolean) {
    if (drag.current) cancel()
    if (compact) setSmall(next)
    else setWide(next)
    requestAnimationFrame(() => (next ? navigator : toggle).current?.focus({ preventScroll: true }))
  }
  function down(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary || e.button !== 0 || drag.current || !begin()) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, at: position(e), projection, camera, start: view, moved: false }
  }
  function locate(e: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const gesture = drag.current
    if (!gesture || gesture.pointer !== e.pointerId) return
    const point = position(e)
    const { at, projection, camera, start } = gesture
    if (Math.hypot(point.x - at.x, point.y - at.y) > 2) gesture.moved = true
    if (!commit && !gesture.moved) return
    const center = mapDestination(at, point, projection, camera, gesture.moved)
    if (commit) drag.current = null
    move(focusCamera(center, area, start.k), commit)
  }
  function cancel(e?: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current
    if (!gesture || (e && gesture.pointer !== e.pointerId)) return
    drag.current = null
    if (gesture.moved) move(gesture.start, false)
  }
  function keyboard(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === 'Escape' && open) show(false)
    else if (!open || drag.current) return
    else if (e.key === '+' || e.key === '=') zoom(1.25)
    else if (e.key === '-') zoom(0.8)
    else if (e.key === 'Home') fit()
    else if (e.key.startsWith('Arrow')) {
      const step = e.shiftKey ? 0.75 : 0.15
      const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
      const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
      const point = {
        x: camera.x + camera.w * (0.5 + dx * step),
        y: camera.y + camera.h * (0.5 + dy * step),
      }
      move(focusCamera(point, area, view.k))
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  if (!open)
    return (
      <button
        type="button"
        data-ui
        className="map-toggle float row"
        aria-label="展开小地图"
        title="展开小地图"
        aria-expanded={false}
        onClick={() => show(true)}
        ref={toggle}
      >
        <MapTrifold size={17} />
        <span>小地图</span>
      </button>
    )
  return (
    <section
      data-ui
      className="minimap float"
      aria-label="画布小地图"
      onKeyDown={keyboard}
      onPointerMove={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onPointerCancel={(e) => e.stopPropagation()}
      onLostPointerCapture={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="map-toolbar row">
        <span>小地图</span>
        <Tool label="小地图缩小画布" onClick={() => zoom(0.8)} disabled={view.k <= 0.04}>
          <Minus />
        </Tool>
        <Tool label="小地图全览" onClick={fit}>
          <ArrowsOutSimple />
        </Tool>
        <Tool label="小地图放大画布" onClick={() => zoom(1.25)} disabled={view.k >= 6}>
          <Plus />
        </Tool>
        <Tool label="收起小地图" onClick={() => show(false)} aria-expanded={true} aria-controls={id}>
          <CaretDown />
        </Tool>
      </div>
      <button
        ref={navigator}
        id={id}
        type="button"
        className="map-navigator"
        aria-label="小地图导航"
        aria-description="点击或拖动定位，方向键平移，加减键缩放，回车全览，Esc 收起"
        title="点击或拖动定位 · 滚轮缩放 · 方向键平移 · 回车全览"
        onPointerDown={down}
        onPointerMove={(e) => locate(e, false)}
        onPointerUp={(e) => locate(e, true)}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onClick={(e) => {
          if (!e.detail) fit()
        }}
      >
        <svg viewBox={`0 0 ${mapSize.w} ${mapSize.h}`} preserveAspectRatio="none" aria-hidden="true">
          <g transform={`translate(${projection.x},${projection.y})`}>{shapes}</g>
          <rect className="map-halo" {...viewport} rx="1.5" />
          <rect className="map-viewport" {...viewport} rx="1.5" />
        </svg>
      </button>
    </section>
  )
}
