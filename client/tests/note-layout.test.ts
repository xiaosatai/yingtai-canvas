import { test } from 'node:test'
import assert from 'node:assert/strict'
import { noteHeight, noteLayout, wrapNote } from '../src/note-layout.ts'

test('a 300-wide note has a 25px font, horizontal insets and 14px above and below the lines', () => {
  const lines = wrapNote('第一行\n第二行')
  const height = noteHeight('第一行\n第二行', 300)
  const box = noteLayout(lines, 300, height)
  assert.match(box.font, /\b25px\b/)
  assert.equal(box.x, 18)
  assert.equal(box.height - lines.length * box.lineHeight, 28)
  assert.equal(noteHeight('', 300), 65)
  assert.equal(height, 102)
})

test('explicit blank lines, CRLF and tabs match the visual line count', () => {
  const text = '第一行\r\n\r\n\t第三行\r'
  assert.deepEqual(wrapNote(text), ['第一行', '', '    第三行', ''])
  assert.equal(noteHeight(text, 300), 28 + 4 * 37)
})

test('wraps Chinese inside the insets and keeps paired punctuation with text', () => {
  assert.deepEqual(wrapNote('一二三四五六七八九十甲'), ['一二三四五六七八九十', '甲'])
  assert.deepEqual(wrapNote('一二三四五六七八九十。'), ['一二三四五六七八九', '十。'])
  assert.deepEqual(wrapNote('一二三四五六七八九（十）'), ['一二三四五六七八九', '（十）'])
})

test('prefers word boundaries but can still wrap a long identifier without losing characters', () => {
  assert.deepEqual(wrapNote('one two three four five'), ['one two three four ', 'five'])
  const text = 'Detail_01'.repeat(30)
  const lines = wrapNote(text)
  assert.ok(lines.length > 1)
  assert.ok(lines.every((line) => line.length > 0 && line.length <= 18))
  assert.equal(lines.join(''), text)
})

test('wrapping preserves full graphemes, not just code points', () => {
  for (const cluster of ['👨‍👩‍👧‍👦', '🇨🇳', 'e\u0301']) {
    const lines = wrapNote(cluster.repeat(23))
    assert.ok(lines.length > 1)
    assert.ok(lines.every((line) => !line.replaceAll(cluster, '')))
    assert.equal(lines.join(''), cluster.repeat(23))
  }
})

test('resizing scales line positions proportionally; short legacy boxes fit their last baseline', () => {
  const text = '一二三四五六七八九十甲'
  const lines = wrapNote(text)
  for (const width of [32, 225, 300, 612.5, 8000]) {
    const h = noteHeight(text, width)
    const box = noteLayout(lines, width, h)
    assert.ok(Math.abs(h - (width / 300) * 102) < 1e-8)
    assert.ok(Math.abs(box.baseline - 42) < 1e-8)
    assert.equal(box.lineHeight, 37)
  }
  const old = noteLayout(lines, 300, 36.25)
  assert.ok(old.lineHeight > 0 && old.lineHeight < 37)
  assert.ok(old.baseline + old.lineHeight < old.height)
})
