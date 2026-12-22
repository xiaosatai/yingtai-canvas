import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Channel, Item } from '../../shared/types.ts'
import { prepareBatch } from '../src/batch.ts'
import { initial, snapshot } from '../src/drawing.ts'
import {
  compileGeneration,
  editMentionText,
  insertImageMention,
  mentionGroups,
  mentionLimit,
  removeImageMention,
  trimMentionText,
} from '../src/mentions.ts'

const base = { x: 0, y: 0, w: 200, h: 100 }
const a: Item = { ...base, id: 'a', name: '底图', media: 'media-a' }
const b: Item = { ...base, id: 'b', name: '颜色样本', media: 'media-b' }
const c: Item = { ...base, id: 'c', name: '材质', media: 'media-c' }
const note: Item = {
  ...base,
  id: 'note',
  name: '创意要求',
  text: '先用@图2 再用@图1 对比@图2',
  mentions: [
    { start: 2, end: 5, itemId: b.id },
    { start: 8, end: 11, itemId: a.id },
    { start: 14, end: 17, itemId: b.id },
  ],
}
const live: Channel = {
  id: 'offline-fixture',
  name: '测试',
  kind: 'openai',
  model: 'gpt-image-2',
  url: 'https://example.invalid',
  shared: true,
}
const preview: Channel = { ...live, id: 'preview', kind: 'preview', model: '试绘', url: '' }
const frame: Item = {
  ...base,
  draft: true,
  id: 'frame',
  name: '生成框',
  inputs: [a.id, note.id, b.id, c.id],
  prompt: '放大@图1',
  drawing: snapshot(live, { ...initial, ratio: '1:1', count: 2 }),
}

test('只发现文字直连的可见生成框，并按框保留可见输入缩略图顺序', () => {
  const hidden = { ...c, hidden: true }
  const second = { ...frame, id: 'second', inputs: [b.id, a.id, note.id] }
  const groups = mentionGroups(
    [
      a,
      b,
      hidden,
      note,
      frame,
      second,
      { ...frame, id: 'no-note', inputs: [a.id] },
      { ...frame, id: 'hidden', hidden: true },
      { ...frame, id: 'historical', inputs: [a.id], parents: [note.id] },
    ],
    note.id,
  )
  assert.deepEqual(
    groups.map(({ frame, images }) => [frame.id, images.map((i) => i.id)]),
    [
      [frame.id, [a.id, b.id]],
      [second.id, [b.id, a.id]],
    ],
  )
})

test('普通任务保持已连接的图序，按实际序号转换正文，重复引用复用图号', () => {
  const d = { ...c, id: 'd', media: 'media-d' }
  const result = compileGeneration([c, a, note, d, b], '看 @图2，再放大 @图4')
  assert.equal(result.error, '')
  assert.deepEqual(result.refs, [c.media, a.media, d.media, b.media])
  assert.equal(result.prompt, '先用图4 再用图2 对比图4\n看 @图2，再放大 @图4')
})

test('批量和试绘均使用相同的图号、图序，重排连线不影响绑定对象', () => {
  const second = {
    ...frame,
    id: 'second',
    inputs: [b.id, c.id, a.id, note.id],
    drawing: snapshot(preview, initial),
  }
  const rows = prepareBatch(
    [frame, second, a, b, c, note],
    [frame, second],
    [preview, live],
    { guest: false, allow8k: false },
    undefined,
  )
  assert.deepEqual(
    rows.map((row) => row.error),
    ['', ''],
  )
  assert.deepEqual(
    rows.map((row) => row.input.refs),
    [
      [a.media, b.media, c.media],
      [b.media, c.media, a.media],
    ],
  )
  assert.deepEqual(
    rows.map((row) => row.input.prompt),
    ['先用图2 再用图1 对比图2\n放大@图1', '先用图1 再用图3 对比图1\n放大@图1'],
  )
  assert.deepEqual(
    rows.map((row) => row.input.count),
    [2, 1],
  )
  assert.deepEqual(rows[1].input.sources, [second.id, b.id, c.id, a.id, note.id])
})

test('断开、隐藏及只在另一个生成框中出现的图片不偷偷替换，素材相同的节点也不能顶替', () => {
  const replacement = { ...b, id: 'replacement' }
  assert.match(compileGeneration([note, a, replacement], '').error, /未接入本生成框/)
  assert.match(compileGeneration([note, a, { ...b, hidden: true }], '').error, /已隐藏/)
  const second = { ...frame, id: 'second', inputs: [a.id, note.id, replacement.id] }
  const rows = prepareBatch(
    [frame, second, a, b, c, note, replacement],
    [frame, second],
    [preview, live],
    { guest: false, allow8k: false },
    undefined,
  )
  assert.equal(rows[0].error, '')
  assert.match(rows[1].error, /未接入本生成框/)
  assert.match(compileGeneration([{ ...note, text: '破损' }, a, b], '').error, /已损坏/)
})

test('纯文本、手打图号和旧文字保持原义，不从内容猜测节点身份', () => {
  const plain = { ...note, text: '@图2 不绑定 @任意文本', mentions: undefined }
  const result = compileGeneration([a, plain, b], '参照 @图1')
  assert.equal(result.error, '')
  assert.equal(result.prompt, '@图2 不绑定 @任意文本\n参照 @图1')
  assert.deepEqual(result.refs, [a.media, b.media])
})

test('UTF-16 光标、相同 @ 标签、修剪、删除和替换保留正确范围', () => {
  const state = { text: '  🍋前 @后  ', mentions: [] }
  const inserted = insertImageMention(state, 6, 7, a.id, 1)!
  assert.equal(inserted.state.text, '  🍋前 @图1 后  ')
  const clean = trimMentionText(inserted.state)
  assert.deepEqual(clean.mentions, [{ start: 4, end: 7, itemId: a.id }])
  const second = insertImageMention(clean, 7, 7, b.id, 1)!
  assert.equal(second.state.text, '🍋前 @图1@图1 后')
  const edited = editMentionText(second.state, '🍋前 @图1 后', 4, [4, 7])
  assert.deepEqual(edited.mentions, [{ start: 4, end: 7, itemId: b.id }])
  assert.equal(removeImageMention(edited, edited.mentions[0]).text, '🍋前  后')
  // Pasting label-shaped characters over a bound selection is plain input.
  assert.deepEqual(editMentionText(edited, edited.text, 7, [4, 7]).mentions, [])
  assert.equal(insertImageMention({ text: '字'.repeat(4000), mentions: [] }, 0, 0, a.id, 1), undefined)
})

test('限制单节点引用数量，达到上限时仍可替换已有引用', () => {
  const state = {
    text: '@图1 '.repeat(mentionLimit),
    mentions: Array.from({ length: mentionLimit }, (_, i) => ({
      start: i * 4,
      end: i * 4 + 3,
      itemId: a.id,
    })),
  }
  assert.equal(insertImageMention(state, 0, 0, b.id, 2), undefined)
  assert.equal(insertImageMention(state, 0, 3, b.id, 2)?.state.mentions[0].itemId, b.id)
  assert.equal(compileGeneration([a, { ...note, ...state }], '').error, '')
  assert.match(
    compileGeneration([a, { ...note, ...state, mentions: [...state.mentions, state.mentions[0]] }], '').error,
    /128/,
  )
})
