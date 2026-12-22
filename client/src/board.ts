import type { Drawing, Item, Job, Media, Project, Scene, View, VideoDraft } from '../../shared/types.ts'
import { isRegionCollapsed } from '../../shared/regions.ts'
import { putProject, RequestError, message } from './api.ts'
import { edgeKey, type Edge } from './wire-geometry.ts'
import { freeGrid, generationGrid, packGrid } from './generation-grid.ts'
import { uuid } from './uuid.ts'

export type Point = { x: number; y: number }
export type Rect = Point & { w: number; h: number }
type Size = { width: number; height: number }
type GenerationState = 'submitting' | 'pending' | 'running' | 'ready'
export type GenerationFrame = Rect & {
  key: string
  index: number
  count: number
  status: GenerationState
  isVideo?: boolean
  progress?: number
  sources: readonly string[]
  columns?: number
}
export type GenerationLayout = {
  viewport?: Rect
  media?: ReadonlyMap<string, Size>
}
export const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x))
export const world = (p: Point, v: View) => ({ x: (p.x - v.x) / v.k, y: (p.y - v.y) / v.k })
export const zoomAt = (v: View, p: Point, k: number) => {
  k = clamp(k, 0.04, 6)
  const a = world(p, v)
  return { x: p.x - a.x * k, y: p.y - a.y * k, k }
}
export function reflow(v: View, old: { w: number; h: number }, next: { w: number; h: number }) {
  // Scale from one usable viewport to the other, not from the whole window.
  // Reversing the resize must restore the same world focus and zoom.
  const horizontal = Math.max(50, next.w - 190) / Math.max(50, old.w - 190)
  const vertical = Math.max(50, next.h - 142) / Math.max(50, old.h - 142)
  const ratio = Math.abs(Math.log(horizontal)) >= Math.abs(Math.log(vertical)) ? horizontal : vertical
  const target = { x: old.w / 2, y: old.h / 2 + 29 }
  const resized = zoomAt(v, target, v.k * ratio)
  return { ...resized, x: resized.x + (next.w - old.w) / 2, y: resized.y + (next.h - old.h) / 2 }
}
export function bounds(items: Rect[]): Rect {
  if (!items.length) return { x: 0, y: 0, w: 0, h: 0 }
  const x = Math.min(...items.map((i) => i.x)),
    y = Math.min(...items.map((i) => i.y))
  return {
    x,
    y,
    w: Math.max(...items.map((i) => i.x + i.w)) - x,
    h: Math.max(...items.map((i) => i.y + i.h)) - y,
  }
}
export function fit(items: Rect[], width: number, height: number, max = 1.1): View {
  const box = bounds(items)
  const k = items.length
    ? clamp(Math.min((width - (width > 720 ? 190 : 100)) / box.w, (height - 142) / box.h), 0.04, max)
    : 1
  return { k, x: width / 2 - (box.x + box.w / 2) * k, y: height / 2 + 29 - (box.y + box.h / 2) * k }
}
export const intersects = (a: Rect, b: Rect, gap = 0) =>
  a.x + a.w + gap > b.x && a.y + a.h + gap > b.y && a.x < b.x + b.w + gap && a.y < b.y + b.h + gap

export function revealGeneration(view: View, area: Rect, frames: (Rect & { key?: string })[]) {
  const project = (frame: Rect) => ({
    x: frame.x * view.k + view.x,
    y: frame.y * view.k + view.y,
    w: frame.w * view.k,
    h: frame.h * view.k,
  })
  const distance = (frame: Rect) => {
    const box = project(frame)
    return (box.x + box.w / 2 - area.x - area.w / 2) ** 2 + (box.y + box.h / 2 - area.y - area.h / 2) ** 2
  }
  const closest = [...frames].sort((a, b) => distance(a) - distance(b))[0]
  if (!closest) return view
  // A single job is one visual unit. Different generators can be far apart:
  // never zoom the whole board out just to reveal unrelated batches.
  const frame = bounds(frames.filter((slot) => slot.key === closest.key))
  const box = project(frame),
    tile = project(closest)
  if (
    Math.max(tile.w, tile.h) >= 84 &&
    Math.min(tile.w, tile.h) >= 24 &&
    box.x >= area.x - 1 &&
    box.y >= area.y - 1 &&
    box.x + box.w <= area.x + area.w + 1 &&
    box.y + box.h <= area.y + area.h + 1
  )
    return view
  const readable = Math.min(
    1,
    Math.max(92 / Math.max(closest.w, closest.h), 26 / Math.min(closest.w, closest.h)),
  )
  const k = clamp(Math.min(Math.max(view.k, readable), area.w / frame.w, area.h / frame.h), 0.04, 6)
  const marginX = Math.max(0, area.w - frame.w * k)
  const marginY = Math.max(0, area.h - frame.h * k)
  const initial = k === view.k ? view : zoomAt(view, { x: area.x + area.w / 2, y: area.y + area.h / 2 }, k)
  const x = clamp(initial.x + frame.x * k, area.x, area.x + marginX) - frame.x * k
  const y = clamp(initial.y + frame.y * k, area.y, area.y + marginY) - frame.y * k
  return { x, y, k }
}

