import { createHash, randomUUID } from 'node:crypto'
import sharp, { type Sharp } from 'sharp'
import { nb3, nb21, openSize } from '../../shared/image-options.ts'
import type { Channel, JobInput } from '../../shared/types.ts'
import type { Asset, RenderArgs } from './render.ts'
import { isSvg, looksLikeSvg, MAX_EDITABLE_SVG, SvgError, validateSvg } from './svg.ts'
import {
  exchange,
  MAX_IMAGE,
  MAX_RESULT,
  MAX_UPLOAD,
  providerFailure,
  RenderError,
  validateBaseUrl,
  type Upload,
} from './transport.ts'

export function openAiSize({ model }: Channel, input: JobInput) {
  try {
    return openSize(model, input)
  } catch (e) {
    throw new RenderError(e instanceof Error ? e.message : '不支持该图片尺寸')
  }
}

function json(value: unknown, headers: Record<string, string>): Upload {
  return {
    body: Buffer.from(JSON.stringify(value)),
    headers: { ...headers, 'content-type': 'application/json' },
  }
}

async function openAi({ channel, secret, input, refs }: RenderArgs, selection?: Buffer): Promise<Upload> {
  const headers = { authorization: `Bearer ${secret}` }
  const size = openAiSize(channel, input)
  // Auto means no override. Use the same field set for JSON and multipart edits.
  const fields = {
    model: channel.model,
    prompt: input.prompt,
    n: 1,
    ...(size !== 'auto' && { size }),
    output_format: input.format,
    ...(input.quality && input.quality !== 'auto' && { quality: input.quality }),
    ...(input.transparent && { background: 'transparent' }),
  }
  if (!refs.length) return json(fields, headers)

  // Encode only our own ASCII names in headers, never untrusted uploaded filenames.
  const boundary = `studio-${randomUUID()}`
  const chunks: Buffer[] = []
  function part(key: string, value: Buffer, file = '', mime = '') {
    const suffix = file ? `; filename="${file}"\r\nContent-Type: ${mime}` : ''
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"${suffix}\r\n\r\n`),
      value,
      Buffer.from('\r\n'),
    )
  }
  for (const [key, value] of Object.entries(fields)) part(key, Buffer.from(String(value)))
  refs.forEach(({ data, meta }, i) =>
    part(refs.length === 1 ? 'image' : 'image[]', data, `ref-${i}.${meta.mime.slice(6)}`, meta.mime),
  )
  if (selection) {
    // OpenAI is the inverse of our selection: alpha zero means edit this pixel.
    const { width, height } = refs[0].meta
    const rgba = Buffer.alloc(selection.length * 4)
    for (let i = 0; i < selection.length; i++) rgba[i * 4 + 3] = 255 - selection[i]
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer()
    if (png.length >= 4 * 1024 * 1024) throw new RenderError('OpenAI 蒙版必须小于 4 MiB')
    part('mask', png, 'mask.png', 'image/png')
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    body: Buffer.concat(chunks),
    headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
  }
}

// Reference first, then one fixed task instruction. Never mix in an earlier creation prompt.
function layerInstruction(layers: string[] = []) {
  const objects = layers.map((name) => JSON.stringify(name.trim().replace(/\s+/g, ' ')))
  const order = objects.length
    ? `Return exactly ${objects.length + 1} PNGs. The foreground subjects, from bottom to top, are: ${objects
        .map((name, i) => `${i + 2}) ${name}`)
        .join('; ')}.`
    : 'Identify 1 to 5 distinct foreground subjects and order them from bottom to top.'
  return [
    'Decompose the supplied image into separate full-canvas registered layers in back-to-front order.',
    order,
    'PNG 1 is the fully opaque background. Remove all selected subjects and reconstruct the areas they hid.',
    'Next output each subject alone on a transparent PNG in that order, one image per layer.',
    'Use the same full canvas for every PNG. Preserve the original position and scale; do not crop or move anything.',
  ].join(' ')
}

