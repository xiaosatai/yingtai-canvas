import test from 'node:test'
import assert from 'node:assert/strict'
import type { Item, Project } from '../../shared/types.ts'
import { Board, references } from '../src/board.ts'
import { crosses, edgeKey, halves, pickBox, route, routesFor, type Edge } from '../src/wire-geometry.ts'

const a: Item = { id: 'a', name: '海岸', media: 'ocean', x: 0, y: 0, w: 480, h: 320 }
const b: Item = { ...a, id: 'b', media: 'hills', name: '山', y: 390 }
const text: Item = { id: 't', name: '1', text: '1', x: 150, y: 850, w: 300, h: 65 }
const target: Item = {
  id: 'd',
  name: '生成框',
  x: 850,
  y: 285,
  w: 325,
  h: 216,
  draft: true,
  inputs: ['b', 't', 'a'],
}
const old: Item = { ...a, id: 'old', x: 1290, y: 100, parents: ['d', 'b', 't', 'a'] }
const items = [a, b, text, target, old]
const scene = { items, links: true },
  doc: Project = { id: 'local', title: '画布', updated: 1, rev: 1, scene }
const boardFor = (elements = items) =>
  new Board({ ...doc, scene: { ...scene, items: elements } }, async (p) => ({ ...p, rev: p.rev + 1 }))
const visible = (items: Item[], k = 1, all = true) =>
  routesFor(new Map(items.filter((i) => !i.hidden).map((i) => [i.id, i])), k, all, undefined, [], [])
const edge = (from: string, to = 'd', kind: Edge['kind'] = 'input'): Edge => ({ from, to, kind })

test('box follows the actual cubic, not the endpoint line or loose bounding box, at all zooms', () => {
  const curve = [
    { x: 0, y: 0 },
    { x: 0, y: 2000 },
    { x: 2000, y: 2000 },
    { x: 2000, y: 0 },
  ] as const
  for (const k of [0.04, 0.2, 1, 2.5, 6]) {
    assert.ok(crosses(curve, { x: 999, y: 1499, w: 2, h: 2 }, k))
    assert.equal(crosses(curve, { x: 996, y: -3, w: 8, h: 6 }, k), false)
    assert.equal(crosses(curve, { x: 5, y: 1250, w: 4, h: 2 }, k), false)
    for (const w of visible(items, k)) {
      const p = halves(w.curve)[0][3]
      assert.ok(crosses(w.curve, { ...p, w: 0.1, h: 0.1 }, k))
    }
  }
})
test('repeated identifiers with punctuation cannot collide; screen ports keep click order intact', () => {
  assert.notEqual(edgeKey(edge('one:two', 'three')), edgeKey(edge('one', 'two:three')))
  assert.notEqual(edgeKey(edge('a')), edgeKey(edge('a', 'd', 'history')))
  assert.deepEqual(
    visible(items).map((r) => r.edge),
    [edge('a'), edge('b'), edge('t'), edge('d', 'old', 'history')],
  )
  assert.deepEqual(target.inputs, ['b', 't', 'a'])
  assert.deepEqual(
    visible(items, 1, false).map((r) => r.edge),
    [edge('d', 'old', 'history')],
  )
  assert.equal(visible(items.map((i) => (i === b ? { ...b, hidden: true } : i))).length, 3)
  const short = route(a, { ...target, x: 501 }, 'input', 0, 1, 1)
  assert.equal(short.room, false)
})
test('ordinary node box and Alt wires-only box cannot delete a mixed selection', () => {
  const rect = { x: 690, y: 233, w: 560, h: 372 },
    routes = visible(items)
  assert.deepEqual(pickBox(items, routes, rect, 1, false), { edges: [], ids: ['d'] })
  const wires = pickBox(items, routes, rect, 1, true)
  assert.deepEqual(wires.ids, [])
  assert.equal(wires.edges.length, 4)
  const p = halves(routes[2].curve)[0][3]
  assert.deepEqual(pickBox(items, routes, { x: p.x - 16, y: p.y - 9, w: 28, h: 20 }, 1, false), {
    ids: [],
    edges: [edge('t')],
  })
})
test('multi-cut is a single reversible edit, preserves inputs in order and leaves both ends in place', async () => {
  const board = boardFor()
  board.select(['d'])
  board.selectEdges([edge('b'), edge('a')])
  board.selectEdges([edge('a')], 'toggle')
  assert.deepEqual(board.get().edges, [edge('b')])
  assert.deepEqual(board.selected, [])
  board.selectEdges([edge('t'), edge('b')], 'add')
  board.remove()
  assert.deepEqual(
    board.items.map((i) => i.id),
    items.map((i) => i.id),
  )
  assert.deepEqual(board.items[3].inputs, ['a'])
  assert.deepEqual(
    references(board.items, [board.items[3]]).map((i) => i.id),
    ['a'],
  )
  board.history()
  assert.deepEqual(board.items, items)
  assert.equal(board.get().undo, false)
  board.history(true)
  assert.deepEqual(board.items[3].inputs, ['a'])
  await board.flush()
  assert.equal(board.get().status, 'saved')
})
test('locked targets cannot change; historical edges can disappear without corrupting sources', async () => {
  const board = boardFor(items.map((i) => (i === target ? { ...i, locked: true } : i)))
  const result = board.disconnect([edge('t'), edge('d', 'old', 'history')])
  assert.deepEqual(result, { changed: 1, locked: 1 })
  assert.deepEqual(board.items[3].inputs, target.inputs)
  assert.deepEqual(board.items[4].parents, old.parents)
  assert.equal(visible(board.items).length, 3)
  board.history()
  assert.equal(visible(board.items).length, 4)
  await board.flush()
})
test('cutting a reused parent does not replace a solid line with another dashed line', async () => {
  const board = boardFor([a, { ...b, inputs: ['a'], parents: ['a'] }])
  board.disconnect([edge('a', 'b')])
  assert.equal(visible(board.items).length, 0)
  board.history()
  board.inputs(board.items[1], [])
  assert.equal(visible(board.items).length, 0)
  assert.deepEqual(board.items[1].parents, ['a'])
  await board.flush()
})
