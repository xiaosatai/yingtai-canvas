import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Item, Job, JobInput, Project } from '../../shared/types.ts'
import { Board, references } from '../src/board.ts'
import { projectRegions, regionRoutes } from '../src/regions.ts'
import { crosses, halves, pathOf, pickBox } from '../src/wire-geometry.ts'

const photo: Item = { id: 'photo', name: '原图', media: 'photo-asset', x: 0, y: 0, w: 220, h: 180 }
const note: Item = { id: 'note', name: '要求', text: '测试描述', x: 0, y: 250, w: 220, h: 80 }
const draft: Item = { id: 'draft', name: '生成框', draft: true, x: 340, y: 30, w: 324, h: 216 }
const output: Item = {
  ...photo,
  id: 'output',
  name: '成图',
  media: 'output-asset',
  x: 760,
  parents: [draft.id, photo.id, note.id],
}
const project: Project = {
  id: 'board',
  title: '测试',
  updated: 1,
  rev: 1,
  scene: { items: [photo, note, draft] },
}
const input: JobInput = {
  project: project.id,
  key: 'edit:1',
  channel: 'preview',
  sources: [draft.id, photo.id, note.id, note.id, 'missing'],
  refs: [photo.media!],
  prompt: '测试',
  action: 'create',
  count: 1,
  format: 'png',
  ratio: '1:1',
  tier: '2K',
}
const write = async (p: Project) => ({ ...p, rev: p.rev + 1 })
const boardFor = (items = project.scene.items, links?: boolean) =>
  new Board({ ...project, scene: { items, links } }, write)
const routesForBoard = (board: Board) => {
  const { generationFrames, doc, edges } = board.get()
  return regionRoutes(
    board.items,
    projectRegions(board.items).regions,
    1,
    !!doc.scene.links,
    undefined,
    [],
    edges,
    generationFrames,
  )
}
const from = (board: Board) => routesForBoard(board).map(({ edge }) => [edge.kind, edge.from])
const job = (input: JobInput, status: Job['status'], results: Job['results'] = []): Job => ({
  id: `job-${input.key}`,
  input,
  status,
  results,
  model: input.channel,
  created: 1,
  updated: 1,
})

test('aligned sibling results connect to the original below the first result, not through it', () => {
  const one = { ...output, x: 300, parents: [photo.id] }
  const two = { ...one, id: 'second', x: 600 }
  const routes = routesForBoard(boardFor([photo, two, one]))
  assert.equal(routes.length, 2)
  const second = routes.find((r) => r.edge.to === two.id)!
  assert.equal(second.edge.from, photo.id)
  assert.equal(second.curve[0].y, photo.y + photo.h)
  assert.ok(halves(second.curve)[0][3].y > one.y + one.h)
  assert.equal(second.curve[3].x, two.x + two.w / 2)
})

test('duplicating a generation box remaps mentions only for items copied in the same group', async () => {
  const mentions = [
    { start: 0, end: 3, itemId: photo.id },
    { start: 4, end: 7, itemId: note.id },
  ]
  const original = { ...draft, prompt: '@图1 @文1', inputs: [photo.id, note.id], mentions }
  const board = boardFor([photo, note, original])
  board.select([photo.id, original.id])
  board.duplicate()
  const [copyPhoto, copyDraft] = board.selected
  assert.deepEqual(copyDraft.inputs, [copyPhoto.id, note.id])
  assert.deepEqual(copyDraft.mentions, [{ ...mentions[0], itemId: copyPhoto.id }, mentions[1]])
  assert.deepEqual(original.mentions, mentions)
  await board.flush()
})

test('legacy results show lineage with inputs off or absent, even when their generation box has no inputs', async () => {
  for (const links of [false, undefined]) {
    const board = boardFor([photo, note, draft, output], links)
    assert.deepEqual(from(board), [['history', draft.id]])
    assert.deepEqual(references(board.items, [output]), [output])
    board.selectEdges([routesForBoard(board)[0].edge])
    board.disconnect()
    assert.deepEqual(board.items[3].parents, output.parents)
    assert.deepEqual(board.items[3].mutedParents, [draft.id])
    assert.deepEqual(from(board), [])
    const reloaded = new Board(board.get().doc, write)
    assert.deepEqual(from(reloaded), [])
    assert.deepEqual(from(boardFor([photo, note, { ...draft, hidden: true }, board.items[3]], links)), [])
    board.history()
    assert.deepEqual(from(board), [['history', draft.id]])
    board.history(true)
    assert.deepEqual(from(board), [])
    assert.equal(board.get().doc.scene.links, links)
    await board.flush()
  }
})

