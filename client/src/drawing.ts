import type { Channel, Drawing, Media, Recipe } from '../../shared/types.ts'
import { videoTitle, videoProfileOf } from '../../shared/video.ts'
import {
  batchLimit,
  builtinModels,
  customError,
  fixedModel,
  modelName,
  nb21,
  nb3,
  openSize,
  preset,
  qualityChoices,
} from '../../shared/image-options.ts'

export const initial: Recipe = {
  channel: 'preview',
  prompt: '',
  count: 1,
  refs: [],
  ratio: '3:2',
  tier: '1K',
  format: 'png',
  action: 'create',
}
export const nano = (c: Channel) => c.kind === 'gemini' && c.model === nb3
export const qualityNames = { auto: '自动', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }
export const thinkingNames = { MINIMAL: '快速', MEDIUM: '标准', HIGH: '精细' }
export type Limits = { guest: boolean; allow8k: boolean }
export type Quality = NonNullable<Recipe['quality']>
export type Thinking = NonNullable<Recipe['thinking']>
type Tier = Recipe['tier']
export const waiting = (c: Channel) => c.kind !== 'preview' && !c.url
export type MediaFilter = 'all' | 'image' | 'video'
export const jobCategory = (input: Pick<Recipe, 'action'>) => (input.action === 'video' ? 'video' : 'image')
export const mediaCategory = (media: Pick<Media, 'mime'>) =>
  media.mime.startsWith('video/') ? 'video' : media.mime.startsWith('image/') ? 'image' : undefined
export const matchesMedia = (media: Media, category: MediaFilter, query: string) =>
  (category === 'all' || mediaCategory(media) === category) &&
  media.name.toLowerCase().includes(query.trim().toLowerCase())

export function available(channels: Channel[]): Channel[] {
  const live = channels.filter(
    (c) =>
      (!c.modelType || c.modelType === 'image') &&
      !videoProfileOf(c) &&
      !builtinModels.some((m) => m.id === c.model && m.kind !== c.kind),
  )
  return [
    ...live,
    ...builtinModels
      .filter((m) => !live.some((c) => c.model === m.id))
      .map((m) => ({
        id: `plan:${m.id}`,
        name: '未连接',
        kind: m.kind,
        model: m.id,
        shared: false,
        url: '',
      })),
  ]
}
export function selectedChannel(channels: Channel[], saved?: Drawing): Channel {
  const id = saved?.channel ?? 'preview'
  const match = channels.find(
    (c) => c.id === id && (!saved || (c.model === saved.model && c.kind === saved.kind)),
  )
  if (match) return match
  if (!saved || saved.kind === 'preview') return channels.find((c) => c.id === 'preview')!
  // Do not substitute another paid endpoint after a channel is removed, even with the same model.
  return { id, model: saved.model, kind: saved.kind, shared: false, name: '未连接', url: '' }
}
export function controls(c: Channel, limits: Limits, photos: number) {
  const preview = c.kind === 'preview',
    gpt = c.kind === 'openai',
    banana = nano(c),
    v21 = c.model === nb21,
    fixed = fixedModel(c.model),
    single = preview && photos === 1,
    montage = preview && photos > 1
  const qualities = preview ? qualityChoices('试绘') : gpt ? qualityChoices(c.model) : []
  const tiers: Tier[] = fixed
    ? ['1K']
    : preview
      ? ['1K', '2K']
      : banana && limits.allow8k
        ? ['1K', '2K', '4K', '8K']
        : ['1K', '2K', '4K']
  const ratios = fixed
    ? ['1:1', '3:2', '2:3', 'auto']
    : [
        '1:1',
        '2:3',
        '3:2',
        '4:3',
        '3:4',
        '16:9',
        '9:16',
        '21:9',
        ...(preview || gpt ? ['9:21'] : []),
        '4:5',
        '5:4',
        ...(banana ? ['1:4', '4:1', '1:8', '8:1'] : []),
        'auto',
      ]
  const formats: Recipe['format'][] = banana
    ? ['png', 'jpeg']
    : c.kind === 'gemini'
      ? ['png']
      : ['png', 'jpeg', 'webp']
  return {
    preview,
    gpt,
    banana,
    v21,
    fixed,
    single,
    montage,
    qualities,
    tiers,
    ratios,
    formats,
    custom: banana || (gpt && !fixed),
    autoScale: gpt && !fixed,
    transparent: !single && !v21 && (preview || banana || gpt),
  }
}

export function snapshot(c: Channel, r: Recipe): Drawing {
  const { tier, count, ratio, quality, pixels, format, thinking, search, transparent, autoScale } = r
  return {
    channel: c.id,
    model: c.model,
    kind: c.kind,
    tier,
    count,
    ratio,
    quality,
    pixels,
    format,
    thinking,
    search,
    transparent,
    autoScale,
  }
}
export function restore(d: Drawing | undefined, prompt: string): Recipe {
  if (!d) return { ...initial, prompt }
  const { model, kind, ...values } = d
  return { ...initial, ...values, prompt }
}
export function settingsFor(c: Channel, r: Recipe, limits: Limits, photos: number): Recipe {
  const a = controls(c, limits, photos)
  const pixels = a.custom && r.pixels && r.pixels !== 'auto' ? r.pixels : undefined
  const transparent = !!r.transparent && a.transparent
  const ratio = pixels || r.pixels === 'auto' ? 'auto' : a.ratios.includes(r.ratio) ? r.ratio : 'auto'
  const autoScale = a.autoScale && !pixels && (ratio === 'auto' || !!r.autoScale)
  const tier = pixels || autoScale ? '1K' : a.tiers.includes(r.tier) ? r.tier : a.tiers.at(-1)!
  const quality = a.qualities.length
    ? a.qualities.includes(r.quality ?? 'auto')
      ? (r.quality ?? 'auto')
      : 'high'
    : undefined
  const format = transparent || !a.formats.includes(r.format) ? 'png' : r.format
  const count = Math.min(Math.max(1, Math.floor(r.count) || 1), batchLimit({ pixels, tier }, limits.guest))
  return {
    ...initial,
    prompt: r.prompt,
    channel: c.id,
    ratio,
    tier,
    pixels,
    autoScale: autoScale || undefined,
    quality,
    count,
    format,
    transparent,
    thinking: c.kind === 'gemini' ? (r.thinking ?? 'MEDIUM') : undefined,
    search: c.kind === 'gemini' ? !!r.search : undefined,
  }
}

