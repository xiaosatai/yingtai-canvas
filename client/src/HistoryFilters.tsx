import type { MediaFilter } from './drawing.ts'
import './history-filters.css'

export const filterLabels = { all: '全部', image: '图片', video: '视频' } as const

export function HistoryFilters({
  label,
  value,
  onChange,
}: {
  label: string
  value: MediaFilter
  onChange: (value: MediaFilter) => void
}) {
  return (
    <div className="history-filters" role="group" aria-label={label}>
      {(['all', 'image', 'video'] as const).map((key) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {filterLabels[key]}
        </button>
      ))}
    </div>
  )
}
