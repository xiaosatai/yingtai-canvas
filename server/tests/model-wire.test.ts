import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import type { Channel, JobInput } from '../../shared/types.ts'
import { recipe } from '../src/jobs.ts'
import { runProvider } from '../src/providers.ts'
import { RenderError, validateRecipe, type RenderArgs } from '../src/render.ts'
import { providerFailure, type Upload } from '../src/transport.ts'

const gpt = 'gpt-image-2'
const flare = 'gpt-image-2.5-flare'
const sunburst = 'gpt-image-2.5-sunburst'
const banana2 = 'gemini-nano-banana-2.1'
const banana3 = 'gemini-nano-banana-3'
type Ref = RenderArgs['refs'][number]

async function fixture(
  width: number,
  height: number,
  format: 'png' | 'jpeg' = 'png',
  alpha = 1,
): Promise<Ref> {
  const data = await sharp({
    create: { width, height, channels: 4, background: { r: 97, g: 50, b: 18, alpha } },
  })
    .toFormat(format)
    .toBuffer()
  const id = `${width}x${height}`
  return { meta: { id, width, height, mime: 'image/' + format, name: id, created: 1 }, data }
}

function channel(model: string): Channel {
  return {
    id: 'wire',
    name: '离线模拟',
    model,
    kind: model === banana3 ? 'gemini' : 'openai',
    shared: false,
    url: 'https://api.openai.com',
  }
}

function input(params: Partial<JobInput> = {}): JobInput {
  return recipe.parse({
    project: 'test',
    key: 'wire',
    channel: 'wire',
    sources: [],
    refs: [],
    prompt: '风中的竹林',
    count: 1,
    tier: '1K',
    ratio: '1:1',
    action: 'create',
    format: 'png',
    ...params,
  })
}

const candidate = (ref: Ref) => ({
  candidates: [
    {
      content: {
        parts: [
          { text: '成图' },
          { inlineData: { mimeType: ref.meta.mime, data: ref.data.toString('base64') } },
        ],
      },
    },
  ],
})
const response = (ref: Ref) => ({ data: [{ b64_json: ref.data.toString('base64') }] })

// Inspect the bytes handed to the transport, with a local stand-in for every request.
async function simulate(model: string, changes: Partial<JobInput>, result: object, refs: Ref[] = []) {
  const args: RenderArgs = {
    channel: channel(model),
    index: 0,
    refs,
    secret: 'unused-test-value',
    signal: AbortSignal.timeout(10_000),
    input: input({ ...changes, refs: refs.map((r) => r.meta.id) }),
  }
  validateRecipe(args.channel, args.input)
  const calls: { url: string; upload: Upload }[] = []
  const files = await runProvider(args, undefined, async (url, _, upload) => {
    assert.ok(upload, 'no external downloads expected')
    calls.push({ url, upload })
    return Buffer.from(JSON.stringify(result))
  })
  assert.equal(calls.length, 1)
  const { url, upload } = calls[0]
  const json = () => JSON.parse(upload.body.toString())
  const form = () => new Response(new Uint8Array(upload.body), { headers: upload.headers }).formData()
  return { url, files, json, form }
}

test('GPT Image 2 为 1:1 和 16:9 发送正确尺寸；实图偏小、偏大、错比例或错格式均原样交付', async () => {
  const large = await fixture(1254, 1254)
  const { files } = await simulate(gpt, {}, response(large))
  assert.deepEqual(files[0].data, large.data)
  for (const [ratio, quality, size] of [
    ['1:1', 'auto', '1024x1024'],
    ['16:9', 'high', '1536x864'],
  ] as const) {
    for (const returned of [large, await fixture(1000, 1000), await fixture(1290, 1040, 'jpeg')]) {
      const result = await simulate(gpt, { ratio, quality, autoScale: true }, response(returned))
      assert.equal(result.json().size, size)
      assert.equal(result.json().quality, quality === 'auto' ? undefined : quality)
      assert.ok(result.files[0].warning?.includes(size.replace('x', ' × ')))
      assert.ok(result.files[0].warning?.includes(returned.meta.id.replace('x', ' × ')))
      assert.deepEqual(result.files[0].data, returned.data)
    }
  }
  const exact = await simulate(gpt, { ratio: '16:9' }, response(await fixture(1536, 864)))
  assert.equal(exact.files[0].warning, undefined)
  const custom = await simulate(gpt, { pixels: '1024x1024', ratio: 'auto' }, response(large))
  assert.match(custom.files[0].warning!, /1024 × 1024.*1254 × 1254/)
})

