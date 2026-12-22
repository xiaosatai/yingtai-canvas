import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Item, Recipe } from '../../shared/types.ts'
import { Board, intersects } from '../src/board.ts'
import {
  isLayerResult,
  layerVisibility,
  layoutStack,
  moveLayer,
  stackComposition,
  stackLayers,
  stackMode,
} from '../src/layer-stack.ts'

const source: Item = { id: 'source', name: '原图', x: -520, y: -12, w: 480, h: 320, media: 'original' }
const recipe: Recipe = {
  channel: 'test',
  action: 'layers',
  count: 1,
  format: 'png',
  tier: '2K',
  ratio: '3:2',
  prompt: '分层',
  refs: ['original'],
  layers: ['船', '鸟'],
}
const layers = ['背景', '船', '鸟'].map((name, index) => ({
  ...source,
  id: `layer-${index}`,
  name,
  media: `image-${index}`,
  x: 0,
  group: 'stack',
  task: 'job',
  generation: recipe,
  parents: [source.id],
}))
const [bottom, middle, top] = layers
const ids = (items: Item[]) => items.map((i) => i.id)

test('只识别显式图片组，不合并同任务副本，不把手动组标成分层结果', () => {
  const copy = { ...middle, id: 'copy', group: undefined }
  const note = { ...top, id: 'note', media: undefined, text: '便签' }
  const items = [source, ...layers, copy, note]
  assert.deepEqual(stackLayers(items, source), [])
  assert.deepEqual(stackLayers(items, copy), [])
  assert.deepEqual(stackLayers(items, note), [])
  assert.deepEqual(stackLayers([bottom], bottom), [])
  assert.deepEqual(stackLayers(items, middle), layers)
  assert.equal(isLayerResult(stackLayers(items, top)), true)
  const manual = [source, copy].map((i) => ({ ...i, group: 'manual' }))
  assert.deepEqual(stackLayers(manual, manual[0]), manual)
  assert.equal(isLayerResult(manual), false)
  assert.equal(isLayerResult([bottom, { ...top, task: 'other' }]), false)
})

test('仅交换相邻组员的画布层级，保留交错项，不能越界或跨过锁定层', () => {
  const items = [bottom, source, middle, top]
  const next = moveLayer(items, middle, -1)
  assert.deepEqual(next, [middle, source, bottom, top])
  assert.deepEqual(moveLayer(next, middle, 1), items)
  assert.deepEqual(items, [bottom, source, middle, top])
  assert.equal(moveLayer(items, top, 1), items)
  assert.equal(moveLayer(items, bottom, -1), items)
  const fixed = { ...middle, locked: true }
  const locked = [bottom, fixed, top]
  assert.equal(moveLayer(locked, fixed, -1), locked)
  assert.equal(moveLayer(locked, bottom, 1), locked)
  assert.equal(layoutStack(locked, locked, 'spread'), locked)
  assert.equal(layoutStack(locked, locked, 'stack'), locked)
})

test('平铺只绕开冲突格，换序和重新载入后仍在原位叠放，不修改来源、隐藏状态或组关联', () => {
  const blocker = { ...source, id: 'blocker', x: 520, locked: true }
  const second = { ...source, id: 'second', x: 10, y: 410, hidden: true }
  const items = [source, bottom, blocker, { ...middle, hidden: true }, top, second]
  const spread = layoutStack(items, stackLayers(items, top), 'spread')
  const group = stackLayers(spread, middle)
  assert.equal(group.length, 3)
  assert.equal(group[0].x, bottom.x)
  assert.equal(group[0].y, bottom.y)
  for (const layer of group) {
    assert.ok(!spread.some((i) => i !== layer && intersects(i, layer)))
    assert.deepEqual(layer.parents, [source.id])
  }
  assert.equal(spread[0], source)
  assert.equal(spread[2], blocker)
  const reloaded = structuredClone(moveLayer(spread, group[0], 1))
  assert.equal(stackMode(reloaded, stackLayers(reloaded, middle)), 'spread')
  const stacked = layoutStack(reloaded, stackLayers(reloaded, middle), 'stack')
  assert.deepEqual(stacked, [source, { ...middle, hidden: true }, blocker, bottom, top, second])
  assert.equal(layoutStack(stacked, stackLayers(stacked, top), 'stack'), stacked)
})

