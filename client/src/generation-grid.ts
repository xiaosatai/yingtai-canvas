import type { Point, Rect } from './board.ts'

type Size = Pick<Rect, 'w' | 'h'>
type Grid = { columns: number; gapX: number; gapY: number }

// Horizontal space separates siblings. The next row also needs a caption and
// room for the incoming arrows; neither should sit on the preceding image.
export function generationGrid(count: number, viewport?: Rect): Grid {
  const narrow = viewport && viewport.w < viewport.h
  const columns = count <= 3 ? count : count === 4 ? 2 : count <= 9 ? 3 : 4
  return {
    columns: narrow ? (count <= 3 ? 1 : count <= 8 ? 2 : 3) : columns,
    gapX: 32,
    gapY: 64,
  }
}

// Pack row-major, anchoring every image at its slot's top left. Use real
// column/row extents instead of leaving a landscape-sized hole for a portrait.
export function packGrid(sizes: Size[], grid: Grid) {
  const { columns, gapX, gapY } = grid
  const widths = Array<number>(columns).fill(0)
  const heights = Array<number>(Math.ceil(sizes.length / columns)).fill(0)
  sizes.forEach(({ w, h }, index) => {
    const col = index % columns,
      row = Math.floor(index / columns)
    widths[col] = Math.max(widths[col], w)
    heights[row] = Math.max(heights[row], h)
  })
  function offsets(values: number[], gap: number) {
    let at = 0
    return values.map((value) => {
      const start = at
      at += value + gap
      return start
    })
  }
  const x = offsets(widths, gapX),
    y = offsets(heights, gapY)
  return sizes.map(({ w, h }, index) => ({ x: x[index % columns], y: y[Math.floor(index / columns)], w, h }))
}

// Resolve collisions for the entire footprint. Scanning each axis once in
// both directions keeps a nearby obstacle from sending one image far away.
export function freeGrid(rect: Rect, obstacles: Rect[], source?: Rect): Point {
  const gap = 48
  function scan(axis: 'x' | 'y', sign: number) {
    // When a whole row moves above an existing card, leave a narrow corridor
    // for the incoming wires as well as that card's title.
    const clearance = axis === 'y' && sign < 0 && source ? 112 : gap
    const d = axis === 'x' ? 'w' : 'h'
    const start = (r: Rect) => (sign > 0 ? r[axis] : -r[axis] - r[d])
    const low = (r: Rect) => (axis === 'x' ? r.y : r.x)
    const high = (r: Rect) => low(r) + (axis === 'x' ? r.h : r.w)
    const strip = obstacles.filter((o) => low(o) < high(rect) + gap && high(o) > low(rect) - gap)
    let at = start(rect)
    for (const o of strip.sort((a, b) => start(a) - start(b))) {
      if (start(o) >= at + rect[d] + gap) break
      if (start(o) + o[d] + gap > at) at = Math.max(at, start(o) + o[d] + clearance)
    }
    const shift = (at - start(rect)) * sign
    return { x: rect.x + (axis === 'x' ? shift : 0), y: rect.y + (axis === 'y' ? shift : 0) }
  }
  const right = scan('x', 1)
  if (right.x === rect.x) return right
  const candidates = [right, scan('y', 1), scan('y', -1)]
  // Keep a generation box on the input side of a result grid.
  const left = scan('x', -1)
  if (!source || left.x >= source.x + source.w + gap) candidates.push(left)
  const cost = (pt: Point) => Math.abs(pt.x - rect.x) + Math.abs(pt.y - rect.y)
  return candidates.sort((a, b) => cost(a) - cost(b))[0]
}
