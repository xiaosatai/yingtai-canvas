import { Check, CircleNotch, Clock, ImageSquare } from '@phosphor-icons/react'
import type { GenerationFrame } from './board.ts'
import './generation-placeholder.css'

const statuses = {
  submitting: { label: '正在提交', Icon: ImageSquare },
  pending: { label: '等待生成', Icon: Clock },
  running: { label: '正在生成', Icon: CircleNotch },
  ready: { label: '待放入画布', Icon: Check },
}

export function GenerationPlaceholder({ frame, scale }: { frame: GenerationFrame; scale: number }) {
  const { x, y, w, h, status, index, count } = frame
  const { label, Icon } = statuses[status]
  const state = frame.isVideo
    ? `视频${label}${frame.progress === undefined ? '' : ` · ${frame.progress}%`}`
    : status === 'running' && count > 1
      ? '任务生成中'
      : label
  const order = count > 1 ? `${index + 1}/${count}` : ''
  const detailed = w * scale >= (order ? 146 : 108) && h * scale >= 42
  const compact = !detailed && w * scale >= 26 && h * scale >= 24
  return (
    <div
      className="generation-placeholder"
      data-generation-state={status}
      style={{ width: w, height: h, transform: `translate(${x}px,${y}px)` }}
      role="img"
      aria-label={order ? `第 ${index + 1} 张，共 ${count} 张，${state}` : state}
    >
      {(detailed || compact) && (
        <div
          className={`generation-placeholder__state${compact ? ' generation-placeholder__state--compact' : ''}`}
          aria-hidden="true"
        >
          <Icon size={14} />
          {detailed && (
            <>
              <span>{state}</span>
              {order && <small>{order}</small>}
            </>
          )}
        </div>
      )}
    </div>
  )
}