async function gemini({ input, refs, mask, secret, channel }: RenderArgs): Promise<Upload> {
  const { action, tier, prompt, layers, ratio, transparent, search } = input
  const banana3 = channel.model === nb3
  const thinking =
    action === 'layers' ? 'HIGH' : (input.thinking ?? (action === 'svg' ? 'MEDIUM' : undefined))
  const parts: object[] = []
  function inline({ data, meta }: RenderArgs['refs'][number], referenceType?: string) {
    parts.push({
      inlineData: { mimeType: meta.mime, data: data.toString('base64') },
      ...(referenceType && { imageMetadata: { referenceType } }),
    })
  }
  if (mask) {
    // The mask is painted in display coordinates. Send an opaque working copy
    // in that orientation without changing either the asset or its dimensions.
    const base = refs[0]
    const { data, info } = await sharp(base.data, { limitInputPixels: 2048 ** 2 })
      .autoOrient()
      .flatten({ background: '#fff' })
      .png()
      .toBuffer({ resolveWithObject: true })
    if (info.width !== mask.meta.width || info.height !== mask.meta.height)
      throw new RenderError('选区和底图的显示方向或尺寸不一致')
    inline({ data, meta: { ...base.meta, mime: 'image/png' } }, 'BASE_IMAGE')
    inline(mask, 'MASK')
  } else {
    for (const ref of refs) inline(ref)
  }
  if (action === 'layers') parts.push({ text: layerInstruction(layers) })
  else if (action !== 'upscale' && prompt) parts.push({ text: prompt })
  if (action === 'video') throw new RenderError('视频不能通过图片接口提交')
  const task = {
    // Google generateContent performs raster decomposition from the prompt,
    // unlike SVG layering and upscale which use imageConfig.task.
    layers: undefined,
    svg: 'SVG_LAYERING',
    upscale: 'UPSCALE',
    create: undefined,
    mask: undefined,
    outpaint: undefined,
  }[action]
  const canvasRatio = action === 'create' || (action === 'svg' && !refs.length)
  const imageConfig = {
    ...(action !== 'mask' && { imageSize: input.pixels || tier }),
    task,
    ...(canvasRatio && !input.pixels && ratio !== 'auto' && { aspectRatio: ratio }),
    ...(action === 'layers' && { background: 'AUTO' }),
    ...(transparent && { background: 'TRANSPARENT' }),
    ...(banana3 &&
      (action === 'create' || action === 'mask') && {
        imageOutputOptions: { mimeType: `image/${input.format}` },
      }),
  }
  const googleSearch = banana3 ? { searchTypes: { webSearch: {} } } : {}
  return json(
    {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: banana3 && action !== 'upscale' ? ['TEXT', 'IMAGE'] : ['IMAGE'],
        imageConfig,
        ...(thinking && { thinkingConfig: { thinkingLevel: thinking } }),
      },
      ...(search && { tools: [{ googleSearch }] }),
    },
    { 'x-goog-api-key': secret },
  )
}

type Inline = { data?: string; oss_url?: string; ossUrl?: string; url?: string }
type FileRef = Omit<Inline, 'data'> & { fileUri?: string; file_uri?: string }
type Part = {
  error?: unknown
  thought?: boolean
  text?: string
  b64_json?: string
  url?: string
  oss_url?: string
  ossUrl?: string
  svg?: string
  inlineData?: Inline
  fileData?: FileRef
  inline_data?: Inline
  file_data?: FileRef
}
type Feedback = { blockReason?: string; block_reason?: string }
type Response = {
  data?: Part[]
  images?: Part[]
  results?: Part[]
  code?: number
  error?: unknown
  model?: string
  modelVersion?: string
  model_version?: string
  promptFeedback?: Feedback
  prompt_feedback?: Feedback
  candidates?: {
    content?: { parts?: Part[] }
    finishReason?: string
    finish_reason?: string
    error?: unknown
  }[]
}
type Payload = { base64: string } | { url: string } | { svg: string } | { svgBytes: Buffer }

