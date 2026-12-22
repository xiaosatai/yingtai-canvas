import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useImperativeHandle,
  useSyncExternalStore,
  type Ref,
  type PointerEvent as ReactPointer,
} from 'react'
import {
  ImageSquare,
  ArrowsOutSimple,
  Minus,
  Plus,
  UploadSimple,
  LinkSimple,
  LockSimple,
  Sparkle,
  VideoCamera,
  Play,
  Cursor as MousePointer,
} from '@phosphor-icons/react'
import type { Item, View } from '../../shared/types.ts'
import {
  Board,
  bounds,
  clamp,
  fit,
  intersects,
  world,
  zoomAt,
  reflow,
  revealGeneration,
  resolveIds,
  type GenerationFrame,
  type Point,
  type Rect,
} from './board.ts'
import { DraftCard, Wires, type RefControl } from './References.tsx'
import { edgeKey, pickBox, type Edge, type Route } from './wire-geometry.ts'
import { Note } from './Note.tsx'
import { RegionBounds, RegionToolbar } from './Regions.tsx'
import { isCanvasItemVisible, moveRegion, projectRegions, regionFrameRects, regionRoutes } from './regions.ts'
import { asset } from './api.ts'
import { Tool } from './ui.tsx'
import { GenerationPlaceholder } from './GenerationPlaceholder.tsx'
import { Minimap } from './Minimap.tsx'

export type Mode = 'select' | 'pan' | 'text' | 'connect'
export type Camera = {
  frame: (items?: Item[]) => void
  center: () => Point
  zoom: (delta: number) => void
  generationViewport: () => Rect
  revealGeneration: (frames: GenerationFrame[]) => void
  canFollowGeneration: (key: string) => boolean
}
type Props = {
  ref: Ref<Camera>
  board: Board
  refs: RefControl
  cut: (edges: Edge[]) => void
  mode: Mode
  reset: () => void
  addText: (p: Point) => void
  insertMenu: (screen: Point, point: Point) => void
  open: (i: Item) => void
  options: (i: Item) => void
  drop: (files: File[], p: Point) => void
  pick: () => void
  meta: Map<string, { width: number; height: number }>
  runGroup?: (members: Item[]) => void
}
type Gesture = {
  type: 'pan' | 'move' | 'size' | 'box' | 'line' | 'region'
  at: Point
  pos: Point
  v: View
  ids: string[]
  region?: string
  origin?: Item
  corner?: string
  free?: boolean
  wiresOnly?: boolean
  routes?: Route[]
  hit?: Edge
  append?: boolean
}
const delta = (g: Gesture) => ({ x: g.pos.x - g.at.x, y: g.pos.y - g.at.y })
function transform(g: Gesture, i: Item): Item {
  if (i.locked || !g.ids.includes(i.id)) return i
  const d = delta(g),
    mx = d.x / g.v.k,
    my = d.y / g.v.k
  if (g.type === 'move') return { ...i, x: i.x + mx, y: i.y + my }
  if (g.type !== 'size') return i
  const left = g.corner?.includes('l'),
    top = g.corner?.includes('t')
  if (i.media && g.free) {
    const w = clamp(i.w + (left ? -mx : mx), 24, 8000),
      h = clamp(i.h + (top ? -my : my), 24, 8000)
    return { ...i, w, h, x: i.x + (left ? i.w - w : 0), y: i.y + (top ? i.h - h : 0) }
  }
  const scale = clamp(
    1 + ((left ? -mx : mx) * i.w + (top ? -my : my) * i.h) / (i.w ** 2 + i.h ** 2),
    32 / Math.max(i.w, i.h),
    8000 / Math.max(i.w, i.h),
  )
  const w = i.w * scale,
    h = i.h * scale
  return { ...i, w, h, x: i.x + (left ? i.w - w : 0), y: i.y + (top ? i.h - h : 0) }
}
const box = (a: Point, b: Point): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
})
const wire = (a: Point, b: Point) => {
  const d = Math.max(48, Math.abs(b.x - a.x) * 0.54)
  return `M${a.x},${a.y} C${a.x + d},${a.y} ${b.x - d},${b.y} ${b.x},${b.y}`
}
const outlet = (i: Item) => ({ x: i.x + i.w, y: i.y + i.h / 2 })
const isInput = (el: EventTarget | null) =>
  el instanceof HTMLElement && !!el.closest('input,textarea,select,[contenteditable],dialog')
