import type { ImageMention, Item } from '../../shared/types.ts'

export type MentionText = { text: string; mentions: ImageMention[] }
const limit = 4000
export const mentionLimit = 128

export function mentionGroups(items: Item[], itemId: string) {
  const byId = new Map(items.map((i) => [i.id, i]))
  return items.flatMap((frame) => {
    if (!frame.draft || frame.hidden || !frame.inputs?.includes(itemId)) return []
    const images = frame.inputs.flatMap((id) => {
      const image = byId.get(id)
      return image?.media && !image.draft && !image.hidden && !image.clip ? [image] : []
    })
    return [{ frame, images }]
  })
}

// Text offsets are UTF-16 (like textarea selectionStart); only explicitly inserted
// ranges bind to images. Touching the characters of a binding never reassigns it.
function replace(state: MentionText, start: number, end: number, value: string): MentionText {
  const delta = value.length - (end - start)
  return {
    text: state.text.slice(0, start) + value + state.text.slice(end),
    mentions: state.mentions.flatMap((m) => {
      if (m.end <= start) return [m]
      if (m.start >= end) return [{ ...m, start: m.start + delta, end: m.end + delta }]
      return []
    }),
  }
}

export function editMentionText(
  state: MentionText,
  text: string,
  caret: number,
  previousSelection?: [number, number],
): MentionText {
  const delta = text.length - state.text.length
  // The native pre-input selection disambiguates edits near repeated identical labels.
  if (previousSelection) {
    const [from, to] = previousSelection
    const start = from === to ? Math.min(from, caret) : from
    const end = caret - delta
    if (
      start <= caret &&
      start <= end &&
      end <= state.text.length &&
      end >= to &&
      state.text.slice(0, start) === text.slice(0, start) &&
      state.text.slice(end) === text.slice(caret)
    )
      return replace(state, start, end, text.slice(start, caret))
  }
  if (text === state.text) return state
  let start = 0,
    suffix = 0
  // Prefer the unchanged suffix at the new caret, then handle bulk/browser text
  // changes (autocorrect, IME, native undo) without assuming where they happened.
  const oldCaret = caret - delta
  if (oldCaret >= 0 && state.text.slice(oldCaret) === text.slice(caret)) suffix = text.length - caret
  while (start < Math.min(text.length, state.text.length) - suffix && state.text[start] === text[start])
    start++
  while (
    suffix < Math.min(text.length, state.text.length) - start &&
    state.text.at(-1 - suffix) === text.at(-1 - suffix)
  )
    suffix++
  return replace(state, start, state.text.length - suffix, text.slice(start, text.length - suffix))
}

export function insertImageMention(
  state: MentionText,
  start: number,
  end: number,
  itemId: string,
  number: number,
) {
  // A selection that starts or ends inside an existing mention replaces it whole.
  for (const m of state.mentions) {
    if (m.start < start && start < m.end) start = m.start
    if (m.start < end && end < m.end) end = m.end
  }
  const label = `@图${number}`
  const value = label + (state.text[end] && /\s/.test(state.text[end]) ? '' : ' ')
  if (state.text.length + value.length - (end - start) > limit) return
  const updated = replace(state, start, end, value)
  if (updated.mentions.length >= mentionLimit) return
  updated.mentions.push({ start, end: start + label.length, itemId })
  updated.mentions.sort((a, b) => a.start - b.start)
  return { state: updated, caret: start + value.length }
}

export function removeImageMention(state: MentionText, mention: ImageMention) {
  return replace(state, mention.start, mention.end, '')
}

export function trimMentionText(state: MentionText): MentionText {
  const start = state.text.length - state.text.trimStart().length
  return {
    text: state.text.trim(),
    mentions: state.mentions.map((m) => ({ ...m, start: m.start - start, end: m.end - start })),
  }
}

export function compileGeneration(sources: Item[], prompt: string, imageLabel = '图') {
  const inputs = sources.filter((i) => !i.draft && !i.hidden)
  const images = inputs.filter((i) => i.media)
  const refs = images.map((i) => i.media!)
  const number = new Map(images.map((i, n) => [i.id, n + 1]))
  let error = inputs.some((i) => i.clip) ? '只能连接图片和文字，不能将成片用作图片参考' : ''
  for (const note of inputs) {
    let previous = 0
    if ((note.mentions?.length ?? 0) > mentionLimit)
      error ||= `「${note.name}」最多可保留 ${mentionLimit} 个图片引用`
    for (const m of note.mentions ?? []) {
      const label = note.text?.slice(m.start, m.end)
      if (
        !Number.isInteger(m.start) ||
        !Number.isInteger(m.end) ||
        m.start < previous ||
        m.end <= m.start ||
        m.end > (note.text?.length ?? 0) ||
        !/^@图[1-9]\d*$/.test(label ?? '')
      ) {
        error ||= `「${note.name}」的图片引用已损坏，请重新编辑文字并插入引用`
        break
      }
      previous = m.end
      if (!number.has(m.itemId))
        error ||= `「${note.name}」中的 ${label} 未接入本生成框或已隐藏；请恢复连线、显示图片或编辑文字移除引用`
    }
  }
  // Keep the input tray and existing manually numbered generator prompt
  // authoritative. Only bound note text is renumbered for the current input list.
  const words = inputs.flatMap((note) => {
    if (!note.text) return []
    if (error || !note.mentions?.length) return [note.text]
    let position = 0
    let text = ''
    for (const m of note.mentions) {
      text += note.text.slice(position, m.start) + `${imageLabel}${number.get(m.itemId)}`
      position = m.end
    }
    return [text + note.text.slice(position)]
  })
  return { prompt: [...words, prompt].filter(Boolean).join('\n').trim(), refs, images, error }
}
