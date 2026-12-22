import assert from 'node:assert/strict'
import test from 'node:test'
import type { Item } from '../../shared/types.ts'
import { bounds, world, zoomAt, type Rect } from '../src/board.ts'
import { cameraRect, focusCamera, mapDestination, mapProjection, mapRect, mapSize } from '../src/minimap.ts'
import { projectRegions } from '../src/regions.ts'

const area = { w: 1260, h: 640 }
const focus = { x: -700, y: 360 }
const view = focusCamera(focus, area, 2)
const camera = cameraRect(view, area)
const distant = { x: -3340, y: -710, w: 350, h: 140 }
const projection = mapProjection(distant, camera)
const middle = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-8, `${a} ≠ ${b}`)

test('小地图：空画板可定位，缩放保持可编辑视口中心', () => {
  const center = { x: area.w / 2, y: area.h / 2 }
  assert.deepEqual(world(center, view), focus)
  for (const k of [0.04, 1, 4.17, 6]) {
    const rect = cameraRect(zoomAt(view, center, k), area)
    const overview = mapRect(rect, mapProjection(undefined, rect))
    near(middle(rect).x, focus.x)
    near(middle(rect).y, focus.y)
    near(middle(overview).x, mapSize.w / 2)
    near(middle(overview).y, mapSize.h / 2)
    near(overview.w / overview.h, area.w / area.h)
  }
})

test('小地图：相距很远的视口和图像都在边界内，极小节点保持中心', () => {
  const tiny = { x: 5e6, y: -9e6, w: 1, h: 1 }
  const p = mapProjection(bounds([distant, tiny]), camera)
  for (const rect of [distant, tiny, camera]) {
    const box = mapRect(rect, p, 4)
    assert.ok(box.x > 0 && box.y > 0 && box.x + box.w < mapSize.w && box.y + box.h < mapSize.h)
    assert.ok(box.w >= 4 && box.h >= 4)
    const origin = world(middle(box), p)
    near(origin.x, middle(rect).x)
    near(origin.y, middle(rect).y)
  }
})

test('小地图：点击和从外部拖入均直接定位世界坐标，不改变缩放', () => {
  const at = middle(mapRect(distant, projection)),
    target = { x: 80, y: 30 }
  assert.deepEqual(mapDestination(at, target, projection, camera, true), world(target, projection))
  const result = focusCamera(mapDestination(at, at, projection, camera, false), area, view.k)
  const point = middle(cameraRect(result, area))
  near(point.x, middle(distant).x)
  near(point.y, middle(distant).y)
  assert.equal(result.k, view.k)
})

test('小地图：抓住视口的边缘无跳变，拖动沿用起始缩放而非反馈后的新投影', () => {
  const rect = mapRect(camera, projection)
  const at = { x: rect.x + 1, y: rect.y + 1 }
  const point = { x: at.x - 14, y: at.y + 9 }
  const next = mapDestination(at, point, projection, camera, true)
  near(next.x, focus.x - 14 / projection.k)
  near(next.y, focus.y + 9 / projection.k)
  assert.deepEqual(mapDestination(at, at, projection, camera, false), world(at, projection))
})

test('小地图：隐藏节点不参与取景，折叠区只取卡片，未落板的占位也能定位', () => {
  const a: Item = {
    ...distant,
    id: 'a',
    name: 'a',
    region: { id: 'r', name: 'r', tone: 'teal', collapsed: true },
  }
  const { visibleItems, regions } = projectRegions(
    [a, { ...a, id: 'b', x: 4000 }, { ...a, id: 'c', region: undefined, x: -10000, hidden: true }],
    view.k,
  )
  const slot = { x: 2360, y: 120, w: 200, h: 300 }
  const content = bounds([...visibleItems, ...regions.map((r) => r.rect), slot])
  assert.deepEqual(visibleItems, [])
  assert.equal(content.x, regions[0].rect.x)
  assert.equal(content.x + content.w, slot.x + slot.w)
  const p = mapProjection(content, camera)
  const point = world(middle(mapRect(slot, p)), p)
  near(point.x, middle(slot).x)
  near(point.y, middle(slot).y)
})

test('小地图：超远平移不会写出契约之外的视口坐标', () => {
  assert.deepEqual(focusCamera({ x: 1e8, y: -1e8 }, area, 6), { x: -1e8, y: 1e8, k: 6 })
})
