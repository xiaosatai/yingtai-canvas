import sharp from 'sharp'
import {
  builtinModels,
  customError,
  nb3,
  nb21,
  qualityChoices,
  referenceLimit,
} from '../../shared/image-options.ts'
import type { Channel, JobInput, Media } from '../../shared/types.ts'
import { isVideoModel } from '../../shared/video.ts'
import { preview } from './preview.ts'
import { renderTarget } from './model-edit.ts'
import { openAiSize, runProvider } from './providers.ts'
import { RenderError, validateBaseUrl, type exchange } from './transport.ts'

export { RenderError }
type Source = { meta: Media; data: Buffer }
export type RenderArgs = {
  channel: Channel
  secret: string
  input: JobInput
  index: number
  refs: Source[]
  mask?: Source
  signal: AbortSignal
}
export type Asset = { name: string; data: Buffer; warning?: string }

const ratios = ['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9']

// The queue calls this before accepting a job. Render repeats it so callers cannot
// bypass capability checks by changing a channel between enqueue and execution.
export function validateRecipe(channel: Channel, input: JobInput): void {
  const { kind, model } = channel
  const { action, tier, ratio, format, refs, layers, transparent, quality, thinking, search } = input
  if (
    channel.modelType === 'video' ||
    isVideoModel(model) ||
    action === 'video' ||
    input.video ||
    input.videoConfirmed
  )
    throw new RenderError('视频模型和视频参数不能用于绘图')
  const builtin = builtinModels.find((entry) => entry.id === model)
  if (builtin && builtin.kind !== kind) {
    throw new RenderError(
      `${builtin.label} 需要${builtin.kind === 'openai' ? ' OpenAI 图片兼容' : ' Gemini 原生'}通道`,
    )
  }
  const banana3 = model === nb3
  if (
    !['create', 'upscale', 'mask', 'layers', 'svg', 'outpaint'].includes(action) ||
    !['png', 'jpeg', 'webp'].includes(format) ||
    !['1K', '2K', '4K', '8K'].includes(tier)
  ) {
    throw new RenderError('不支持的操作、格式或分辨率')
  }
  const extraRatio = banana3
    ? ['1:4', '4:1', '1:8', '8:1'].includes(ratio)
    : kind !== 'gemini' && ratio === '9:21'
  if (!ratios.includes(ratio) && !extraRatio) {
    throw new RenderError('所选通道不支持该比例')
  }
  const limit = referenceLimit(channel)
  if (refs.length > limit) throw new RenderError(`当前模型最多使用 ${limit} 张参考图`)
  if (input.target || action === 'outpaint') {
    if (
      !input.target ||
      (action !== 'outpaint' && action !== 'upscale') ||
      kind === 'preview' ||
      channel.modelType === 'text'
    )
      throw new RenderError('目标尺寸仅适用于已连接图像模型的扩边或超分')
    if (
      input.count !== 1 ||
      refs.length !== 1 ||
      ratio !== 'auto' ||
      format !== 'png' ||
      input.mask !== undefined ||
      layers ||
      input.pixels !== undefined ||
      transparent ||
      quality ||
      search ||
      thinking ||
      input.autoScale ||
      (action === 'upscale' && input.prompt.trim())
    )
      throw new RenderError('扩边及超分需要单张原图、自动比例与 PNG，不可混用其他生成参数')
    validateBaseUrl(channel.url)
    if (!/^[a-z\d][\w.-]{0,127}$/i.test(model)) throw new RenderError('请检查模型 ID')
    return
  }
  const sheet = kind === 'preview' && action === 'create' && refs.length > 1
  if (!sheet && !input.prompt.trim() && action !== 'upscale' && action !== 'layers')
    throw new RenderError('请填写提示词')
  if (action !== 'create' && input.count !== 1) throw new RenderError('该操作每次只能提交一组结果')
  if (action === 'svg' && refs.length > 1) throw new RenderError('SVG 最多使用一张参考图')
  if (['mask', 'layers', 'upscale'].includes(action) && refs.length !== 1)
    throw new RenderError('该操作需要一张底图')
  if ((action === 'mask') !== Boolean(input.mask))
    throw new RenderError('局部编辑必须提供选区，其他操作不能使用选区')
  if (
    layers !== undefined &&
    (action !== 'layers' ||
      !Array.isArray(layers) ||
      layers.length > 5 ||
      layers.some((s) => typeof s !== 'string' || !s.trim() || s.trim().length > 100))
  ) {
    throw new RenderError('分层可指定 1–5 个前景名称，自动拆分请留空')
  }
  if (kind !== 'gemini' && (search || thinking)) throw new RenderError('只有 Gemini 通道支持搜索及思考参数')
  if (transparent && format !== 'png') throw new RenderError('透明背景需要 PNG 格式')
  if (kind === 'preview') {
    if (input.pixels) throw new RenderError('本地试绘只支持预设比例和分辨率')
    if (quality && !['auto', 'low', 'medium', 'high'].includes(quality))
      throw new RenderError('试绘画质最高为高')
    if (tier !== '1K' && tier !== '2K') throw new RenderError('本地试绘最高支持 2K')
    if (action === 'layers' || action === 'svg') throw new RenderError('本地试绘不支持拆层或 SVG')
    if (transparent && (action !== 'create' || refs.length === 1))
      throw new RenderError('本地透明背景仅适用于无参考试绘或多图拼版，不能给照片自动抠图')
    if (action === 'upscale' && tier !== '2K') throw new RenderError('本地放大请选择 2K')
    return
  }
  validateBaseUrl(channel.url)
  if (!/^[\w.-]{1,128}$/.test(model) || !/^[a-z\d]/i.test(model)) throw new RenderError('请检查模型 ID')
  if (tier === '8K' && !banana3) throw new RenderError('仅 Nano Banana 3 支持 8K 请求')
  if (kind === 'openai') {
    if (quality && !qualityChoices(model).includes(quality))
      throw new RenderError('当前模型不支持此画质，请调整后重新提交')
    if (model === nb21 && transparent) throw new RenderError('Nano Banana 2.1 不支持透明背景，请更换模型')
    if (action !== 'mask' && action !== 'create')
      throw new RenderError('OpenAI 图片接口仅支持生成、参考图和局部编辑')
    openAiSize(channel, input)
    return
  }
  if (kind !== 'gemini') throw new RenderError('未知通道类型')
  if (!banana3 && (action !== 'create' || transparent))
    throw new RenderError('该操作需要 Gemini Nano Banana 3')
  if (quality && quality !== 'auto' && (banana3 || quality !== 'high'))
    throw new RenderError('Gemini 原生通道请使用分辨率而非 OpenAI 画质档位')
  if (input.pixels !== undefined) {
    if (!banana3 || action !== 'create') throw new RenderError('仅 Nano Banana 3 普通生成支持自定义像素')
    if (ratio !== 'auto' || tier !== '1K') throw new RenderError('自定义像素不能同时指定预设比例或分辨率')
    const reason = customError(model, input.pixels)
    if (reason) throw new RenderError(reason)
  }
  if (format !== 'png' && !(banana3 && action === 'create' && format === 'jpeg'))
    throw new RenderError('该 Gemini 任务仅支持 PNG；Nano Banana 3 普通生成可选 JPEG')
  if (thinking && !['MINIMAL', 'MEDIUM', 'HIGH'].includes(thinking)) throw new RenderError('不支持该思考档位')
  if (action === 'mask' && (tier === '4K' || tier === '8K')) throw new RenderError('局部编辑最高支持 2K')
  if (action === 'upscale' && tier === '1K') throw new RenderError('模型放大请选择 2K、4K 或 8K')
  if ((action === 'layers' || action === 'svg') && tier !== '2K')
    throw new RenderError('分层和 SVG 任务请选择 2K')
  if (action !== 'create' && (transparent || search)) throw new RenderError('该任务不支持搜索或强制透明背景')
  if (action === 'upscale' && thinking) throw new RenderError('模型放大不支持思考参数')
}

