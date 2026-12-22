import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Item, Project } from '../../shared/types.ts'
import { Board, inputError, references } from '../src/board.ts'
import {
  canChangeMembership,
  canCreateRegion,
  canDissolveRegions,
  changeMembership,
  createRegion,
  dissolveRegions,
  isCanvasItemVisible,
  moveRegion,
  projectRegions,
  regionFrameRects,
  regionRoutes,
  REGION_HEADER_OUTSET,
  updateRegion,
} from '../src/regions.ts'

const photo: Item = {
  id: 'photo',
  name: '原图',
  x: 200,
  y: 100,
  w: 120,
  h: 140,
  media: 'm1',
  group: 'layers',
}
const draft: Item = {
  id: 'draft',
  name: '生成框',
  x: 410,
  y: 102,
  w: 220,
  h: 180,
  draft: true,
  inputs: ['note', 'photo'],
  prompt: '花园',
}
const note: Item = { id: 'note', name: '文字', text: '草案', x: -360, y: 120, w: 120, h: 140 }
const result: Item = {
  ...photo,
  id: 'result',
  name: '结果图',
  group: undefined,
  x: 800,
  parents: ['draft', 'photo'],
  mutedParents: ['photo'],
}
const input = [photo, draft, note, result]
const id = 'region-1'

function newBoard(items: Item[] = input) {
  const project: Project = { id: 'p', title: '区域测试', rev: 1, updated: 1, scene: { items } }
  return new Board(project, async (p) => ({ ...p, rev: p.rev + 1 }))
}

test('regions preserve content, references and the separate aligned-image stack identity', () => {
  assert.ok(!canCreateRegion(input, ['photo', 'photo']))
  const created = createRegion(input, ['photo', 'draft'], id)
  assert.equal(created[0].group, 'layers')
  assert.deepEqual(created[1].inputs, ['note', 'photo'])
  assert.strictEqual(created[2], note)
  assert.strictEqual(created[3], result)
  assert.equal(createRegion(created, ['draft', 'note'], 'other'), created)
  const updated = updateRegion(created, id, { name: '   版式 A   ', tone: 'violet' })
  assert.deepEqual(updated[0].region, { id, name: '版式 A', tone: 'violet' })
  assert.deepEqual(updated[1].region, updated[0].region)
  const withNote = changeMembership(updated, id, ['note'])
  const moved = moveRegion(withNote, id, { x: -25, y: 60 })
  for (const [i, original] of input.slice(0, 3).entries()) {
    assert.equal(moved[i].x, original.x - 25)
    assert.equal(moved[i].y, original.y + 60)
    assert.equal(moved[i].w, original.w)
  }
  assert.strictEqual(moved[3], result)
  const withoutNote = changeMembership(moved, id, ['note'], true)
  assert.equal(withoutNote[2].region, undefined)
  const dissolved = dissolveRegions(withoutNote, ['draft'])
  assert.equal(dissolved.length, input.length)
  assert.ok(dissolved.every((item) => !item.region))
  assert.equal(dissolved[0].group, photo.group)
  assert.strictEqual(dissolved[1].inputs, draft.inputs)
  assert.strictEqual(dissolved[3], result)
})

test('folding uses stable canvas ports for external wires without changing the reference graph', () => {
  const created = createRegion(input, ['photo', 'draft'], id)
  const folded = updateRegion(created, id, { collapsed: true })
  const k = 0.45
  const open = projectRegions(created, k)
  const { regions, visibleItems } = projectRegions(folded, k)
  assert.deepEqual(
    visibleItems.map((i) => i.id),
    ['note', 'result'],
  )
  assert.deepEqual(
    folded.map((i) => i.hidden),
    created.map((i) => i.hidden),
  )
  assert.strictEqual(folded[1].inputs, draft.inputs)
  assert.strictEqual(folded[3].parents, result.parents)
  assert.strictEqual(folded[3].mutedParents, result.mutedParents)
  assert.equal(inputError(folded, folded[1], ['photo', 'note']), '')
  assert.deepEqual(
    references(folded, [folded[1]]).map((i) => i.id),
    ['note', 'photo'],
  )
  const openRoutes = regionRoutes(created, open.regions, k, true, undefined, [], [])
  assert.ok(openRoutes.some(({ edge }) => edge.from === 'photo' && edge.to === 'draft'))
  const [into, out] = regionRoutes(folded, regions, k, true, undefined, [], [])
  const card = regions[0].rect
  assert.equal(card.y, open.regions[0].rect.y - REGION_HEADER_OUTSET / k)
  assert.deepEqual(into.edge, { from: 'note', to: 'draft', kind: 'input' })
  assert.equal(into.curve[3].x, card.x - 5 / k)
  assert.deepEqual(out.edge, { from: 'draft', to: 'result', kind: 'history' })
  assert.equal(out.curve[0].x, card.x + card.w)
  assert.equal(regionFrameRects(folded).length, 3)
  assert.deepEqual(updateRegion(folded, id, { collapsed: false }), created)
})

test('locked members prevent destructive, membership or positional edits but can be folded safely', () => {
  const raw = [{ ...photo, locked: true }, draft, note, result]
  assert.equal(createRegion(raw, ['photo', 'draft'], id), raw)
  const locked = createRegion(input, ['photo', 'draft'], id).map((i) =>
    i.id === 'photo' ? { ...i, locked: true } : i,
  )
  assert.ok(!canChangeMembership(locked, id, ['note']))
  assert.ok(!canDissolveRegions(locked, [], id))
  assert.equal(changeMembership(locked, id, ['note']), locked)
  assert.equal(changeMembership(locked, id, ['draft'], true), locked)
  assert.equal(dissolveRegions(locked, ['draft']), locked)
  assert.equal(moveRegion(locked, id, { x: 90, y: 90 }), locked)
  assert.equal(updateRegion(locked, id, { name: '破坏锁', tone: 'blue' }), locked)
  const folded = updateRegion(locked, id, { collapsed: true })
  assert.ok(folded[0].locked)
  assert.ok(!isCanvasItemVisible(folded[0]))
  assert.deepEqual(updateRegion(folded, id, { collapsed: false }), locked)
})

test('region operations are separate undo steps, never fake a node selection, and copies are standalone', async () => {
  const board = newBoard()
  const grouped = createRegion(board.items, ['photo', 'draft'], id)
  board.edit(grouped)
  board.selectRegion(id)
  const moved = moveRegion(board.items, id, { x: 99, y: 0 })
  board.edit(moved)
  const folded = updateRegion(board.items, id, { collapsed: true })
  board.edit(folded)
  assert.equal(board.get().selectedRegion, id)
  assert.equal(board.selected.length, 0)
  board.remove()
  assert.strictEqual(board.items, folded)
  board.select(['photo', 'draft', 'note'])
  assert.deepEqual(
    board.selected.map((item) => item.id),
    [note.id],
  )
  board.history()
  assert.strictEqual(board.items, moved)
  board.history()
  assert.strictEqual(board.items, grouped)
  board.history()
  assert.strictEqual(board.items, input)
  assert.ok(!board.get().undo)
  board.history(true)
  board.history(true)
  board.history(true)
  assert.strictEqual(board.items, folded)
  board.history()
  board.select(['photo'])
  board.duplicate()
  assert.equal(board.selected.length, 1)
  assert.equal(board.selected[0].region, undefined)
  assert.equal(board.selected[0].group, undefined)
  assert.equal(board.selected[0].media, photo.media)
  assert.equal(board.items[0].region?.id, id)
  await board.flush()
})
