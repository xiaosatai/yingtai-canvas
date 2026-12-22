import type { Channel, Recipe, VideoDraft, VideoOptions } from './types.ts'
import { wukongStandardAddress } from './channel-routes.ts'

// These are exact API IDs, not fuzzy matches for image/text models from the same family.
export const videoModels: readonly string[] = [
  'seedance-2.0-mini',
  'happywan',
  'seedance-2.0-720p-满参',
  'seedance-2.5-720p-满参',
  'doubao-seedance-1-5-pro-251215',
  'minimax-h3-特惠',
  'veo3.1',
  'veo3.1-pro',
  'veo3.1-pro-4k',
  'veo3.1-components',
  'sora-2',
  'sora-2-pro',
  'grok-imagine-video',
  'grok-imagine-video-1.5',
]
export const isVideoModel = (id: string) => videoModels.includes(id)
export const videoModelsAdded = (model: string) =>
  isVideoModel(model) &&
  (model === 'minimax-h3-特惠' || videoForm(model) || model.startsWith('grok-imagine-video'))
export function videoProfileOf({ model, videoProfile }: Pick<Channel, 'model' | 'videoProfile'>) {
  // Previously custom IDs may have become presets. Do not silently switch a saved protocol.
  if (videoProfile !== undefined) return isVideoModel(videoProfile) ? videoProfile : undefined
  if (isVideoModel(model)) return model
}
export const videoResolutions = ['480p', '720p', '768p', '960p', '1024p', '1080p', '4k'] as const
export const videoRatios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'] as const
export const fullSeedance = (profile: string) =>
  profile === 'seedance-2.0-720p-满参' || profile === 'seedance-2.5-720p-满参'
export const videoForm = (profile: string) => profile.startsWith('veo3.1') || profile.startsWith('sora-2')
export const needsVideoLinks = (channel: Channel) => {
  const profile = videoProfileOf(channel)
  return (
    !!profile &&
    (profile === 'minimax-h3-特惠' ||
      profile.startsWith('grok-imagine-video') ||
      (!!wukongStandardAddress(channel.url) &&
        (profile === 'happywan' || profile === 'seedance-2.0-mini' || fullSeedance(profile))))
  )
}
export function videoBindingIssue(channel: Channel) {
  if (channel.model === 'Seedance2.0' && wukongStandardAddress(channel.url))
    return 'Seedance2.0 不是悟空目录中的实际 ID，请绑定并选择 Seedance 2.0 Mini 或 2.0 720p 满参。'
  if (channel.videoProfile && isVideoModel(channel.model))
    return '此型号已有独立规格，请先在模型渠道确认使用内置规格。'
  return ''
}
export function videoTitle(model: string) {
  if (model === 'happywan') return 'HappyWan'
  if (model === 'doubao-seedance-1-5-pro-251215') return 'Seedance 1.5 Pro'
  if (model === 'seedance-2.0-mini') return 'Seedance 2.0 Mini'
  if (model === 'minimax-h3-特惠') return 'MiniMax H3 特惠'
  if (model.startsWith('veo3.1') && isVideoModel(model))
    return model
      .replace('veo3.1', 'Veo 3.1')
      .replace('-pro', ' Pro')
      .replace('-4k', ' 4K')
      .replace('-components', ' 多图参考')
  if (model === 'sora-2' || model === 'sora-2-pro') return model === 'sora-2' ? 'Sora 2' : 'Sora 2 Pro'
  if (model === 'grok-imagine-video' || model === 'grok-imagine-video-1.5')
    return model.endsWith('1.5') ? 'Grok Imagine Video 1.5' : 'Grok Imagine Video'
  return isVideoModel(model)
    ? model.replace('seedance-', 'Seedance ').replace('-720p-满参', ' 720p 满参')
    : model
}

type Resolution = VideoOptions['resolution']
// Wukong Model Square limits, not the different first-party model APIs. A single
// canvas frame supports at most 16 incoming nodes, including connected notes.
export function videoSpec(model: string, selected?: Partial<VideoDraft>, count = 0) {
  let resolutions: Resolution[] = ['720p'],
    ratios: readonly string[] = videoRatios.slice(0, 5),
    min = 4,
    max = 15,
    frames = 2,
    references = 9,
    required = 0,
    initial = 5,
    allowed: number[] | undefined
  const wide = videoRatios.slice(0, 6),
    landscape = videoRatios.slice(0, 2)
  if (model === 'seedance-2.0-mini') {
    min = 5
    frames = 0
    resolutions = ['480p', '720p']
    ratios = videoRatios
  } else if (model === 'happywan') {
    max = 45
    references = 16
    resolutions = ['480p', '720p', '1080p']
    ratios = wide
  } else if (model === 'seedance-2.5-720p-满参') {
    max = 30
    references = 16
  } else if (model === 'doubao-seedance-1-5-pro-251215') {
    max = 12
    references = 0
    resolutions = ['720p', '1080p']
    ratios = videoRatios
  } else if (model === 'minimax-h3-特惠') {
    resolutions = ['480p', '720p', '768p', '960p', '1080p']
    initial = 6
    ratios = selected?.resolution === '720p' ? landscape : wide
    if (selected?.resolution === '1080p' && selected.ratio === '21:9') max = 10
  } else if (model.startsWith('veo3.1')) {
    min = max = initial = 8
    ratios = landscape
    references = 0
    if (model === 'veo3.1-pro-4k') {
      resolutions = ['4k']
    }
    if (model === 'veo3.1-components') {
      required = 1
      references = 3
      frames = 0
    }
  } else if (model === 'sora-2' || model === 'sora-2-pro') {
    ratios = landscape
    references = 0
    frames = 1
    initial = 8
    max = model === 'sora-2' ? 15 : 25
    allowed = model === 'sora-2' ? [4, 8, 10, 12, 15] : [4, 8, 12, 15, 25]
    if (model === 'sora-2-pro') resolutions.push('1024p')
  } else if (model.startsWith('grok-imagine-video')) {
    const newer = model.endsWith('1.5')
    min = 1
    initial = 8
    ratios = wide
    frames = newer ? 2 : 1
    references = newer ? 14 : 7
    if (selected?.mode === 'reference' && count) {
      if (!newer) max = 10
    } else resolutions = newer ? ['480p', '720p', '1080p'] : ['480p', '720p']
  }
  const seconds = allowed ?? Array.from({ length: max - min + 1 }, (_, i) => min + i)
  return { resolutions, ratios, min, max, frames, references, required, initial, seconds }
}

