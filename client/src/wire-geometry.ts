import type { Item } from '../../shared/types.ts'
import type { GenerationFrame, Point, Rect } from './board.ts'

export type Edge = { from: string; to: string; kind: 'input' | 'history' | 'generation' }
type Segment = readonly [Point, Point, Point, Point]
// Multi-row routes have a lead-in and a tail. The middle cubic remains the
// scissors anchor; rendering and hit tests include the whole path.
export type Curve = Segment & { lead?: Segment; tail?: Segment }
export type Route = {
  key: string
  edge: Edge
  curve: Curve
  tag: Point
  room: boolean
  locked: boolean
  title: string
}
export const edgeKey = ({ from, to, kind }: Edge) => JSON.stringify([from, to, kind])
const arc = ([, b, c, d]: Segment) => ` C${b.x},${b.y} ${c.x},${c.y} ${d.x},${d.y}`
export function pathOf(curve: Curve) {
  const { lead, tail } = curve
  const start = lead?.[0] ?? curve[0]
  return `M${start.x},${start.y}` + (lead ? arc(lead) : '') + arc(curve) + (tail ? arc(tail) : '')
}
const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
export function halves([a, b, c, d]: Curve): [Curve, Curve] {
  const p = mid(a, b),
    q = mid(b, c),
    r = mid(c, d),
    u = mid(p, q),
    v = mid(q, r),
    s = mid(u, v)
  return [
    [a, p, u, s],
    [s, v, r, d],
  ]
}

// Subdivide only where the convex hull crosses the marquee. Bounded by a fraction of
// a screen pixel, independent of zoom, and not by a fixed number of samples per edge.
export function crosses(curve: Curve, rect: Rect, scale: number) {
  const margin = 1.5 / scale,
    x0 = rect.x - margin,
    x1 = rect.x + rect.w + margin,
    y0 = rect.y - margin,
    y1 = rect.y + rect.h + margin
  function visit(segment: Curve, depth: number): boolean {
    const [a, b, c, d] = segment
    const left = Math.min(a.x, b.x, c.x, d.x),
      top = Math.min(a.y, b.y, c.y, d.y),
      right = Math.max(a.x, b.x, c.x, d.x),
      bottom = Math.max(a.y, b.y, c.y, d.y)
    if (right < x0 || left > x1 || bottom < y0 || top > y1) return false
    if (
      (a.x >= x0 && a.x <= x1 && a.y >= y0 && a.y <= y1) ||
      (d.x >= x0 && d.x <= x1 && d.y >= y0 && d.y <= y1)
    )
      return true
    if (depth >= 32 || Math.max(right - left, bottom - top) * scale <= 0.35) return true
    const [l, r] = halves(segment)
    return visit(l, depth + 1) || visit(r, depth + 1)
  }
  return visit(curve, 0) || (!!curve.lead && visit(curve.lead, 0)) || (!!curve.tail && visit(curve.tail, 0))
}

function horizontal(a: Item, b: Item) {
  const dx = Math.abs(b.x + b.w / 2 - a.x - a.w / 2) - (a.w + b.w) / 2
  const dy = Math.abs(b.y + b.h / 2 - a.y - a.h / 2) - (a.h + b.h) / 2
  return dx >= dy
}

export function route(a: Item, b: Item, kind: Edge['kind'], index: number, count: number, k: number): Route {
  const x = horizontal(a, b)
  const sign = (x ? b.x + b.w / 2 - a.x - a.w / 2 : b.y + b.h / 2 - a.y - a.h / 2) >= 0 ? 1 : -1
  const offset = (index + 1) / (count + 1)
  const start = x
    ? { x: a.x + (sign > 0 ? a.w : 0), y: a.y + a.h / 2 }
    : { x: a.x + a.w / 2, y: a.y + (sign > 0 ? a.h : 0) }
  const end = x
    ? { x: b.x + (sign < 0 ? b.w : 0) - (sign * 5) / k, y: b.y + b.h * offset }
    : { x: b.x + b.w * offset, y: b.y + (sign < 0 ? b.h : 0) - (sign * 5) / k }
  const span = Math.abs(x ? end.x - start.x : end.y - start.y),
    d = Math.max(14 / k, span * 0.48) * sign
  const dx = x ? d : 0,
    dy = x ? 0 : d
  const edge = { from: a.id, to: b.id, kind }
  return {
    edge,
    key: edgeKey(edge),
    locked: !!b.locked,
    title: `${a.name} → ${b.name}`,
    curve: [start, { x: start.x + dx, y: start.y + dy }, { x: end.x - dx, y: end.y - dy }, end],
    tag: { x: end.x - (x ? (sign * 23) / k : 0), y: end.y - (x ? 0 : (sign * 23) / k) },
    room: span * k > 52 && ((x ? b.h : b.w) * k) / (count + 1) > 21,
  }
}

