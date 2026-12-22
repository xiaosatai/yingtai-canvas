import type { Item, Media } from '../../shared/types.ts'
import { bounds, intersects } from './board.ts'

export type ImageLayer = Item & { media: string }
export type StackMode = 'stack' | 'spread' | 'offset'

// The scene is already ordered back to front. A copy can retain task and recipe,
// but only an explicit group makes it part of this stack.
export function stackLayers(items: Item[], item: Item): ImageLayer[] {
  if (!item.group || !item.media || item.draft) return []
  const layers = items.filter((i): i is ImageLayer => i.group === item.group && !!i.media && !i.draft)
  return layers.length > 1 && layers.some((i) => i.id === item.id) ? layers : []
}

export function isLayerResult(layers: Item[]) {
  const task = layers[0]?.task
  return !!task && layers.every((i) => i.task === task && i.generation?.action === 'layers')
}

export function moveLayer(items: Item[], layer: Item, direction: 1 | -1) {
  const layers = stackLayers(items, layer)
  const index = layers.findIndex((i) => i === layer),
    other = layers[index + direction]
  if (index < 0 || layer.locked || !other || other.locked) return items
  // Swap just the two slots, preserving unrelated (possibly locked) canvas items.
  return items.map((i) => (i === layer ? other : i === other ? layer : i))
}

export function layerVisibility(items: Item[], layers: Item[], visibleIds: string[]) {
  const group = new Set(layers),
    visible = new Set(visibleIds)
  return items.map((i) => {
    const hidden = !visible.has(i.id)
    return group.has(i) && !!i.hidden !== hidden ? { ...i, hidden } : i
  })
}

function slots(items: Item[], layers: Item[], mode: 'spread' | 'stack') {
  const group = new Set(layers)
  const obstacles = items.filter((i) => !group.has(i)).sort((a, b) => a.x - b.x)
  const w = Math.max(...layers.map((i) => i.w)),
    h = Math.max(...layers.map((i) => i.h))
  const freeX = (x: number, y: number) => {
    const cell = { x, y, w, h }
    for (const i of obstacles) if (intersects(cell, i)) cell.x = i.x + i.w + 40
    return cell.x
  }
  // Keep the upper-left slot fixed, even if a later slot hits another picture.
  // Its location survives reordering, saving, and reopening without extra fields.
  const origin = bounds(layers),
    start = freeX(origin.x, origin.y)
  const columns = Math.min(3, Math.ceil(Math.sqrt(layers.length)))
  let x = start
  return layers.map((_, n) => {
    let y = origin.y
    if (mode === 'spread') {
      y += Math.floor(n / columns) * (h + 56)
      x = freeX(n % columns ? x + w + 40 : start, y)
    }
    return { x, y }
  })
}

export function layoutStack(items: Item[], layers: Item[], mode: 'spread' | 'stack') {
  if (layers.length < 2 || layers.some((i) => i.locked)) return items
  const group = new Set(layers),
    positions = slots(items, layers, mode)
  let n = 0,
    changed = false
  const next = items.map((i) => {
    if (!group.has(i)) return i
    const { x, y } = positions[n++]
    if (i.x === x && i.y === y) return i
    changed = true
    return { ...i, x, y }
  })
  return changed ? next : items
}

// Compare the set of positions, not z-order: moving a layer up or down does not
// move its tile. Any deviation from the grid is treated as an intentional edit.
export function stackMode(items: Item[], layers: Item[]): StackMode {
  if (layers.every((i) => i.x === layers[0].x && i.y === layers[0].y)) return 'stack'
  const occupied = new Set(layers.map((i) => `${i.x},${i.y}`))
  return slots(items, layers, 'spread').every(({ x, y }) => occupied.has(`${x},${y}`)) ? 'spread' : 'offset'
}

// Restore native dimensions of co-registered results, including any manual offsets.
// Only the temporary tile layout is ignored when compositing.
export function stackComposition(
  layers: ImageLayer[],
  mode: StackMode,
  native?: Pick<Media, 'width' | 'height'>,
) {
  const visible = layers.filter((i) => !i.hidden)
  if (!visible.length) return []
  const first = visible[0]
  const origin = bounds(visible)
  const sx = native ? native.width / first.w : 1
  const sy = native && isLayerResult(layers) ? native.height / first.h : sx
  return visible.map((i) => ({
    ...i,
    x: mode === 'spread' ? 0 : (i.x - origin.x) * sx,
    y: mode === 'spread' ? 0 : (i.y - origin.y) * sy,
    w: i.w * sx,
    h: i.h * sy,
  }))
}
