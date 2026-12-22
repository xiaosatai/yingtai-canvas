import type { Channel, Item, Recipe, VideoDraft } from '../../shared/types.ts'
import { fullSeedance, videoIssue, videoProfileOf } from '../../shared/video.ts'
import type { RunInput } from './batch.ts'
import { compileGeneration } from './mentions.ts'

export const isVideoChannel = (c: Channel) =>
  c.kind === 'openai' && c.modelType === 'video' && !!c.url && !!videoProfileOf(c)

export function matchingVideoChannel(channels: readonly Channel[], spec: VideoDraft) {
  return channels.find(
    (c) =>
      isVideoChannel(c) &&
      c.id === spec.channel &&
      c.model === spec.model &&
      c.videoProfile === spec.videoProfile,
  )
}

export function newlyConnectedVideoChannel(
  previous: readonly Channel[],
  next: readonly Channel[],
  spec: VideoDraft,
  suggestedModel?: string,
) {
  if (spec.channel || suggestedModel !== spec.model) return
  const added = next.filter(
    (c) =>
      isVideoChannel(c) &&
      c.model === spec.model &&
      c.videoProfile === spec.videoProfile &&
      !previous.some((p) => p.id === c.id),
  )
  if (added.length === 1) return added[0]
}

// History uses the saved channel and profile, never the current defaults for the model.
export function historicVideoChannel(
  channels: readonly Channel[],
  recipe: Recipe,
  model?: string,
  edit = false,
): Channel {
  const channel = channels.find((c) => c.id === recipe.channel && isVideoChannel(c))
  if (!channel || (model !== undefined && model !== channel.model))
    throw Error('原视频模型已不可用，未替换或提交')
  if (edit && recipe.video && recipe.video.videoProfile === channel.videoProfile) return channel
  const issue = videoIssue(channel, recipe)
  if (issue) throw Error(issue)
  return channel
}

// The prompt and image order are snapshotted at confirmation. Sources stay as
// canvas IDs for provenance; only the corresponding media IDs reach the renderer.
export function videoInput(frame: Item, spec: VideoDraft, sources: Item[], channel: Channel): RunInput {
  if (!frame.draft || !frame.video || frame.hidden || frame.locked) throw Error('请先显示并解锁视频生成框')
  if (!isVideoChannel(channel) || spec.channel !== channel.id || spec.model !== channel.model)
    throw Error('原视频模型已变更或不可用，请重新选择')
  const ids = frame.inputs ?? []
  if (
    ids.length !== sources.length ||
    sources.some((s, i) => s.hidden || s.draft || s.clip || ids[i] !== s.id)
  )
    throw Error('参考已隐藏、丢失或顺序已变，请核对视频连线')
  const references = fullSeedance(videoProfileOf(channel)!) && spec.mode === 'reference'
  const compiled = compileGeneration(sources, frame.prompt ?? '', references ? '@image' : '图')
  if (compiled.error) throw Error(compiled.error)
  const { seconds, resolution, mode, ratio, videoProfile, linkCount } = spec
  if (linkCount && compiled.refs.length) throw Error('已连接画板图片，请重新选择参考模式并核对图片顺序')
  const prompt =
    references && (compiled.refs.length || linkCount)
      ? compiled.prompt.replace(/@图([1-9]\d*)/g, '@image$1')
      : compiled.prompt
  const input: RunInput = {
    action: 'video',
    video: {
      seconds,
      resolution,
      mode,
      ...(videoProfile && { videoProfile }),
      ...(linkCount && { linkCount }),
    },
    channel: spec.channel,
    prompt,
    ratio,
    refs: compiled.refs,
    sources: [frame.id, ...ids],
    count: 1,
    tier: '1K',
    format: 'png',
  }
  const issue = videoIssue(channel, input)
  if (issue) throw Error(issue)
  return input
}