test('失败原因按 HTTP、业务码与原生拦截分类，不暴露原文、链接或密钥', async () => {
  for (const [code, expected] of [
    [400, /参数/],
    [401, /密钥/],
    [403, /权限/],
    [404, /模型/],
    [413, /过大/],
    [429, /频繁/],
    [503, /暂不可用/],
    [504, /超时/],
  ] as const) {
    const error = providerFailure(code, { message: 'private-text' })
    assert.match(error.message, expected)
    assert.ok(error.message.includes(`HTTP ${code}`))
    assert.doesNotMatch(error.message, /private-text/)
  }
  await assert.rejects(
    simulate(gpt, {}, { error: { code: 'insufficient_quota', message: 'secret-data' } }),
    (e) => e instanceof RenderError && /余额/.test(e.message) && !e.message.includes('secret-data'),
  )
  await assert.rejects(simulate(banana3, {}, { promptFeedback: { blockReason: 'SAFETY' } }), /拦截/)
  await assert.rejects(simulate(banana3, {}, { candidates: [{ finishReason: 'IMAGE_SAFETY' }] }), /拦截/)
})

test('内置模型按协议、画质和参考数校验，模型切换后不能越级或错用通道', () => {
  for (const model of [gpt, flare, sunburst, banana2, banana3]) {
    const actual = channel(model)
    const wrong: Channel = { ...actual, kind: model === banana3 ? 'openai' : 'gemini' }
    assert.throws(() => validateRecipe(wrong, input()), /通道/)
    const refs = Array.from({ length: model === banana3 ? 14 : 16 }, (_, i) => `ref${i}`)
    validateRecipe(actual, input({ refs }))
    assert.throws(() => validateRecipe(actual, { ...input(), refs: [...refs, 'extra'] }), /参考图/)
    if (model !== banana3) {
      for (const quality of ['auto', 'low', 'medium', 'high'] as const)
        validateRecipe(actual, input({ quality }))
    }
    for (const quality of ['xhigh', 'max'] as const) {
      const check = () => validateRecipe(actual, input({ quality }))
      if (model === flare || model === sunburst) check()
      else assert.throws(check, /画质/)
    }
  }
  validateRecipe(channel('custom-image'), input({ quality: 'max' }))
  assert.throws(() => validateRecipe(channel(banana2), input({ transparent: true })), /透明/)
  assert.throws(() => validateRecipe(channel('gpt-image-1.5'), input({ quality: 'xhigh' })), /画质/)
})

test('GPT Image 2 与 2.5：JSON 使用真实模型名、画质和像素，自动与关闭值不下发', async () => {
  const frame = await fixture(864, 2016)
  const choices = [
    [gpt, 'medium'],
    [flare, 'xhigh'],
    [sunburst, 'max'],
  ] as const
  for (const [model, quality] of choices) {
    const result = await simulate(
      model,
      { quality, ratio: '9:21', count: 15, autoScale: true },
      response(frame),
    )
    assert.equal(result.url, 'https://api.openai.com/v1/images/generations')
    assert.deepEqual(result.json(), {
      model,
      prompt: '风中的竹林',
      n: 1,
      size: '864x2016',
      quality,
      output_format: 'png',
    })
  }
  for (const refs of [[], [frame]]) {
    const result = await simulate(
      flare,
      { quality: 'auto', ratio: 'auto', transparent: false },
      response(frame),
      refs,
    )
    const body = refs.length ? Object.fromEntries(await result.form()) : result.json()
    for (const field of ['quality', 'size', 'background', 'autoScale']) assert.ok(!(field in body))
  }
})

test('两款 2.5 编辑使用透明 PNG、精确画幅和原始参考顺序，拒绝伪透明，尺寸差异有提示', async () => {
  const a = await fixture(222, 321),
    b = await fixture(321, 222),
    canvas = await fixture(1152, 2048, 'png', 0.68)
  for (const model of [flare, sunburst]) {
    const result = await simulate(
      model,
      { quality: 'max', tier: '2K', ratio: '9:16', transparent: true },
      response(canvas),
      [b, a],
    )
    assert.equal(result.url, 'https://api.openai.com/v1/images/edits')
    const form = await result.form()
    for (const [key, expected] of Object.entries({
      model,
      quality: 'max',
      size: '1152x2048',
      background: 'transparent',
      output_format: 'png',
      n: '1',
    })) {
      assert.equal(form.get(key), expected)
    }
    const images = form.getAll('image[]') as File[]
    assert.deepEqual(await Promise.all(images.map(async (f) => Buffer.from(await f.arrayBuffer()))), [
      b.data,
      a.data,
    ])
  }
  await assert.rejects(simulate(sunburst, { transparent: true }, response(a)), /透明/)
  assert.match(
    (await simulate(flare, { pixels: '1024x1024' }, response(canvas))).files[0].warning!,
    /1152 × 2048/,
  )
})

