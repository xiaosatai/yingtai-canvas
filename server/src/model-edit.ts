import sharp from 'sharp'
import { planImageTarget } from '../../shared/image-target.ts'
import type { Channel, JobInput, Media } from '../../shared/types.ts'
import { prepareOutpaint } from './outpaint.ts'
import { runProvider } from './providers.ts'
import type { Asset, RenderArgs } from './render.ts'
import { MAX_IMAGE, RenderError, type exchange } from './transport.ts'

export function validateTarget(channel: Channel, input: JobInput, source: Pick<Media, 'width' | 'height'>) {
  if (!input.target || !source || (input.action !== 'outpaint' && input.action !== 'upscale'))
    throw new RenderError('请指定尺寸和底图')
  const plan = planImageTarget(
    channel,
    input.action,
    input.target,
    source,
    process.env.STUDIO_ALLOW_8K === '1',
  )
  if (typeof plan === 'string') throw new RenderError(plan)
  if (plan.tier !== input.tier) throw new RenderError(`当前尺寸对应 ${plan.tier} 档，请核对尺寸和模型`)
  return plan
}

const expansion = [
  'Outpaint only the masked area of this expanded canvas. Continue the same scene naturally all the way to every outer edge.',
  'Match the existing perspective, horizon, lighting, shadows, textures, depth of field, color and style across the seam.',
  'Keep the original picture registered at the same coordinates and scale. Do not move, crop, redraw or duplicate its subjects.',
  'No borders, framing, mirrored or blurred strips, lettering, checkerboard or blank areas. Return one complete image.',
].join(' ')

export async function renderTarget(args: RenderArgs, send?: typeof exchange): Promise<Asset> {
  const { input, channel, signal } = args
  const source = args.refs[0]
  const target = input.target!
  const plan = validateTarget(channel, input, source.meta)
  const { width, height } = target
  const pixels = plan.work && `${plan.work.width}x${plan.work.height}`
  if (plan.mode === 'mask') {
    const frame = await prepareOutpaint(source, { width, height, anchor: target.anchor! }, plan.work!, signal)
    const prompt = input.prompt.trim()
      ? `${expansion}\nScene guidance for the NEW area only: ${input.prompt.trim()}`
      : expansion
    const [painted] = await runProvider(
      {
        ...args,
        refs: [frame.base],
        mask: frame.mask,
        input: {
          ...input,
          action: 'mask',
          mask: frame.mask.meta.id,
          prompt,
          pixels: channel.kind === 'openai' ? pixels : undefined,
        },
      },
      frame.selection,
      send,
    )
    signal.throwIfAborted()
    if (!painted) throw new RenderError('模型没有返回扩边图片')
    return { name: `AI 扩边 ${width}×${height}.png`, data: await frame.finish(painted.data) }
  }

  // Dedicated UPSCALE has no prompt or aspect fields. Other image models
  // receive a reference edit, never a text-only generation or a second call.
  const request: JobInput =
    plan.mode === 'native'
      ? input
      : {
          ...input,
          action: 'create',
          pixels,
          ratio: plan.ratio ?? 'auto',
          quality: channel.kind === 'openai' ? 'high' : undefined,
          prompt: `Upscale and faithfully restore the supplied image at ${pixels ?? input.tier}. Reconstruct fine surface detail and crisp edges, reducing compression noise. Preserve the exact framing, proportions, subjects, faces, colors, lighting, text and logos. Do not restyle, crop, add, remove or reposition anything. Return one high resolution image.`,
        }
  const [asset] = await runProvider({ ...args, input: request }, undefined, send)
  signal.throwIfAborted()
  if (!asset) throw new RenderError('模型没有返回超分图片')
  const image = sharp(asset.data, { limitInputPixels: 64 * 1024 * 1024 })
  const meta = await image.metadata()
  const { width: w, height: h } = meta.autoOrient
  if (w <= source.meta.width || h <= source.meta.height || Math.abs((w * height) / (h * width) - 1) > 0.03)
    throw new RenderError(`模型返回 ${w} × ${h}，未按原比例放大。请核对用量或改选其他模型。`)
  // Allow a model to exceed the request and downsample once. Do not use
  // interpolation to impersonate an AI result if either dimension fell short.
  if (w < width || h < height)
    return {
      name: `模型超分 ${w}×${h}.${meta.format}`,
      data: asset.data,
      warning: `目标 ${width} × ${height}，模型只返回 ${w} × ${h}。已保留实际结果，未在本地放大。`,
    }
  const data =
    w === width && h === height && meta.format === 'png'
      ? asset.data
      : await image
          .autoOrient()
          .resize(width, height, { fit: 'fill', withoutEnlargement: true })
          .png()
          .toBuffer()
  if (data.length > MAX_IMAGE) {
    // Preserve an already-paid, usable JPEG/WebP rather than discarding it
    // when a large lossless PNG exceeds the studio's per-file storage budget.
    return {
      name: `模型超分 ${w}×${h}.${meta.format}`,
      data: asset.data,
      warning: `目标 PNG 超过 32 MiB，已保留模型返回的 ${w} × ${h} ${meta.format.toUpperCase()}。`,
    }
  }
  return { name: `模型超分 ${width}×${height}.png`, data }
}
