import { REGION_NAME_LIMIT, REGION_TONES, isRegionCollapsed, type RegionMeta } from '../../shared/regions.ts'
import type { Item } from '../../shared/types.ts'
import { bounds, type GenerationFrame, type Point, type Rect } from './board.ts'
import { fanResults, generationRoutes, routesFor, type Edge } from './wire-geometry.ts'
import { uuid } from './uuid.ts'

export { isRegionCollapsed }
export const isCanvasItemVisible = (item: Item) => !item.hidden && !isRegionCollapsed(item)

export type Region = { meta: RegionMeta; members: Item[]; rect: Rect; locked: boolean }

const regionPadding = 18
export const REGION_HEADER_H = 36
export const REGION_HEADER_W = 232
export const REGION_HEADER_OUTSET = REGION_HEADER_H + 15

function chosen(items: Item[], ids: Iterable<string>) {
  const keys = new Set(ids)
  return items.filter((item) => keys.has(item.id))
}

export function canCreateRegion(items: Item[], ids: Iterable<string>) {
  const members = chosen(items, ids)
  return members.length >= 2 && members.every((item) => !item.hidden && !item.locked && !item.region)
}

export function createRegion(items: Item[], ids: Iterable<string>, id?: string) {
  const keys = new Set(ids)
  if (!canCreateRegion(items, keys)) return items
  const names = new Set(items.flatMap((item) => (item.region ? [item.region.name] : [])))
  let index = 1
  while (names.has(`区域 ${index}`)) index++
  const region: RegionMeta = { id: id ?? uuid(), name: `区域 ${index}`, tone: 'teal' }
  if (items.some((item) => item.region?.id === region.id)) return items
  return items.map((item) => (keys.has(item.id) ? { ...item, region } : item))
}

function dissolving(items: Item[], ids: Iterable<string>, regionId?: string) {
  const keys = new Set(chosen(items, ids).flatMap((item) => (item.region ? [item.region.id] : [])))
  if (regionId) keys.add(regionId)
  return items.filter((item) => item.region && keys.has(item.region.id))
}

export function canDissolveRegions(items: Item[], ids: Iterable<string>, regionId?: string) {
  const members = dissolving(items, ids, regionId)
  return members.length > 0 && members.every((item) => !item.locked)
}

function withoutRegion({ region: _region, ...item }: Item): Item {
  return item
}

export function dissolveRegions(items: Item[], ids: Iterable<string>, regionId?: string) {
  const members = dissolving(items, ids, regionId)
  if (!members.length || members.some((item) => item.locked)) return items
  const membersSet = new Set(members)
  return items.map((item) => (membersSet.has(item) ? withoutRegion(item) : item))
}

export function updateRegion(items: Item[], id: string, patch: Partial<Omit<RegionMeta, 'id'>>) {
  const members = items.filter((item) => item.region?.id === id)
  const current = members[0]?.region
  if (!current) return items
  const next = { ...current }
  const name = patch.name?.trim().slice(0, REGION_NAME_LIMIT)
  if (name) next.name = name
  if (patch.tone && REGION_TONES.includes(patch.tone)) next.tone = patch.tone
  // Folding changes presentation only, even when a member is locked.
  if ((next.name !== current.name || next.tone !== current.tone) && members.some((item) => item.locked))
    return items
  if (patch.collapsed) next.collapsed = true
  else if (patch.collapsed === false) delete next.collapsed
  if (
    members.every(
      ({ region }) =>
        !!region &&
        region.name === next.name &&
        region.tone === next.tone &&
        !!region.collapsed === !!next.collapsed,
    )
  )
    return items
  return items.map((item) => (item.region?.id === id ? { ...item, region: next } : item))
}

export function canChangeMembership(items: Item[], id: string, ids: Iterable<string>, remove = false) {
  const selection = chosen(items, ids)
  const members = items.filter((item) => item.region?.id === id)
  return (
    members.length > 0 &&
    !members.some((item) => item.locked) &&
    selection.length > 0 &&
    selection.every(
      (item) => !item.locked && !item.hidden && (remove ? item.region?.id === id : !item.region),
    )
  )
}

