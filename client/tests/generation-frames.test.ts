import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Item, Job, JobInput, Media, Project } from '../../shared/types.ts'
import { Board, bounds, intersects, revealGeneration, type Rect } from '../src/board.ts'

const art: Item = { id: 'art', name: '参考图', media: 'asset', x: 0, y: 60, w: 250, h: 210 }
const doc: Project = { id: 'board', title: '测试', rev: 1, updated: 1, scene: { items: [art] } }
const input: JobInput = {
  project: doc.id,
  key: 'local',
  channel: 'model',
  sources: ['art'],
  refs: ['asset'],
  prompt: '场景',
  action: 'create',
  count: 3,
  format: 'png',
  ratio: '3:2',
  tier: '2K',
}
const viewport = { x: -25, y: 0, w: 1320, h: 700 }
const media: Media = { id: 'one', name: '图.png', height: 800, width: 1600, created: 1, mime: 'image/png' }
const write = async (p: Project) => ({ ...p, rev: p.rev + 1 })
const job = (input: JobInput, status: Job['status'], results: Job['results'] = []): Job => ({
  id: `job-${input.key}`,
  input,
  status,
  results,
  model: 'model',
  created: 1,
  updated: 1,
})

test('reserve immediately, honor ratios and keep every concurrent and batch reservation distinct', async () => {
  let writes = 0
  const board = new Board(doc, async (p) => {
    writes++
    return write(p)
  })
  board.select([art.id])
  const first = board.reserveGeneration([input], { viewport })
  assert.equal(first.length, 3)
  assert.ok(first.every((slot) => slot.status === 'submitting' && slot.w / slot.h === 1.5))
  assert.ok(first.every((slot) => slot.sources.length === 1 && slot.sources[0] === art.id))
  assert.deepEqual(
    first.map((slot) => slot.index),
    [0, 1, 2],
  )
  assert.ok(
    first.some(
      (slot) =>
        slot.x >= viewport.x &&
        slot.x + slot.w <= viewport.x + viewport.w &&
        slot.y >= viewport.y &&
        slot.y + slot.h <= viewport.y + viewport.h,
    ),
  )
  const more = board.reserveGeneration(
    [
      input, // same nonce must not create another reservation
      { ...input, key: 'group:batch:0', count: 1, pixels: '900x1200', ratio: 'auto' },
      { ...input, key: 'group:batch:1', count: 2, ratio: 'auto' },
      { ...input, key: 'other', project: 'another-project' },
    ],
    { viewport, media: new Map([['asset', { width: 1600, height: 800 }]]) },
  )
  assert.equal(more.length, 3)
  assert.equal(more[0].w / more[0].h, 0.75)
  assert.ok(more.slice(1).every((slot) => slot.w / slot.h === 2))
  const all = [...first, ...more]
  for (const slot of all)
    assert.ok([art, ...all].every((other) => slot === other || !intersects(slot, other)))
  assert.equal(board.items.length, 1)
  assert.deepEqual(
    board.selected.map((i) => i.id),
    [art.id],
  )
  assert.equal(board.get().undo, false)
  assert.equal(board.get().doc, doc)
  board.clearGeneration(['group:batch:0', 'group:batch:1'])
  assert.deepEqual(board.get().generationFrames, first)
  await board.flush()
  assert.equal(writes, 0)
})

test('poll status changes preserve geometry and sparse result indices replace their own frames', async () => {
  const board = new Board(doc, write)
  board.selectEdges([{ from: 'a', to: 'b', kind: 'history' }])
  const boxAt = (index: number) => board.get().generationFrames.find((slot) => slot.index === index)!
  const initial = board.reserveGeneration([input], { viewport })
  board.trackGeneration([job(input, 'pending')])
  assert.deepEqual(
    initial.map((slot) => ({ ...slot, status: 'pending' })),
    board.get().generationFrames,
  )
  const failed = { index: 0, media: [], error: '模拟失败' }
  const ready = { index: 1, media: [media] }
  board.trackGeneration([job(input, 'running', [ready, failed])])
  assert.deepEqual(
    board.get().generationFrames.map((slot) => slot.index),
    [1, 2],
  )
  assert.deepEqual(boxAt(1), { ...initial[1], status: 'ready' })
  assert.deepEqual(boxAt(2), { ...initial[2], status: 'running' })
  const final = job(input, 'done', [{ index: 2, media: [{ ...media, id: 'two' }] }, ready, failed])
  const inserted = board.receive(final)
  assert.equal(inserted.length, 2)
  assert.deepEqual(
    inserted.map((item) => [item.media, item.x, item.y]),
    [
      ['one', initial[1].x, initial[1].y],
      ['two', initial[2].x, initial[2].y],
    ],
  )
  assert.equal(inserted[0].w / inserted[0].h, 2)
  assert.ok(inserted.every((item) => item.parents?.[0] === art.id))
  assert.equal(board.get().edges.length, 1)
  assert.equal(board.get().generationFrames.length, 0)
  assert.deepEqual(board.receive(final), [])
  board.history()
  assert.deepEqual(board.items, [art])
  assert.deepEqual(board.get().generationFrames, [])
  board.history(true)
  assert.equal(board.items.length, 3)
  await board.flush()
})