const editingArea = (w: number, h: number) => ({ w, h: Math.max(150, h - (w < 1011 ? 232 : 198)) })

export function Stage({
  ref,
  board,
  refs,
  cut,
  mode,
  reset,
  addText,
  insertMenu,
  open,
  options,
  drop,
  pick,
  meta,
  runGroup,
}: Props) {
  const host = useRef<HTMLDivElement>(null),
    space = useRef(false)
  const {
    doc: { scene },
    selected,
    selectedRegion,
    edges,
    generationFrames,
  } = useSyncExternalStore(board.subscribe, board.get)
  const [moving, setMoving] = useState(false),
    [over, setOver] = useState(false)
  const [g, setG] = useState<Gesture>(),
    drag = useRef<Gesture | undefined>(undefined)
  const [v, setV] = useState<View>(scene.view || { x: 0, y: 0, k: 1 }),
    view = useRef(v)
  const interactionRevision = useRef(0),
    generationMarks = useRef(new Map<string, number>())
  const [size, setSize] = useState({ w: 1000, h: 700 })
  const framedAt = useRef<{ w: number; h: number; view: View } | undefined>(undefined)
  function dimensions() {
    const el = host.current!
    return editingArea(el.clientWidth, el.clientHeight)
  }
  function move(next: View, persist = true) {
    setV(next)
    view.current = next
    if (persist) {
      interactionRevision.current++
      board.change({ view: next })
    }
  }
  function frame(items: Item[] = board.items) {
    const { w, h } = dimensions()
    // Framing a single open member (from the inspector) should zoom to it, not its whole region.
    const rects = items.length === 1 && isCanvasItemVisible(items[0]) ? items : regionFrameRects(items)
    const next = fit(rects, w, h, items.length === 1 ? 1.8 : 1.1)
    // Keep the left edge of a reference set out from under the tool rail on phones.
    if (w <= 720 && items.some((i) => i.video || i.clip)) next.x += 24
    framedAt.current = { w, h, view: next }
    move(next)
  }
  function center() {
    const { w, h } = dimensions()
    return { x: w / 2, y: h / 2 }
  }
  function zoom(delta: number) {
    const old = view.current
    move(zoomAt(old, center(), delta === 0 ? 1 : old.k * delta))
  }
  function overview() {
    const { w, h } = dimensions()
    move(fit([...regionFrameRects(board.items), ...board.get().generationFrames], w, h))
  }
  function generationArea(): Rect {
    const { w, h } = dimensions()
    const x = Math.min(88, w * 0.2),
      y = Math.min(66, h * 0.3)
    return { x, y, w: Math.max(1, w - x - Math.min(32, w * 0.1)), h: Math.max(1, h - y - 16) }
  }
  useImperativeHandle(ref, () => ({
    frame,
    zoom,
    center: () => world(center(), view.current),
    generationViewport: () => {
      const area = generationArea(),
        current = view.current
      return { ...world(area, current), w: area.w / current.k, h: area.h / current.k }
    },
    revealGeneration: (frames) => {
      const fresh = frames.filter(({ key }) => {
        const mark = generationMarks.current.get(key)
        return mark === undefined || mark === interactionRevision.current
      })
      for (const { key } of frames) {
        if (!generationMarks.current.has(key)) generationMarks.current.set(key, interactionRevision.current)
      }
      if (!fresh.length || drag.current || refs.picking || document.querySelector('dialog[open]')) return
      const area = generationArea()
      let next = revealGeneration(view.current, area, fresh)
      // Keep the selected source alongside the whole grid for a single task.
      if (
        next !== view.current &&
        fresh.every((f) => f.key === fresh[0].key) &&
        board.selected.length === 1
      ) {
        const box = bounds([board.selected[0], ...fresh])
        const k = Math.min(view.current.k, (area.w - 36) / box.w, (area.h - 48) / box.h)
        if (k >= Math.max(0.04, view.current.k * 0.6) && Math.max(fresh[0].w, fresh[0].h) * k >= 108) {
          next = {
            k,
            x: area.x + area.w / 2 - (box.x + box.w / 2) * k,
            y: area.y + area.h / 2 - (box.y + box.h / 2) * k,
          }
        }
      }
      if (next !== view.current) move(next, false)
    },
    canFollowGeneration: (key) => {
      const mark = generationMarks.current.get(key)
      return (
        !drag.current &&
        !document.querySelector('dialog[open]') &&
        (mark === undefined || mark === interactionRevision.current)
      )
    },
  }))
  useLayoutEffect(() => {
    const keys = new Set(generationFrames.map((slot) => slot.key))
    for (const key of generationMarks.current.keys()) if (!keys.has(key)) generationMarks.current.delete(key)
    // The initial fit only knew about saved nodes. Include a recovered grid once,
    // but never replace an explicit camera or refocus on later progress polls.
    if (
      !scene.view &&
      !interactionRevision.current &&
      !drag.current &&
      generationFrames.length > 1 &&
      keys.size === 1 &&
      !generationMarks.current.has(generationFrames[0].key) &&
      !refs.picking &&
      !document.querySelector('dialog[open]')
    ) {
      const next = revealGeneration(view.current, generationArea(), generationFrames)
      if (next !== view.current) move(next, false)
    }
    for (const key of keys)
      if (!generationMarks.current.has(key)) generationMarks.current.set(key, interactionRevision.current)
  }, [generationFrames])
  useLayoutEffect(() => {
    const el = host.current!
    let prev = dimensions()
    if (!scene.view) move(fit(regionFrameRects(board.items), prev.w, prev.h), false)
    function wheel(e: WheelEvent) {
      if (e.target instanceof Element && e.target.closest('.region-settings')) return
      e.preventDefault()
      if (drag.current) return
      if (e.target instanceof Element && e.target.closest('.minimap, .map-toggle')) {
        if (e.deltaY && !el.querySelector('.map-navigator:active')) {
          zoom(Math.exp(-clamp(e.deltaY * (e.deltaMode ? 0.05 : 0.002), -0.6, 0.6)))
        }
        return
      }
      const b = el.getBoundingClientRect(),
        pt = { x: e.clientX - b.left, y: e.clientY - b.top },
        old = view.current
      if (
        e.ctrlKey ||
        e.metaKey ||
        (!e.deltaX && !e.shiftKey && (e.deltaMode !== 0 || Math.abs(e.deltaY) >= 48))
      ) {
        move(zoomAt(old, pt, old.k * Math.exp(-clamp(e.deltaY * (e.ctrlKey ? 0.009 : 0.002), -0.6, 0.6))))
      } else
        move({
          ...old,
          x: old.x - (e.shiftKey ? e.deltaY : e.deltaX),
          y: old.y - (e.shiftKey ? 0 : e.deltaY),
        })
    }
    const resize = new ResizeObserver(() => {
      const now = dimensions()
      setSize({ w: now.w, h: el.clientHeight })
      const old = view.current
      // Fit can run after layout but before ResizeObserver. Its coordinates are already
      // for the new viewport; applying the resize ratio twice would shrink the whole board.
      const fitted = framedAt.current
      framedAt.current = undefined
      if (fitted?.view === old && fitted.w === now.w && fitted.h === now.h) {
        prev = now
        return
      }
      if (prev.w !== now.w || prev.h !== now.h) {
        const {
          doc: { scene },
          generationFrames,
        } = board.get()
        if (!scene.view && !generationFrames.length)
          move(fit(regionFrameRects(scene.items), now.w, now.h), false)
        else {
          const next = reflow(old, prev, now)
          // Closing a narrow inspector must not push a newly framed portrait above the viewport.
          if (next.k > old.k) {
            const visible = regionFrameRects(scene.items).filter(
              (i) =>
                i.x * old.k + old.x >= 0 &&
                i.y * old.k + old.y >= 0 &&
                (i.x + i.w) * old.k + old.x <= prev.w &&
                (i.y + i.h) * old.k + old.y <= prev.h,
            )
            const cropped = visible.some(
              (i) => i.y * next.k + next.y < 0 || (i.y + i.h) * next.k + next.y > now.h,
            )
            if (cropped) {
              move(fit(visible, now.w, now.h, Math.min(1.8, next.k)), false)
            } else move(next, false)
          } else move(next, false)
        }
      }
      prev = now
    })
    resize.observe(el)
    el.addEventListener('wheel', wheel, { passive: false })
    function key(e: KeyboardEvent) {
      if (
        e.code === 'Space' &&
        !isInput(e.target) &&
        !document.querySelector('dialog[open]') &&
        !(e.target instanceof HTMLButtonElement)
      ) {
        e.preventDefault()
        space.current = true
        setMoving(true)
      }
    }
    function release(e: Event) {
      if (!(e instanceof KeyboardEvent) || e.code === 'Space') {
        space.current = false
        setMoving(false)
      }
    }
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', release)
    window.addEventListener('blur', release)
    return () => {
      resize.disconnect()
      el.removeEventListener('wheel', wheel)
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', release)
      window.removeEventListener('blur', release)
    }
  }, [board])
  function position(e: { clientX: number; clientY: number }) {
    const b = host.current!.getBoundingClientRect()
    return { x: e.clientX - b.x, y: e.clientY - b.y }
  }
  function down(e: ReactPointer<HTMLDivElement>) {
    if (e.button > 1 || drag.current) return
    const target = e.target as Element
    if (
      target.closest('[data-ui]') &&
      !(mode === 'text' && target.closest('.empty-board') && !target.closest('button'))
    )
      return
    interactionRevision.current++
    e.preventDefault()
    const regionHandle = target.closest<HTMLButtonElement>('[data-region-handle]')
    const region = regionHandle?.dataset.regionHandle
    if (regionHandle && !regionHandle.disabled && e.button === 0 && mode === 'select' && !space.current)
      regionHandle.focus({ preventScroll: true })
    else host.current?.focus({ preventScroll: true })
    const at = position(e),
      point = world(at, v)
    const element = target.closest<HTMLElement>('[data-item]')
    const origin = element ? board.items.find((i) => i.id === element.dataset.item) : undefined
    let type: Gesture['type'] = 'box',
      ids = e.shiftKey ? [...selected] : []
    const corner = target.closest<HTMLElement>('[data-corner]')?.dataset.corner
    if (space.current || mode === 'pan' || e.button === 1) type = 'pan'
    else if (refs.picking) {
      if (origin) {
        refs.toggle(origin.id)
        return
      }
      type = 'pan'
    } else if (mode === 'text') {
      addText(point)
      reset()
      return
    } else if (region && mode === 'select' && !e.altKey) {
      board.selectRegion(region)
      if (board.items.some((item) => item.region?.id === region && item.locked)) return
      type = 'region'
    } else if (origin && !e.altKey) {
      if (mode === 'connect' || target.closest('[data-port]')) {
        if (origin.clip) {
          board.select([origin.id])
          reset()
          return
        }
        if (origin.draft) {
          board.select([origin.id])
          refs.begin()
          return
        }
        type = 'line'
        ids =
          selected.length > 1 && selected.includes(origin.id)
            ? board.selected.filter((i) => isCanvasItemVisible(i) && !i.draft && !i.clip).map((i) => i.id)
            : [origin.id]
      } else if (corner) {
        type = 'size'
        ids = [origin.id]
      } else {
        type = 'move'
        ids = selected.includes(origin.id)
          ? e.shiftKey
            ? selected.filter((s) => s !== origin.id)
            : selected
          : [...ids, origin.id]
      }
      board.select(ids)
    }
    if ((type === 'move' && origin?.locked) || (type === 'move' && origin && !ids.includes(origin.id))) return
    const capture = type === 'pan' || type === 'box' ? host.current! : element || host.current!
    capture.setPointerCapture(e.pointerId)
    const routeKey = target.closest('[data-wire]')?.getAttribute('data-wire')
    drag.current = {
      type,
      at,
      pos: at,
      v,
      ids,
      region,
      origin,
      corner,
      free: e.shiftKey,
      ...(type === 'box' && {
        routes,
        hit: routeKey ? routes.find((r) => r.key === routeKey)?.edge : undefined,
        wiresOnly: e.altKey || (e.shiftKey && edges.length > 0),
        append: e.shiftKey,
      }),
    }
    setG(drag.current)
  }
  function motion(e: ReactPointer) {
    if (!drag.current) return
    const a = (drag.current = { ...drag.current, pos: position(e), free: e.shiftKey }),
      d = delta(a)
    if (a.type === 'pan') move({ ...a.v, x: a.v.x + d.x, y: a.v.y + d.y }, false)
    setG(a)
  }
  function end(e: ReactPointer, cancel = false) {
    const a = drag.current
    if (!a) return
    drag.current = undefined
    setG(undefined)
    if (cancel) {
      move(a.v, false)
      return
    }
    a.pos = position(e)
    const p = world(a.pos, a.v),
      d = delta(a)
    if (a.type === 'pan') move(view.current)
    else if (a.type === 'box') {
      if (Math.hypot(d.x, d.y) <= 3) {
        if (a.hit) {
          board.selectEdges([a.hit], a.append ? 'toggle' : 'replace')
          reset()
        } else if (!a.append) board.select([])
      } else {
        const picked = pickBox(
          board.items.filter(isCanvasItemVisible),
          a.routes ?? [],
          box(world(a.at, a.v), p),
          a.v.k,
          !!a.wiresOnly,
        )
        if (picked.edges.length || a.wiresOnly) {
          board.selectEdges(picked.edges, a.append ? 'add' : 'replace')
          reset()
        } else board.select([...a.ids, ...picked.ids])
      }
    } else if (a.type === 'line' && a.origin) {
      const point = { ...p, w: 1, h: 1 }
      // The folded card is a view of many members, never a link target.
      if (regions.some((r) => r.meta.collapsed && intersects(r.rect, point))) return
      const dest = [...board.items].reverse().find((i) => isCanvasItemVisible(i) && intersects(i, point))
      if (dest && dest.id !== a.origin.id) refs.link(a.origin.id, dest.id, a.ids)
      else if (!dest && Math.hypot(d.x, d.y) > 12) refs.create(a.ids, { x: p.x, y: p.y - 108 })
      else refs.begin()
    } else if (Math.abs(d.x) + Math.abs(d.y) > 2) {
      if (a.type === 'region' && a.region) {
        const next = moveRegion(board.items, a.region, { x: d.x / a.v.k, y: d.y / a.v.k })
        if (next !== board.items) board.edit(next)
      } else board.edit(board.items.map((i) => transform(a, i)))
    }
  }
  const items = useMemo(() => {
    if (g?.type === 'move' || g?.type === 'size') return scene.items.map((i) => transform(g, i))
    if (g?.type === 'region' && g.region) {
      const d = delta(g)
      return moveRegion(scene.items, g.region, { x: d.x / g.v.k, y: d.y / g.v.k })
    }
    return scene.items
  }, [g, scene.items])
  const { visibleItems, regions } = useMemo(() => projectRegions(items, v.k), [items, v.k])
  const coords = world({ x: 0, y: 0 }, v),
    viewport = { ...coords, w: size.w / v.k, h: size.h / v.k }
  const selectBox = g?.type === 'box' ? box(g.at, g.pos) : null
  const routes =
    g?.routes ??
    regionRoutes(
      items,
      regions,
      v.k,
      !!scene.links || mode === 'connect',
      refs.target?.id,
      refs.ids,
      edges,
      generationFrames,
    )
  const hitSet =
    selectBox && g && selectBox.w + selectBox.h > 3
      ? pickBox(visibleItems, routes, box(world(g.at, g.v), world(g.pos, g.v)), g.v.k, !!g.wiresOnly)
      : undefined
  const wireKeys = new Set([...(hitSet && !g?.append ? [] : edges), ...(hitSet?.edges ?? [])].map(edgeKey))
  const related = new Set(edges.flatMap((edge) => [edge.from, edge.to]))
  // Only the exposed layer gets a caption. A checker behind each transparent
  // foreground would obscure the other layers when the result is stacked.
  const captions = new Map<string, string>(),
    groups = new Map<string, Item[]>()
  const slot = (i: Item) => `${i.group}:${i.x}:${i.y}`
  for (const i of visibleItems)
    if (i.group) {
      const group = groups.get(i.group) ?? []
      group.push(i)
      groups.set(i.group, group)
      const id = captions.get(slot(i))
      if (!id || !selected.includes(id)) captions.set(slot(i), i.id)
    }
  // Keep the dots readable instead of showing a dense moiré when zoomed out.
  const scale = clamp(v.k, 0.75, 1.5) * 22
  return (
    <div
      ref={host}
      tabIndex={-1}
      aria-label="无限画布"
      className={`stage ${g?.type === 'region' ? 'grabbing' : moving || mode === 'pan' ? (g ? 'grabbing' : 'grabbable') : mode} ${over ? 'dragged' : ''} ${refs.picking ? 'choosing' : ''}`}
      style={{ backgroundSize: `${scale}px ${scale}px`, backgroundPosition: `${v.x}px ${v.y}px` }}
      onPointerDown={down}
      onPointerMove={motion}
      onPointerUp={(e) => end(e)}
      onPointerCancel={(e) => end(e, true)}
      onLostPointerCapture={(e) => end(e, true)}
      onContextMenu={(e) => {
        if (refs.picking || drag.current) return
        const target = e.target as Element
        const key = target.closest('[data-wire]')?.getAttribute('data-wire')
        const hit = routes.find((r) => r.key === key)
        if (!hit) {
          if (target.closest('[data-item], [data-region-handle], button, input, [data-ui]:not(.empty-board)'))
            return
          const point = world(position(e), view.current)
          if (generationFrames.some((f) => intersects(f, { ...point, w: 1, h: 1 }))) return
          e.preventDefault()
          interactionRevision.current++
          insertMenu({ x: e.clientX, y: e.clientY }, point)
          return
        }
        e.preventDefault()
        host.current?.focus({ preventScroll: true })
        reset()
        if (!wireKeys.has(hit.key)) board.selectEdges([hit.edge])
      }}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!host.current?.contains(e.relatedTarget as Node)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        drop([...e.dataTransfer.files], world(position(e), v))
      }}
    >
      <div
        className="world"
        style={
          { transform: `translate(${v.x}px,${v.y}px) scale(${v.k})`, '--inv': 1 / v.k } as React.CSSProperties
        }
      >
        {regions.map((region) =>
          !region.meta.collapsed && intersects(viewport, region.rect) ? (
            <RegionBounds key={region.meta.id} region={region} active={selectedRegion === region.meta.id} />
          ) : null,
        )}
        {generationFrames
          .filter((slot) => intersects(viewport, slot))
          .map((slot) => (
            <GenerationPlaceholder key={`${slot.key}:${slot.index}`} frame={slot} scale={v.k} />
          ))}
        <Wires
          routes={routes}
          selection={wireKeys}
          cut={cut}
          interactive={!refs.picking && !moving && mode !== 'text' && mode !== 'pan' && !g}
          refs={refs}
          scale={v.k}
          preview={
            g?.type === 'line'
              ? resolveIds(items, g.ids).map((i) => wire(outlet(i), world(g.pos, g.v)))
              : undefined
          }
        />
        {visibleItems
          .filter((i) => intersects(viewport, i, 130 / v.k))
          .map((i) => {
            const sel = hitSet
                ? hitSet.ids.includes(i.id) ||
                  (!!g?.append && !hitSet.edges.length && selected.includes(i.id))
                : selected.includes(i.id),
              info = i.media && meta.get(i.media)
            const refLabel = refs.labels.get(i.id),
              isTarget = refs.target?.id === i.id
            const candidate =
              g?.type === 'line' &&
              g.origin?.id !== i.id &&
              intersects(i, { ...world(g.pos, g.v), w: 1, h: 1 })
            return (
              <div
                key={i.id}
                data-item={i.id}
                data-wire-end={related.has(i.id) || undefined}
                data-alpha={
                  ((i.generation?.transparent || i.generation?.action === 'layers') &&
                    (!i.group || !groups.get(i.group)?.some((n) => n !== i && intersects(i, n)))) ||
                  undefined
                }
                className={`piece ${sel ? 'picked' : ''} ${i.locked ? 'fixed' : ''} ${refLabel ? 'has-ref' : ''} ${candidate || (refs.picking && isTarget) ? 'ref-receiver' : ''} ${refs.traced === i.id ? 'traced' : ''}`}
                onPointerEnter={() => {
                  if (refLabel && !drag.current) refs.trace(i.id)
                }}
                onPointerLeave={() => {
                  if (refs.traced === i.id) refs.trace(undefined)
                }}
                style={{ width: i.w, height: i.h, transform: `translate(${i.x}px,${i.y}px)` }}
                onDoubleClick={() => {
                  if (!refs.picking && mode === 'select') open(i)
                }}
                onKeyDown={(e) => {
                  if (refs.picking && ['Enter', ' '].includes(e.key)) {
                    e.preventDefault()
                    e.stopPropagation()
                    refs.toggle(i.id)
                  }
                }}
                tabIndex={refs.picking && !i.draft && !i.clip && !isTarget ? 0 : undefined}
                aria-label={refs.picking ? i.name : undefined}
              >
                {(i.media || i.draft) && i.w * v.k > 85 && (!i.group || captions.get(slot(i)) === i.id) && (
                  <div className="piece-title" style={{ width: i.w * v.k }}>
                    {i.locked ? (
                      <LockSimple />
                    ) : i.clip || i.video ? (
                      <VideoCamera />
                    ) : i.media ? (
                      <ImageSquare />
                    ) : (
                      <Sparkle />
                    )}
                    <span>{i.name}</span>
                    {info && i.w * v.k > 220 && (
                      <small>
                        {info.width} × {info.height}
                      </small>
                    )}
                  </div>
                )}
                {i.media && i.clip ? (
                  <>
                    <img src={asset(i.media, 'thumb')} alt={i.name} draggable={false} />
                    {!refs.picking && i.w * v.k > 50 && i.h * v.k > 50 && (
                      <button
                        data-ui
                        className="clip-play"
                        aria-label={`播放视频：${i.name}`}
                        onClick={() => open(i)}
                      >
                        <Play weight="fill" />
                      </button>
                    )}
                  </>
                ) : i.media ? (
                  <img
                    draggable={false}
                    alt={i.name}
                    src={asset(i.media, v.k * i.w < 300 ? 'thumb' : undefined)}
                    onError={(e) => {
                      if (e.currentTarget.src.includes('?thumb')) e.currentTarget.src = asset(i.media!)
                    }}
                  />
                ) : i.draft ? (
                  <DraftCard
                    node={i}
                    options={() => options(i)}
                    inputs={resolveIds(items, isTarget ? refs.ids : (i.inputs ?? [])).filter(
                      (n) => !n.hidden,
                    )}
                    begin={() => {
                      board.select([i.id])
                      refs.begin()
                    }}
                    scale={v.k}
                  />
                ) : (
                  <Note item={i} />
                )}
                {((refs.picking && isTarget) || (refLabel && (refs.picking || refs.sources.length > 1))) &&
                  i.w * v.k > 48 && (
                    <span className="input-badge">
                      {refs.picking && isTarget ? (i.media ? '底图 · 图1' : '目标') : refLabel}
                    </span>
                  )}
                {sel &&
                  !i.locked &&
                  selected.length === 1 &&
                  ['tl', 'tr', 'bl', 'br'].map((c) => (
                    <i
                      key={c}
                      className={'handle ' + c}
                      data-corner={c}
                      title={i.media ? '拖动等比缩放，按 Shift 自由变形' : '拖动修改大小'}
                    />
                  ))}
                {!refs.picking && !i.draft && !i.clip && (
                  <i
                    className={'port source-port ' + (mode === 'connect' || sel ? 'port-show' : '')}
                    data-port
                    title="拖到目标添加参考，拖到空白处创建生成框"
                  />
                )}
              </div>
            )
          })}
      </div>
      {regions.map((region) => (
        <RegionToolbar
          key={region.meta.id}
          board={board}
          region={region}
          selected={selected}
          active={selectedRegion === region.meta.id}
          view={v}
          size={size}
          interactive={!refs.picking && !moving && mode === 'select'}
          runGroup={runGroup}
        />
      ))}
      {selectBox && (
        <div
          className="marquee"
          style={{ left: selectBox.x, top: selectBox.y, width: selectBox.w, height: selectBox.h }}
        />
      )}
      {hitSet && selectBox && (hitSet.edges.length > 0 || g?.wiresOnly) && (
        <div
          className="wire-count"
          style={{
            left: Math.min(size.w - 114, selectBox.x + selectBox.w + 8),
            top: Math.max(8, selectBox.y - 27),
          }}
        >
          仅连线 · {wireKeys.size} 条
        </div>
      )}
      {!items.length && !generationFrames.length && (
        <div className="empty-board" data-ui>
          <MousePointer size={28} />
          <h2>从一张图，或一句话开始</h2>
          <p>拖入图片，按 Ctrl + V 粘贴，或在下方描述想法</p>
          <button className="btn" onClick={pick}>
            <UploadSimple />
            导入图片
          </button>
        </div>
      )}
      {mode === 'connect' && !refs.picking && (
        <div className="mode-note">
          <LinkSimple /> 从参考图拖向目标 · 选线按 Delete 断开 · Alt 拖框只选线
        </div>
      )}
      {over && <div className="drop-hint">松开以放到画布</div>}
      <Minimap
        items={visibleItems}
        regions={regions}
        selected={selected}
        selectedRegion={selectedRegion}
        frames={generationFrames}
        view={v}
        area={editingArea(size.w, size.h)}
        compact={size.w <= 1010}
        move={move}
        zoom={zoom}
        fit={overview}
        begin={() => {
          if (drag.current) return false
          interactionRevision.current++
          return true
        }}
      />
      <div className="zoom float row" data-ui>
        <Tool label="缩小 (−)" onClick={() => zoom(0.8)}>
          <Minus />
        </Tool>
        <button className="scale" title="还原到 100%" onClick={() => zoom(0)}>
          {Math.round(v.k * 100)}%
        </button>
        <Tool label="放大 (+)" onClick={() => zoom(1.25)}>
          <Plus />
        </Tool>
        <b className="divider" />
        <Tool label="适应画布 (Shift + 1)" onClick={() => frame()}>
          <ArrowsOutSimple />
        </Tool>
      </div>
    </div>
  )
}
