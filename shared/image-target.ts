import { customError, fixedModel, nb3, preset } from './image-options.ts'
import type { Channel, ImageTarget, Recipe } from './types.ts'
import { videoProfileOf } from './video.ts'

type Dimensions = Pick<ImageTarget, 'width' | 'height'>
type Plan = {
  mode: 'mask' | 'native' | 'reference'
  tier: Recipe['tier']
  work?: Dimensions
  ratio?: string
}
export type ModelEdit = 'upscale' | 'outpaint'
export const isImageModel = (c: Channel, action: ModelEdit) =>
  c.kind !== 'preview' &&
  (!c.modelType || c.modelType === 'image') &&
  !videoProfileOf(c) &&
  !c.id.startsWith('plan:') &&
  (action === 'upscale' || c.kind === 'openai' || c.model === nb3)

const tierOf = (w: number, h: number): Recipe['tier'] =>
  Math.max(w, h) <= 1024 ? '1K' : Math.max(w, h) <= 2048 ? '2K' : '4K'
const ratioError = (a: Dimensions, b: Dimensions) => Math.abs((a.width * b.height) / (a.height * b.width) - 1)

// Fit within the provider's legal grid. For enlargement always round up, never
// request a smaller image with the intention of interpolating the difference.
function compatible(model: string, t: Dimensions, extend: boolean): Plan | string {
  const mode = extend ? 'mask' : 'reference'
  if (fixedModel(model)) {
    const work = [
      { width: 1024, height: 1024 },
      { width: 1536, height: 1024 },
      { width: 1024, height: 1536 },
    ].find((d) => ratioError(d, t) < 0.02 && (extend || (d.width >= t.width && d.height >= t.height)))
    return work
      ? { mode, work, tier: '1K' }
      : '此型号仅支持 1024 × 1024、1536 × 1024 或 1024 × 1536，请调整目标或更换模型。'
  }
  const { width: w, height: h } = t
  const aspect = w / h
  if (aspect > 3 || aspect < 1 / 3) return '此模型要求画面比例在 1:3 至 3:1 之间。'
  const min = Math.sqrt(655360 / (w * h))
  const max = Math.min(3840 / Math.max(w, h), Math.sqrt(8294400 / (w * h)))
  if (!extend && max < 1) return '超出模型上限：最长边 3840 px，总像素最多 8,294,400。请调低倍率或更换模型。'
  const factor = Math.max(min, Math.min(1, max))
  const up = (n: number) => Math.ceil(n / 16) * 16
  let best: Dimensions | undefined,
    score = Infinity
  // Search the adjacent grid points at the minimum and maximum area bounds.
  for (let x = -2; x <= 2; x++)
    for (let y = -2; y <= 2; y++) {
      const width = up(w * factor) + 16 * x,
        height = up(h * factor) + 16 * y
      if (!extend && (width < w || height < h)) continue
      if (customError(model, `${width}x${height}`) || ratioError({ width, height }, t) > 0.025) continue
      const diff = Math.abs(width - w * factor) + Math.abs(height - h * factor)
      if (diff < score) {
        best = { width, height }
        score = diff
      }
    }
  return best
    ? { mode, work: best, tier: tierOf(best.width, best.height) }
    : '无法匹配模型尺寸，请略微调低目标分辨率。'
}

// Shared by the form, admission and worker. A plan describes exactly one billable call.
export function planImageTarget(
  c: Channel,
  action: ModelEdit,
  target: ImageTarget,
  source: Dimensions,
  allow8k: boolean,
): Plan | string {
  if (!isImageModel(c, action))
    return action === 'outpaint' ? '请选择支持蒙版的图像模型。' : '请选择已连接的图像模型。'
  const { width: w, height: h, anchor } = target
  const { width: sw, height: sh } = source
  const extend = action === 'outpaint'
  const area = w * h
  if (![w, h, sw, sh].every((v) => Number.isSafeInteger(v) && v > 0)) return '宽高必须为正整数。'
  if (Math.max(w, h) > 16383 || area > (extend ? 32 : 64) * 1024 * 1024) return '目标尺寸过大，请减小宽高。'
  if (extend) {
    if (anchor === undefined || !Number.isInteger(anchor) || anchor < 0 || anchor > 8)
      return '请选择原图位置。'
    if (w < sw || h < sh || (w === sw && h === sh)) return '请在不裁剪原图的情况下增大画布宽度或高度。'
  } else {
    if (anchor !== undefined || w <= sw || h <= sh) return '模型超分需要放大原图，请选择大于 1 的倍率。'
    if (Math.abs(w * sh - h * sw) > Math.max(sw, sh)) return '模型超分须保持原图比例，请按原图等比设置宽高。'
  }
  if (c.kind === 'openai') return compatible(c.model, target, extend)
  if (c.model !== nb3) {
    const ratios = ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '4:5', '5:4', '21:9']
    for (const tier of ['1K', '2K', '4K'] as const)
      for (const ratio of ratios) {
        const [width, height] = preset(true, ratio, tier)!
        if (ratioError({ width, height }, target) < 0.02 && width >= w && height >= h)
          return { mode: 'reference', tier, ratio }
      }
    return '此模型没有匹配的画幅或分辨率，请选择其他图像模型。'
  }
  const short = Math.min(w, h),
    long = Math.max(w, h)
  if (long > short * 8) return 'Nano Banana 3 要求画面比例在 1:8 至 8:1 之间。'
  if (extend) {
    const factor = Math.max(512 / short, Math.min(1, 2048 / Math.sqrt(area)))
    const work = {
      width: Math.max(512, Math.floor(w * factor)),
      height: Math.max(512, Math.floor(h * factor)),
    }
    if (work.width * work.height > 2048 ** 2) return '扩边画布超出模型的蒙版像素限制。'
    return { mode: 'mask', work, tier: '2K' }
  }
  if (Math.min(sw, sh) < 16 || Math.max(sw, sh) > 8 * Math.min(sw, sh))
    return '模型放大要求原图短边至少 16 px，长宽比不超过 8:1。'
  // Small sources can need the 4K task for 3–4× even when the requested
  // output fits within 2K. Never chain two charges to reach a larger target.
  const tier = area <= 2048 ** 2 && w <= 2 * sw && h <= 2 * sh ? '2K' : area <= 4096 ** 2 ? '4K' : '8K'
  if (tier === '8K' && !allow8k) return '当前站点未开启 8K，请调低倍率或分辨率。'
  if (tier === '8K' && Math.max(sw, sh) < 4096 && sw * sh <= 2100000)
    return '原图太小，不能直接请求 8K。请先单独生成较低档位。'
  return { mode: 'native', tier }
}
