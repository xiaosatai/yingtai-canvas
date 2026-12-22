import sharp from 'sharp'
import type { RenderArgs } from './render.ts'
import { MAX_IMAGE, RenderError } from './transport.ts'

type Source = RenderArgs['refs'][number]
type Size = { width: number; height: number }
const maxPixels = 32 * 1024 * 1024
const maxWork = 8_294_400
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')

function checkSize({ width, height }: Size, limit: number) {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 16383) || width * height > limit)
    throw new RenderError('扩图尺寸超出限制，请减小画布')
}

// Anchor in final pixels first. Round both boundaries, not the scaled width
// independently, and keep even a one-pixel expansion editable after reduction.
function axis(source: number, target: number, work: number, anchor: number) {
  const origin = Math.floor(((target - source) * anchor) / 2)
  const end = origin + source
  const min = Number(origin > 0)
  const max = work - Number(end < target)
  if (min >= max) throw new RenderError('扩图工作画布太小，无法对齐选区')
  const start = Math.max(min, Math.min(max - 1, Math.round((origin * work) / target)))
  const stop = Math.min(max, Math.max(start + 1, Math.round((end * work) / target)))
  return { origin, start, stop }
}

async function bitmap(data: Buffer, expected: Size, mime?: string) {
  if (
    data.length > MAX_IMAGE ||
    !(
      data.subarray(0, 8).equals(pngHeader) ||
      (data[0] === 255 && data[1] === 216 && data[2] === 255) ||
      (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP')
    )
  )
    throw new RenderError('扩图只支持 32 MiB 以内的 PNG、JPEG 或 WebP 位图')
  const image = sharp(data, { limitInputPixels: mime !== undefined ? maxPixels : maxWork }).timeout({
    seconds: 30,
  })
  const info = await image.metadata()
  const { width, height } = info.autoOrient
  if ((info.pages ?? 1) !== 1) throw new RenderError('扩图不支持多帧图片')
  image.autoOrient().toColourspace('srgb').ensureAlpha()
  if (mime !== undefined) {
    if (`image/${info.format}` !== mime || width !== expected.width || height !== expected.height)
      throw new RenderError('原图的格式或显示尺寸与记录不符')
  } else {
    checkSize(info.autoOrient, maxWork)
    if (Math.abs(width * expected.height - height * expected.width) > 0.02 * height * expected.width)
      throw new RenderError('模型返回的扩图画布与选区比例不匹配')
    if (width !== expected.width || height !== expected.height)
      image.resize(expected.width, expected.height, { fit: 'fill' })
  }
  return image
}

// A transparent canvas echoed by an edit endpoint is not a completed image.
// The native endpoint receives an opaque white matte instead. For an all-white
// extension compare the entire frame so a real white background is still valid.
async function checkFill(rgba: Buffer, selection: Buffer, base: Buffer) {
  let selected = 0,
    visible = 0,
    white = true,
    mask = true
  for (let i = 0; i < selection.length; i++) {
    const p = i * 4
    const opaque = rgba[p + 3] === 255
    const match =
      opaque && rgba[p] === selection[i] && rgba[p + 1] === selection[i] && rgba[p + 2] === selection[i]
    if (!match) mask = false
    if (!selection[i]) continue
    selected++
    if (rgba[p + 3] >= 16) visible++
    if (!match) white = false
  }
  // A few non-transparent pixels along the seam are not a completed scene.
  if (mask || visible < selected * 0.98)
    throw new RenderError('模型没有填充扩图区域，请检查模型的选区编辑能力')
  if (white) {
    const flat = await sharp(base).flatten({ background: '#fff' }).ensureAlpha().raw().toBuffer()
    if (flat.equals(rgba)) throw new RenderError('模型原样返回了扩图底图，未生成新内容')
  }
}

async function guarded<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted()
  try {
    const result = await run()
    signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof RenderError) throw error
    throw new RenderError('扩图处理失败，请检查图片格式、尺寸和模型返回内容')
  }
}

export async function prepareOutpaint(
  source: Source,
  target: Size & { anchor: number },
  work: Size,
  signal: AbortSignal,
) {
  return guarded(signal, async () => {
    const { width, height, anchor } = target
    const src = source.meta
    checkSize(src, maxPixels)
    checkSize(target, maxPixels)
    checkSize(work, maxWork)
    if (!Number.isInteger(anchor) || anchor < 0 || anchor > 8)
      throw new RenderError('请选择九宫格中的原图位置')
    if (src.width > width || src.height > height || (src.width === width && src.height === height))
      throw new RenderError('扩图画布必须容纳原图，且至少增加一边的尺寸')
    const x = axis(src.width, width, work.width, anchor % 3)
    const y = axis(src.height, height, work.height, Math.floor(anchor / 3))
    const original = await bitmap(source.data, src, src.mime)
    signal.throwIfAborted()
    const data = await original
      .clone()
      .resize(x.stop - x.start, y.stop - y.start, { fit: 'fill' })
      .extend({
        left: x.start,
        right: work.width - x.stop,
        top: y.start,
        bottom: work.height - y.stop,
        background: '#00000000',
      })
      .png()
      .toBuffer()
    signal.throwIfAborted()
    const base: Source = { meta: { ...src, ...work, name: '扩图底图.png', mime: 'image/png' }, data }
    const selection = Buffer.alloc(work.width * work.height, 255)
    for (let row = y.start; row < y.stop; row++)
      selection.fill(0, row * work.width + x.start, row * work.width + x.stop)
    const mask: Source = {
      meta: { ...base.meta, id: 'outpaint-mask', name: '扩图选区.png' },
      data: await sharp(selection, { raw: { ...work, channels: 1 } })
        .png()
        .toBuffer(),
    }

    function finish(result: Buffer) {
      return guarded(signal, async () => {
        if (result.equals(source.data)) throw new RenderError('模型原样返回了原图，未生成扩图内容')
        const output = await bitmap(result, work)
        signal.throwIfAborted()
        const rgba = await output.raw().toBuffer()
        signal.throwIfAborted()
        await checkFill(rgba, selection, base.data)
        signal.throwIfAborted()
        const canvas =
          width === work.width && height === work.height
            ? rgba
            : await sharp(rgba, { raw: { ...work, channels: 4 } })
                .resize(width, height, { fit: 'fill' })
                .raw()
                .toBuffer()
        signal.throwIfAborted()
        // Never alpha-composite or resize the protected rectangle. Re-decode
        // only now to avoid retaining a large raw source during the network wait.
        const pixels = await original.clone().raw().toBuffer()
        signal.throwIfAborted()
        const stride = src.width * 4
        for (let row = 0; row < src.height; row++)
          pixels.copy(canvas, ((row + y.origin) * width + x.origin) * 4, row * stride, (row + 1) * stride)
        const png = await sharp(canvas, { raw: { width, height, channels: 4 } })
          .png()
          .toBuffer()
        if (png.length > MAX_IMAGE) throw new RenderError('扩图结果超过 32 MiB，请减小画布')
        return png
      })
    }
    return { base, mask, selection, finish }
  })
}