test('旧位置被占用时整组避开原图，重复展开再叠放不漂移', () => {
  const original = { ...source, x: -120 }
  const items = [original, ...layers]
  const first = layoutStack(items, layers, 'spread')
  const stacked = layoutStack(first, stackLayers(first, middle), 'stack')
  const group = stackLayers(stacked, middle)
  assert.ok(group.every((i) => i.x === group[0].x && !intersects(i, original)))
  assert.deepEqual(layoutStack(stacked, group, 'spread'), first)
  assert.equal(items[0], original)
})

test('合成只使用可见层，顺序自底向顶，平铺不改变原生像素和合成结果', () => {
  const items = [source, bottom, { ...middle, hidden: true }, top]
  const group = stackLayers(items, middle)
  const display = stackComposition(group, stackMode(items, group))
  assert.deepEqual(ids(display), [bottom.id, top.id])
  const spread = layoutStack(items, group, 'spread')
  const tiles = stackLayers(spread, middle)
  const visible = stackComposition(tiles, stackMode(spread, tiles), { width: 2048, height: 1366 })
  assert.deepEqual(
    visible,
    [bottom, top].map((i) => ({ ...i, x: 0, y: 0, w: 2048, h: 1366 })),
  )
  const alone = layerVisibility(items, group, [middle.id])
  assert.equal(alone[0], source)
  assert.deepEqual(ids(stackComposition(stackLayers(alone, middle), 'stack')), [middle.id])
  const restored = layerVisibility(alone, stackLayers(alone, middle), ids(display))
  assert.deepEqual(
    stackComposition(stackLayers(restored, middle), 'stack'),
    display.map((i) => ({ ...i, hidden: false })),
  )
  const hidden = layerVisibility(items, group, [])
  assert.deepEqual(stackComposition(stackLayers(hidden, top), 'stack'), [])
  assert.equal(stackLayers(hidden, top).length, 3)
})

test('手动偏移不当作平铺，负坐标与原图比例正确映射到预览和导出像素', () => {
  const items = [source, bottom, middle, { ...top, x: -24, y: top.y + 8, locked: true }]
  const group = stackLayers(items, middle)
  const mode = stackMode(items, group)
  assert.equal(mode, 'offset')
  const preview = stackComposition(group, mode)
  assert.deepEqual(
    preview.map(({ x, y }) => [x, y]),
    [
      [24, 0],
      [24, 0],
      [0, 8],
    ],
  )
  const exported = stackComposition(group, mode, { width: 1920, height: 1280 })
  assert.deepEqual(
    exported.map(({ x, y }) => [x, y]),
    [
      [96, 0],
      [96, 0],
      [0, 32],
    ],
  )
  const tiles = layoutStack(layers, layers, 'spread')
  assert.equal(stackMode(tiles, tiles), 'spread')
  const moved = tiles.map((i) => (i.id === top.id ? { ...i, x: i.x + 1 } : i))
  assert.equal(stackMode(moved, moved), 'offset')
})

test('每次批量编辑只写入一步历史，撤销与重做不会丢失其他画布内容', async () => {
  const items = [source, ...layers]
  const board = new Board(
    { id: 'test', title: '测试', updated: 1, rev: 1, scene: { items } },
    async (doc) => doc,
  )
  board.select([middle.id])
  board.edit(layoutStack(board.items, layers, 'spread'))
  const spread = board.items
  board.edit(layerVisibility(spread, stackLayers(spread, middle), [middle.id]))
  board.history()
  assert.equal(board.items, spread)
  board.history()
  assert.equal(board.items, items)
  board.history(true)
  assert.equal(board.items, spread)
  await board.flush()
})
