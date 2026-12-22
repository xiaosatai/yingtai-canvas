import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Item, Project } from '../../shared/types.ts'
import { Board, bounds } from '../src/board.ts'
import { cloneNodes, clipboardBitmap, clipboardFiles, installClipboard } from '../src/clipboard.ts'
import { compileGeneration } from '../src/mentions.ts'

const a: Item = { id: 'source-id', name: '海报', media: 'media-id', x: -95, y: 50, w: 300, h: 180 }
const b: Item = { ...a, id: 'second-id', name: '色板', media: 'color-id', y: 250 }
const note: Item = {
  id: 'note-id',
  name: '要求',
  text: '保留@图2',
  noteTone: 'rose',
  mentions: [{ start: 2, end: 5, itemId: a.id }],
  x: 300,
  y: 32,
  w: 260,
  h: 75,
}
const draft: Item = {
  id: 'draft-id',
  name: '生成框',
  draft: true,
  prompt: '设计描述',
  inputs: [b.id, note.id, a.id],
  drawing: {
    channel: 'channel-id',
    kind: 'preview',
    model: 'local',
    format: 'png',
    tier: '1K',
    ratio: '1:1',
    count: 2,
  },
  x: 650,
  y: 0,
  w: 324,
  h: 216,
}
const result: Item = {
  ...a,
  id: 'output-id',
  media: 'output-media',
  x: 1060,
  parents: [draft.id, a.id, b.id],
  mutedParents: [a.id],
  locked: true,
  task: 'job-id',
  generation: {
    channel: 'channel-id',
    prompt: '设计描述',
    format: 'png',
    tier: '1K',
    ratio: '1:1',
    count: 1,
    action: 'create',
    previous: 'job-id',
    refs: [b.media!, a.media!],
  },
}
const graph = [a, b, note, draft, result]

test('剪贴板：重建有序输入、来源和提及；保留绘图参数与媒体，副本不冒充原任务', () => {
  const [one, two, copy, frame, out] = cloneNodes(graph)
  assert.notEqual(one.id, a.id)
  assert.deepEqual(frame.inputs, [two.id, copy.id, one.id])
  assert.deepEqual(frame.drawing, draft.drawing)
  assert.notEqual(frame.drawing, draft.drawing)
  assert.deepEqual(out.parents, [frame.id, one.id, two.id])
  assert.deepEqual(out.mutedParents, [one.id])
  assert.equal(out.locked, false)
  assert.equal(out.task, undefined)
  assert.equal(out.generation?.previous, undefined)
  assert.equal(result.generation?.previous, 'job-id')
  assert.equal(copy.noteTone, note.noteTone)
  assert.equal(copy.mentions?.[0].itemId, one.id)
  const compiled = compileGeneration([two, copy, one], frame.prompt!)
  assert.deepEqual(compiled.refs, [b.media, a.media])
  assert.equal(compiled.prompt, '保留图2\n设计描述')
  assert.equal(compiled.error, '')
})

test('剪贴板：未复制的图片不得按原 ID 错接另一画板，失效 @ 阻止发送', () => {
  const [two, copy, frame, out] = cloneNodes([b, note, draft, result])
  assert.deepEqual(frame.inputs, [two.id, copy.id])
  assert.deepEqual(out.parents, [frame.id, two.id])
  assert.deepEqual(out.mutedParents, [])
  assert.notEqual(copy.mentions?.[0].itemId, a.id)
  assert.match(compileGeneration([two, copy, a], frame.prompt!).error, /未接入/)
})

test('剪贴板：多选保留独立图层组和区域；单个副本不加入旧组', () => {
  const region = { id: 'area', name: '区域', tone: 'teal' as const, collapsed: true }
  const layers = [a, b].map((i) => ({ ...i, group: 'stack', region }))
  const [one, two] = cloneNodes(layers)
  assert.ok(one.group && one.group === two.group && one.group !== 'stack')
  assert.ok(one.region && one.region.id === two.region?.id && one.region.id !== 'area')
  assert.equal(one.region.collapsed, false)
  const [solo] = cloneNodes([layers[0]])
  assert.equal(solo.group, undefined)
  assert.equal(solo.region, undefined)
})

function dib(width = 2, height = 2, depth = 24) {
  const data = new Uint8Array(56)
  const header = new DataView(data.buffer)
  header.setUint32(0, 40, true)
  header.setInt32(4, width, true)
  header.setInt32(8, height, true)
  header.setUint16(12, 1, true)
  header.setUint16(14, depth, true)
  data.set([0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 255, 255, 255, 0, 0], 40)
  return new Blob([data])
}