function lineageIds(map: ReadonlyMap<string, Item>, sources: readonly string[]) {
  const draft = sources.find((id) => map.get(id)?.draft)
  // The generation box represents its reference chain; do not also fan every
  // image/note directly into the result. Without a box each source is explicit.
  // A hidden box is still the anchor; hiding it must not resurrect muted lineage.
  return draft ? [draft] : sources
}

function orderedSources(map: ReadonlyMap<string, Item>, node: Item, ids: Iterable<string>) {
  const links = [...new Set(ids)].flatMap((id) => {
    const from = id !== node.id && map.get(id)
    return from && !from.hidden ? [from] : []
  })
  // Allocate facing ports by spatial order, without changing the order sent to the model.
  return links.sort((a, b) => {
    const x = horizontal(a, node)
    if (x !== horizontal(b, node)) return x ? -1 : 1
    return x ? a.y + a.h / 2 - b.y - b.h / 2 : a.x + a.w / 2 - b.x - b.w / 2
  })
}

export function routesFor(
  map: Map<string, Item>,
  k: number,
  allInputs: boolean,
  active: string | undefined,
  inputs: string[],
  selected: Edge[],
) {
  const visible = new Set(selected.filter((e) => e.kind === 'input').map((e) => e.to)),
    result: Route[] = []
  for (const node of map.values()) {
    if (node.hidden) continue
    const ids = new Set(node.id === active ? inputs : allInputs || visible.has(node.id) ? node.inputs : [])
    const parents = lineageIds(map, node.parents ?? []).filter((id) => !node.mutedParents?.includes(id))
    const links = orderedSources(map, node, [...parents, ...ids])
    links.forEach((item, index) =>
      result.push(route(item, node, ids.has(item.id) ? 'input' : 'history', index, links.length, k)),
    )
  }
  return result
}

export function generationRoutes(
  map: ReadonlyMap<string, Item>,
  frames: readonly GenerationFrame[],
  k: number,
) {
  return frames.flatMap((frame) => {
    const node: Item = {
      ...frame,
      id: JSON.stringify([frame.key, frame.index]),
      name: '生成占位',
      locked: true,
    }
    const sources = orderedSources(map, node, lineageIds(map, frame.sources))
    return sources.map((item, index) => route(item, node, 'generation', index, sources.length, k))
  })
}