function imageSize({ width, height }: Size, maxW = 480, maxH = 420) {
  const k = Math.min(maxW / width, maxH / height)
  return { w: Math.max(1, Math.round(width * k)), h: Math.max(1, Math.round(height * k)) }
}

function estimatedSize(input: Job['input'], items: Item[], media?: ReadonlyMap<string, Size>): Size {
  if (input.target) return input.target
  const parse = (text: string, divider: string) => {
    const [width, height, extra] = text.split(divider).map(Number)
    return width > 0 && height > 0 && Number.isFinite(width + height) && extra === undefined
      ? { width, height }
      : undefined
  }
  const specified = parse(input.pixels ?? '', 'x') ?? parse(input.ratio, ':')
  if (specified) return specified
  if (input.channel === 'preview' && input.action === 'create') return { width: 3, height: 2 }
  // Where a tool edits an existing image, prefer its original aspect, not its potentially stretched node.
  const source = items.find((item) => item.media === input.refs[0] && item.media)
  return (
    media?.get(input.refs[0]) ?? (source && { width: source.w, height: source.h }) ?? { width: 1, height: 1 }
  )
}

function clearToRight(rect: Rect, obstacles: Rect[]) {
  const result = { ...rect }
  for (const item of [...obstacles].sort((a, b) => a.x - b.x || a.w - b.w))
    if (intersects(result, item, 38)) result.x = item.x + item.w + 68
  return result
}

function inViewport(size: Pick<Rect, 'w' | 'h'>, viewport: Rect, obstacles: Rect[], near: Point) {
  const w = viewport.w - size.w,
    h = viewport.h - size.h
  if (w < 0 || h < 0) return
  const gap = clamp(viewport.w / 70, 6, 38)
  const nearby = obstacles.filter((item) => intersects(item, viewport, gap))
  const candidates = [0, 0.25, 0.5, 0.75, 1].flatMap((x) =>
    [0, 0.25, 0.5, 0.75, 1].map((y) => ({ ...size, x: viewport.x + w * x, y: viewport.y + h * y })),
  )
  candidates.push({
    ...size,
    x: clamp(near.x - size.w / 2, viewport.x, viewport.x + w),
    y: clamp(near.y - size.h / 2, viewport.y, viewport.y + h),
  })
  const distance = (rect: Rect) => (rect.x + rect.w / 2 - near.x) ** 2 + (rect.y + rect.h / 2 - near.y) ** 2
  return candidates
    .sort((a, b) => distance(a) - distance(b))
    .find((rect) => nearby.every((item) => !intersects(rect, item, gap)))
}

