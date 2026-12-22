import assert from 'node:assert/strict'
import test from 'node:test'
import { wukongRootForProtocol, wukongStandardAddress } from '../../shared/channel-routes.ts'
import {
  banana3Id,
  matchesCatalogModel,
  modelBindings,
  modelTypeFor,
  selectOnProtocolSwitch,
} from '../src/channel-models.ts'

test('仅悟空标准根切换成同一主机的接口根，密钥、自定义前缀和相似主机不会被改写', () => {
  const secret = 'local-fixture-key'
  assert.equal(
    wukongRootForProtocol('https://api.wukong.support/v1/', 'gemini', secret),
    'https://api.wukong.support/v1beta',
  )
  assert.equal(
    wukongRootForProtocol('https://wukong.support', 'gemini', secret),
    'https://wukong.support/v1beta',
  )
  assert.equal(
    wukongRootForProtocol('https://wukong.support/v1beta', 'openai', secret),
    'https://wukong.support/v1',
  )
  for (const url of [
    'https://api.wukong.support/relay/v1/',
    'https://api.wukong.support.not-wukong.com/v1/',
    'https://studio-relay.com/v1/',
    'https://api.wukong.support/v1?',
    'https://api.wukong.support/v1#token',
    'https://api.wukong.support:444/v1',
    'https://uname:password@api.wukong.support/v1',
    'https://api.wukong.support\\v1',
    'http://api.wukong.support/v1',
  ]) {
    assert.equal(wukongRootForProtocol(url, 'gemini', secret), url)
    assert.equal(wukongStandardAddress(url), undefined)
  }
  const url = 'https://api.wukong.support/v1beta'
  assert.equal(wukongRootForProtocol(url, 'openai', 'beta'), url)
})

test('目录支持中文香蕉 3、别名和型号 ID，不影响其他型号搜索', () => {
  for (const search of ['香蕉3', '香蕉 3', 'nano banana 3', 'gemini-nano', ''])
    assert.equal(matchesCatalogModel(banana3Id, 'Nano Banana 3', search), true)
  assert.equal(matchesCatalogModel('gpt-image-2', 'GPT Image 2', '香蕉3'), false)
  assert.equal(matchesCatalogModel(banana3Id, 'Nano Banana 3', 'banana 2'), false)
  assert.equal(matchesCatalogModel('custom-image', undefined, 'custom'), true)
})

test('切换时只将目标型号带入原生协议现有草稿并选为默认，可直接保存', () => {
  const draft = { selected: ['gemini-custom', banana3Id], custom: 'relay-model', preferred: 'gemini-custom' }
  assert.deepEqual(selectOnProtocolSwitch(draft, banana3Id), { ...draft, preferred: banana3Id })
  assert.equal(draft.preferred, 'gemini-custom')
  assert.deepEqual(selectOnProtocolSwitch({ selected: [], custom: '', preferred: '' }, banana3Id), {
    selected: [banana3Id],
    custom: '',
    preferred: banana3Id,
  })
})

test('每个绑定独立分类，未设置型号默认图片且不会被无关草稿或对象属性覆盖', () => {
  assert.deepEqual(
    modelBindings(['constructor', 'vision-x', 'image-x'], { 'vision-x': 'text', 'not-selected': 'text' }),
    [
      { id: 'constructor', modelType: 'image' },
      { id: 'vision-x', modelType: 'text' },
      { id: 'image-x', modelType: 'image' },
    ],
  )
  assert.equal(modelTypeFor({}, 'toString'), 'image')
  assert.equal(modelTypeFor({ constructor: 'text' } as const, 'constructor'), 'text')
})
