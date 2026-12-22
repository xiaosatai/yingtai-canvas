import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import type { Channel, JobInput } from '../../shared/types.ts'
import { render, RenderError, validateRecipe, type RenderArgs } from '../src/render.ts'
import { openAiSize, runProvider } from '../src/providers.ts'
import { planImageTarget } from '../../shared/image-target.ts'
import { exchange, isPublicAddress, validateBaseUrl, type Upload } from '../src/transport.ts'

const preview: Channel = {
  id: 'preview',
  kind: 'preview',
  name: '试绘',
  model: 'local',
  url: '',
  shared: true,
}
const openai: Channel = {
  ...preview,
  id: 'o',
  kind: 'openai',
  model: 'gpt-image-1',
  url: 'https://api.openai.com/v1/',
}
const gemini: Channel = {
  ...preview,
  id: 'g',
  kind: 'gemini',
  model: 'gemini-nano-banana-3',
  url: 'https://generativelanguage.googleapis.com/v1beta',
}
type Ref = RenderArgs['refs'][number]

async function image(id: string, width: number, height: number, alpha = 1): Promise<Ref> {
  const data = await sharp({
    create: { width, height, channels: 4, background: { r: 138, g: 67, b: 29, alpha } },
  })
    .png()
    .toBuffer()
  return {
    meta: { id, name: 'untrusted"\r\nX-Name: test.png', mime: 'image/png', width, height, created: 0 },
    data,
  }
}

async function mask(values: number[]) {
  const ref = await image('mask', values.length, 1)
  ref.data = await sharp(Buffer.from(values), { raw: { width: values.length, height: 1, channels: 1 } })
    .png()
    .toBuffer()
  return ref
}

function job(channel: Channel, options: Partial<JobInput> = {}, refs: Ref[] = [], mask?: Ref): RenderArgs {
  return {
    channel,
    secret: 'not-a-real-credential',
    index: 0,
    refs,
    mask,
    signal: new AbortController().signal,
    input: {
      channel: channel.id,
      prompt: '远山月夜',
      count: 1,
      tier: '1K',
      ratio: '1:1',
      action: 'create',
      format: 'png',
      key: 'test',
      project: 'board',
      sources: [],
      refs: refs.map((r) => r.meta.id),
      mask: mask?.meta.id,
      ...options,
    },
  }
}

const inline = (data: Buffer, mimeType = 'image/png') => ({
  inlineData: { mimeType, data: data.toString('base64') },
})
const candidate = (...parts: object[]) => ({ candidates: [{ content: { parts } }] })

const gpt = { ...openai, model: 'gpt-image-2' }
const rect = (width: number, height: number) => ({ width, height })
test('指定输出：输入、模型与档位共同决定工作规格，硬上限及错误组合不发请求', async () => {
  const small = rect(500, 300)
  assert.deepEqual(planImageTarget(gpt, 'upscale', rect(1335, 801), small, false), {
    mode: 'reference',
    work: rect(1344, 816),
    tier: '2K',
  })
  assert.deepEqual(planImageTarget(gpt, 'upscale', rect(3840, 2160), rect(1920, 1080), false), {
    mode: 'reference',
    work: rect(3840, 2160),
    tier: '4K',
  })
  assert.match(String(planImageTarget(gpt, 'upscale', rect(4000, 2400), small, false)), /上限/)
  assert.deepEqual(planImageTarget(gemini, 'upscale', rect(2048, 2048), rect(512, 512), false), {
    mode: 'native',
    tier: '4K',
  })
  assert.match(
    String(planImageTarget(gemini, 'upscale', rect(6144, 4096), rect(1536, 1024), false)),
    /未开启/,
  )
  assert.match(String(planImageTarget(gemini, 'upscale', rect(6144, 4096), rect(1536, 1024), true)), /太小/)
  assert.deepEqual(planImageTarget(gemini, 'upscale', rect(6144, 4096), rect(3072, 2048), true), {
    mode: 'native',
    tier: '8K',
  })
  const ref = await image('sample', 500, 300)
  const patch = {
    target: { ...rect(600, 400), anchor: 4 },
    ratio: 'auto',
    action: 'outpaint',
    prompt: '',
  } as const
  let count = 0
  for (const extra of [
    { target: undefined },
    { target: { ...rect(600, 400), anchor: 10 } },
    { tier: '4K' },
    { target: { ...rect(499, 400), anchor: 4 } },
    { action: 'create' },
    { count: 2 },
    { pixels: '1024x1024' },
    { search: true },
    { mask: 'other' },
    { transparent: true },
    { action: 'upscale', target: rect(1000, 750) },
  ] as Partial<JobInput>[])
    await assert.rejects(
      render(job(gpt, { ...patch, ...extra }, [ref]), async () => {
        count++
        throw Error()
      }),
      RenderError,
    )
  for (const channel of [preview, { ...gpt, modelType: 'text' as const }, { ...gemini, model: 'no-mask' }])
    await assert.rejects(
      render(job(channel, patch, [ref]), async () => {
        count++
        throw Error()
      }),
      RenderError,
    )
  assert.equal(count, 0)
})

