import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Item, Job, Media, Project } from '../../shared/types.ts'
import {
  arrange,
  Board,
  bounds,
  fit,
  intersects,
  reflow,
  world,
  zoomAt,
  references,
  inputError,
} from '../src/board.ts'
import { RequestError } from '../src/api.ts'

const a: Item = { id: 'a', x: 0, y: 1, w: 480, h: 237, name: '底图', media: 'asset1' }
const b: Item = { ...a, id: 'b', x: 519 }
const doc: Project = { id: 'board', title: '测试', rev: 1, updated: 1, scene: { items: [a, b] } }
const photo: Media = {
  id: 'photo',
  name: '风景.png',
  mime: 'image/png',
  created: 1,
  width: 2048,
  height: 1024,
}
const write = async (p: Project) => ({ ...p, rev: p.rev + 1 })
const job: Job = {
  id: 'render',
  created: 1,
  updated: 1,
  status: 'done',
  model: 'preview',
  results: [{ index: 0, media: [photo] }],
  input: {
    project: doc.id,
    key: 'a1',
    channel: 'preview',
    action: 'create',
    prompt: '冷色',
    refs: ['asset1'],
    sources: ['a'],
    count: 1,
    format: 'png',
    tier: '1K',
    ratio: '3:2',
  },
}
test('zoom anchors cursor, panel opening is reversible, and layout avoids original artwork', () => {
  const large = { w: 1320, h: 670 },
    small = { w: 1006, h: 620 },
    cursor = { x: 816, y: 101 }
  const v = fit([a, b], large.w, large.h)
  const before = world(cursor, v),
    after = world(cursor, zoomAt(v, cursor, 0.1))
  assert.ok(Math.hypot(before.x - after.x, before.y - after.y) < 1e-8)
  const restored = reflow(reflow(v, large, small), small, large)
  assert.ok(Math.abs(v.k - restored.k) < 1e-9 && Math.hypot(restored.x - v.x, restored.y - v.y) < 1e-8)
  const batch = arrange(
    Array.from({ length: 8 }, () => photo),
    [a, b],
    ['a'],
  )
  assert.ok(batch.every((i) => ![a, b, ...batch].some((n) => i !== n && intersects(n, i))))
  assert.ok(bounds(batch).x >= b.x + b.w)
})
test('disallow cycles, clear links on delete, recover them on undo, protect locked items', async () => {
  const board = new Board(doc, write)
  assert.equal(board.connect('a', 'b'), true)
  assert.equal(board.connect('b', 'a'), false)
  board.select(['a'])
  board.remove()
  assert.deepEqual(board.items[0].inputs, [])
  board.history()
  assert.deepEqual(board.items[1].inputs, ['a'])
  board.patch(() => ({ locked: true }), ['a'])
  board.select(['a'])
  board.remove()
  assert.equal(board.items.length, 2)
  await board.flush()
})
test('Agent 同步不覆盖脏画板或其他窗口的版本，接收后不重复保存且可撤销重做', async () => {
  let writes = 0
  const board = new Board(doc, async (p) => {
    writes++
    return write(p)
  })
  const remote = { ...doc, rev: 3, scene: { items: [a, b, { ...a, id: 'x' }] } }
  board.select(['b'])
  assert.equal(board.receiveAgent({ ...remote, id: 'elsewhere' }, 1), false)
  assert.equal(board.receiveAgent(remote, 2), false)
  assert.equal(board.receiveAgent(remote, 1), true)
  assert.equal(board.receiveAgent(remote, 1), false)
  assert.equal(board.selected[0].id, 'b')
  await board.flush()
  assert.equal(writes, 0)
  board.history()
  assert.deepEqual(board.items, [a, b])
  assert.equal(board.receiveAgent({ ...remote, rev: 4 }, 1), false)
  await board.flush()
  assert.equal(board.get().doc.rev, 4)
  board.history(true)
  assert.deepEqual(board.items, remote.scene.items)
  await board.flush()
  assert.equal(writes, 2)
})
test('serial autosave absorbs edits during a pending request without overwriting the new title', async () => {
  const writes: Project[] = []
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const board = new Board(doc, async (p) => {
    writes.push(p)
    await pending
    return write(p)
  })
  board.change({}, 'first')
  const saving = board.flush()
  board.change({}, 'second')
  release()
  await saving
  assert.deepEqual(
    writes.map((p) => [p.rev, p.title]),
    [
      [1, 'first'],
      [2, 'second'],
    ],
  )
  assert.equal(board.get().doc.rev, 3)
  assert.equal(board.get().status, 'saved')
})
test('generation inputs follow click order, omit hidden items and never include unrequested history', async () => {
  const c = { ...a, id: 'c', name: 'third', media: 'asset3' }
  const board = new Board({ ...doc, scene: { items: [a, { ...b, media: 'asset2' }, c] } }, write)
  const t = board.draft(['c', 'a', 'b'], '静物')
  assert.deepEqual(
    references(board.items, board.selected).map((i) => i.media),
    ['asset3', 'asset1', 'asset2'],
  )
  board.inputs(t, ['b', 'c', 'a'])
  board.patch(() => ({ hidden: true }), ['c'])
  assert.deepEqual(
    references(board.items, board.selected).map((i) => i.media),
    ['asset2', 'asset1'],
  )
  const result = board.receive({ ...job, input: { ...job.input, sources: [t.id, 'b', 'a'] } })[0]
  assert.deepEqual(result.parents, [t.id, 'b', 'a'])
  assert.deepEqual(
    references(board.items, [result]).map((i) => i.id),
    [result.id],
  )
  await board.flush()
})
test('copying a connected selection remaps local inputs, keeps external inputs, and validates limits', async () => {
  const board = new Board(doc, write)
  const draft = board.draft(['b', 'a'], '')
  board.select([a.id, draft.id])
  board.duplicate()
  const [copy, node] = board.selected
  assert.deepEqual(node.inputs, ['b', copy.id])
  assert.notEqual(copy.id, 'a')
  assert.match(inputError(board.items, copy, [node.id]), /来源/)
  assert.match(inputError(board.items, node, ['a', 'a']), /重复/)
  assert.match(inputError(board.items, a, ['a']), /自己/)
  const batch = Array.from({ length: 16 }, (_, i) => ({ ...b, id: `ref-${i}` }))
  assert.equal(
    inputError(
      batch,
      undefined,
      batch.map((i) => i.id),
    ),
    '',
  )
  assert.match(
    inputError(
      batch,
      a,
      batch.map((i) => i.id),
    ),
    /16/,
  )
  await board.flush()
})
test('failed writes retain edits and 409 stops further writes', async () => {
  let tries = 0
  const board = new Board(doc, async () => {
    if (!tries++) throw new Error('offline')
    throw new RequestError(409, '冲突')
  })
  board.change({}, '草稿')
  await assert.rejects(board.flush(), /offline/)
  assert.equal(board.get().status, 'error')
  await assert.rejects(board.flush(), /冲突/)
  assert.equal(board.get().status, 'conflict')
  board.change({}, '新草稿')
  await assert.rejects(board.flush(), /冲突/)
  assert.equal(tries, 2)
  assert.equal(board.get().doc.title, '新草稿')
})
test('completed jobs never steal another selection or reappear after undo or refresh', async () => {
  const board = new Board(doc, write)
  board.select(['b'])
  assert.equal(board.receive({ ...job, status: 'running' }).length, 0)
  assert.equal(board.receive({ ...job, input: { ...job.input, project: 'other' } }).length, 0)
  assert.equal(board.receive(job).length, 1)
  assert.deepEqual(board.get().selected, ['b'])
  assert.equal(board.receive(job).length, 0)
  board.history()
  await board.flush()
  const loaded = new Board(board.get().doc, write)
  assert.equal(loaded.receive(job).length, 0)
  assert.equal(loaded.items.length, 2)
})
test('multi-part images form a co-registered group with the original preserved', async () => {
  const board = new Board(doc, write)
  const layers = board.receive({
    ...job,
    input: { ...job.input, action: 'layers', layers: ['船'] },
    results: [{ index: 0, media: [photo, { ...photo, id: 'fg' }] }],
  })
  assert.deepEqual(
    layers.map((l) => l.name),
    ['背景', '船'],
  )
  assert.ok(layers[0].group)
  assert.equal(layers[0].group, layers[1].group)
  assert.equal(layers[0].x, layers[1].x)
  assert.equal(layers[0].y, layers[1].y)
  assert.deepEqual(board.items.slice(0, 2), [a, b])
  await board.flush()
})