export function switchTo(c: Channel, from: Channel, current: Recipe, limits: Limits, photos: number) {
  let r = { ...current }
  if (from.kind !== c.kind) {
    const native = c.kind === 'gemini'
    r = {
      ...r,
      ratio: native ? 'auto' : c.kind === 'preview' ? '3:2' : '1:1',
      tier: '1K',
      pixels: undefined,
      autoScale: c.kind === 'openai',
      thinking: undefined,
      search: false,
    }
  }
  return settingsFor(c, r, limits, photos)
}
export function pixelLabel(c: Channel, r: Recipe) {
  if (r.pixels) return r.pixels.replace('x', ' × ')
  if (r.ratio === 'auto' && c.kind !== 'preview') return '自动比例'
  if (c.kind === 'openai') {
    try {
      return openSize(c.model, r).replace('x', ' × ')
    } catch {
      return '尺寸不可用'
    }
  }
  if (nano(c)) return preset(true, r.ratio, r.tier)?.join(' × ') ?? '自动比例'
  if (c.kind === 'preview') {
    const [x, y] = (r.ratio === 'auto' ? '3:2' : r.ratio).split(':').map(Number),
      k = (r.tier === '1K' ? 1024 : 2048) / Math.max(x, y)
    return `${Math.round(x * k)} × ${Math.round(y * k)}`
  }
  return `${r.tier} · ${r.ratio}`
}
export function issue(c: Channel, r: Recipe) {
  if (r.pixels) return customError(c.model, r.pixels)
  if (c.kind === 'openai')
    try {
      openSize(c.model, r)
    } catch (e) {
      return (e as Error).message
    }
  return ''
}
export function sizeText(r: Recipe) {
  if (r.target)
    return `${r.action === 'outpaint' ? 'AI 扩边' : '模型超分'} · ${r.target.width} × ${r.target.height}`
  if (r.pixels) return r.pixels.replace('x', '×')
  if (r.ratio === 'auto' && r.autoScale) return '自动尺寸'
  return `${r.ratio === 'auto' ? '自动' : r.ratio} · ${r.autoScale ? '自动' : r.tier}`
}
export function settingsSummary(r: Recipe, follows = false) {
  if (r.action === 'video' && r.video) {
    const count = r.video.linkCount ?? r.refs.length
    const role = !count
      ? '文生视频'
      : r.video.mode === 'last'
        ? '尾帧'
        : r.video.mode === 'frames'
          ? count === 2
            ? '首尾帧'
            : '首帧'
          : `${count} 图参考`
    return `${role}${r.video.linkCount ? '（直链）' : ''} · ${follows ? '跟随首帧' : r.ratio === 'adaptive' ? '自适应' : r.ratio} · ${r.video.resolution} · ${r.video.seconds} 秒${r.video.videoProfile ? ` · 兼容规格：${videoTitle(r.video.videoProfile)}` : ''}`
  }
  const strength = r.thinking
    ? `思考${thinkingNames[r.thinking]}`
    : r.quality
      ? `画质${qualityNames[r.quality]}`
      : ''
  return [
    strength,
    sizeText(r),
    r.transparent ? '透明 PNG' : r.format.toUpperCase(),
    r.search ? '联网' : '',
    `${r.count} 张`,
  ]
    .filter(Boolean)
    .join(' · ')
}
export function menuHint(c: Channel) {
  if (c.kind === 'preview') return '本地风景、调色与拼版，不调用 AI'
  if (!waiting(c)) return `${c.name} · ${c.shared ? '共享' : '个人'} · ${c.model}`
  if (c.model === nb21) return '4 档画质 · 不支持透明背景'
  if (nano(c)) return '14 种比例 · 思考强度 · 联网搜索'
  return `${qualityChoices(c.model).length} 档画质 · 自定义尺寸 · 透明背景`
}
export function defaultKey(uid: string) {
  return `yingtai.drawing.${uid}`
}
export function readDefault(uid: string, choices: Channel[], limits: Limits) {
  try {
    const value = JSON.parse(localStorage.getItem(defaultKey(uid)) ?? 'null') as Drawing | null
    if (!value) return
    const c = choices.find((c) => c.id === value.channel && c.model === value.model && c.kind === value.kind)
    if (
      !c ||
      !Number.isSafeInteger(value.count) ||
      typeof value.ratio !== 'string' ||
      (value.pixels && typeof value.pixels !== 'string')
    )
      return
    const safe = settingsFor(c, restore(value, ''), limits, 0)
    if (!issue(c, safe)) return snapshot(c, safe)
  } catch {
    /* Private browsing and malformed preferences must not prevent opening a board. */
  }
}
export function drawingCaption(d: Drawing) {
  return `${modelName(d)} · ${sizeText(restore(d, ''))}`
}