test('AI 扩边：OpenAI 透明蒙版与原生白选区都保护原图，不发旧提示，不混用源图工具', async () => {
  const source = await image('source', 512, 512, 0.5)
  const original = await sharp(source.data).raw().toBuffer()
  const answer = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#159b73' } })
    .jpeg()
    .toBuffer()
  for (const channel of [gpt, gemini]) {
    const native = channel === gemini
    let calls = 0
    const args = job(
      channel,
      {
        action: 'outpaint',
        prompt: native ? '向右延展山谷' : '',
        tier: native ? '2K' : '1K',
        ratio: 'auto',
        target: { ...rect(1024, 768), anchor: 3 },
      },
      [source],
    )
    const sent: Upload[] = []
    const [result] = await render(args, async (_url, _signal, upload) => {
      calls++
      sent.push(upload!)
      return Buffer.from(
        JSON.stringify(
          native
            ? candidate(inline(answer, 'image/jpeg'))
            : { data: [{ b64_json: answer.toString('base64') }] },
        ),
      )
    })
    assert.equal(calls, 1)
    const upload = sent[0]
    let mask: Buffer
    if (native) {
      const body = JSON.parse(upload.body.toString())
      const parts = body.contents[0].parts
      assert.deepEqual(
        parts
          .slice(0, 2)
          .map((p: { imageMetadata: { referenceType: string } }) => p.imageMetadata.referenceType),
        ['BASE_IMAGE', 'MASK'],
      )
      assert.match(parts[2].text, /Outpaint.*scene.*\n.*山谷/)
      assert.equal(body.generationConfig.imageConfig.imageSize, undefined)
      mask = Buffer.from(parts[1].inlineData.data, 'base64')
    } else {
      const form = await new Response(new Uint8Array(upload.body), { headers: upload.headers }).formData()
      assert.match(String(form.get('prompt')), /^Outpaint/)
      assert.equal(form.get('size'), '1024x768')
      assert.ok(form.has('image'))
      mask = Buffer.from(await (form.get('mask') as File).arrayBuffer())
    }
    const pix = await sharp(mask).ensureAlpha().raw().toBuffer()
    const index = (128 * 1024 + 10) * 4
    assert.equal(pix[native ? 0 : 3], native ? 255 : 0)
    assert.equal(pix[index + (native ? 0 : 3)], native ? 0 : 255)
    const { info, data } = await sharp(result.data).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height, info.channels], [1024, 768, 4])
    assert.deepEqual(data.subarray(index, index + 4), original.subarray(0, 4))
    assert.equal(data[3], 255)
  }
})

