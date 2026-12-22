import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { Channel, JobInput, Media } from '../../shared/types.ts'
import { fullSeedance, needsVideoLinks, videoForm, videoIssue, videoProfileOf } from '../../shared/video.ts'
import { exchange, MAX_UPLOAD, publicUrl, RenderError, validateBaseUrl, type Upload } from './transport.ts'
import { validateRelayUrl, type PublishVideo, type VideoLease } from './video-links.ts'
import { videoMultipart } from './video-multipart.ts'
import { receiveVideo } from './video-response.ts'

type Reference = { meta: Media; data: Buffer }
type VideoArgs = {
  channel: Channel
  secret: string
  input: JobInput
  refs: Reference[]
  signal: AbortSignal
  jobId?: string
  taskId?: string
  urls?: string[]
  publish?: PublishVideo
  onProgress: (taskId: string, progress: number) => void
}

const MiB = 1024 * 1024
const MAX_INPUT_PIXELS = 33_554_432
const BITMAPS = new Set(['image/jpeg', 'image/png', 'image/webp'])

// Do not forward filenames, original metadata, cookies, private asset paths or client headers.
async function jpegCopies(refs: Reference[], signal: AbortSignal, happywan: boolean) {
  if (refs.reduce((total, { data }) => total + data.length, 0) > MAX_UPLOAD)
    throw new RenderError('视频参考图合计不能超过 32 MiB')
  const images: Buffer[] = []
  for (const { meta, data } of refs) {
    signal.throwIfAborted()
    if (!BITMAPS.has(meta.mime) || !data.length) throw new RenderError('视频仅支持 PNG、JPEG 或 WebP 参考图')
    try {
      const source = sharp(data, { limitInputPixels: MAX_INPUT_PIXELS })
      const info = await source.metadata()
      if (`image/${info.format}` !== meta.mime || (info.pages ?? 1) > 1) throw new Error()
      const { width, height } = info.autoOrient
      const long = Math.max(width, height)
      const short = Math.min(width, height)
      if (happywan && long > short * 8) throw new RenderError('HappyWan 参考图的长宽比不能超过 8:1')
      const scale = Math.max(Math.min(1, 2048 / long), happywan ? 240 / short : 0)
      const bitmap = source
        .autoOrient()
        .resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), {
          fit: 'fill',
        })
        .flatten({ background: '#fff' })
      let image = await bitmap.clone().jpeg({ quality: 90 }).toBuffer()
      if (image.length > 2 * MiB) image = await bitmap.jpeg({ quality: 77 }).toBuffer()
      if (image.length > 2 * MiB) throw new RenderError('单张视频参考图转换后不能超过 2 MiB')
      images.push(image)
    } catch (error) {
      if (error instanceof RenderError) throw error
      throw new RenderError('无法读取视频参考图，请使用有效的静态位图')
    }
  }
  signal.throwIfAborted()
  return images
}

// Contract: Wukong's model-square examples and parameter tables, not the upstream
// Ark/DashScope APIs. Frames and ordinary references are mutually exclusive.
function jsonFields(channel: Channel, profile: string, input: JobInput, images: string[]) {
  const { seconds, resolution, mode } = input.video!
  const common = { model: channel.model, prompt: input.prompt, aspect_ratio: input.ratio }
  const reference = images.length > 0 && mode === 'reference'
  // The legacy media[] contract applies only to other compatible relays.
  if (profile === 'happywan' && !needsVideoLinks(channel))
    return {
      ...common,
      seconds: String(seconds),
      resolution: resolution.toUpperCase(),
      output_format: 'mp4',
      ...(images.length && {
        media: images.map((url, i) => ({
          type: reference ? 'reference_image' : i === 0 ? 'first_frame' : 'last_frame',
          url,
        })),
      }),
      ...(reference && { reference_task_type: 'reference' }),
    }
  if (profile.startsWith('grok-imagine-video')) {
    return {
      ...common,
      seconds: String(seconds),
      resolution: resolution.toUpperCase(),
      ...(reference
        ? { reference_images: images }
        : images.length
          ? { images: [images[0]], ...(images[1] && { last_frame: images[1] }) }
          : {}),
    }
  }
  if (needsVideoLinks(channel)) {
    const frames = images.length > 0 && mode === 'frames'
    return {
      model: channel.model,
      prompt: input.prompt,
      ...(profile === 'minimax-h3-特惠' ? { seconds } : { duration: seconds }),
      resolution,
      ...(!(frames && fullSeedance(profile)) && { aspect_ratio: input.ratio }),
      ...(reference && { reference_images: images }),
      ...(mode === 'last' && { last_frame: images[0] }),
      ...(frames && { first_frame: images[0], ...(images[1] && { last_frame: images[1] }) }),
    }
  }
  // Other relays can implement the pre-existing compatible contracts. Wukong 1.5
  // Pro also explicitly accepts base64 in the ordered images array.
  return {
    ...common,
    duration: seconds,
    resolution,
    ...(images.length && { images }),
    ...(reference && { reference_task_type: 'reference' }),
  }
}