export function videoDefaults(c?: Channel, previous?: VideoDraft, count = 0): VideoDraft {
  const model = c?.model ?? previous?.model ?? videoModels[0]
  const videoProfile = c ? c.videoProfile : isVideoModel(model) ? undefined : previous?.videoProfile
  const profile = videoProfile ?? model
  const preset = videoSpec(profile)
  const mode = !preset.references
    ? 'frames'
    : !preset.frames || (previous?.mode === 'last' && profile !== 'minimax-h3-特惠')
      ? 'reference'
      : (previous?.mode ?? 'reference')
  const spec = videoSpec(profile, { ...previous, mode }, count)
  const resolution =
    previous && spec.resolutions.includes(previous.resolution)
      ? previous.resolution
      : profile === 'minimax-h3-特惠'
        ? '768p'
        : spec.resolutions.includes('720p')
          ? '720p'
          : spec.resolutions[0]
  const seconds = Math.min(spec.max, Math.max(spec.min, previous?.seconds ?? spec.initial))
  return {
    channel: c?.id ?? '',
    model,
    ...(videoProfile && { videoProfile }),
    seconds: spec.seconds.includes(seconds) ? seconds : spec.initial,
    resolution,
    ratio: previous && spec.ratios.includes(previous.ratio) ? previous.ratio : '16:9',
    mode,
  }
}

export function videoIssue(channel: Channel, input: Recipe): string {
  const profile = videoProfileOf(channel)
  if (channel.kind !== 'openai' || channel.modelType !== 'video' || !profile || channel.id !== input.channel)
    return '请选择已连接的视频模型'
  const bindingError = videoBindingIssue(channel)
  if (bindingError) return bindingError
  const v = input.video
  if (
    input.action !== 'video' ||
    !v ||
    input.count !== 1 ||
    input.tier !== '1K' ||
    input.format !== 'png' ||
    [
      input.target,
      input.transparent,
      input.layers,
      input.mask,
      input.quality,
      input.autoScale,
      input.pixels,
      input.thinking,
      input.search,
      input.previous,
    ].some((x) => x !== undefined)
  )
    return '请单独提交视频，不要附带图片生成参数'
  if (v.videoProfile !== channel.videoProfile) return '视频兼容规格已变更，请重新选择模型并核对参数'
  const count = v.linkCount ?? input.refs.length
  if (
    v.linkCount !== undefined &&
    (!needsVideoLinks(channel) ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 16 ||
      (input.refs.length && count !== input.refs.length))
  )
    return '请核对参考图直链数量和模型'
  const spec = videoSpec(profile, { ...v, ratio: input.ratio }, count)
  if (!spec.seconds.includes(v.seconds))
    return `视频时长须为 ${spec.seconds.length <= 5 ? spec.seconds.join('、') : `${spec.min}–${spec.max}`} 秒，请调整后确认`
  if (!spec.resolutions.includes(v.resolution)) return '当前模型不支持所选视频分辨率'
  if (
    !spec.ratios.includes(input.ratio) &&
    !(fullSeedance(profile) && v.mode === 'frames' && count && videoRatios.some((r) => r === input.ratio))
  )
    return `当前规格支持画幅：${spec.ratios.join('、')}`
  if (v.mode !== 'frames' && v.mode !== 'reference' && v.mode !== 'last') return '请选择图片的用途'
  if (v.mode === 'last' && (profile !== 'minimax-h3-特惠' || count !== 1))
    return '仅 MiniMax H3 特惠可以指定单独一张尾帧'
  if (v.mode === 'reference' && !spec.references) return '该模型仅支持首帧或首尾帧'
  if (v.mode === 'frames' && !spec.frames) return '此型号只支持普通图片参考，不能指定首尾帧'
  if (count < spec.required) return '该型号至少需要一张参考图'
  if (v.mode === 'frames' && spec.frames === 1 && count > 1) return '此型号仅支持一张首帧图'
  if (v.mode === 'frames' && count > 2) return '首尾帧最多使用两张图片，请移除多余的图片或改用多图参考'
  if (v.mode === 'reference' && count > spec.references) return `此模型最多支持 ${spec.references} 张参考图`
  if (!input.prompt.trim()) return '请连接文字或填写视频描述'
  if (input.prompt.length > 8000) return '文字参考和视频描述合计最多 8000 字'
  return ''
}