test('模型超分：兼容图生图与原生 UPSCALE 仅请求一次，足量才收至精确宽高，不足不补大', async () => {
  const source = await image('source', 400, 300)
  const target = rect(1100, 825)
  for (const channel of [gpt, gemini]) {
    const native = channel === gemini
    const args = job(
      channel,
      { action: 'upscale', target, ratio: 'auto', tier: native ? '4K' : '2K', prompt: '' },
      [source],
    )
    const sent: Upload[] = []
    const send = async (w: number, h: number) => {
      const answer = (await image('answer', w, h)).data
      return render(args, async (_url, _signal, upload) => {
        sent.push(upload!)
        return Buffer.from(
          JSON.stringify(
            native ? candidate(inline(answer)) : { data: [{ b64_json: answer.toString('base64') }] },
          ),
        )
      })
    }
    const [result] = await send(1200, 900)
    assert.equal(sent.length, 1)
    if (native) {
      const body = JSON.parse(sent[0].body.toString())
      assert.deepEqual(body.contents[0].parts, [inline(source.data)])
      assert.deepEqual(body.generationConfig.imageConfig, { task: 'UPSCALE', imageSize: '4K' })
    } else {
      const form = await new Response(new Uint8Array(sent[0].body), { headers: sent[0].headers }).formData()
      assert.ok(form.has('image') && !form.has('mask'))
      assert.equal(form.get('size'), '1104x832')
      assert.match(String(form.get('prompt')), /^Upscale/)
    }
    assert.deepEqual((await sharp(result.data).metadata()).autoOrient, target)
    const [smaller] = await send(800, 600)
    assert.deepEqual((await sharp(smaller.data).metadata()).autoOrient, rect(800, 600))
    assert.match(smaller.warning!, /未在本地放大/)
    await assert.rejects(send(400, 300), /放大/)
    await assert.rejects(send(1200, 1200), /放大/)
    assert.equal(sent.length, 4)
  }
})

// All billable paths use a local in-memory sender. No API keys, external servers,
// DNS queries, channel configuration or global HTTP mocks are required.
async function reply(args: RenderArgs, result: object, selection?: Buffer, download?: Buffer) {
  validateRecipe(args.channel, args.input)
  const requests: { url: string; upload?: Upload }[] = []
  const assets = await runProvider(args, selection, async (url, _signal, upload) => {
    requests.push({ url, upload })
    if (upload) return Buffer.from(JSON.stringify(result))
    assert.ok(download)
    return download
  })
  assert.equal(requests.filter((r) => r.upload).length, 1)
  const { url, upload } = requests[0]
  assert.ok(upload)
  return { url, upload, assets, requests, json: () => JSON.parse(upload.body.toString()) }
}

test('URL 与实际 DNS 地址都必须是公网；保留域名离线拒绝', async () => {
  for (const url of [
    'file:///C:/x',
    'http://api.openai.com',
    'https://localhost',
    'https://127.1',
    'https://0x7f000001',
    'https://[::1]',
    'https://xx.local',
    'https://host.example.org/v1',
    'https://a.test',
    'https://user:pass@api.openai.com',
    'https://api.openai.com:8443',
    'https://api.openai.com/v1#key',
    'https://api.openai.com/v1?key=x',
  ]) {
    assert.throws(() => validateBaseUrl(url), RenderError)
  }
  for (const ip of [
    '127.0.0.1',
    '0.0.0.0',
    '10.0.1.1',
    '192.168.2.2',
    '169.254.169.254',
    '168.63.129.16',
    '100.64.0.2',
    '198.18.0.1',
    '203.0.113.4',
    '239.1.1.3',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::c0a8:1',
    '2002:7f00:1::',
    'fc00::1',
    'fe80::2',
    '2001:db8::2',
  ])
    assert.equal(isPublicAddress(ip), false, ip)
  assert.ok(isPublicAddress('8.8.8.8'))
  assert.ok(isPublicAddress('2606:4700:4700::1111'))
  await assert.rejects(exchange('https://127.1/file', new AbortController().signal), RenderError)
})