export async function renderVideo(args: VideoArgs, send: typeof exchange = exchange): Promise<Buffer> {
  const { channel, input, refs, secret, onProgress, taskId } = args
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new RenderError('渠道未配置有效凭据')
  const signal = AbortSignal.any([args.signal, AbortSignal.timeout(30 * 60_000)])
  const base = validateBaseUrl(channel.url)
  if (base.pathname === '/') base.pathname = '/v1'
  const endpoint = `${base.href.replace(/\/+$/, '')}/videos`
  let lease: VideoLease | undefined
  try {
    signal.throwIfAborted()
    // Do not reject an already accepted job under newly tightened submit limits.
    if (taskId !== undefined)
      return await receiveVideo({ endpoint, secret, signal, onProgress, taskId }, send)
    const issue = videoIssue(channel, input)
    if (issue) throw new RenderError(issue)
    const profile = videoProfileOf(channel)!
    if (args.urls && (!needsVideoLinks(channel) || !args.urls.length || refs.length))
      throw new RenderError('参考图来源与当前视频模型不匹配')
    const count = input.video!.linkCount ?? input.refs.length
    if ((args.urls ?? refs).length !== count || !!args.urls !== !!input.video!.linkCount)
      throw new RenderError('视频参考图数量不匹配或直链已失效，请重新确认')
    const copies = await jpegCopies(refs, signal, profile === 'happywan')
    let encoded: { body: Buffer; contentType: string }
    if (videoForm(profile)) encoded = await videoMultipart(channel.model, profile, input, copies, signal)
    else {
      let images: string[]
      if (needsVideoLinks(channel) && count) {
        if (!args.urls) lease = await args.publish?.(copies, signal)
        const urls = args.urls ?? lease?.urls
        if (!urls || urls.length !== count)
          throw new RenderError('未提交：此型号仅接受公网 HTTPS 参考图，请在确认时提供图片直链')
        images = urls.map((url) => {
          if (lease) validateRelayUrl(url)
          else publicUrl(url)
          return url
        })
      } else images = copies.map((image) => `data:image/jpeg;base64,${image.toString('base64')}`)
      encoded = {
        body: Buffer.from(JSON.stringify(jsonFields(channel, profile, input, images))),
        contentType: 'application/json',
      }
    }
    if (encoded.body.length > MAX_UPLOAD) throw new RenderError('视频请求超过 32 MiB，请减少参考图')
    // One stable, server-created idempotency key per job. Never retry a billed POST.
    const upload: Upload = {
      body: encoded.body,
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': encoded.contentType,
        accept: 'application/json',
        'idempotency-key': args.jobId ?? randomUUID(),
      },
    }
    signal.throwIfAborted()
    const submitted = await send(endpoint, AbortSignal.any([signal, AbortSignal.timeout(120_000)]), upload)
    return await receiveVideo({ endpoint, secret, signal, onProgress, submitted }, send)
  } catch (error) {
    args.signal.throwIfAborted()
    if (signal.aborted) throw new RenderError('等待视频结果超时，请核对上游任务，未重新提交')
    if (error instanceof RenderError) throw error
    throw new RenderError('无法完成视频请求，请核对上游任务和用量，未重新提交')
  } finally {
    lease?.release()
  }
}