function planGeneration(
  input: Job['input'],
  items: Item[],
  reserved: Rect[],
  layout: GenerationLayout,
): GenerationFrame[] {
  const count = input.action === 'layers' ? 1 : clamp(input.count, 1, 15)
  const sourceIds = new Set(input.sources)
  const sources = [...sourceIds]
  const anchors = items.filter((item) => sourceIds.has(item.id) && !item.hidden && !isRegionCollapsed(item))
  const near = bounds(anchors.length ? anchors : items)
  const size = imageSize(
    estimatedSize(input, items, layout.media),
    Math.min(480, (layout.viewport?.w ?? Infinity) * 0.87),
    Math.min(420, (layout.viewport?.h ?? Infinity) * 0.87),
  )
  const base = { x: near.x + near.w + (items.length ? 68 : 0), y: near.y, ...size }
  const obstacles: Rect[] = [...items, ...reserved]
  const viewport = layout.viewport
  const nearVisible = viewport && anchors.length && intersects(near, viewport)
  if (count > 1) {
    const grid = generationGrid(count, viewport)
    const cells = packGrid(Array(count).fill(size), grid)
    const box = bounds(cells)
    const anchor = anchors.find((i) => i.draft) ?? (anchors.length ? near : undefined)
    const at = anchor
      ? { x: anchor.x + anchor.w + 68, y: anchor.y }
      : viewport
        ? { x: viewport.x + (viewport.w - box.w) / 2, y: viewport.y + (viewport.h - box.h) / 2 }
        : base
    const origin = freeGrid({ ...box, x: at.x, y: at.y }, obstacles, anchor)
    return cells.map((cell, index): GenerationFrame => ({
      ...cell,
      x: origin.x + cell.x,
      y: origin.y + cell.y,
      key: input.key,
      index,
      count,
      status: 'submitting',
      sources,
      columns: grid.columns,
    }))
  }
  const target =
    viewport &&
    (nearVisible
      ? { x: base.x + size.w / 2, y: base.y + size.h / 2 }
      : { x: viewport.x + viewport.w / 2, y: viewport.y + viewport.h / 2 })
  const fallback =
    target && !nearVisible ? { x: target.x - size.w / 2, y: target.y - size.h / 2, ...size } : base
  const visible = viewport && target && inViewport(size, viewport, obstacles, target)
  const rect = visible || clearToRight(fallback, obstacles)
  return [
    {
      ...rect,
      key: input.key,
      index: 0,
      count,
      status: 'submitting',
      sources,
      ...(input.video ? { isVideo: true } : {}),
    },
  ]
}