test('能力、尺寸、模型 ID 和选项在请求前检查', () => {
  for (const args of [
    job(preview, { tier: '4K' }),
    job(preview, { search: true }),
    job(preview, { transparent: true, format: 'jpeg' }),
    job(preview, { transparent: true, refs: ['photo'] }),
    job(preview, { transparent: true, refs: ['photo'], action: 'mask', mask: 'selection' }),
    job(preview, { transparent: true, refs: ['photo'], action: 'upscale', tier: '2K' }),
    job(preview, { quality: 'max' }),
    job(preview, { action: 'mask' }),
    job(preview, { action: 'svg' }),
    job(preview, { thinking: 'HIGH' }),
    job(openai, { ratio: '9:16' }),
    job(openai, { search: true }),
    job(openai, { transparent: true, format: 'jpeg' }),
    job({ ...openai, model: 'gpt-image-2' }, { pixels: '1025x1024' }),
    job({ ...openai, model: 'gpt-image-2' }, { pixels: '3840x3840' }),
    job({ ...gemini, model: '../wrong' }),
    job({ ...gemini, model: 'gemini-nano-banana-2.1' }, { transparent: true }),
    job(gemini, { format: 'webp' }),
    job(gemini, { action: 'svg', tier: '2K', search: true }),
    job(gemini, { layers: ['a'] }),
  ])
    assert.throws(() => validateRecipe(args.channel, args.input), RenderError)
  const custom = { ...openai, model: 'gpt-image-2' }
  assert.equal(openAiSize(custom, job(custom, { ratio: '9:16', tier: '4K' }).input), '2160x3840')
  assert.equal(openAiSize(custom, job(custom, { pixels: '2048x1152' }).input), '2048x1152')
})

test('OpenAI JSON 一次只要一张；下载不转发凭据，也不将响应中的错误透传', async () => {
  const args = job(openai, { count: 4, quality: 'high', transparent: true })
  const { data } = await image('result', 1024, 1024, 0.4)
  const cdn = 'https://cdn.example.net/out.png?signed=1'
  const result = await reply(args, { data: [{ url: cdn }] }, undefined, data)
  assert.equal(result.url, 'https://api.openai.com/v1/images/generations')
  assert.equal(result.upload.headers.authorization, `Bearer ${args.secret}`)
  assert.deepEqual(result.json(), {
    prompt: args.input.prompt,
    model: openai.model,
    size: '1024x1024',
    n: 1,
    output_format: 'png',
    background: 'transparent',
    quality: 'high',
  })
  assert.deepEqual(result.requests[1], { url: cdn, upload: undefined })
  assert.deepEqual(result.assets[0].data, data)
  await assert.rejects(
    reply(args, { error: { message: args.secret } }),
    (e) => e instanceof RenderError && !e.message.includes(args.secret),
  )
  await assert.rejects(reply(args, { data: [{ url: `${cdn}&key=${args.secret}` }] }), /不安全/)
})

test('OpenAI multipart 保留原图，多参考图为 image[]，白选区转换为透明 alpha', async () => {
  const photo = await image('ref', 2, 1),
    second = await image('ref2', 2, 1)
  const response = { data: [{ b64_json: (await image('result', 1024, 1024)).data.toString('base64') }] }
  const multi = await reply(job(openai, {}, [photo, second]), response)
  const form = (upload: Upload) =>
    new Response(new Uint8Array(upload.body), { headers: upload.headers }).formData()
  const files = (await form(multi.upload)).getAll('image[]') as File[]
  assert.equal(files.length, 2)
  assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), photo.data)
  assert.equal(multi.upload.body.includes('X-Name'), false)
  const args = job(openai, { action: 'mask' }, [photo], await mask([0, 255]))
  const { url, upload } = await reply(args, response, Buffer.from([0, 255]))
  assert.ok(url.endsWith('/v1/images/edits'))
  const edit = await form(upload)
  assert.ok(edit.has('image'))
  const png = await (edit.get('mask') as File).arrayBuffer()
  assert.deepEqual([...(await sharp(Buffer.from(png)).extractChannel('alpha').raw().toBuffer())], [255, 0])
})

