// Work in a fixed design space so dragging a corner never changes the line breaks.
const width = 300,
  padX = 18,
  padY = 14,
  leading = 37
const font = (size: number) =>
  `600 ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif`
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function approximate(line: string) {
  // Approximate advances in non-DOM environments; keep emoji clusters together.
  let n = 0
  for (const { segment } of graphemes.segment(line)) n += /^[\x20-\x7e]$/.test(segment) ? 14 : 25
  return n
}

const word = /^[\p{Script=Latin}\p{Number}_'’]/u
function canBreak(before: string, after: string) {
  return (
    !(word.test(before) && word.test(after)) &&
    !/[（【《「『“(]$/.test(before) &&
    !/^[，。！？；：、）】》」』”.,!?:;)]/.test(after)
  )
}

export function wrapNote(text: string, measure: (line: string) => number = approximate) {
  const lines: string[] = []
  for (const paragraph of text.replaceAll('\t', '    ').split(/\r\n?|\n/)) {
    const chars = Array.from(graphemes.segment(paragraph), (s) => s.segment)
    if (!chars.length) lines.push('')
    for (let start = 0; start < chars.length;) {
      let end = start,
        soft = start,
        line = ''
      while (end < chars.length) {
        const next = chars[end]
        if (line && canBreak(chars[end - 1], next)) soft = end
        if (line && measure(line + next) > width - 2 * padX) break
        line += next
        end++
      }
      // A single unbroken token may exceed the whole line. Split only at grapheme boundaries.
      if (end < chars.length && soft > start) end = soft
      // A word separator at the exact edge shouldn't indent the next line.
      while (chars[end] === ' ') end++
      lines.push(chars.slice(start, end).join(''))
      start = end
    }
  }
  return lines
}

export function noteHeight(text: string, w: number, measure?: (line: string) => number) {
  return (2 * padY + leading * wrapNote(text, measure).length) * (w / width)
}

export function noteLayout(lines: string[], w: number, h: number) {
  const scale = w / width,
    height = h / scale
  // Very old boxes omitted padding. Preserve the selection bounds without clipping their last line.
  const fit = Math.min(1, height / (lines.length * leading + 8))
  const lineHeight = leading * fit
  return {
    width,
    height,
    scale,
    font: font(25 * fit),
    x: padX,
    lineHeight,
    baseline: (height - lines.length * lineHeight) / 2 + 28 * fit,
    radius: Math.min(10, height / 4),
    stroke: Math.min(1.25, height / 8),
  }
}
