import { useId, useMemo } from 'react'
import { Check } from '@phosphor-icons/react'
import type { Item } from '../../shared/types.ts'
import { noteLayout, wrapNote } from './note-layout.ts'
import './notes.css'

type Tone = NonNullable<Item['noteTone']>
const tones: [Tone, string][] = [
  ['auto', '自动'],
  ['yellow', '浅黄'],
  ['blue', '浅蓝'],
  ['rose', '浅粉'],
  ['green', '浅绿'],
]

export function Note({ item }: { item: Item }) {
  const lines = useMemo(() => wrapNote(item.text ?? ''), [item.text])
  const box = noteLayout(lines, item.w, item.h)
  const inset = box.stroke / 2
  return (
    <svg
      className="note-paper"
      data-tone={item.noteTone ?? 'auto'}
      role="img"
      aria-label={item.text}
      viewBox={`0 0 ${box.width} ${box.height}`}
      style={{ borderRadius: box.radius * box.scale }}
    >
      <rect
        x={inset}
        y={inset}
        width={box.width - box.stroke}
        height={box.height - box.stroke}
        rx={box.radius - inset}
        strokeWidth={box.stroke}
        stroke="var(--note-edge)"
        fill="none"
      />
      <text style={{ font: box.font }} fill="currentColor">
        {lines.map((line, index) => (
          <tspan key={index} x={box.x} y={box.baseline + index * box.lineHeight}>
            {line}
          </tspan>
        ))}
      </text>
    </svg>
  )
}

export function NoteColors({ item, onChange }: { item: Item; onChange: (tone: Tone) => void }) {
  const group = useId()
  return (
    <div className="note-colors" role="radiogroup" aria-label="文字底色">
      {tones.map(([tone, label]) => {
        const selected = (item.noteTone ?? 'auto') === tone
        const title = `文字底色：${label}`
        return (
          <label className="note-option" key={tone} title={title}>
            <input
              type="radio"
              name={group}
              value={tone}
              checked={selected}
              disabled={item.locked}
              aria-label={title}
              onChange={() => onChange(tone)}
            />
            <span className="note-swatch" data-tone={tone} aria-hidden="true">
              {tone === 'auto' ? '自动' : selected && <Check weight="bold" />}
            </span>
          </label>
        )
      })}
    </div>
  )
}