export function changeMembership(items: Item[], id: string, ids: Iterable<string>, remove = false) {
  const keys = new Set(ids)
  if (!canChangeMembership(items, id, keys, remove)) return items
  const region = items.find((item) => item.region?.id === id)!.region!
  return items.map((item) =>
    keys.has(item.id) ? (remove ? withoutRegion(item) : { ...item, region }) : item,
  )
}

export function moveRegion(items: Item[], id: string, delta: Point) {
  const members = items.filter((item) => item.region?.id === id)
  if (
    !members.length ||
    members.some((item) => item.locked) ||
    !(delta.x || delta.y) ||
    !Number.isFinite(delta.x) ||
    !Number.isFinite(delta.y)
  )
    return items
  return items.map((item) =>
    item.region?.id === id ? { ...item, x: item.x + delta.x, y: item.y + delta.y } : item,
  )
}

function regionRect(members: Item[], k: number): Rect {
  const shown = members.filter((item) => !item.hidden)
  const { x, y, w, h } = bounds(shown.length ? shown : members)
  const left = x - regionPadding,
    top = y - regionPadding
  return isRegionCollapsed(members[0])
    ? { x: left, y: top - REGION_HEADER_OUTSET / k, w: REGION_HEADER_W / k, h: REGION_HEADER_H / k }
    : { x: left, y: top, w: w + regionPadding * 2, h: h + regionPadding * 2 }
}

export function projectRegions(items: Item[], k = 1) {
  const groups = new Map<string, Item[]>()
  const visibleItems: Item[] = []
  for (const item of items) {
    if (isCanvasItemVisible(item)) visibleItems.push(item)
    if (!item.region) continue
    const group = groups.get(item.region.id)
    if (group) group.push(item)
    else groups.set(item.region.id, [item])
  }
  const regions = [...groups.values()].map((members): Region => ({
    meta: members[0].region!,
    rect: regionRect(members, k),
    members,
    locked: members.some((item) => item.locked),
  }))
  return { visibleItems, regions }
}

export function regionFrameRects(items: Item[]) {
  const { visibleItems, regions } = projectRegions(items)
  return [...visibleItems.filter((item) => !item.region), ...regions.map((r) => r.rect)]
}

export function regionRoutes(
  items: Item[],
  regions: Region[],
  k: number,
  allInputs: boolean,
  active: string | undefined,
  inputs: string[],
  selected: Edge[],
  frames: readonly GenerationFrame[] = [],
) {
  const collapsed = new Map(regions.filter((r) => r.meta.collapsed).map((r) => [r.meta.id, r.rect]))
  const endpoints = new Map<string, Item>()
  for (const item of items) {
    const card = item.region && collapsed.get(item.region.id)
    // Project only geometry; keep every original id, reference and lock intact.
    endpoints.set(item.id, card ? { ...item, ...card } : item)
  }
  const routes = routesFor(endpoints, k, allInputs, active, inputs, selected).filter(({ edge }) => {
    const from = endpoints.get(edge.from)?.region?.id
    return !from || !collapsed.has(from) || from !== endpoints.get(edge.to)?.region?.id
  })
  const withFrames = () =>
    fanResults(endpoints, [...routes, ...generationRoutes(endpoints, frames, k)], frames, k)
  if (!collapsed.size) return withFrames()
  // Several collapsed members can share the same upstream node. Fan their identical
  // curves apart at the middle so each still has its own hit area and scissors.
  const multiplex = new Map<string, typeof routes>()
  for (const path of routes) {
    const from = endpoints.get(path.edge.from)!,
      to = endpoints.get(path.edge.to)!
    if (!from.region?.collapsed && !to.region?.collapsed) continue
    const key = JSON.stringify(path.curve)
    const set = multiplex.get(key) ?? []
    set.push(path)
    multiplex.set(key, set)
  }
  for (const set of multiplex.values())
    if (set.length > 1)
      set.forEach(({ curve }, index) => {
        const shift = ((index - (set.length - 1) / 2) * Math.min(42, 192 / set.length)) / k
        const axis = Math.abs(curve[0].x - curve[3].x) > Math.abs(curve[0].y - curve[3].y) ? 'y' : 'x'
        curve[1][axis] += shift
        curve[2][axis] += shift
      })
  return withFrames()
}
