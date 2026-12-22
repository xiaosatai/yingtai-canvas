import type { Channel, Drawing, Item, JobInput, Job } from '../../shared/types.ts'
import { referenceLimit } from '../../shared/image-options.ts'
import { issue, restore, selectedChannel, settingsFor, waiting, type Limits } from './drawing.ts'
import { compileGeneration } from './mentions.ts'

export type RunInput = Omit<JobInput, 'project' | 'key'>
export type BatchRow = {
  frame: Item
  input: RunInput
  channel: Channel
  sources: Item[]
  images: Item[]
  error: string
}

// Explicit frames take precedence. Selecting an upstream node discovers its immediate
// consumers, never recursively runs unrelated frames or regenerates previous results.
export function relatedFrames(items: Item[], selection: Item[], inside = false) {
  const frames = selection.filter((i) => i.draft && !i.video && !i.hidden)
  if (frames.length || inside) return frames
  const selected = new Set(selection.filter((i) => !i.hidden).map((i) => i.id))
  return items.filter((i) => i.draft && !i.video && !i.hidden && i.inputs?.some((id) => selected.has(id)))
}

export function prepareBatch(
  items: Item[],
  frames: Item[],
  channels: Channel[],
  limits: Limits,
  defaults: Drawing | undefined,
  jobs: Job[] = [],
): BatchRow[] {
  const map = new Map(items.map((i) => [i.id, i]))
  const active = new Set(
    jobs.filter((j) => j.status === 'pending' || j.status === 'running').map((j) => j.input.sources[0]),
  )
  return frames.map((frame) => {
    const saved = frame.drawing ?? defaults
    const channel = selectedChannel(channels, saved)
    const ids = frame.inputs ?? []
    const sources = ids.map((id) => map.get(id)).filter((i): i is Item => !!i && !i.hidden && !i.draft)
    const compiled = compileGeneration(sources, frame.prompt ?? '')
    const { images, refs } = compiled
    const montage = channel.kind === 'preview' && refs.length > 1
    const raw = restore(saved, compiled.prompt || (montage ? '按顺序拼版' : ''))
    const next = settingsFor(channel, raw, limits, refs.length)
    const input: RunInput = { ...next, refs, sources: [frame.id, ...ids], count: montage ? 1 : next.count }
    let error = ''
    if (!map.has(frame.id) || !frame.draft || frame.hidden) error = '生成框已不可用'
    else if (frame.video) error = '视频生成框需单独确认提交'
    else if (frame.locked) error = '请先解锁生成框'
    else if (active.has(frame.id)) error = '此生成框已有任务进行中'
    else if (waiting(channel)) error = '原模型未连接，请先配置渠道'
    else if (compiled.error) error = compiled.error
    else if (sources.length !== ids.length) error = '上游已隐藏或丢失，请核对连线'
    else if (refs.length > referenceLimit(channel)) error = '参考图片超过模型上限'
    else if (raw.tier !== next.tier || raw.count !== next.count) error = '原规格不可用，请先调整绘图参数'
    else if (!input.prompt) error = '缺少画面描述或文字参考'
    else if (input.prompt.length > 8000) error = '文字参考与描述合计超过 8000 字'
    else error = issue(channel, next)
    return { frame, input, channel, sources, images, error }
  })
}