test('draft-to-frame wire survives reload and polling, then becomes only a historical result edge', async () => {
  const board = boardFor()
  const [frame] = board.reserveGeneration([input])
  assert.deepEqual(frame.sources, [draft.id, photo.id, note.id, 'missing'])
  assert.deepEqual(from(board), [['generation', draft.id]])
  assert.equal(board.get().undo, false)
  const routes = routesForBoard(board)
  const middle = halves(routes[0].curve)[0][3]
  assert.deepEqual(pickBox(board.items, routes, { ...middle, w: 1, h: 1 }, 1, true), { edges: [], ids: [] })
  const before = board.get().doc
  assert.deepEqual(board.disconnect([routes[0].edge]), { changed: 0, locked: 0 })
  assert.equal(board.get().doc, before)

  const reloaded = new Board(before, write)
  reloaded.trackGeneration([job(input, 'running')])
  assert.deepEqual(from(reloaded), [['generation', draft.id]])
  const media = { id: 'new', name: '图.png', width: 320, height: 320, mime: 'image/png', created: 1 }
  const [result] = reloaded.receive(job(input, 'done', [{ index: 0, media: [media] }]))
  assert.deepEqual(from(reloaded), [['history', draft.id]])
  assert.deepEqual(result.parents, [draft.id, photo.id, note.id])
  assert.equal(result.inputs, undefined)
  assert.equal(reloaded.get().generationFrames.length, 0)
  reloaded.history()
  assert.deepEqual(from(reloaded), [])
  reloaded.history(true)
  assert.deepEqual(from(reloaded), [['history', draft.id]])
  await reloaded.flush()
})

test('direct multi-reference and edit frames dedupe sources, follow their positions and clear on failure', async () => {
  const board = boardFor()
  const one = { ...input, sources: [photo.id, note.id, photo.id, 'missing'], count: 2 }
  const two: JobInput = { ...input, key: 'mask', sources: [photo.id], action: 'mask' }
  board.reserveGeneration([one, two])
  const routes = routesForBoard(board)
  assert.equal(routes.length, 5)
  assert.equal(new Set(routes.map((r) => r.key)).size, 5)
  assert.equal(routes.filter((r) => r.edge.from === photo.id).length, 3)
  board.trackGeneration([job(two, 'running')])
  assert.equal(routesForBoard(board).length, 5)
  const connection = routes.find((r) => r.edge.from === photo.id)!
  board.patch(() => ({ y: photo.y + 23 }), [photo.id])
  const moved = routesForBoard(board).find((r) => r.key === connection.key)!
  assert.equal(moved.curve[0].y, connection.curve[0].y + 23)
  assert.deepEqual(moved.curve[3], connection.curve[3])
  board.history()
  board.receive(job(two, 'cancelled'))
  assert.equal(routesForBoard(board).length, 4)
  board.receive(job(one, 'failed'))
  assert.deepEqual(routesForBoard(board), [])
  assert.equal(board.get().undo, false)
  await board.flush()
})

test('a row above an existing result leaves space for its caption and incoming lines', () => {
  const source = { ...draft, x: 0, y: 0, w: 324, h: 216 }
  const blocker = { ...photo, id: 'previous', x: 645, y: 120, w: 260, h: 152 }
  const board = boardFor([source, blocker])
  const frames = board.reserveGeneration([
    { ...input, count: 3, sources: [source.id], refs: [], ratio: '3:2' },
  ])
  const routes = regionRoutes(board.items, [], 0.66, false, undefined, [], [], frames)
  assert.equal(routes.length, 3)
  for (const r of routes)
    assert.ok(!crosses(r.curve, { ...blocker, y: blocker.y - 26, h: blocker.h + 26 }, 0.66))
})

test('multi-row batch wires bypass all other placeholders and images, including after collision and at low zoom', async () => {
  const blocker = { ...photo, id: 'blocker', x: 735, y: 200 }
  for (const count of [3, 4, 6, 9, 15]) {
    const board = boardFor([draft, blocker])
    const request = { ...input, count, sources: [draft.id], refs: [], ratio: '3:2' }
    const slots = board.reserveGeneration([request])
    const inspect = () => {
      for (const k of [0.2, 0.6, 1, 4]) {
        const frames = board.get().generationFrames
        const routes = regionRoutes(board.items, [], k, false, undefined, [], [], frames)
        assert.equal(routes.length, count)
        for (const path of routes) {
          const pieces = frames.length
            ? frames.map((f) => ({ ...f, id: JSON.stringify([f.key, f.index]) }))
            : board.items.filter((i) => i.task)
          for (const item of pieces) {
            if (item.id === path.edge.to) continue
            const inner = { x: item.x + 1, y: item.y + 1, w: item.w - 2, h: item.h - 2 }
            assert.ok(
              !crosses(path.curve, inner, 10),
              `${count}, ${k}, ${path.edge.to}, ${item.id}: ${pathOf(path.curve)}`,
            )
          }
          if (path.curve.lead && path.edge.kind === 'history') {
            assert.equal(pathOf(path.curve).split('C').length, 4)
            const p = halves(path.curve.lead)[0][3]
            assert.ok(pickBox(board.items, routes, { ...p, w: 1, h: 1 }, k, true).edges.includes(path.edge))
          }
        }
      }
    }
    inspect()
    const results = slots.map(({ index }) => ({
      index,
      media: [
        {
          id: 'img' + index,
          name: '图',
          mime: 'image/png',
          created: 1,
          width: [400, 800, 1200][index % 3],
          height: 800,
        },
      ],
    }))
    board.receive(job(request, 'done', results))
    inspect()
    await board.flush()
  }
})