function validateSource({ channel, input, refs }: RenderArgs) {
  if (refs.some(({ meta }) => !['image/jpeg', 'image/png', 'image/webp'].includes(meta.mime))) {
    throw new RenderError('参考图仅支持 PNG、JPEG 和 WebP')
  }
  if (!refs.length) return
  const { width: w, height: h } = refs[0].meta
  const long = Math.max(w, h),
    short = Math.min(w, h)
  if (channel.kind === 'preview') {
    if (input.action === 'upscale' && long >= 2048) throw new RenderError('已达到本地放大上限（长边 2048）')
    if (input.action === 'mask' && long > 2048)
      throw new RenderError('本地选区调色请使用长边不超过 2048 的底图')
  }
  if (channel.kind !== 'gemini') return
  if (input.action === 'mask' && (short < 512 || w * h > 2048 ** 2 || long > 8 * short)) {
    throw new RenderError('Gemini 选区底图要求短边至少 512、总像素不超过 2048²，长宽比不超过 8:1')
  }
  if (input.action === 'upscale') {
    if (short < 16 || long > 16384 || long > 8 * short || w * h > 8192 ** 2)
      throw new RenderError('底图不符合模型放大尺寸限制')
    if (input.tier === '8K' && long < 4096 && w * h <= 2_100_000) {
      throw new RenderError('底图太小，无法直接请求 8K，请另选较低档位')
    }
  }
}

