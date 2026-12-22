import type { View } from '../../shared/types.ts'
import { bounds, clamp, world, type Point, type Rect } from './board.ts'

export const mapSize = { w: 180, h: 100 }
type Size = Pick<Rect, 'w' | 'h'>

/** Camera and locator use the same editing area, not the space behind the composer. */
export function cameraRect(view: View, area: Size): Rect {
  return { ...world({ x: 0, y: 0 }, view), w: area.w / view.k, h: area.h / view.k }
}

// Include the camera even after panning away from all nodes. Keep the same
// transform throughout one drag so moving the viewport cannot move the target.
export function mapProjection(content: Rect | undefined, camera: Rect): View {
  const box = content ? bounds([content, camera]) : camera
  const inset = 7
  const k = Math.min((mapSize.w - inset * 2) / box.w, (mapSize.h - inset * 2) / box.h)
  return {
    x: mapSize.w / 2 - (box.x + box.w / 2) * k,
    y: mapSize.h / 2 - (box.y + box.h / 2) * k,
    k,
  }
}

export function mapRect(rect: Rect, projection: View, min = 0): Rect {
  const w = Math.max(min, rect.w * projection.k)
  const h = Math.max(min, rect.h * projection.k)
  return {
    x: (rect.x + rect.w / 2) * projection.k + projection.x - w / 2,
    y: (rect.y + rect.h / 2) * projection.k + projection.y - h / 2,
    w,
    h,
  }
}

export function focusCamera(point: Point, area: Size, k: number): View {
  return {
    x: clamp(area.w / 2 - point.x * k, -1e8, 1e8),
    y: clamp(area.h / 2 - point.y * k, -1e8, 1e8),
    k,
  }
}

/** Clicking always recenters. Grabbing the viewport preserves the grab offset. */
export function mapDestination(at: Point, current: Point, projection: View, camera: Rect, dragged: boolean) {
  const grab = world(at, projection)
  const p = world(current, projection)
  if (
    dragged &&
    grab.x >= camera.x &&
    grab.x <= camera.x + camera.w &&
    grab.y >= camera.y &&
    grab.y <= camera.y + camera.h
  ) {
    return { x: camera.x + camera.w / 2 + p.x - grab.x, y: camera.y + camera.h / 2 + p.y - grab.y }
  }
  return p
}