function specializedParts(result: Response, action: 'layers' | 'svg') {
  const feedback = result.promptFeedback ?? result.prompt_feedback
  const blocked = feedback?.blockReason ?? feedback?.block_reason
  if (blocked && blocked !== 'BLOCK_REASON_UNSPECIFIED')
    throw new RenderError('上游拦截了分层请求，未取得完整输出')
  const model = result.modelVersion ?? result.model_version ?? result.model
  if (model && model !== nb3 && model !== `models/${nb3}`)
    throw new RenderError('返回模型与 Nano Banana 3 不一致，未接受分层结果')

  // Some relays distribute a single ordered stack across candidates. Never use
  // reasoning images, markdown in the model text, or a truncated stack as output.
  const candidates = result.candidates ?? []
  if (!Array.isArray(candidates) || candidates.length > 64) throw new RenderError('模型返回的分层数据无效')
  const images: Part[] = []
  const imageKeys = [
    'inlineData',
    'inline_data',
    'fileData',
    'file_data',
    'url',
    'oss_url',
    'ossUrl',
    'b64_json',
    'svg',
  ]
  let count = 0
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || candidate.error)
      throw new RenderError('模型返回的分层数据无效')
    const finish = candidate.finishReason ?? candidate.finish_reason
    if (finish && finish !== 'STOP') throw new RenderError('模型未正常完成分层，请先核对用量')
    const parts = candidate.content?.parts ?? []
    if (!Array.isArray(parts) || count + parts.length > 64) throw new RenderError('模型返回的分层数据无效')
    count += parts.length
    for (const p of parts) {
      if (p?.thought === true) continue
      if (!p || typeof p !== 'object' || p.error) throw new RenderError('模型返回的分层数据不完整')
      if (
        typeof p.text === 'string' &&
        !imageKeys.some((key) => key in p) &&
        (action === 'layers' || (!svgText(p.text) && !embeddedAsset(p.text)))
      )
        continue
      images.push(p)
    }
  }
  // A compatible response may duplicate these images or contain only a wrapper.
  // Use one schema, never concatenate the two or fill holes with unrelated parts.
  if (images.length) return images
  const wrapped = [result.data, result.images, result.results].find((v) => Array.isArray(v) && v.length)
  if (wrapped) return wrapped
  if (action === 'svg' && imageKeys.some((key) => key in result)) return [result as Part]
  throw new RenderError('上游未返回可用的分层画面，请先核对渠道生成记录，未自动重试')
}

const dataURL = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/i
const firstString = (...values: (string | undefined)[]) =>
  values.find((v) => typeof v === 'string' && v.trim())?.trim()

function svgText(value: string) {
  const text = value.trim()
  if (isSvg(text)) return text
  const fenced = /(?:^|\r?\n)```(?:svg|xml)?[ \t]*\r?\n([\s\S]+?)\r?\n```(?=\s|$)/i.exec(text)?.[1].trim()
  if (fenced && isSvg(fenced)) return fenced
}

function embeddedAsset(text: string) {
  return /data:image\/(?:png|jpeg|webp|svg\+xml);base64,([A-Za-z\d+/]+={0,2})/.exec(text)?.[1]
}

function payloads(raw: Buffer, native: boolean, action: JobInput['action']): Payload[] {
  if (raw.length > MAX_RESULT) throw new RenderError('模型返回内容过大')
  if (action === 'svg' && looksLikeSvg(raw)) return [{ svgBytes: raw }]
  let result: Response
  try {
    result = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new RenderError('模型未返回有效的 JSON 数据')
  }
  if (action === 'svg' && typeof result === 'string') {
    const svg = svgText(result)
    if (svg) return [{ svg }]
  }
  if (!result || typeof result !== 'object') throw new RenderError('模型未返回有效的图片响应')
  if (result.error || (typeof result.code === 'number' && result.code !== 0 && result.code !== 200))
    throw providerFailure(result.code, result.error ?? result)
  // Some relays duplicate the same output under both schemas. Do not download it twice.
  const specialized = action === 'layers' || action === 'svg'
  const parts = result.candidates?.[0]?.content?.parts
  if (native && !specialized) {
    const feedback = result.promptFeedback ?? result.prompt_feedback
    const blocked = feedback?.blockReason ?? feedback?.block_reason
    const candidate = result.candidates?.[0]
    const finish = candidate?.finishReason ?? candidate?.finish_reason
    if (
      (blocked && blocked !== 'BLOCK_REASON_UNSPECIFIED') ||
      (finish &&
        [
          'SAFETY',
          'IMAGE_SAFETY',
          'PROHIBITED_CONTENT',
          'IMAGE_PROHIBITED_CONTENT',
          'RECITATION',
          'BLOCKLIST',
        ].includes(finish))
    )
      throw new RenderError('上游拦截了本次内容，请检查描述和参考图')
    if (candidate?.error) throw providerFailure(undefined, candidate.error)
    if (finish === 'MAX_TOKENS' && !parts?.length)
      throw new RenderError('模型达到输出上限，未返回图片，请精简描述或减少参考图')
  }
  const images = result.data ?? result.images ?? result.results
  const list = specialized ? specializedParts(result, action) : native ? (parts ?? images) : (images ?? parts)
  if (!Array.isArray(list) || list.length > 64) throw new RenderError('模型响应中没有可用的图片')
  const out: Payload[] = []
  for (const p of list) {
    if (specialized && (!p || p.error)) throw new RenderError('模型返回的分层数据不完整')
    if (!p || p.thought) continue
    const data = firstString(p.b64_json, p.inlineData?.data, p.inline_data?.data)
    const fields = [p.fileData, p.file_data, p.inlineData, p.inline_data, p]
    const url = firstString(
      p.fileData?.fileUri,
      p.fileData?.file_uri,
      p.file_data?.fileUri,
      p.file_data?.file_uri,
      ...fields.flatMap((f) => [f?.oss_url, f?.ossUrl, f?.url]),
    )
    const text = firstString(p.svg, p.text)
    const direct = action === 'svg' && data && svgText(data)
    if (data) out.push(direct ? { svg: direct } : { base64: data.replace(dataURL, '') })
    else if (url) out.push(dataURL.test(url) ? { base64: url.replace(dataURL, '') } : { url })
    else if (action === 'layers') {
      throw new RenderError('模型返回的图层不完整，缺少图片数据')
    } else if (text) {
      const svg = action === 'svg' && svgText(text)
      if (svg) {
        out.push({ svg })
        continue
      }
      const embedded = embeddedAsset(text)
      if (embedded) out.push({ base64: embedded })
    }
  }
  if (!out.length) throw new RenderError('模型没有返回图片，请检查模型能力、配额或提示词')
  return out
}

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')