// Preserve reserved indices if a sibling failed. For a complete grid, shrink
// the tracks to the real image sizes, e.g. when a relay returns all portraits.
function settleGrid(
  input: Job['input'],
  slots: GenerationFrame[] | undefined,
  entries: { m: Media; index: number }[],
  items: Item[],
  occupied: Rect[],
) {
  const reserved = slots?.length ? slots : planGeneration(input, items, occupied.slice(items.length), {})
  const first = reserved[0]
  const grid = generationGrid(input.count)
  grid.columns = first.columns ?? grid.columns
  const sizes = entries.map(({ m }) => imageSize(m, first.w, first.h))
  const complete = entries.length === input.count && entries.every(({ index }, i) => index === i)
  const cells = complete ? packGrid(sizes, grid) : packGrid(Array(input.count).fill(first), grid)
  const anchor = cells[first.index]
  const origin = { x: first.x - anchor.x, y: first.y - anchor.y }
  const at = freeGrid(
    { ...bounds(cells), ...origin },
    occupied,
    items.find((i) => input.sources.includes(i.id)),
  )
  return entries.map(({ index }, i) => ({ x: at.x + cells[index].x, y: at.y + cells[index].y, ...sizes[i] }))
}
export const hasPath = (items: Item[], from: string, target: string): boolean => {
  const graph = new Map(items.map((i) => [i.id, i.inputs || []])),
    seen = new Set<string>(),
    queue = [from]
  while (queue.length) {
    const id = queue.pop()!
    if (id === target) return true
    if (!seen.has(id)) {
      seen.add(id)
      queue.push(...(graph.get(id) || []))
    }
  }
  return false
}
export function arrange(
  media: Media[],
  items: Item[],
  sources: string[],
  point?: Point,
  stack = false,
): Item[] {
  const anchors = resolveIds(items, [...new Set(sources)]),
    near = bounds(anchors.length ? anchors : items)
  const parents = anchors.map((item) => item.id)
  const group = stack ? uuid() : undefined
  const columns = stack ? 1 : Math.min(3, Math.ceil(Math.sqrt(media.length)))
  const sizes = media.map((m) => imageSize(m))
  const dx = Math.max(...sizes.map((i) => i.w)) + 40,
    dy = Math.max(...sizes.map((i) => i.h)) + 56
  let x = point ? point.x - sizes[0].w / 2 : near.x + near.w + (items.length ? 68 : 0),
    y = point ? point.y - sizes[0].h / 2 : near.y
  if (!point) {
    const rect = {
      x,
      y,
      w: dx * columns - 40,
      h: stack ? dy - 56 : dy * Math.ceil(media.length / columns) - 56,
    }
    for (const item of [...items].sort((a, b) => a.x - b.x))
      if (intersects(rect, item, 38)) rect.x = item.x + item.w + 68
    x = rect.x
  }
  return media.map((m, i) => ({
    id: uuid(),
    name: m.name.replace(/\.[^.]*$/, ''),
    x: x + (i % columns) * dx,
    y: y + (stack ? 0 : Math.floor(i / columns) * dy),
    ...sizes[i],
    media: m.id,
    ...(m.mime === 'video/mp4' ? { clip: true as const } : {}),
    parents,
    group,
  }))
}
type Snapshot = {
  doc: Project
  generationFrames: GenerationFrame[]
  selected: string[]
  selectedRegion?: string
  edges: Edge[]
  status: 'saved' | 'saving' | 'error' | 'conflict'
  error: string
  undo: boolean
  redo: boolean
}
export class Board {
  state: Snapshot
  private generation = new Map<string, GenerationFrame[]>()
  private past: Item[][] = []
  private future: Item[][] = []
  private listeners = new Set<() => void>()
  private timer?: ReturnType<typeof setTimeout>
  private pending?: Promise<void>
  private serial = 0
  private written = 0
  private write: (p: Project) => Promise<Project>
  constructor(doc: Project, write = putProject) {
    this.state = {
      doc,
      generationFrames: [],
      selected: [],
      edges: [],
      status: 'saved',
      error: '',
      undo: false,
      redo: false,
    }
    this.write = write
  }
  get = () => this.state
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  get items() {
    return this.state.doc.scene.items
  }
  get selected() {
    if (!this.state.selected.length) return []
    const byId = new Map(this.items.map((item) => [item.id, item]))
    return this.state.selected.map((id) => byId.get(id)).filter((i): i is Item => !!i)
  }
  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch, undo: !!this.past.length, redo: !!this.future.length }
    for (const fn of this.listeners) fn()
  }
  private nodeSelection(items: Item[], ids: string[]) {
    if (!ids.length) return []
    const visible = new Set(items.filter((item) => !isRegionCollapsed(item)).map((item) => item.id))
    return [...new Set(ids)].filter((id) => visible.has(id))
  }
  select(ids: string[]) {
    this.update({ selected: this.nodeSelection(this.items, ids), selectedRegion: undefined, edges: [] })
  }
  selectRegion(id?: string) {
    const selectedRegion = id && this.items.some((item) => item.region?.id === id) ? id : undefined
    this.update({ selected: [], selectedRegion, edges: [] })
  }
  selectEdges(edges: Edge[], mode: 'replace' | 'add' | 'toggle' = 'replace') {
    const selected = new Map((mode === 'replace' ? [] : this.state.edges).map((e) => [edgeKey(e), e]))
    for (const { from, to, kind } of edges) {
      if (kind === 'generation') continue
      const edge = { from, to, kind },
        k = edgeKey(edge)
      if (mode === 'toggle' && selected.has(k)) selected.delete(k)
      else selected.set(k, edge)
    }
    this.update({ selected: [], selectedRegion: undefined, edges: [...selected.values()] })
  }
  disconnect(edges = this.state.edges) {
    const targets = new Map<string, Edge[]>()
    for (const e of edges) {
      if (e.kind === 'generation') continue
      const list = targets.get(e.to) ?? []
      list.push(e)
      targets.set(e.to, list)
    }
    let changed = 0,
      locked = 0
    const items = this.items.map((item) => {
      const list = targets.get(item.id)
      if (!list || item.hidden) return item
      if (item.locked) {
        locked += list.length
        return item
      }
      const muted = new Set(item.mutedParents)
      const inputs = new Set(item.inputs)
      let dirty = false
      for (const { from, kind } of list) {
        const parent = item.parents?.includes(from)
        if (kind === 'input' ? !inputs.delete(from) : !parent || muted.has(from)) continue
        if (parent) muted.add(from)
        dirty = true
        changed++
      }
      return dirty
        ? {
            ...item,
            inputs: item.inputs ? [...inputs] : undefined,
            mutedParents: muted.size ? [...muted] : undefined,
          }
        : item
    })
    if (changed) this.edit(items, [])
    return { changed, locked }
  }
  change(patch: Partial<Scene>, title = this.state.doc.title) {
    const doc = this.state.doc
    this.serial++
    this.update({
      doc: { ...doc, title, scene: { ...doc.scene, ...patch } },
      status: this.state.status === 'conflict' ? 'conflict' : 'saving',
    })
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.flush().catch(() => {})
    }, 420)
  }
  async flush(): Promise<void> {
    clearTimeout(this.timer)
    if (this.state.status === 'conflict') throw Error(this.state.error)
    if (this.pending) return this.pending
    if (this.serial === this.written) return
    this.pending = this.drain()
    try {
      await this.pending
    } finally {
      this.pending = undefined
    }
  }
  private async drain() {
    try {
      while (this.serial !== this.written) {
        const n = this.serial,
          saved = await this.write(this.state.doc)
        this.written = n
        this.update({
          doc: { ...this.state.doc, rev: saved.rev, updated: saved.updated },
          status: this.serial === n ? 'saved' : 'saving',
          error: '',
        })
      }
    } catch (e) {
      this.update({
        status: e instanceof RequestError && e.status === 409 ? 'conflict' : 'error',
        error: message(e),
      })
      throw e
    }
  }
  edit(items: Item[], ids = this.state.selected, extra: Partial<Scene> = {}) {
    this.past = [...this.past.slice(-59), this.items]
    this.future = []
    const selected = this.nodeSelection(items, ids),
      region = this.state.selectedRegion
    this.update({
      selected,
      selectedRegion:
        !selected.length && region && items.some((i) => i.region?.id === region) ? region : undefined,
      edges: [],
    })
    this.change({ ...extra, items })
  }
  // Only adopt a contiguous run of Agent edits. Never replace pending local changes,
  // a separate browser's edits, or an already newer snapshot. No echo PUT is needed.
  receiveAgent(doc: Project, base: number) {
    const state = this.state
    if (
      state.status !== 'saved' ||
      this.pending ||
      doc.id !== state.doc.id ||
      state.doc.rev < base ||
      state.doc.rev >= doc.rev
    )
      return false
    this.past = [...this.past.slice(-59), this.items]
    this.future = []
    this.update({ doc, selected: this.nodeSelection(doc.scene.items, state.selected) })
    return true
  }
  history(forward = false) {
    const src = forward ? this.future : this.past,
      dst = forward ? this.past : this.future
    const items = src.pop()
    if (!items) return
    dst.push(this.items)
    const layer = this.selected.length === 1 ? this.selected[0] : undefined,
      region = this.state.selectedRegion
    this.update({
      selected: layer?.group
        ? this.nodeSelection(
            items.filter((i) => i.group === layer.group),
            [layer.id],
          )
        : [],
      selectedRegion: region && items.some((i) => i.region?.id === region) ? region : undefined,
      edges: [],
    })
    this.change({ items })
  }
  patch(fn: (i: Item) => Partial<Item>, ids = this.state.selected) {
    this.edit(this.items.map((i) => (ids.includes(i.id) ? { ...i, ...fn(i) } : i)))
  }
  remove() {
    if (this.state.edges.length) {
      this.disconnect()
      return
    }
    const ids = new Set(this.selected.filter((i) => !i.locked).map((i) => i.id))
    if (ids.size)
      this.edit(
        this.items
          .filter((i) => !ids.has(i.id))
          .map((i) => ({
            ...i,
            parents: i.parents?.filter((id) => !ids.has(id)),
            mutedParents: i.mutedParents?.filter((id) => !ids.has(id)),
            inputs: i.inputs?.filter((id) => !ids.has(id)),
          })),
        [],
      )
  }
  duplicate() {
    const source = this.selected
    const remap = new Map(source.map((i) => [i.id, uuid()]))
    const mapped = (id: string) => remap.get(id) ?? id
    const copied = source.map((i) => ({
      ...i,
      x: i.x + 36,
      y: i.y + 36,
      id: mapped(i.id),
      inputs: i.inputs?.map(mapped),
      mentions: i.mentions?.map((mention) => ({ ...mention, itemId: mapped(mention.itemId) })),
      parents: i.parents?.map(mapped),
      mutedParents: i.mutedParents?.map(mapped),
      group: undefined,
      region: undefined,
      locked: false,
    }))
    if (copied.length)
      this.edit(
        [...this.items, ...copied],
        copied.map((i) => i.id),
      )
  }
  inputs(target: Item, ids: string[]) {
    const issue = inputError(this.items, target, ids)
    if (issue) throw Error(issue)
    const hidden = (target.inputs ?? []).filter((id) => !ids.includes(id) && target.parents?.includes(id))
    this.edit(
      this.items.map((i) =>
        i.id === target.id
          ? {
              ...i,
              inputs: ids,
              mutedParents: hidden.length
                ? [...new Set([...(i.mutedParents ?? []), ...hidden])]
                : i.mutedParents,
            }
          : i,
      ),
      [target.id],
      { links: true },
    )
  }
  connect(source: string, target: string) {
    const node = this.items.find((n) => n.id === target)
    if (!node) return false
    const ids = toggleId(node.inputs || [], source)
    if (inputError(this.items, node, ids)) return false
    this.inputs(node, ids)
    return true
  }
  draft(ids: string[], prompt: string, point?: Point, drawing?: Drawing, video?: VideoDraft) {
    const selected = resolveIds(this.items, ids)
    const near = bounds(selected.length ? selected : this.items)
    const node: Item = {
      id: uuid(),
      name: `${video ? '视频生成框' : '生成框'} ${1 + this.items.filter((i) => i.draft && !!i.video === !!video).length}`,
      draft: true,
      ...(video ? { video } : { drawing }),
      inputs: ids,
      prompt,
      x: point?.x ?? near.x + near.w + 170,
      y: point?.y ?? near.y + near.h / 2 - 108,
      w: video ? 360 : 324,
      h: 216,
    }
    if (!point)
      for (const other of [...this.items].sort((a, b) => a.x - b.x))
        if (intersects(node, other, 54)) node.x = other.x + other.w + 170
    const issue = inputError(this.items, node, ids)
    if (issue) throw Error(issue)
    this.edit([...this.items, node], [node.id], { links: true })
    return node
  }
  add(media: Media[], sources: string[] = [], at?: Point) {
    if (!media.length) return []
    const group = arrange(media, this.items, sources, at)
    this.edit(
      [...this.items, ...group],
      group.map((i) => i.id),
    )
    return group
  }
  private publishGeneration() {
    this.update({ generationFrames: [...this.generation.values()].flat() })
  }
  reserveGeneration(inputs: Job['input'][], layout: GenerationLayout = {}) {
    const fresh: GenerationFrame[] = []
    const occupied = [...this.generation.values()].flat()
    for (const input of inputs) {
      if (input.project !== this.state.doc.id || this.generation.has(input.key)) continue
      const frames = planGeneration(input, this.items, occupied, layout)
      this.generation.set(input.key, frames)
      occupied.push(...frames)
      fresh.push(...frames)
    }
    if (fresh.length) this.publishGeneration()
    return fresh
  }
  trackGeneration(jobs: Job[], layout: GenerationLayout = {}) {
    const active = jobs.filter(
      (job) =>
        job.input.project === this.state.doc.id && (job.status === 'pending' || job.status === 'running'),
    )
    const occupied = [...this.generation.values()].flat()
    let changed = false
    for (const job of active) {
      const key = job.input.key
      const prev = this.generation.get(key)
      const slots = prev ?? planGeneration(job.input, this.items, occupied, layout)
      const results = new Map(job.results.map((result) => [result.index, result]))
      const next = slots.flatMap((slot): GenerationFrame[] => {
        const result = results.get(slot.index)
        if (result && !result.media.length) return []
        const status: GenerationState = result?.media.length
          ? 'ready'
          : job.status === 'running'
            ? 'running'
            : 'pending'
        return [
          slot.status === status && slot.progress === job.progress
            ? slot
            : { ...slot, status, ...(job.progress === undefined ? {} : { progress: job.progress }) },
        ]
      })
      if (!prev || next.length !== prev.length || next.some((slot, i) => slot !== prev[i])) {
        this.generation.set(key, next)
        changed = true
      }
      if (!prev) occupied.push(...next)
    }
    if (changed) this.publishGeneration()
  }
  clearGeneration(keys: string[]) {
    const removed = keys.map((key) => this.generation.delete(key))
    if (removed.includes(true)) this.publishGeneration()
  }
  receive(job: Job, restoreResult = false) {
    const { received = [] } = this.state.doc.scene
    if (job.input.project !== this.state.doc.id || job.status === 'running' || job.status === 'pending')
      return []
    const { sources, project, key, videoConfirmed: _, ...generation } = job.input,
      stack = generation.action === 'layers'
    const slots = this.generation.get(key)
    const finish = () => this.clearGeneration([key])
    if (received.includes(job.id) && !(restoreResult && (stack || generation.video))) {
      finish()
      return []
    }
    const entries = [...job.results]
      .sort((a, b) => a.index - b.index)
      .flatMap((o) => o.media.map((m, offset) => ({ m, index: o.index, offset })))
    const media = entries.map((entry) => entry.m)
    if (
      !media.length ||
      (stack &&
        (job.status !== 'done' ||
          job.results.length !== 1 ||
          job.results[0].error ||
          media.length < 2 ||
          media.length > 6 ||
          media.some(
            (m) => m.width !== media[0].width || m.height !== media[0].height || m.mime !== 'image/png',
          )))
    ) {
      finish()
      return []
    }
    // If the user moved another node into a reservation, protect it rather than cover it.
    // Additional media from one result get a fresh nearby location; layers intentionally share one rect.
    const occupied: Rect[] = [
      ...this.items,
      ...this.state.generationFrames.filter((slot) => slot.key !== key),
    ]
    const grid =
      !stack && generation.count > 1 && entries.every((e) => !e.offset)
        ? settleGrid(job.input, slots, entries, this.items, occupied)
        : undefined
    let layerRect: Rect | undefined
    const group = arrange(media, this.items, sources, undefined, stack).map((i, n) => {
      const { m, index, offset } = entries[n]
      const slot = slots?.find((slot) => slot.index === index)
      const intended =
        slot && (!offset || stack) ? { x: slot.x, y: slot.y, ...imageSize(m, slot.w, slot.h) } : i
      let location: Rect = grid?.[n] ?? i
      if (!grid && (slots || this.state.generationFrames.length)) {
        const surrounding = [
          ...occupied,
          ...(slots?.filter((slot) => slot.index !== index || !!offset) ?? []),
        ]
        const settled = surrounding.some((item) => intersects(intended, item))
          ? clearToRight(intended, surrounding)
          : intended
        location = (stack ? layerRect : undefined) ?? settled
        occupied.push(location)
        if (stack) layerRect = location
      }
      const { x, y, w, h } = location
      return {
        ...i,
        x,
        y,
        w,
        h,
        name: generation.video
          ? `视频 · ${generation.prompt.slice(0, 24)}`
          : generation.target
            ? `${generation.action === 'outpaint' ? 'AI 扩边' : '模型超分'} · ${m.width} × ${m.height}`
            : generation.action === 'svg'
              ? m.mime === 'image/svg+xml'
                ? '分层设计 · SVG'
                : '设计预览 · PNG'
              : stack
                ? n === 0
                  ? '背景'
                  : generation.layers?.[n - 1] || `前景 ${n}`
                : `${generation.prompt.slice(0, 24) || i.name}${media.length > 1 ? ' · ' + (n + 1) : ''}`,
        task: job.id,
        prompt: generation.prompt,
        model: job.model,
        generation,
      }
    })
    const edges = this.state.edges
    this.edit([...this.items, ...group], this.state.selected, {
      received: [...received.filter((id) => id !== job.id).slice(-499), job.id],
    })
    if (edges.length) this.selectEdges(edges)
    finish()
    return group
  }
}