test('Nano Banana 2.1 走兼容接口，保留上游实际 JPEG 与尺寸，不把结果标成 PNG 或偷偷拉伸', async () => {
  const jpeg = await fixture(2752, 1536, 'jpeg')
  for (const field of ['images', 'results']) {
    const result = await simulate(
      banana2,
      { quality: 'high', ratio: '16:9' },
      {
        [field]: [{ b64_json: `data:image/jpeg;base64,${jpeg.data.toString('base64')}` }],
      },
    )
    assert.equal(result.json().quality, 'high')
    assert.equal(result.json().model, banana2)
    assert.equal(result.json().size, '1536x864')
    assert.match(result.files[0].name, /\.jpeg$/)
    assert.deepEqual(result.files[0].data, jpeg.data)
  }
  await assert.rejects(
    simulate(banana2, {}, { ...response(jpeg), code: 503, msg: 'private detail' }),
    (e) => e instanceof RenderError && !e.message.includes('private detail'),
  )
})

test('Nano Banana 3：自定像素独占 imageSize，保持参考顺序，JPEG、思考、联网均用原生结构', async () => {
  const a = await fixture(240, 220),
    b = await fixture(220, 240),
    output = await fixture(911, 599, 'jpeg')
  const opts = { ratio: 'auto', pixels: '911x599', format: 'jpeg', thinking: 'MEDIUM', search: true } as const
  const result = await simulate(banana3, opts, candidate(output), [b, a])
  assert.ok(result.url.endsWith(`/v1beta/models/${banana3}:generateContent`))
  const body = result.json()
  assert.deepEqual(body.generationConfig, {
    responseModalities: ['TEXT', 'IMAGE'],
    imageConfig: { imageSize: '911x599', imageOutputOptions: { mimeType: 'image/jpeg' } },
    thinkingConfig: { thinkingLevel: 'MEDIUM' },
  })
  assert.deepEqual(body.tools, [{ googleSearch: { searchTypes: { webSearch: {} } } }])
  const inline = (ref: Ref) => ({
    inlineData: { mimeType: ref.meta.mime, data: ref.data.toString('base64') },
  })
  assert.deepEqual(body.contents[0].parts, [inline(b), inline(a), { text: '风中的竹林' }])
  assert.deepEqual(result.files[0].data, output.data)
  assert.ok(!('size' in body) && !('quality' in body))
  assert.match((await simulate(banana3, opts, candidate(a))).files[0].warning!, /240 × 220/)
})

test('Nano Banana 3：十四种比例、自动比例及互斥的自定义尺寸；小尺寸不会被误判为低档', async () => {
  const ch = channel(banana3)
  const ratios = [
    '1:1',
    '2:3',
    '3:2',
    '3:4',
    '4:3',
    '4:5',
    '5:4',
    '9:16',
    '16:9',
    '21:9',
    '1:4',
    '4:1',
    '1:8',
    '8:1',
    'auto',
  ]
  for (const tier of ['1K', '2K', '4K', '8K'] as const)
    for (const ratio of ratios) validateRecipe(ch, input({ tier, ratio }))
  const invalid: Partial<JobInput>[] = [
    { ratio: '9:21' },
    { pixels: '1200x800' },
    { pixels: '1200x800', ratio: 'auto', tier: '2K' },
    { pixels: '500x500', ratio: 'auto' },
    { pixels: '4096x2048', ratio: 'auto' },
    { pixels: '4096x256', ratio: 'auto' },
    { format: 'jpeg', transparent: true },
    { format: 'webp' },
    { action: 'mask', mask: 'a', refs: ['photo'], tier: '4K' },
  ]
  for (const bad of invalid) assert.throws(() => validateRecipe(ch, input(bad)), RenderError)
  const sheet = await fixture(512, 512)
  const actual = await simulate(banana3, { ratio: 'auto', pixels: '512x512' }, candidate(sheet))
  assert.deepEqual(actual.files[0].data, sheet.data)
  const wide = await fixture(2816, 352)
  const free = await simulate(banana3, { ratio: 'auto' }, candidate(wide))
  assert.deepEqual(free.json().generationConfig.imageConfig, {
    imageSize: '1K',
    imageOutputOptions: { mimeType: 'image/png' },
  })
  assert.match(
    (await simulate(banana3, { ratio: '8:1', tier: '2K' }, candidate(wide))).files[0].warning!,
    /2K/,
  )
  assert.match((await simulate(banana3, { ratio: '1:8' }, candidate(wide))).files[0].warning!, /1:8/)
})

test('原生通道未按请求编码时保留原文件并说明差异，要求透明时不接受 JPEG 或空图', async () => {
  for (const format of ['jpeg', 'png'] as const) {
    const other = await fixture(1024, 1024, format === 'jpeg' ? 'png' : 'jpeg')
    const result = await simulate(banana3, { format }, candidate(other))
    const meta = await sharp(result.files[0].data).metadata()
    assert.deepEqual([meta.width, meta.height, meta.format], [1024, 1024, other.meta.mime.slice(6)])
    assert.deepEqual(result.files[0].data, other.data)
    assert.ok(result.files[0].warning?.includes(format.toUpperCase()))
    await assert.rejects(simulate(banana3, { transparent: true }, candidate(other)), /透明/)
  }
  const empty = await fixture(1024, 1024, 'png', 0)
  await assert.rejects(simulate(banana3, { transparent: true }, candidate(empty)), /透明/)
})