async function raster(data: Buffer, alpha: boolean) {
  // Never hand SVG, PDF or arbitrary URLs to an image decoder. SVG is delivered
  // separately through core.store's SVG sanitization/sandbox boundary.
  if (!(
    (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) ||
    data.subarray(0, pngHeader.length).equals(pngHeader) ||
    (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP')
  )) {
    throw new RenderError('上游未返回支持的图片格式')
  }
  const image = sharp(data, { limitInputPixels: 64 * 1024 * 1024 })
  const info = await image.metadata()
  if (!['png', 'jpeg', 'webp'].includes(info.format) || (info.pages ?? 1) > 1)
    throw new RenderError('上游返回的图片格式不受支持')
  if (alpha) {
    if (info.format !== 'png' || !info.hasAlpha) throw new RenderError('模型未返回透明 PNG')
    const { channels, isOpaque } = await image.stats()
    if (isOpaque || channels.at(-1)?.max === 0) throw new RenderError('返回的 PNG 缺少有效的透明区域或主体')
  }
  return { image, info }
}

// libvips can decode even a truncated PNG missing its mandatory zero-length IEND chunk.
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

// Decode every layer, including the background. Header metadata alone cannot
// distinguish an opaque RGBA plate from a cut-out, or a tint from a real subject.
async function layerFingerprint(data: Buffer, image: Sharp, background: boolean) {
  if (!data.subarray(-pngEnd.length).equals(pngEnd)) throw new RenderError('分层 PNG 文件不完整')
  const rgba = await image.autoOrient().ensureAlpha().raw().toBuffer()
  let clear = false,
    visible = false
  for (let i = 3; i < rgba.length; i += 4) {
    const alpha = rgba[i]
    if (background && alpha !== 255) throw new RenderError('分层第一张必须是完全不透明的背景 PNG')
    if (alpha === 0) clear = true
    else visible = true
    if (clear && visible) break
  }
  if (!background && (!clear || !visible)) throw new RenderError('前景 PNG 必须同时包含透明区域和可见主体')
  return createHash('sha256').update(rgba).digest('hex')
}

// A valid ordinary image is useful even when a relay ignores size or output_format.
// Compare against what went on the wire, not a second set of client-side presets.
function outputNotice(channel: Channel, input: JobInput, width: number, height: number, format: string) {
  const pixels = channel.kind === 'openai' ? openAiSize(channel, input) : input.pixels
  const issues: string[] = []
  if (pixels) {
    if (pixels !== 'auto' && pixels !== `${width}x${height}`) issues.push(pixels.replace('x', ' × '))
  } else {
    const [x, y] = input.ratio.split(':').map(Number)
    if (input.ratio !== 'auto' && Math.abs((width * y) / (height * x) - 1) > 0.03) issues.push(input.ratio)
    const edge = { '1K': 1024, '2K': 2048, '4K': 4096, '8K': 8192 }[input.tier]
    if (width * height < edge ** 2 * 0.9) issues.push(input.tier)
  }
  if (format !== input.format) issues.push(input.format.toUpperCase())
  if (issues.length)
    return `请求 ${issues.join(' · ')}，上游返回 ${width} × ${height} ${format.toUpperCase()}。已保留原图，未缩放或裁剪。`
}

export async function runProvider(args: RenderArgs, selection?: Buffer, send = exchange): Promise<Asset[]> {
  const { channel, secret, input, refs, mask } = args
  const native = channel.kind === 'gemini'
  const { action, tier, layers } = input
  if (action === 'layers' && (!native || channel.model !== nb3 || refs.length !== 1))
    throw new RenderError('分层需要 Gemini 原生 Nano Banana 3 和一张底图')
  const signal = AbortSignal.any([args.signal, AbortSignal.timeout(360_000)])
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new RenderError('通道未配置有效凭据')
  const base = validateBaseUrl(channel.url)
  // Legacy channels may have saved a bare host. Never rewrite explicit proxy prefixes.
  if (base.pathname === '/') base.pathname = native ? '/v1beta' : '/v1'
  const root = base.href.replace(/\/+$/, '')
  const path = native
    ? `/models/${channel.model}:generateContent`
    : `/images/${refs.length ? 'edits' : 'generations'}`
  const byteCount = refs.reduce((sum, r) => sum + r.data.length, mask?.data.length ?? 0)
  if (byteCount * (native ? 4 / 3 : 1) > MAX_UPLOAD) throw new RenderError('请求超过 32 MiB，请减少参考图')
  if (action === 'layers') {
    const { data, meta } = refs[0]
    const { info } = await raster(data, false)
    if (
      `image/${info.format}` !== meta.mime ||
      info.autoOrient.width !== meta.width ||
      info.autoOrient.height !== meta.height
    )
      throw new RenderError('底图内容与记录的位图格式或尺寸不符')
  }
  const upload = native ? await gemini(args) : await openAi(args, selection)
  signal.throwIfAborted()
  const raw = await send(root + path, signal, upload)
  const parts = payloads(raw, native, action)
  if (action === 'layers') {
    if (parts.length < 2 || parts.length > 6 || (layers?.length && parts.length !== layers.length + 1)) {
      throw new RenderError('模型返回的图层数量不符合请求，请确认通道支持分层')
    }
  } else if (parts.length > (action === 'svg' ? 8 : 1)) throw new RenderError('模型返回图片数量超出请求')

  let total = 0,
    canvas = ''
  let svg: Buffer | undefined
  let preview: Buffer | undefined
  const svgUrls = new Set<string>()
  const layerHashes = new Set<string>()
  const output: Asset[] = []
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted()
    let data: Buffer
    if ('url' in part) {
      // Never include the channel key or carry auth headers to a storage backend.
      if (part.url.includes(secret) || part.url.includes(encodeURIComponent(secret)))
        throw new RenderError('不安全的结果地址')
      if (action === 'svg') {
        if (svgUrls.has(part.url)) continue
        svgUrls.add(part.url)
      }
      data = await send(part.url, signal)
    } else if ('svgBytes' in part) data = part.svgBytes
    else if ('svg' in part) data = Buffer.from(part.svg)
    else {
      const encoded = part.base64.replace(/\s+/g, '')
      if (
        encoded.length > 4 * Math.ceil(MAX_IMAGE / 3) ||
        !/^[a-zA-Z\d+/]+={0,2}$/.test(encoded) ||
        encoded.length % 4 === 1 ||
        (encoded.endsWith('=') && encoded.length % 4 !== 0)
      )
        throw new RenderError('图片数据过大或编码错误')
      data = Buffer.from(encoded, 'base64')
    }
    total += data.length
    if (data.length < 12 || data.length > MAX_IMAGE || total > MAX_RESULT)
      throw new RenderError('结果文件大小超出限制或数据不完整')
    if (action === 'svg' && looksLikeSvg(data)) {
      if (svg?.equals(data)) continue
      if (svg || data.length > MAX_EDITABLE_SVG) throw new RenderError('仅支持单个不超过 24 MiB 的 SVG')
      try {
        await validateSvg(data)
      } catch (error) {
        throw new RenderError(error instanceof SvgError ? error.message : '无法校验 SVG')
      }
      svg = data
      output.push({ name: '分层设计.svg', data })
      continue
    }
    if (action === 'svg') {
      if (preview?.equals(data)) continue
      if (preview) throw new RenderError('模型返回多个不同的 SVG 位图预览')
      preview = data
    }
    const { image, info } = await raster(data, !!input.transparent)
    const { width, height } = info.autoOrient
    let format = info.format
    if (action === 'layers' && i === 0 && format === 'jpeg') {
      if (data.equals(refs[0].data)) throw new RenderError('模型返回了原图，未正确拆分')
      // The provider may encode only the opaque background plate as JPEG. Re-encode
      // that plate without resizing; never invent alpha on any foreground.
      if (width * height > 2048 ** 2 * 1.1) throw new RenderError('模型返回的图层超出 2K 画布限制')
      const old = data.length
      data = await image.clone().autoOrient().png().toBuffer()
      total += data.length - old
      if (data.length > MAX_IMAGE || total > MAX_RESULT) throw new RenderError('转换后的图层过大')
      format = 'png'
    }
    if ((action === 'layers' || action === 'svg') && format !== 'png')
      throw new RenderError(
        action === 'layers'
          ? '通道未返回透明前景 PNG，请核对图层输出支持情况，未自动重试'
          : 'SVG 预览需返回 PNG',
      )
    if (action === 'create') {
      const warning = outputNotice(channel, input, width, height, format)
      output.push({ name: `生成 ${args.index + 1}.${format}`, data, ...(warning && { warning }) })
      continue
    }
    // The outpaint compositor verifies its own canvas alignment and restores
    // the source RGBA, so relays may encode its working image as JPEG or WebP.
    if (action === 'mask' && input.target) {
      output.push({ name: `扩边工作图.${format}`, data })
      continue
    }
    if (!native && channel.model === nb21) {
      // Legacy compatible mask edits may return JPEG regardless of output_format.
      output.push({ name: `生成 ${args.index + 1}.${format}`, data })
      continue
    }
    if (!native) {
      const size = openAiSize(channel, input)
      if (size !== 'auto' && size !== `${width}x${height}`)
        throw new RenderError(`选区请求 ${size}，返回 ${width}x${height}，无法对齐蒙版`)
      if (format !== input.format) throw new RenderError('选区结果与请求格式不一致')
    } else if (action === 'mask') {
      if (width !== refs[0].meta.width || height !== refs[0].meta.height)
        throw new RenderError('选区结果与原图尺寸不一致，当前模型可能不支持局部编辑')
    } else if (action === 'upscale') {
      const src = refs[0].meta
      if (
        width <= src.width ||
        height <= src.height ||
        Math.abs((width * src.height) / (height * src.width) - 1) > 0.03
      ) {
        throw new RenderError('模型未按原比例放大图片')
      }
    } else if (
      action !== 'svg' &&
      Math.max(width, height) < { '1K': 1024, '2K': 2048, '4K': 3840, '8K': 7680 }[tier]
    ) {
      throw new RenderError('上游返回图片未达到所选分辨率，未在本地放大')
    }
    let name = action === 'svg' ? '设计预览' : `生成 ${args.index + 1}`
    if (action === 'layers') {
      // A 2K stack may differ in scale from the source but not in aspect or
      // registration. Bound decoded memory before materializing full RGBA pixels.
      const src = refs[0].meta
      if (width * height > 2048 ** 2 * 1.1) throw new RenderError('模型返回的图层超出 2K 画布限制')
      if (i && canvas !== `${width}x${height}`) throw new RenderError('分层结果的画布尺寸不一致')
      if (Math.abs((width * src.height) / (height * src.width) - 1) > 0.03)
        throw new RenderError('分层画布与底图比例不一致，未在本地裁剪')
      if (data.equals(refs[0].data)) throw new RenderError('模型返回了原图，未正确拆分')
      const hash = await layerFingerprint(data, info.format === 'png' ? image : sharp(data), i === 0)
      if (layerHashes.has(hash)) throw new RenderError('模型返回了重复图层，未正确拆分')
      layerHashes.add(hash)
      canvas = `${width}x${height}`
      name = i ? layers?.[i - 1] || `前景 ${i}` : '背景'
    }
    output.push({ name: `${name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')}.${format}`, data })
  }
  if (action === 'svg' && !svg) throw new RenderError('模型未返回可编辑 SVG，不能用位图替代')
  return output
}
