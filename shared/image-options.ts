import type { Channel, Recipe } from './types.ts'

export const builtinModels: { id: string; label: string; kind: 'openai' | 'gemini' }[] = [
  { id: 'gpt-image-2', label: 'GPT Image 2', kind: 'openai' },
  { id: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare', kind: 'openai' },
  { id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst', kind: 'openai' },
  { id: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1', kind: 'openai' },
  { id: 'gemini-nano-banana-3', label: 'Nano Banana 3', kind: 'gemini' },
]
export const nb3 = 'gemini-nano-banana-3',
  nb21 = 'gemini-nano-banana-2.1'
export const referenceLimit = (c: Pick<Channel, 'kind' | 'model'>) =>
  c.kind === 'preview' ? 8 : c.model === nb3 ? 14 : 16
export const fixedModel = (id: string) => /^gpt-image-1(?:$|[.-])/.test(id)
export const supportsFine = (id: string) => ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'].includes(id)
export function qualityChoices(model: string): NonNullable<Recipe['quality']>[] {
  const basic: NonNullable<Recipe['quality']>[] = ['auto', 'low', 'medium', 'high']
  if (model === nb3) return []
  if (model === nb21 || model === 'gpt-image-2' || fixedModel(model) || model === '试绘') return basic
  return [...basic, 'xhigh', 'max']
}
export const modelName = (c: Pick<Channel, 'model' | 'kind'>) =>
  c.kind === 'preview' ? '试绘 · 非 AI' : (builtinModels.find((m) => m.id === c.model)?.label ?? c.model)

type Pair = readonly [number, number]
// The long and short edge of each landscape preset. Rotate once for portrait.
const raster: Record<string, Pair[]> = {
  '1:1': [
    [1024, 1024],
    [2048, 2048],
    [2880, 2880],
  ],
  '3:2': [
    [1536, 1024],
    [2048, 1360],
    [3520, 2336],
  ],
  '4:3': [
    [1024, 768],
    [2048, 1536],
    [3312, 2480],
  ],
  '16:9': [
    [1536, 864],
    [2048, 1152],
    [3840, 2160],
  ],
  '21:9': [
    [2016, 864],
    [2688, 1152],
    [3840, 1648],
  ],
  '5:4': [
    [1152, 928],
    [2048, 1632],
    [3200, 2560],
  ],
}
const native: Record<string, Pair[]> = {
  '1:1': [
    [1024, 1024],
    [2048, 2048],
  ],
  '3:2': [
    [1248, 832],
    [2496, 1664],
  ],
  '4:3': [
    [1152, 864],
    [2336, 1752],
  ],
  '5:4': [
    [1120, 895],
    [2272, 1817],
  ],
  '16:9': [
    [1344, 756],
    [2720, 1530],
  ],
  '21:9': [
    [1493, 640],
    [3061, 1312],
  ],
  '4:1': [
    [2048, 512],
    [4096, 1024],
  ],
  '8:1': [
    [2816, 352],
    [5632, 704],
  ],
}
export function preset(nativeMode: boolean, ratio: string, tier: Recipe['tier']): Pair | undefined {
  if (ratio === 'auto' || (nativeMode && ratio === '9:21')) return
  const [x, y] = ratio.split(':').map(Number)
  const values = (nativeMode ? native : raster)[x < y ? `${y}:${x}` : ratio]
  const index = ['1K', '2K', '4K', '8K'].indexOf(tier)
  const dims = values?.[nativeMode ? Math.min(index, 1) : index]
  if (!dims) return
  const f = nativeMode && index > 1 ? 2 ** (index - 1) : 1
  return x < y ? [dims[1] * f, dims[0] * f] : [dims[0] * f, dims[1] * f]
}
export function customError(model: string, pixels: string) {
  if (!/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(pixels)) return '请填写有效的像素宽度和高度'
  const [w, h] = pixels.split('x').map(Number),
    area = w * h,
    edge = Math.max(w, h),
    short = Math.min(w, h)
  if (model === nb3) {
    if (edge > short * 8) return '自定义宽高比需在 1:8 到 8:1 之间'
    if (area < 512 ** 2 || area > 2048 ** 2) return '自定义总像素需在 262,144 到 4,194,304 之间'
    return ''
  }
  if (fixedModel(model) && !['1024x1024', '1536x1024', '1024x1536'].includes(pixels))
    return 'GPT Image 1 系列仅支持标准尺寸'
  if (w % 16 || h % 16) return '宽高都必须是 16 的倍数'
  if (edge > 3840) return '最长边不能超过 3840 px'
  if (edge > short * 3) return '宽高比需在 1:3 到 3:1 之间'
  if (area < 655360 || area > 8294400) return '总像素需在 655,360 到 8,294,400 之间'
  return ''
}
export function openSize(model: string, { pixels, ratio, tier }: Pick<Recipe, 'pixels' | 'ratio' | 'tier'>) {
  if (!pixels && fixedModel(model) && tier !== '1K') throw Error('GPT Image 1 系列仅支持 1K')
  if (!pixels && ratio === 'auto' && tier !== '1K') throw Error('请选择具体比例或自定义像素')
  const size = pixels || (ratio === 'auto' ? 'auto' : preset(false, ratio, tier)?.join('x'))
  if (!size) throw Error('所选模型不支持此比例或分辨率')
  if (size !== 'auto') {
    const reason = customError(model, size)
    if (reason) throw Error(reason)
  }
  return size
}

export function batchLimit(r: Pick<Recipe, 'tier' | 'pixels'>, guest: boolean) {
  if (r.tier === '8K') return 1
  if (r.tier === '4K' || r.pixels?.split('x').some((s) => Number(s) > 2048)) return 2
  return guest ? 8 : 15
}
