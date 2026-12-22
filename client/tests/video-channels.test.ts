import assert from 'node:assert/strict'
import test from 'node:test'
import { videoModels } from '../../shared/video.ts'
import { isImageModel } from '../../shared/image-target.ts'
import { available } from '../src/drawing.ts'
import {
  matchesCategory,
  catalogMatches,
  retainedChoices,
  profileIssue,
  withCategory,
  incompatibleModel,
  matchesCatalogModel,
  modelBindings,
  validModelId,
  videoPresets,
} from '../src/channel-models.ts'

test('个人与共享预设仅列已支持的视频 ID；目录可搜索中文满参和 HappyWan', () => {
  assert.deepEqual(
    videoPresets.map(({ id }) => id),
    videoModels,
  )
  for (const model of videoPresets) {
    assert.ok(validModelId(model.id))
    assert.equal(model.kind, 'openai')
    assert.equal(incompatibleModel(model.id, 'openai', false), false)
    assert.equal(incompatibleModel(model.id, 'gemini', true), false)
    assert.equal(incompatibleModel(model.id, 'gemini', false), true)
  }
  const search = (text: string) => videoPresets.filter((m) => matchesCatalogModel(m.id, m.label, text))
  assert.equal(search('满参').length, 2)
  assert.deepEqual(
    search('happywan').map((m) => m.id),
    ['happywan'],
  )
  assert.equal(validModelId('seedance-2.0-1080p-满参'), false)
  assert.equal(validModelId('模型'), false)
})

test('已绑定视频、旧视频 ID 和文字模型不能进入绘图、扩边和超分选项', () => {
  const base = { kind: 'openai', shared: false, name: '离线', url: 'https://api.openai.com/v1' } as const
  const channels = [
    { ...base, id: 'legacy', model: 'happywan' },
    { ...base, id: 'custom', model: 'vendor-v', modelType: 'video' as const, videoProfile: 'happywan' },
    { ...base, id: 'text', model: 'vision', modelType: 'text' as const },
  ]
  assert.ok(available(channels).every((c) => c.id.startsWith('plan:')))
  for (const c of channels) {
    assert.equal(isImageModel(c, 'outpaint'), false)
    assert.equal(isImageModel(c, 'upscale'), false)
  }
})

test('绑定构造器按 ID 锁定视频分类，不允许草稿将普通型号设为视频', () => {
  assert.deepEqual(
    modelBindings(['happywan', 'seedance-unknown', 'vision-model', 'image-model'], {
      happywan: 'text',
      'seedance-unknown': 'video',
      'vision-model': 'text',
    }),
    [
      { id: 'happywan', modelType: 'video' },
      { id: 'seedance-unknown', modelType: 'image' },
      { id: 'vision-model', modelType: 'text' },
      { id: 'image-model', modelType: 'image' },
    ],
  )
})

test('分类切换不改已有选择；自定义型号必须先指定兼容规格，内置图像不能映射为视频', () => {
  const types = withCategory({}, ['relay-foo', 'gpt-image-2', 'happywan'], 'video')
  assert.match(profileIssue(['relay-foo'], types, true), /请选择|请为/)
  assert.throws(() => modelBindings(['relay-foo'], types))
  types['relay-foo'] = { videoProfile: 'happywan' }
  const mixed = withCategory(types, ['relay-foo', 'vision-v2', 'constructor'], 'text')
  assert.match(profileIssue(['relay-foo'], mixed, false), /OpenAI/)
  assert.equal(profileIssue(['relay-foo'], mixed, true), '')
  assert.deepEqual(
    modelBindings(['relay-foo', 'gpt-image-2', 'happywan', 'vision-v2', 'constructor'], mixed),
    [
      { id: 'relay-foo', modelType: 'video', videoProfile: 'happywan' },
      { id: 'gpt-image-2', modelType: 'image' },
      { id: 'happywan', modelType: 'video' },
      { id: 'vision-v2', modelType: 'text' },
      { id: 'constructor', modelType: 'text' },
    ],
  )
  assert.equal(matchesCategory('unknown', 'text', mixed), true)
  assert.equal(matchesCategory('relay-foo', 'image', mixed), false)
  assert.equal(matchesCategory('relay-foo', 'video', mixed), true)
  assert.equal(matchesCategory('happywan', 'text', mixed), false)
  assert.equal(matchesCategory('vision-v2', 'video', mixed), false)
  assert.equal(matchesCategory('gpt-image-2', 'all', mixed), true)
  assert.deepEqual(catalogMatches(['aaaa', 'gpt-image-2', 'vision-v2', 'happywan'], 'video', mixed, ''), [
    'happywan',
    'aaaa',
  ])
  assert.deepEqual(withCategory(retainedChoices(mixed, []), ['relay-foo'], 'text'), { 'relay-foo': 'text' })
  assert.throws(() => modelBindings(['relay-foo'], { 'relay-foo': { videoProfile: 'fake' } }))
})
