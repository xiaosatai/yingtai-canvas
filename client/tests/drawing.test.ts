import test from 'node:test'
import assert from 'node:assert/strict'
import type { Channel, Recipe } from '../../shared/types.ts'
import {
  batchLimit,
  customError,
  nb21,
  nb3,
  openSize,
  preset,
  qualityChoices,
  referenceLimit,
} from '../../shared/image-options.ts'
import {
  available,
  controls,
  initial,
  issue,
  pixelLabel,
  restore,
  selectedChannel,
  settingsFor,
  snapshot,
  switchTo,
  waiting,
} from '../src/drawing.ts'

const preview: Channel = {
  id: 'preview',
  name: '本地试绘',
  kind: 'preview',
  model: '试绘',
  url: '',
  shared: true,
}
const choices = available([preview])
const limits = { allow8k: false, guest: false }
const model = (name: string) => choices.find((c) => c.model === name)!
const sun = model('gpt-image-2.5-sunburst'),
  gpt = model('gpt-image-2'),
  nano = model(nb3)

test('models without a channel can be prepared, but a missing channel must never be replaced implicitly', () => {
  assert.equal(choices.length, 6)
  assert.deepEqual(choices.map(waiting), [false, true, true, true, true, true])
  const a = { ...sun, id: 'a', name: 'A', url: 'https://example.invalid/v1' },
    b = { ...a, id: 'b', name: 'B', shared: true }
  const saved = snapshot(a, initial)
  assert.equal(available([preview, a, b]).filter((c) => c.model === sun.model).length, 2)
  assert.equal(selectedChannel([preview, b, a], saved).id, 'a')
  assert.equal(waiting(selectedChannel([preview, b], saved)), true)
  assert.equal(waiting(selectedChannel([preview, { ...a, model: gpt.model }], saved)), true)
})

test('all image quality levels, downgrade rules, protocol separation and transparent PNG lock', () => {
  const max: Recipe = { ...initial, quality: 'max', format: 'webp', transparent: true, tier: '4K', count: 12 }
  for (const c of choices) {
    const r = settingsFor(c, max, limits, 0)
    if (c.model === nb3) {
      assert.equal(r.quality, undefined)
      assert.equal(r.thinking, 'MEDIUM')
    } else assert.equal(r.quality, c.model.includes('2.5') ? 'max' : 'high')
    if (c.model === nb21) assert.equal(r.transparent, false)
    else {
      assert.equal(r.format, 'png')
      assert.equal(r.transparent, true)
    }
    assert.equal(r.count, c === preview ? 12 : 2)
  }
  assert.equal(settingsFor(preview, max, limits, 1).transparent, false)
  assert.equal(settingsFor(preview, max, limits, 2).transparent, true)
  assert.deepEqual(qualityChoices('gpt-image-1.5'), ['auto', 'low', 'medium', 'high'])
  assert.equal(qualityChoices('private-model').length, 6)
  const open = switchTo(sun, preview, initial, limits, 0)
  assert.deepEqual([open.ratio, open.tier, open.autoScale, open.quality], ['1:1', '1K', true, 'auto'])
  assert.equal(switchTo(gpt, sun, { ...open, quality: 'xhigh' }, limits, 0).quality, 'high')
  assert.equal(switchTo(nano, sun, { ...max, pixels: '1024x1024' }, limits, 0).pixels, undefined)
})

test('OpenAI selector and provider agree on every displayed pixel pair and automatic dimensions', () => {
  const a = controls(sun, limits, 0)
  for (const tier of a.tiers)
    for (const ratio of a.ratios) {
      const r = settingsFor(sun, { ...initial, tier, ratio }, limits, 0)
      const s = openSize(sun.model, r)
      assert.equal(issue(sun, r), '')
      assert.equal(s === 'auto' ? '自动比例' : s.replace('x', ' × '), pixelLabel(sun, r))
      if (ratio !== 'auto') assert.equal(customError(sun.model, s), '')
    }
  assert.deepEqual(preset(false, '1:1', '4K'), [2880, 2880])
  assert.deepEqual(preset(false, '2:3', '4K'), [2336, 3520])
  assert.deepEqual(preset(false, '16:9', '1K'), [1536, 864])
  assert.deepEqual(preset(false, '9:21', '2K'), [1152, 2688])
  assert.match(customError(gpt.model, '1025x1024'), /16/)
  assert.match(customError(gpt.model, '3840x3840'), /总像素/)
  assert.match(customError(gpt.model, '3840x1024'), /宽高比/)
})

test('all 56 native presets, custom dimensions and deployment-gated 8K', () => {
  const a = controls(nano, { ...limits, allow8k: true }, 0)
  assert.equal(a.ratios.length, 15)
  assert.equal(a.tiers.length, 4)
  for (const tier of a.tiers)
    for (const ratio of a.ratios.filter((x) => x !== 'auto')) {
      const [w, h] = preset(true, ratio, tier)!
      const [x, y] = ratio.split(':').map(Number)
      assert.ok(Math.abs((w * y) / (h * x) - 1) < 0.01)
      assert.equal(pixelLabel(nano, { ...initial, tier, ratio }), `${w} × ${h}`)
    }
  assert.deepEqual(preset(true, '16:9', '2K'), [2720, 1530])
  assert.deepEqual(preset(true, '1:8', '8K'), [2816, 22528])
  assert.equal(preset(true, '9:21', '1K'), undefined)
  assert.equal(customError(nb3, '911x599'), '')
  assert.match(customError(nb3, '4096x256'), /1:8/)
  assert.match(customError(nb3, '4096x2048'), /总像素/)
  assert.equal(controls(nano, limits, 0).tiers.includes('8K'), false)
  const r = settingsFor(
    nano,
    { ...initial, ratio: '4:3', pixels: '832x830', tier: '4K', quality: 'high' },
    limits,
    0,
  )
  assert.deepEqual([r.pixels, r.ratio, r.tier, r.quality], ['832x830', 'auto', '1K', undefined])
})

test('snapshot preserves explicit false values without inheriting job references, roles or URLs', () => {
  const r = settingsFor(
    nano,
    { ...initial, thinking: 'HIGH', transparent: false, search: false, format: 'jpeg' },
    limits,
    0,
  )
  const d = snapshot(
    { ...nano, url: 'https://example.invalid' },
    { ...r, refs: ['original'], mask: 'old', previous: 'billing', prompt: 'old prompt' },
  )
  for (const key of ['prompt', 'action', 'refs', 'mask', 'previous', 'url', 'secret', 'shared'])
    assert.ok(!(key in d))
  const copy = restore(JSON.parse(JSON.stringify(d)), 'new')
  assert.deepEqual(
    [copy.transparent, copy.search, copy.format, copy.thinking, copy.prompt, copy.refs],
    [false, false, 'jpeg', 'HIGH', 'new', []],
  )
  assert.equal(restore(undefined, '').channel, 'preview')
  assert.deepEqual([preview, nano, sun].map(referenceLimit), [8, 14, 16])
  assert.deepEqual(
    [
      batchLimit(initial, true),
      batchLimit(initial, false),
      batchLimit({ tier: '4K' }, false),
      batchLimit({ tier: '8K' }, false),
    ],
    [8, 15, 2, 1],
  )
})