export function toggleId(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id]
}
export function resolveIds(items: Item[], ids: string[]) {
  const map = new Map(items.map((item) => [item.id, item]))
  return ids.map((id) => map.get(id)).filter((i): i is Item => !!i)
}
export function inputError(items: Item[], target: Item | undefined, ids: string[]) {
  if (target?.locked) return '先解锁目标，再修改参考'
  if (target?.clip) return '成片不能作为输入目标，请新建视频生成框'
  if (ids.length + Number(!!target && !target.draft) > 16) return '最多连接 16 个参考元素，含目标底图或文字'
  const resolved = resolveIds(items, ids)
  if (resolved.length !== ids.length || resolved.some((i) => i.draft || i.clip))
    return '请选择图片或文字作为来源'
  if (new Set(ids).size !== ids.length) return '同一参考不能重复加入'
  if (resolved.some((i) => i.id === target?.id)) return '当前目标不能引用自己'
  if (target && ids.some((id) => hasPath(items, id, target.id))) return '这条连线会造成循环，请换一个来源'
  return ''
}
export function references(items: Item[], picked: Item[], pending?: string[]) {
  const target = picked.length === 1 ? picked[0] : undefined
  const links = target
    ? [...(target.draft ? [] : [target]), ...resolveIds(items, pending ?? target.inputs ?? [])]
    : pending
      ? resolveIds(items, pending)
      : picked
  return links.filter((i) => !i.draft && !i.hidden && !i.clip)
}