test('剪贴板：24/32 位 DIB 补 BMP 头，保留像素、倒序行和既有 BMP', async () => {
  for (const source of [dib(), dib(2, -2, 32)]) {
    const bitmap = await clipboardBitmap(source)
    const header = new DataView(await bitmap.arrayBuffer())
    assert.equal(bitmap.type, 'image/bmp')
    assert.equal(header.getUint16(0, true), 0x4d42)
    assert.equal(header.getUint32(2, true), bitmap.size)
    assert.equal(header.getUint32(10, true), 54)
    assert.deepEqual(await bitmap.slice(14).arrayBuffer(), await source.arrayBuffer())
    assert.deepEqual(await (await clipboardBitmap(bitmap)).arrayBuffer(), await bitmap.arrayBuffer())
  }
})

test('剪贴板：解码前拒绝缺失像素、畸形头部和超大位图', async () => {
  for (const bad of [
    dib(0),
    dib(2, 2, 8),
    dib(30000, 10),
    dib(8192, 8192),
    dib(3, 2),
    dib().slice(0, 55),
    new Blob(['BM']),
  ]) {
    await assert.rejects(clipboardBitmap(bad), /Photoshop/)
  }
})

test('剪贴板：系统同时暴露 files 与 items 不重复导入；仅 items 时跳过私有格式', () => {
  const image = new File(['test'], 'clipboard.png', { type: 'image/png' })
  const items = [
    {
      kind: 'file',
      getAsFile: () => {
        throw Error()
      },
    },
    { kind: 'string' },
    { kind: 'file', getAsFile: () => image },
  ]
  assert.deepEqual(clipboardFiles({ files: [image], items } as unknown as DataTransfer), [image])
  assert.deepEqual(clipboardFiles({ files: [], items } as unknown as DataTransfer), [image])
})

function createBoard(items: Item[]) {
  const doc: Project = { id: crypto.randomUUID(), title: '验证', scene: { items }, updated: 1, rev: 1 }
  return new Board(doc, async (p) => ({ ...p, rev: p.rev + 1 }))
}

// Window facade only: never read or change the operating system's clipboard.
test('剪贴板：同页跨画板粘贴，隐私、选区、撤销和账号隔离', async (t) => {
  const events = new EventTarget()
  let modal = false
  Object.assign(globalThis, {
    window: Object.assign(events, { getSelection: () => null }),
    document: { querySelector: () => modal },
  })
  const source = createBoard(graph),
    target = createBoard([]),
    other = createBoard([])
  let close = () => {}
  t.after(async () => {
    close()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
    await Promise.all([source.flush(), target.flush(), other.flush()])
  })
  let message = ''
  const mount = (board: Board, userId = 'account-id') => {
    close()
    close = installClipboard({
      board,
      userId,
      notify: (text) => {
        message = text
      },
      center: () => ({ x: 400, y: 300 }),
      importFiles: () => {
        throw Error()
      },
    })
  }
  const values = new Map<string, string>()
  const dispatch = (type: string) =>
    events.dispatchEvent(
      Object.assign(new Event(type, { cancelable: true }), {
        clipboardData: {
          files: [],
          items: [],
          setData: (k: string, v: string) => values.set(k, v),
          getData: (k: string) => values.get(k) ?? '',
        },
      }),
    )
  mount(source)
  source.select(graph.map((i) => i.id).reverse())
  assert.equal(dispatch('copy'), false)
  assert.doesNotMatch([...values.values()].join(' '), /account-id|channel-id|media-id|draft-id|设计描述|保留/)
  source.remove()
  mount(target)
  assert.equal(dispatch('paste'), false)
  assert.equal(target.items.length, 5)
  assert.deepEqual(
    target.selected.map((i) => i.name),
    graph.map((i) => i.name),
  )
  const rect = bounds(target.items)
  assert.equal(rect.x + rect.w / 2, 400)
  assert.equal(rect.y + rect.h / 2, 300)
  assert.equal(target.items[4].x - target.items[0].x, result.x - a.x)
  dispatch('paste')
  assert.notEqual(target.items[5].x, target.items[0].x)
  assert.notEqual(target.items[5].id, target.items[0].id)
  target.history()
  assert.equal(target.items.length, 5)
  target.history()
  assert.equal(target.items.length, 0)
  modal = true
  assert.equal(dispatch('paste'), true)
  modal = false
  mount(other, 'another-user')
  dispatch('paste')
  assert.equal(other.items.length, 0)
  assert.match(message, /失效/)
  values.clear()
  values.set('text/plain', '外部文本\r\n@图1')
  dispatch('paste')
  assert.equal(other.items[0].text, '外部文本\n@图1')
  assert.equal(other.items[0].mentions, undefined)
  values.set('text/plain', '长'.repeat(4001))
  dispatch('paste')
  assert.equal(other.items.length, 1)
  assert.match(message, /4000/)
})