test('restore only active tasks after reload; failed and cancelled release reservations without touching history', async () => {
  const board = new Board(doc, write)
  const recovered = { ...input, count: 2, key: 'group:recovery:0' }
  const foreign = { ...input, project: 'other', key: 'foreign' }
  const cancelled = { ...input, count: 1, key: 'group:recovery:1' }
  board.trackGeneration(
    [job(recovered, 'running'), job(input, 'done'), job(foreign, 'pending'), job(cancelled, 'pending')],
    { viewport },
  )
  assert.deepEqual(
    board.get().generationFrames.map((slot) => [slot.key, slot.status]),
    [
      [recovered.key, 'running'],
      [recovered.key, 'running'],
      [cancelled.key, 'pending'],
    ],
  )
  assert.ok(board.get().generationFrames.every((slot) => slot.sources[0] === art.id))
  assert.deepEqual(board.receive(job(recovered, 'failed')), [])
  assert.deepEqual(board.receive(job(cancelled, 'cancelled')), [])
  assert.deepEqual(board.get().generationFrames, [])
  assert.equal(board.get().undo, false)
  assert.equal(board.get().doc, doc)
  await board.flush()
})

test('co-registered layers share one frame; protect an image moved into a reserved area', async () => {
  const board = new Board(doc, write)
  const layerInput: JobInput = { ...input, action: 'layers', count: 1, layers: ['前景'], key: 'stack' }
  const [reserved] = board.reserveGeneration([layerInput], { viewport })
  board.patch(() => ({ x: reserved.x + 2, y: reserved.y + 2 }), [art.id])
  const placed = board.receive(
    job(layerInput, 'done', [{ index: 0, media: [media, { ...media, id: 'two' }] }]),
  )
  assert.equal(placed.length, 2)
  assert.equal(placed[0].x, placed[1].x)
  assert.equal(placed[0].y, placed[1].y)
  assert.equal(placed[0].group, placed[1].group)
  assert.notEqual(placed[0].x, reserved.x)
  assert.ok(!intersects(board.items[0], placed[0]))
  assert.deepEqual(board.get().generationFrames, [])
  await board.flush()
})

test('reveal preserves a legible current shot, pans just enough and restores visibility at low zoom', () => {
  const view = { x: 0, y: 0, k: 1 }
  const area = { x: 56, y: 64, w: 544, h: 420 }
  const frame = { x: 80, y: 80, w: 200, h: 100 }
  assert.equal(revealGeneration(view, area, [frame]), view)
  assert.deepEqual(revealGeneration(view, area, [{ ...frame, x: 510 }]), { x: -110, y: 0, k: 1 })
  const tiny = revealGeneration({ ...view, k: 0.04 }, area, [frame])
  assert.ok(tiny.k > 0.04 && tiny.k < 1)
  assert.ok(frame.x * tiny.k + tiny.x >= area.x)
  assert.ok((frame.x + frame.w) * tiny.k + tiny.x <= area.x + area.w)
})

function checkGrid(cells: Rect[], columns: number) {
  cells.forEach((cell, i) => {
    if (i % columns) {
      const left = cells[i - 1]
      assert.equal(cell.y, left.y)
      assert.equal(cell.x - left.x - left.w, 32)
    }
    if (i >= columns) {
      const above = cells[i - columns]
      assert.equal(cell.x, above.x)
      assert.equal(cell.y - above.y - above.h, 64)
    }
  })
}

