import { builtinModels, nb3 as banana3Id } from '../../shared/image-options.ts'
import type { ModelType } from '../../shared/types.ts'
import { isVideoModel, videoModels, videoTitle } from '../../shared/video.ts'
export { banana3Id }

export const videoPresets = videoModels.map((id) => ({
  id,
  label: videoTitle(id),
  kind: 'openai' as const,
}))
export const channelPresets = [...builtinModels, ...videoPresets]

export function validModelId(id: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) || isVideoModel(id)
}

export function incompatibleModel(id: string, kind: 'openai' | 'gemini', wukong: boolean) {
  if (wukong && (id === banana3Id || isVideoModel(id))) return false
  return channelPresets.some((preset) => preset.id === id && preset.kind !== kind)
}

export function matchesCatalogModel(id: string, label: string | undefined, term: string) {
  return (
    id.toLowerCase().includes(term) ||
    (label?.toLowerCase().includes(term) ?? false) ||
    (id === banana3Id && '香蕉3'.includes(term.replace(/\s+/g, '')))
  )
}

export const modelTypeLabels = { image: '图片模型', text: '文字模型', video: '视频模型' } as const

export type ModelFilter = ModelType | 'all'
export type ModelChoice = ModelType | { videoProfile: string }
export type ModelTypes = Partial<Record<string, ModelChoice>>
export function canMapVideo(id: string) {
  return !channelPresets.some((m) => m.id === id)
}

export function choiceFor(types: ModelTypes, id: string): ModelChoice {
  if (isVideoModel(id)) return 'video'
  const choice = Object.hasOwn(types, id) && types[id]
  if (typeof choice === 'object' && canMapVideo(id)) return choice
  return choice === 'text' ? 'text' : 'image'
}

export function modelTypeFor(types: ModelTypes, id: string): ModelType {
  const choice = choiceFor(types, id)
  return typeof choice === 'object' ? 'video' : choice
}

// An upstream directory only supplies IDs. Do not assign a protocol based on a substring.
export function matchesCategory(id: string, filter: ModelFilter, types: ModelTypes) {
  return (
    filter === 'all' || (canMapVideo(id) && !Object.hasOwn(types, id)) || modelTypeFor(types, id) === filter
  )
}

export function withCategory(types: ModelTypes, ids: string[], filter: ModelFilter) {
  const next = { ...types }
  for (const id of ids) {
    if (!canMapVideo(id) || Object.hasOwn(next, id)) continue
    next[id] = filter === 'video' ? { videoProfile: '' } : filter === 'text' ? 'text' : 'image'
  }
  return next
}

// A new directory may have hundreds of unknown IDs. Keep exact presets in view first.
export function catalogMatches(ids: string[], filter: ModelFilter, types: ModelTypes, term: string) {
  const result = ids.filter(
    (id) =>
      matchesCategory(id, filter, types) &&
      matchesCatalogModel(id, channelPresets.find((p) => p.id === id)?.label, term),
  )
  return filter === 'all' ? result : result.sort((a, b) => Number(canMapVideo(a)) - Number(canMapVideo(b)))
}

export function retainedChoices(types: ModelTypes, ids: string[]): ModelTypes {
  const active = new Set(ids)
  return Object.fromEntries(Object.entries(types).filter(([key]) => active.has(key)))
}

export function profileIssue(ids: string[], types: ModelTypes, compatible: boolean) {
  for (const id of ids) {
    const choice = choiceFor(types, id)
    if (typeof choice !== 'object') continue
    if (!compatible) return '视频模型需要 OpenAI 兼容接口。'
    if (!isVideoModel(choice.videoProfile)) return '请为自定义视频模型选择兼容规格。'
  }
  return ''
}

export function categoryPatch(choice: ModelChoice) {
  if (typeof choice === 'object') {
    if (!isVideoModel(choice.videoProfile)) throw new Error('请选择兼容规格。')
    return { modelType: 'video' as const, videoProfile: choice.videoProfile }
  }
  return { modelType: choice }
}

export function modelBindings(ids: string[], types: ModelTypes) {
  return ids.map((id) => ({ id, ...categoryPatch(choiceFor(types, id)) }))
}

export type ChannelModelDraft = { selected: string[]; custom: string; preferred: string; types?: ModelTypes }

/** Carry only the incompatible model explicitly chosen for the destination protocol. */
export function selectOnProtocolSwitch(draft: ChannelModelDraft, id: string): ChannelModelDraft {
  return { ...draft, selected: [...new Set([...draft.selected, id])], preferred: id }
}
