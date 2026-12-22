import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareBatch, relatedFrames } from '../src/batch.ts'
import { initial, snapshot } from '../src/drawing.ts'
import type { Item, Channel, Job } from '../../shared/types.ts'
const preview: Channel = {
  id: 'preview',
  name: '试绘',
  kind: 'preview',
  model: '试绘',
  url: '',
  shared: true,
}
const live: Channel = {
  ...preview,
  id: 'a1',
  name: '模拟站',
  kind: 'openai',
  model: 'gpt-image-2',
  url: 'https://example.invalid',
}
const limits = { guest: false, allow8k: false }
const photo: Item = { x: 0, y: 0, w: 40, h: 40, id: 'source', name: '底板', media: 'photo' }
const text: Item = { ...photo, id: 'note', media: undefined, text: '共用描述' }
const frame: Item = {
  ...photo,
  id: 'frame1',
  media: undefined,
  draft: true,
  inputs: [text.id, photo.id],
  prompt: '暖色',
}
const other: Item = {
  ...frame,
  id: 'frame2',
  prompt: '黑白',
  drawing: snapshot(live, { ...initial, ratio: '1:1', count: 2, quality: 'high' }),
}
const all = [photo, text, frame, other]

test('选共用来源只取直连框，多选框、区域不扩散；每个框独立还原模型、参数、输入顺序', () => {
  assert.deepEqual(relatedFrames(all, [text, photo]), [frame, other])
  assert.deepEqual(relatedFrames(all, [photo, other]), [other])
  assert.deepEqual(relatedFrames(all, [photo], true), [])
  const [a, b] = prepareBatch(all, [frame, other], [preview, live], limits, undefined)
  assert.equal(a.error + b.error, '')
  assert.equal(a.input.channel, 'preview')
  assert.equal(a.input.prompt, '共用描述\n暖色')
  assert.equal(b.input.prompt, '共用描述\n黑白')
  assert.deepEqual(b.input.sources, ['frame2', 'note', 'source'])
  assert.deepEqual(b.input.refs, ['photo'])
  assert.equal(b.input.channel, 'a1')
  assert.equal(b.input.count, 2)
  assert.equal(b.input.quality, 'high')
})
test('锁定、任务进行中、隐藏引用及失效渠道不静默替换，未设模型时保持本地试绘', () => {
  const run = (f: Item, jobs: Job[] = []) =>
    prepareBatch(all, [f], [preview, { ...live, id: 'a2' }], limits, undefined, jobs)[0]
  assert.match(run(other).error, /未连接/)
  assert.match(run({ ...frame, locked: true }).error, /解锁/)
  assert.match(run(frame, [{ status: 'pending', input: { sources: [frame.id] } } as Job]).error, /进行中/)
  assert.match(
    prepareBatch([{ ...photo, hidden: true }, text, frame], [frame], [preview], limits, undefined)[0].error,
    /隐藏/,
  )
  assert.equal(run(frame).channel.id, 'preview')
})
