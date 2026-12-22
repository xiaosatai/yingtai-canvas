import sharp from 'sharp'
import type { JobInput } from '../../shared/types.ts'
import { RenderError } from './transport.ts'

const referenceLimits = {
  'veo3.1': [0, 2],
  'veo3.1-pro': [0, 2],
  'veo3.1-pro-4k': [0, 2],
  'veo3.1-components': [1, 3],
  'sora-2': [0, 1],
  'sora-2-pro': [0, 1],
} as const

export async function videoMultipart(
  model: string,
  profile: string,
  input: JobInput,
  images: Buffer[],
  signal: AbortSignal,
): Promise<{ body: Buffer; contentType: string }> {
  signal.throwIfAborted()
  if (!Object.hasOwn(referenceLimits, profile)) throw new RenderError('不支持此视频上传规格')
  const [min, max] = referenceLimits[profile as keyof typeof referenceLimits]
  if (images.length < min || images.length > max) throw new RenderError('当前视频规格不支持此参考图数量')

  const landscape = input.ratio === '16:9'
  const sora = profile === 'sora-2' || profile === 'sora-2-pro'
  const form = new FormData()
  form.set('model', model)
  form.set('prompt', input.prompt)
  const hd = profile === 'sora-2-pro' && input.video!.resolution === '1024p'
  // Veo uses size for orientation, not output pixels; the model selects 4K.
  const [long, short] = sora ? (hd ? [1792, 1024] : [1280, 720]) : [16, 9]
  const [width, height] = landscape ? [long, short] : [short, long]
  if (sora) form.set('seconds', String(input.video!.seconds))
  form.set('size', `${width}x${height}`)

  for (const source of images) {
    signal.throwIfAborted()
    let image = source
    if (sora) {
      try {
        image = await sharp(source)
          .resize(width, height, { fit: 'contain', background: '#fff' })
          .jpeg({ quality: 90 })
          .toBuffer()
      } catch {
        signal.throwIfAborted()
        throw new RenderError('无法适配 Sora 参考图尺寸')
      }
    }
    signal.throwIfAborted()
    form.append(
      'input_reference',
      new Blob([Uint8Array.from(image)], { type: 'image/jpeg' }),
      'reference.jpg',
    )
  }
  // Request supplies the matching boundary and serializes the body without sending it.
  const request = new Request('https://video.invalid/', { method: 'POST', body: form, signal })
  const body = Buffer.from(await request.arrayBuffer())
  signal.throwIfAborted()
  return { body, contentType: request.headers.get('content-type')! }
}