// The wire mask is a black/white PNG at the displayed source orientation. A white
// pixel is selected. Never guess from transparency or silently accept a soft mask.
async function readMask({ refs, mask, signal }: RenderArgs) {
  if (!mask) return
  const { width, height } = refs[0].meta
  if (mask.meta.mime !== 'image/png' || mask.meta.width !== width || mask.meta.height !== height) {
    throw new RenderError('选区必须为与底图同尺寸的黑白 PNG')
  }
  const source = sharp(mask.data, { limitInputPixels: 16 * 1024 * 1024 })
  const meta = await source.metadata()
  if (
    meta.format !== 'png' ||
    meta.width !== width ||
    meta.height !== height ||
    (meta.orientation ?? 1) !== 1
  ) {
    throw new RenderError('请使用与底图方向和尺寸一致的 PNG 选区')
  }
  const rgba = await source.ensureAlpha().raw().toBuffer()
  signal.throwIfAborted()
  const selected = Buffer.alloc(width * height)
  for (let i = 0, k = 0; i < rgba.length; i += 4, k++) {
    const value = rgba[i]
    if (
      (value !== 0 && value !== 255) ||
      value !== rgba[i + 1] ||
      value !== rgba[i + 2] ||
      rgba[i + 3] !== 255
    ) {
      throw new RenderError('选区只能使用不透明纯黑与纯白像素')
    }
    selected[k] = value
  }
  if (!selected.includes(255)) throw new RenderError('选区为空，请先涂抹要修改的位置')
  return selected
}

export async function render(args: RenderArgs, send?: typeof exchange): Promise<Asset[]> {
  const { channel, input, signal, refs, mask } = args
  signal.throwIfAborted()
  validateRecipe(channel, input)
  if (
    refs.length !== input.refs.length ||
    refs.some((r, i) => r.meta.id !== input.refs[i]) ||
    mask?.meta.id !== input.mask
  ) {
    throw new RenderError('参考图或选区与请求不匹配')
  }
  validateSource(args)
  try {
    if (input.target) {
      const asset = await renderTarget(args, send)
      signal.throwIfAborted()
      return [asset]
    }
    const selection = await readMask(args)
    const assets =
      channel.kind === 'preview' ? await preview(args, selection) : await runProvider(args, selection, send)
    signal.throwIfAborted()
    // Some native relays return JPEG for a hard mask, even with PNG requested.
    // Apply only selected pixels to avoid recompression drift or changes outside the mask.
    if (selection && input.action === 'mask' && channel.kind === 'gemini') {
      const original = await sharp(refs[0].data)
        .autoOrient()
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      const output = await sharp(assets[0].data)
        .autoOrient()
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer()
      const { width, height } = original.info
      if (output.length !== original.data.length || selection.length * 4 !== output.length)
        throw new RenderError('返回的选区画布与原图不匹配')
      for (let pixel = 0; pixel < selection.length; pixel++)
        if (!selection[pixel]) {
          const p = pixel * 4
          output[p] = original.data[p]
          output[p + 1] = original.data[p + 1]
          output[p + 2] = original.data[p + 2]
          output[p + 3] = original.data[p + 3]
        }
      signal.throwIfAborted()
      assets[0] = {
        name: '选区重绘.png',
        data: await sharp(output, { raw: { width, height, channels: 4 } })
          .png()
          .toBuffer(),
      }
    }
    return assets
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof RenderError) throw error
    throw new RenderError('图片处理失败，请检查素材格式、尺寸和上游响应')
  }
}
