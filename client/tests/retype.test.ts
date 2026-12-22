import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanRetypeText, parseRetypeEdit } from '../../shared/retype.ts'
import {
  alignLine,
  boxBetween,
  manualText,
  mergeRetype,
  repairBox,
  repairRows,
  retypeHistory,
  trackRetype,
} from '../src/retype.ts'

const image = { w: 1000, h: 800 }
const first = manualText({ x: 0.1, y: 0.2, w: 0.6, h: 0.1 }, image, 'first')
const second = manualText({ x: 0.1, y: 0.6, w: 0.6, h: 0.1 }, image, 'second')

test('短行定位偏低时按附近墨色对齐，不改手动框、无对比度或相邻两行', () => {
  const rgba = new Uint8ClampedArray(100 * 100 * 4).fill(255)
  const text = { ...first, original: 'STUDIO 27', color: '#000000' }
  const line = (y: number) => {
    for (let x = 20; x < 60; x += 3) rgba.set([0, 0, 0, 255], (100 * y + x) * 4)
  }
  for (let y = 16; y < 26; y++) line(y)
  assert.equal(alignLine(text, rgba, 100, 100).box.y, 0.16)
  assert.equal(alignLine(first, rgba, 100, 100), first)
  for (let x = 0; x < 100; x++) rgba.set([0, 0, 0, 255], (100 * 35 + x) * 4)
  assert.equal(alignLine(text, rgba, 100, 100).box.y, 0.16)
  line(32)
  assert.equal(alignLine(text, rgba, 100, 100), text)
  rgba.fill(255)
  assert.equal(alignLine(text, rgba, 100, 100), text)
})

test('手动选区允许反向拖拽，未启用选区不改图；位置与擦除框独立保存', () => {
  assert.deepEqual(boxBetween({ x: 0.75, y: 0.5 }, { x: 0.25, y: 0.1 }), { x: 0.25, y: 0.1, w: 0.5, h: 0.4 })
  assert.equal(first.edited, undefined)
  assert.equal(first.size, 69)
  const text = {
    ...first,
    original: '第一行\n第二行',
    text: '新字\n2026',
    x: 0.24,
    y: 0.36,
    edited: true as const,
  }
  assert.deepEqual(
    parseRetypeEdit(JSON.parse(JSON.stringify({ source: 'asset-1', texts: [text, second] }))),
    {
      source: 'asset-1',
      texts: [text, second],
    },
  )
  assert.equal(text.box.x, 0.1)
  assert.equal(cleanRetypeText('中文\r\n新行\u0000'), '中文\n新行')
})

test('元数据拒绝外链、越界几何、非法颜色、重复标识和非有限数字', () => {
  for (const value of [
    { source: 'https://invalid/asset', texts: [first] },
    { source: 'asset', texts: [first, first] },
    { source: 'asset', texts: [{ ...first, box: { ...first.box, w: 1 } }] },
    { source: 'asset', texts: [{ ...first, x: Number.NaN }] },
    { source: 'asset', texts: [{ ...first, text: 'a'.repeat(401) }] },
    { source: 'asset', texts: [{ ...first, color: 'var(--script)' }] },
    { source: 'asset', texts: [{ ...first, font: 'url()' }] },
  ])
    assert.equal(parseRetypeEdit(value), null)
})

test('再次识别会避开已有编辑，连续输入按一组撤销并可重做', () => {
  const previous = [{ ...first, text: '第一行\n补充', edited: true as const }]
  assert.equal(mergeRetype(previous, [{ ...first, id: 'again' }]), previous)
  assert.deepEqual(mergeRetype(previous, [second]), [...previous, second])
  let history = retypeHistory(previous)
  for (const text of ['A', 'AB', 'ABC']) {
    history = trackRetype(history, { type: 'change', group: 'field', update: (all) => [{ ...all[0], text }] })
  }
  assert.equal(history.past.length, 1)
  history = trackRetype(history, { type: 'undo' })
  assert.equal(history.present, previous)
  assert.equal(trackRetype(history, { type: 'redo' }).present[0].text, 'ABC')
  assert.equal(trackRetype(history, { type: 'change', update: () => [second] }).future.length, 0)
})

test('补底逐行保持不透明纯色，并按距离和透明度融合相邻背景', () => {
  const box = { x: 2, y: 1, w: 1, h: 3 }
  const flat = [110, 140, 160, 255] as const
  const rows = new Uint8ClampedArray(12)
  repairRows(box, { top: [flat], right: [], bottom: [flat], left: [] }, 0, rows)
  assert.deepEqual([...rows], [...flat, ...flat, ...flat])

  const gradient = new Uint8ClampedArray(12)
  repairRows(box, { top: [[0, 0, 0, 255]], bottom: [[200, 200, 200, 255]], left: [], right: [] }, 0, gradient)
  assert.deepEqual([...gradient], [50, 50, 50, 255, 100, 100, 100, 255, 150, 150, 150, 255])

  const translucent = new Uint8ClampedArray(4)
  repairRows(
    box,
    { top: [[255, 255, 255, 0]], bottom: [[10, 20, 30, 255]], left: [], right: [] },
    1,
    translucent,
  )
  assert.deepEqual([...translucent], [10, 20, 30, 128])
  const overlap = new Uint8ClampedArray(8)
  repairRows({ x: 1, y: 1, w: 2, h: 1 }, { top: [flat], bottom: [], left: [], right: [] }, 0, overlap)
  assert.deepEqual([...overlap], [...flat, ...flat])
  assert.deepEqual(repairBox({ x: 0, y: 0, w: 1, h: 0.2 }, 100, 100), { x: 0, y: 0, w: 100, h: 21 })
})