test('Gemini 原生参考图、搜索、思考和透明输出；忽略思考草稿，拒绝伪透明', async () => {
  const ref = await image('base', 512, 512)
  const args = job(gemini, { transparent: true, search: true, thinking: 'HIGH' }, [ref])
  const rgba = await image('asset', 1024, 1024, 0.6)
  const result = await reply(args, candidate({ ...inline(ref.data), thought: true }, inline(rgba.data)))
  assert.equal(
    result.url,
    `https://generativelanguage.googleapis.com/v1beta/models/${gemini.model}:generateContent`,
  )
  assert.equal(result.upload.headers['x-goog-api-key'], args.secret)
  assert.equal(result.url.includes(args.secret), false)
  const body = result.json()
  assert.deepEqual(body.contents[0].parts[0], inline(ref.data))
  assert.deepEqual(body.generationConfig.imageConfig, {
    imageSize: '1K',
    aspectRatio: '1:1',
    background: 'TRANSPARENT',
    imageOutputOptions: { mimeType: 'image/png' },
  })
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' })
  assert.deepEqual(body.tools, [{ googleSearch: { searchTypes: { webSearch: {} } } }])
  assert.deepEqual(result.assets[0].data, rgba.data)
  await assert.rejects(reply(args, candidate(inline(ref.data))), /透明/)
})

test('Nano Banana 3 硬蒙版按 BASE_IMAGE / MASK 发送，模型放大没有文本或比例', async () => {
  const ref = await image('base', 512, 512),
    selection = await image('mask', 512, 512)
  selection.data = await sharp(selection.data).threshold(10).png().toBuffer()
  const masked = await reply(job(gemini, { action: 'mask' }, [ref], selection), candidate(inline(ref.data)))
  const parts = masked.json().contents[0].parts
  assert.deepEqual(masked.json().generationConfig.imageConfig, {
    imageOutputOptions: { mimeType: 'image/png' },
  })
  assert.deepEqual(
    parts.slice(0, 2).map((p: { imageMetadata: object }) => p.imageMetadata),
    [{ referenceType: 'BASE_IMAGE' }, { referenceType: 'MASK' }],
  )
  assert.deepEqual(parts[1].inlineData, inline(selection.data).inlineData)
  const fromCdn = await reply(
    job(gemini, { action: 'mask' }, [ref], selection),
    candidate({ inlineData: { data: '', oss_url: 'https://cdn.example.net/result.png' } }),
    undefined,
    ref.data,
  )
  assert.equal(fromCdn.requests[1].url, 'https://cdn.example.net/result.png')
  await assert.rejects(
    reply(
      job(gemini, { action: 'mask' }, [ref], selection),
      candidate(inline((await image('wrong', 640, 512)).data)),
    ),
    /选区结果/,
  )
  const args = job(gemini, { action: 'upscale', tier: '4K', ratio: '16:9' }, [ref])
  const enlarged = await reply(args, candidate(inline((await image('large', 2048, 2048)).data)))
  assert.deepEqual(enlarged.json().contents[0].parts, [inline(ref.data)])
  assert.deepEqual(enlarged.json().generationConfig.imageConfig, { imageSize: '4K', task: 'UPSCALE' })
  await assert.rejects(reply(args, candidate(inline(ref.data))), /放大/)
})

test('原生点选重绘保留选区以外的原始 RGBA，即使模型整张重画并返回 JPEG', async () => {
  const ref = await image('portrait', 512, 512, 0.4),
    mask = await image('selected', 512, 512)
  const black = Buffer.alloc(512 * 512)
  black.fill(255, 0, 512)
  mask.data = await sharp(black, { raw: { width: 512, height: 512, channels: 1 } })
    .png()
    .toBuffer()
  const output = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#009999' } })
    .jpeg()
    .toBuffer()
  const response = await render(job(gemini, { action: 'mask' }, [ref], mask), async () =>
    Buffer.from(JSON.stringify(candidate(inline(output, 'image/jpeg')))),
  )
  const result = await sharp(response[0].data).raw().toBuffer(),
    before = await sharp(ref.data).raw().toBuffer()
  assert.equal(result[3], 255)
  assert.notDeepEqual(result.subarray(0, 4), before.subarray(0, 4))
  assert.deepEqual(result.subarray(2048), before.subarray(2048))
})

