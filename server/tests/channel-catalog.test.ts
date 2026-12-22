import assert from 'node:assert/strict'
import test from 'node:test'
import { readChannelCatalog } from '../src/channels.ts'

const secret = 'offline-catalog-key'
const banana3 = 'gemini-nano-banana-3'

test('悟空标准根的两种生成协议都只请求同源 Bearer 目录一次，兼容混合目录', async () => {
  for (const host of ['api.wukong.support', 'wukong.support', 'codex-origin.wukong.support']) {
    for (const root of ['', '/v1/', '/v1beta']) {
      for (const kind of ['openai', 'gemini'] as const) {
        const signal = new AbortController().signal
        let calls = 0
        const result = await readChannelCatalog(
          kind,
          `https://${host}${root}`,
          secret,
          signal,
          async (...args) => {
            calls++
            assert.deepEqual(args, [
              `https://${host}/v1/models`,
              signal,
              { authorization: `Bearer ${secret}` },
            ])
            return Buffer.from(
              JSON.stringify({
                data: [{ id: banana3 }, { id: 'gpt-image-2' }, { id: secret }, null],
                models: [
                  { name: `models/${banana3}` },
                  { name: 'models/gemini-custom' },
                  { name: 'models/bad/id' },
                ],
                nextPageToken: 'private-page-token',
              }),
            )
          },
        )
        assert.deepEqual(result, { models: ['gemini-custom', banana3, 'gpt-image-2'], truncated: true })
        assert.equal(calls, 1)
      }
    }
  }
})

test('长目录截断时优先保留实际返回的绘图预设，不添加未经上游列出的型号', async () => {
  const data = Array.from({ length: 700 }, (_, i) => ({ id: `a-${i}` }))
  data.push({ id: banana3 })
  const result = await readChannelCatalog(
    'openai',
    'https://api.wukong.support/v1',
    secret,
    new AbortController().signal,
    async () => Buffer.from(JSON.stringify({ data })),
  )
  assert.equal(result.models.length, 512)
  assert.equal(result.truncated, true)
  assert.ok(result.models.includes(banana3))
  assert.ok(!result.models.includes('gpt-image-2'))
})

test('只兼容响应格式，不因悟空自定义前缀或相似域名而改变认证、地址或重试', async () => {
  for (const [url, endpoint] of [
    ['https://api.wukong.support/relay/v1/', 'https://api.wukong.support/relay/v1/models'],
    [
      'https://api.wukong.support.relay-net.com/v1beta',
      'https://api.wukong.support.relay-net.com/v1beta/models',
    ],
    ['https://studio-relay.com', 'https://studio-relay.com/v1beta/models'],
  ]) {
    const signal = new AbortController().signal
    const result = await readChannelCatalog('gemini', url, secret, signal, async (...args) => {
      assert.deepEqual(args, [endpoint, signal, { 'x-goog-api-key': secret }])
      return Buffer.from(JSON.stringify({ models: null, data: [{ id: banana3 }] }))
    })
    assert.deepEqual(result, { models: [banana3], truncated: false })
  }
  const calls: string[] = []
  await assert.rejects(
    readChannelCatalog(
      'gemini',
      'https://api.wukong.support/v1beta',
      secret,
      new AbortController().signal,
      async (url) => {
        calls.push(url)
        throw new Error(`error 401 ${secret}`)
      },
    ),
    (error: Error & { status: number }) => error.status === 422 && !error.message.includes(secret),
  )
  assert.deepEqual(calls, ['https://api.wukong.support/v1/models'])
})

test('不向无效地址或包含密钥的原始/最终地址发送目录请求', async () => {
  for (const [url, key] of [
    ['https://api.wukong.support/v1beta', 'models'],
    ['https://API.WUKONG.SUPPORT/', 'api.wukong.support'],
    ['https://api.wukong.support/v1beta?key=bad', secret],
    ['https://api.wukong.support:8000', secret],
    ['https://api.wukong.support:bad@studio-relay.com', secret],
  ]) {
    let calls = 0
    await assert.rejects(
      readChannelCatalog('gemini', url, key, new AbortController().signal, async () => {
        calls++
        return Buffer.from('{}')
      }),
      { status: 400 },
    )
    assert.equal(calls, 0)
  }
})