test('three slots find a common clear row, retain index order across restart and fit as one camera target', () => {
  const obstacle = { ...art, id: 'existing', x: 865, y: 90 }
  const source = { ...doc, scene: { items: [art, obstacle] } }
  const board = new Board(source, write)
  const cells = board.reserveGeneration([input], { viewport })
  checkGrid(cells, 3)
  const footprint = bounds(cells)
  assert.ok(source.scene.items.every((i) => !intersects(footprint, i, 38)))
  const another = board.reserveGeneration([{ ...input, key: 'other' }], { viewport })
  checkGrid(another, 3)
  assert.ok(!intersects(footprint, bounds(another), 38))
  const recovered = new Board(source, write)
  recovered.trackGeneration([job(input, 'running'), job({ ...input, key: 'other' }, 'pending')], { viewport })
  assert.deepEqual(
    recovered.get().generationFrames.map(({ status, ...s }) => s),
    [...cells, ...another].map(({ status, ...s }) => s),
  )
  const area = { x: 88, y: 66, w: 1000, h: 500 }
  for (const zoom of [0.04, 0.25, 1, 2, 6]) {
    const view = revealGeneration({ x: 0, y: 0, k: zoom }, area, cells)
    for (const cell of cells) {
      assert.ok(cell.x * view.k + view.x >= area.x - 1)
      assert.ok(cell.y * view.k + view.y >= area.y - 1)
      assert.ok((cell.x + cell.w) * view.k + view.x <= area.x + area.w + 1)
      assert.ok((cell.y + cell.h) * view.k + view.y <= area.y + area.h + 1)
    }
  }
})

test('2–15 outputs wrap by row; a narrow canvas uses fewer columns; uniform portrait responses close wide gaps', async () => {
  for (const count of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) {
    const board = new Board(doc, write)
    const request = { ...input, count }
    const cells = board.reserveGeneration([request], { viewport })
    const columns = count <= 3 ? count : count === 4 ? 2 : count <= 9 ? 3 : 4
    checkGrid(cells, columns)
    const entries = cells.map(({ index }) => ({
      index,
      media: [{ ...media, id: 'media' + index, width: 600, height: 1200 }],
    }))
    const actual = board.receive(job(request, 'done', entries.reverse()))
    checkGrid(actual, columns)
    assert.ok(actual.every((item, i) => item.w / item.h === 0.5 && item.media === 'media' + i))
    assert.equal(actual[0].x, cells[0].x)
    assert.equal(actual[0].y, cells[0].y)
    await board.flush()
  }
  const board = new Board(doc, write)
  const narrow = board.reserveGeneration([input], { viewport: { ...viewport, w: 295, h: 440 } })
  checkGrid(narrow, 1)
})

test('a newly moved obstacle relocates the entire mixed-ratio group, never a single slot or a user item', async () => {
  const item = { ...art, id: 'obstacle', x: -400 }
  const board = new Board({ ...doc, scene: { items: [art, item] } }, write)
  const slots = board.reserveGeneration([input], { viewport })
  board.patch(() => ({ x: slots[1].x + 40, y: slots[1].y + 25 }), [item.id])
  const blocked = board.items[1]
  const actual = board.receive(
    job(
      input,
      'done',
      slots.map(({ index }) => ({ index, media: [{ ...media, width: [400, 800, 1600][index] }] })),
    ),
  )
  assert.deepEqual(
    actual.map((i) => i.w / i.h),
    [0.5, 1, 2],
  )
  assert.ok(!intersects(bounds(actual), blocked))
  assert.equal(board.items[1], blocked)
  assert.ok(actual[0].x !== slots[0].x || actual[0].y !== slots[0].y)
  checkGrid(actual, 3)
  board.history()
  assert.deepEqual(board.items, [art, blocked])
  await board.flush()
})

test('post-reload completion without previous slots also uses a compact grid', async () => {
  const board = new Board(doc, write)
  const other = board.reserveGeneration([{ ...input, key: 'active' }], { viewport })
  const actual = board.receive(
    job(
      input,
      'done',
      [2, 0, 1].map((index) => ({ index, media: [media] })),
    ),
  )
  checkGrid(actual, 3)
  assert.ok(!intersects(bounds(actual), bounds(other)))
  await board.flush()
})