// Sibling results land in rows. A straight line under intervening cards would
// look like a sequence of edits instead of separate results of the same source.
export function fanResults(
  map: ReadonlyMap<string, Item>,
  routes: Route[],
  frames: readonly GenerationFrame[],
  k: number,
) {
  const rows = new Map<string, { path: Route; target: Rect }[]>()
  const slots = new Map(frames.map((f) => [JSON.stringify([f.key, f.index]), f]))
  for (const path of routes) {
    const { from, to, kind } = path.edge
    if (kind === 'input') continue
    const a = map.get(from),
      b = kind === 'generation' ? slots.get(to) : map.get(to)
    if (
      !a ||
      !b ||
      a.region?.collapsed ||
      (kind === 'history' && map.get(to)?.region?.collapsed) ||
      b.x < a.x + a.w ||
      Math.abs(a.y - b.y) > 1
    )
      continue
    const row = rows.get(from) ?? []
    row.push({ path, target: b })
    rows.set(from, row)
  }
  for (const [id, row] of rows) {
    if (row.length < 2) continue
    const a = map.get(id)!
    row.sort((p, q) => p.target.x - q.target.x)
    let bottom = a.y + a.h,
      previous = row[0].target.x,
      lane = 0
    for (const { path, target: b } of row) {
      bottom = Math.max(bottom, b.y + b.h)
      if (b.x !== previous) lane++
      previous = b.x
      if (!lane) continue
      const depth = bottom + Math.min(140, 34 + lane * 19) / k
      const x = a.x + a.w * (0.5 + 0.3 / lane),
        end = b.x + b.w / 2
      path.curve = [
        { x, y: a.y + a.h },
        { x, y: depth },
        { x: end, y: depth },
        { x: end, y: b.y + b.h + 5 / k },
      ]
    }
  }
  // A cubic fanned below the first row can run straight through row two.
  // Route obstructed edges through the empty gutter in their own task instead.
  const groups = new Map<string, Rect[]>()
  for (const slot of frames) {
    if (slot.count === 1) continue
    const group = groups.get(slot.key) ?? []
    group.push(slot)
    groups.set(slot.key, group)
  }
  for (const item of map.values()) {
    if (!item.task || item.hidden || item.region?.collapsed || !item.generation || item.generation.count <= 1)
      continue
    const group = groups.get(item.task) ?? []
    group.push(item)
    groups.set(item.task, group)
  }
  for (const path of routes) {
    const { from, to, kind } = path.edge
    if (kind === 'input') continue
    const source = map.get(from)
    const b = kind === 'generation' ? slots.get(to) : map.get(to)
    if (!source || !b || source.region?.collapsed) continue
    const key = 'key' in b ? b.key : b.task
    const group = key && groups.get(key)
    if (!group || group.length < 2 || !group.some((other) => other !== b && crosses(path.curve, other, k)))
      continue
    const left = Math.min(...group.map((o) => o.x))
    const right = source.x + source.w
    if (left <= right) continue
    const row = group.filter((o) => o.y === b.y)
    const bottom = Math.max(...row.map((o) => o.y + o.h))
    const gap = Math.min(...group.filter((o) => o.y > bottom).map((o) => o.y - bottom))
    const column = row.filter((o) => o.x < b.x).length
    const index = group.indexOf(b)
    const lane = Math.min(80, (32 + 12 * column) / k, gap * (0.18 + 0.05 * column))
    const depth = bottom + lane
    const start = { x: right, y: source.y + source.h * (0.5 + (0.36 * (index + 1)) / group.length) }
    const entry = { x: left, y: depth },
      end = { x: b.x + b.w / 2, y: b.y + b.h + Math.min(5 / k, lane / 2) }
    const turn = Math.min(22 / k, b.w / 3, lane * 0.9)
    const exit = { x: end.x - turn, y: depth }
    const curve: Curve = [entry, entry, exit, exit]
    curve.lead = [
      start,
      { ...start, x: right + (left - right) * 0.65 },
      { ...entry, x: left - (left - right) * 0.4 },
      entry,
    ]
    curve.tail = [exit, { x: end.x, y: depth }, { x: end.x, y: depth }, end]
    path.curve = curve
  }
  return routes
}

export function pickBox(items: Item[], routes: Route[], box: Rect, k: number, onlyWires: boolean) {
  // A slight overlap with an endpoint must not turn a deliberate cut into a node deletion.
  const nodes = onlyWires
    ? []
    : items.filter(
        (i) =>
          !i.hidden &&
          !i.locked &&
          i.x + i.w >= box.x &&
          i.y + i.h >= box.y &&
          i.x <= box.x + box.w &&
          i.y <= box.y + box.h,
      )
  const centered = nodes.filter(
    (i) =>
      i.x + i.w / 2 >= box.x &&
      i.x + i.w / 2 <= box.x + box.w &&
      i.y + i.h / 2 >= box.y &&
      i.y + i.h / 2 <= box.y + box.h,
  )
  const edges = centered.length
    ? []
    : routes.filter((r) => r.edge.kind !== 'generation' && crosses(r.curve, box, k)).map((r) => r.edge)
  return { edges, ids: edges.length ? [] : (centered.length ? centered : nodes).map((i) => i.id) }
}