test('Nano Banana 3 遮罩底图只在上传副本校正方向并填白，不缩放或修改原图', async () => {
  const base = await image('base', 768, 512, 0)
  base.data = await sharp(base.data).withMetadata({ orientation: 6 }).png().toBuffer()
  base.meta.width = 512
  base.meta.height = 768
  const before = Buffer.from(base.data)
  const selected = await image('mask', 512, 768)
  selected.data = await sharp(selected.data).threshold(10).png().toBuffer()
  const response = await image('out', 512, 768)
  const result = await reply(
    job(gemini, { action: 'mask' }, [base], selected),
    candidate(inline(response.data)),
  )
  const [first, second] = result.json().contents[0].parts
  const upload = sharp(Buffer.from(first.inlineData.data, 'base64'))
  const { width, height, hasAlpha } = await upload.metadata()
  assert.deepEqual([width, height, hasAlpha], [512, 768, false])
  assert.deepEqual([...(await upload.raw().toBuffer()).subarray(0, 3)], [255, 255, 255])
  assert.deepEqual(second.inlineData, inline(selected.data).inlineData)
  assert.deepEqual(base.data, before)
})

test('SVG 保留可编辑文件和位图预览，不以单张位图冒充', async () => {
  const ref = await image('base', 2048, 1024)
  const vector = job(gemini, { action: 'svg', tier: '2K' })
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g id="a"/></svg>')
  const layered = await reply(vector, candidate(inline(ref.data), inline(svg, 'image/svg+xml')))
  assert.equal(layered.json().generationConfig.imageConfig.task, 'SVG_LAYERING')
  assert.deepEqual(layered.json().generationConfig.responseModalities, ['TEXT', 'IMAGE'])
  assert.deepEqual(
    layered.assets.map((a) => a.data),
    [ref.data, svg],
  )
  await assert.rejects(reply(vector, candidate(inline(ref.data))), /可编辑 SVG/)
})

test('本地版画支持常用比例和 2K；相同种子稳定，改变序号会换景', async () => {
  for (const ratio of ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9']) {
    const args = job(preview, { ratio, tier: ratio === '21:9' ? '2K' : '1K' })
    const [result] = await render(args)
    const { width, height, format } = await sharp(result.data).metadata()
    const [w, h] = ratio.split(':').map(Number)
    assert.equal(format, 'png')
    assert.equal(Math.max(width, height), ratio === '21:9' ? 2048 : 1024)
    assert.ok(Math.abs(width / height - w / h) < 0.002)
    if (ratio === '3:2') {
      assert.match(result.name, /本地试绘/)
      assert.deepEqual((await render(args))[0].data, result.data)
      assert.notDeepEqual((await render({ ...args, index: 1 }))[0].data, result.data)
      assert.ok((await sharp(result.data).stats()).entropy > 5)
    }
  }
})

test('本地调色、局部选区和插值放大处理真实像素，拒绝空/软/错尺寸蒙版', async () => {
  const ref = await image('source', 2, 1)
  const [graded] = await render(job(preview, { prompt: '黑白' }, [ref]))
  const gray = await sharp(graded.data).raw().toBuffer()
  assert.equal(gray[0], gray[1])
  assert.equal(gray[1], gray[2])
  const masked = (selection: Ref) =>
    render(job(preview, { action: 'mask', prompt: '复古暖色' }, [ref], selection))
  const [edited] = await masked(await mask([0, 255]))
  const pixels = await sharp(edited.data).raw().toBuffer()
  assert.deepEqual([...pixels.subarray(0, 4)], [138, 67, 29, 255])
  assert.notDeepEqual(pixels.subarray(0, 4), pixels.subarray(4))
  await assert.rejects(masked(await mask([0, 0])), /选区为空/)
  await assert.rejects(masked(await mask([0, 130])), /纯黑/)
  await assert.rejects(masked(await mask([255])), /同尺寸/)
  const [big] = await render(
    job(preview, { action: 'upscale', tier: '2K', prompt: '', format: 'webp' }, [ref]),
  )
  const { width, height, format } = await sharp(big.data).metadata()
  assert.deepEqual([width, height, format], [2048, 1024, 'webp'])
  await assert.rejects(render({ ...job(preview), signal: AbortSignal.abort() }), { name: 'AbortError' })
})
