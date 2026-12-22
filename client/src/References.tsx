import { useState, type DragEvent } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CursorClick,
  ImagesSquare,
  Plus,
  Sparkle,
  Scissors,
  VideoCamera,
  TextT,
  X,
} from '@phosphor-icons/react'
import type { Drawing, Item } from '../../shared/types.ts'
import { drawingCaption } from './drawing.ts'
import { videoTitle } from '../../shared/video.ts'
import { halves, pathOf, type Edge, type Route } from './wire-geometry.ts'
import { asset } from './api.ts'
import { Board, inputError, references, resolveIds, toggleId, type Point } from './board.ts'
import { Tool } from './ui.tsx'
import './references.css'

export function sequence(items: Item[]) {
  let image = 0,
    text = 0
  return new Map(items.map((i) => [i.id, i.media ? `图${++image}` : `文${++text}`]))
}

type Selection = { target?: string; ids: string[] }
export type RefControl = ReturnType<typeof useReferences>
export function useReferences(
  board: Board,
  notify: (text: string) => void,
  frame: (items: Item[]) => void,
  reset: () => void,
  prompt: string,
  drawing: Drawing,
) {
  const [picking, setPicking] = useState<Selection>()
  const [traced, trace] = useState<string>()
  const picked = board.selected,
    items = board.items
  const target = picking
    ? items.find((i) => i.id === picking.target)
    : picked.length === 1
      ? picked[0]
      : undefined
  const sources = references(items, picking ? (target ? [target] : []) : picked, picking?.ids)
  const labels = sequence(sources)
  const pinned = target && !target.draft && (picking || target.inputs?.length) ? target : undefined
  const ids =
    picking?.ids ?? (target ? (target.inputs ?? []) : picked.filter((i) => !i.draft).map((i) => i.id))
  function begin() {
    const group = board.selected
    const dest = group.length === 1 ? group[0] : undefined
    const start = dest ? (dest.inputs ?? []) : group.filter((i) => !i.draft).map((i) => i.id)
    const issue = inputError(items, dest, start)
    if (issue) return notify(issue)
    if (!items.some((i) => !i.draft && !i.clip && !i.hidden && i.id !== dest?.id))
      return notify('请先在画布上放入其他图片或文字')
    reset()
    setPicking({ target: dest?.id, ids: start })
  }
  function create(input: string[] = sources.map((i) => i.id), at?: Point, content = prompt) {
    try {
      const node = board.draft(input, content, at, drawing)
      setPicking(undefined)
      reset()
      frame([...resolveIds(items, input), node])
      return node
    } catch (e) {
      notify((e as Error).message)
    }
  }
  function commit(next: string[]) {
    trace(undefined)
    const issue = inputError(items, target, next)
    if (issue) {
      notify(issue)
      return false
    }
    if (target) board.inputs(target, next)
    else board.select(next)
    return true
  }
  function finish() {
    if (!picking) return
    if (!target && ids.length > 1) {
      create(ids)
      return
    }
    if (commit(ids)) {
      setPicking(undefined)
      reset()
    }
  }
  function change(next: string[]) {
    if (!picking) return commit(next)
    const issue = inputError(items, target, next)
    if (issue) return notify(issue)
    setPicking({ ...picking, ids: next })
  }
  function toggle(id: string) {
    if (id === target?.id) {
      if (picking || pinned) return notify('这是当前目标，不能作为额外的参考')
      board.select([])
      return
    }
    change(toggleId(ids, id))
  }
  function move(id: string, destination: string) {
    const from = ids.indexOf(id),
      to = ids.indexOf(destination)
    if (from < 0 || to < 0 || from === to) return
    const next = ids.slice()
    next.splice(from, 1)
    next.splice(to, 0, id)
    change(next)
  }
  function link(source: string, destination: string, group: string[] = [source]) {
    const t = items.find((i) => i.id === destination)
    if (!t) return
    const multiple = group.length > 1
    const next = multiple
        ? [...new Set([...(t.inputs ?? []), ...group.filter((id) => id !== destination)])]
        : toggleId(t.inputs ?? [], source),
      issue = inputError(items, t, next)
    if (issue) return notify(issue)
    if (multiple && next.length === (t.inputs?.length ?? 0)) return notify('这些参考已全部连接')
    board.inputs(t, next)
    reset()
    notify(
      multiple
        ? `已为「${t.name}」新增 ${next.length - (t.inputs?.length ?? 0)} 项参考`
        : next.includes(source)
          ? `已加入「${t.name}」 · 下方可调整参考顺序`
          : `已从「${t.name}」移除参考`,
    )
  }
  return {
    traced: traced && labels.has(traced) ? traced : undefined,
    trace,
    picking,
    begin,
    finish,
    cancel: () => setPicking(undefined),
    target,
    pinned,
    sources,
    labels,
    ids,
    toggle,
    create,
    move,
    link,
    clear: () => {
      if (!target?.inputs?.length && !picking) board.select([])
      else change([])
    },
  }
}

export function PickBar({ refs }: { refs: RefControl }) {
  return (
    <div className="pick-bar float row" role="region" aria-label="选择参考">
      <CursorClick />
      <span>
        {refs.target ? `为「${refs.target.name}」选参考` : '点击图片或文字，按顺序加入'}
        <small>再点移除 · 已选 {refs.ids.length} 项</small>
      </span>
      <button className="soft" onClick={refs.cancel}>
        取消
      </button>
      <button className="btn solid" onClick={refs.finish}>
        <Check />
        完成
      </button>
    </div>
  )
}

export function ReferenceTray({ refs, mention }: { refs: RefControl; mention: (s: string) => void }) {
  const [over, setOver] = useState('')
  const { sources, ids, pinned, target, picking } = refs
  const hidden = ids.length - sources.filter((i) => i.id !== pinned?.id).length
  const drop = (e: DragEvent, id: string) => {
    e.preventDefault()
    setOver('')
    refs.move(e.dataTransfer.getData('application/x-studio-item'), id)
  }
  if (!sources.length && !picking && !target?.draft && !target?.inputs?.length) return null
  return (
    <div className="ref-tray row" aria-label="本次输入">
      <span className="ref-caption">
        {target?.video ? '视频参考' : target?.draft ? '生成框' : pinned?.media ? '底图与参考' : '本次输入'}
      </span>
      <div className="ref-sequence row">
        {sources.map((item) => {
          const label = refs.labels.get(item.id)!,
            index = ids.indexOf(item.id),
            fixed = pinned === item || !!target?.locked
          const frame = target?.video?.mode === 'frames' && item.media
          const heading =
            target?.video?.mode === 'last' && label === '图1'
              ? '尾帧'
              : frame && label === '图1'
                ? '首帧'
                : frame && label === '图2'
                  ? '尾帧'
                  : (pinned === item && item.media ? '底图 · ' : '') + label
          return (
            <div
              key={item.id}
              data-ref={item.id}
              className={'ref-chip row ' + (over === item.id || refs.traced === item.id ? 'ref-over' : '')}
              onPointerEnter={() => refs.trace(item.id)}
              onPointerLeave={() => refs.trace(undefined)}
              onFocus={() => refs.trace(item.id)}
              onBlur={() => refs.trace(undefined)}
              draggable={!fixed && index >= 0}
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-studio-item', item.id)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragOver={(e) => {
                if (index >= 0 && e.dataTransfer.types.includes('application/x-studio-item')) {
                  e.preventDefault()
                  setOver(item.id)
                }
              }}
              onDragEnd={() => setOver('')}
              onDrop={(e) => drop(e, item.id)}
            >
              <button
                className="ref-mention row"
                aria-label={`引用${label}：${item.name}`}
                title={`${item.name} · 点击插入 @${label}`}
                onClick={() => mention(`@${label} `)}
              >
                {item.media ? (
                  <img src={asset(item.media, 'thumb')} alt={item.name} draggable={false} />
                ) : (
                  <TextT />
                )}
                {heading}
              </button>
              {index > 0 && !fixed && (
                <Tool label={`前移${label}`} onClick={() => refs.move(item.id, ids[index - 1])}>
                  <ArrowLeft />
                </Tool>
              )}
              {index >= 0 && index < ids.length - 1 && !fixed && (
                <Tool label={`后移${label}`} onClick={() => refs.move(item.id, ids[index + 1])}>
                  <ArrowRight />
                </Tool>
              )}
              {!fixed && (
                <Tool label={`移除参考：${item.name}`} onClick={() => refs.toggle(item.id)}>
                  <X />
                </Tool>
              )}
            </div>
          )
        })}
        {hidden > 0 && (
          <small>
            另有 {hidden} 项已隐藏，{target?.video ? '请先恢复或移除' : '不提交'}
          </small>
        )}
        {!sources.length && !hidden && <small>从画布上点选参考，或直接输入描述</small>}
      </div>
      {!picking && (
        <button
          className="ref-add row"
          onClick={refs.begin}
          disabled={target?.locked}
          title="点选画布上的图片或文字"
        >
          <Plus />
          加参考
        </button>
      )}
      {(ids.length > 1 || hidden > 0) && !target?.locked && (
        <Tool label="清空参考" onClick={refs.clear}>
          <X />
        </Tool>
      )}
    </div>
  )
}

export function DraftCard({
  node,
  options,
  inputs,
  begin,
  scale,
}: {
  node: Item
  options: () => void
  inputs: Item[]
  begin: () => void
  scale: number
}) {
  if (node.video) {
    const spec = node.video
    const note = inputs.find((i) => i.text)?.text
    const photos = inputs.filter((i) => i.media)
    const compact = node.w * scale < 205
    if (compact)
      return (
        <div
          className="draft-card video-card"
          style={{ fontSize: Math.min(12 / scale, node.w / 10, node.h / 5), padding: '.4em' }}
        >
          <VideoCamera weight="duotone" size="1.35em" />
          <strong>{videoTitle(spec.model)}</strong>
          <span>
            {spec.resolution} · {spec.seconds} 秒
          </span>
        </div>
      )
    return (
      <div className="draft-card video-card" style={{ fontSize: node.w / 20 }}>
        <div className="row">
          <VideoCamera weight="duotone" size="1.35em" />
          {videoTitle(spec.model)}
        </div>
        <strong>{node.prompt || note || '在下方描述镜头和动作'}</strong>
        <span>
          {spec.ratio === 'adaptive' ? '自适应' : spec.ratio} · {spec.resolution} · {spec.seconds} 秒
        </span>
        {node.w * scale > 132 && (
          <button data-ui className="row" onClick={begin} disabled={node.locked}>
            <ImagesSquare size="1.2em" />
            {inputs.length
              ? `管理参考 · ${photos.length} 图 ${inputs.length - photos.length} 文`
              : '连接图片和文字'}
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="draft-card" style={{ fontSize: node.w / 20 }}>
      <Sparkle size="1.5em" weight="duotone" />
      <strong>{node.prompt || '在下方描述想要的画面'}</strong>
      {node.drawing && (
        <button data-ui className="draft-params" title="设置此生成框的模型与参数" onClick={options}>
          {drawingCaption(node.drawing)}
        </button>
      )}
      <span>
        {inputs.length
          ? `${inputs.filter((i) => i.media).length} 张图片 · ${inputs.filter((i) => i.text).length} 段文字`
          : '可连接多张图片和文字'}
      </span>
      {node.w * scale > 132 && (
        <button data-ui className="row" onClick={begin} disabled={node.locked}>
          <ImagesSquare size="1.2em" />
          {inputs.length ? '管理参考' : '选择参考'}
        </button>
      )}
    </div>
  )
}

export function Wires({
  routes,
  selection,
  cut,
  interactive,
  refs,
  scale,
  preview,
}: {
  routes: Route[]
  selection: Set<string>
  cut: (edges: Edge[]) => void
  interactive: boolean
  refs: RefControl
  scale: number
  preview?: string[]
}) {
  return (
    <svg className={'wires ' + (interactive ? 'wire-edit' : '')} width="1" height="1" aria-label="画布连线">
      <defs>
        {['ref', 'history'].map((id) => (
          <marker
            key={id}
            id={'tip-' + id}
            viewBox="0 0 10 10"
            markerWidth="5.6"
            markerHeight="5.6"
            orient="auto"
            refX="9"
            refY="5"
          >
            <path
              d="M0 0L10 5L0 10L2.5 5Z"
              stroke="none"
              fill={id === 'ref' ? 'var(--ring)' : 'var(--muted)'}
            />
          </marker>
        ))}
      </defs>
      {routes.map(({ key, edge, locked, curve, tag, room, title }) => {
        if (edge.kind === 'generation')
          return <path key={key} data-type="generation" d={pathOf(curve)} markerEnd="url(#tip-ref)" />
        const active = refs.target?.id === edge.to,
          id = edge.from
        const live = edge.kind === 'input'
        const selected = selection.has(key)
        const highlighted = selected || (active && refs.traced === id)
        const path = pathOf(curve),
          [left] = halves(curve),
          center = left[3]
        const angle = (Math.atan2(center.y - left[2].y, center.x - left[2].x) * 180) / Math.PI
        const tilt = angle > 90 ? angle - 180 : angle < -90 ? angle + 180 : angle
        const label = refs.labels.get(id)
        return (
          <g key={key} data-wire={key} className={'wire-route ' + (selected ? 'wire-selected' : '')}>
            <title>
              {title} ·{' '}
              {locked
                ? '请先解锁目标'
                : live
                  ? '点击或框选，按 Delete 断开'
                  : '历史来源 · 可隐藏虚线，不删除原图'}
            </title>
            <path d={path} className="wire-hit" />
            <path d={path} className="wire-halo" />
            <path
              data-type={live ? 'input' : 'history'}
              d={path}
              markerEnd={`url(#tip-${live ? 'ref' : 'history'})`}
              style={{
                opacity: highlighted ? 1 : refs.traced || selection.size ? 0.34 : active ? 1 : 0.65,
                strokeWidth: highlighted ? 3 / scale : undefined,
              }}
            />
            {interactive && !locked && (
              <g
                className="wire-cut"
                transform={`translate(${center.x},${center.y}) scale(${1 / scale}) rotate(${tilt})`}
              >
                <path d="M-12 -25h24v25h-24Z" fill="transparent" stroke="none" />
                <circle
                  data-ui
                  role="button"
                  aria-label={`${live ? '断开连线' : '隐藏来源线'}：${title}`}
                  cy="-24"
                  r="13"
                  onClick={(e) => {
                    e.stopPropagation()
                    cut([edge])
                  }}
                >
                  <title>{live ? '断开此连线，保留两端元素' : '隐藏此来源线，保留生成记录'}</title>
                </circle>
                <g transform={`rotate(${-tilt} 0 -24)`}>
                  <Scissors x={-8} y={-32} size={16} weight="bold" />
                </g>
              </g>
            )}
            {live && active && room && label && (
              <g
                className="ref-port-label"
                transform={`translate(${tag.x},${tag.y}) scale(${1 / scale})`}
                data-ui
                style={{ opacity: refs.traced && !highlighted ? 0.48 : 1 }}
                onPointerEnter={() => refs.trace(id)}
                onPointerLeave={() => refs.trace(undefined)}
                onClick={(e) => {
                  e.stopPropagation()
                  if (!locked) refs.toggle(id)
                }}
              >
                <title>{locked ? label : `点击断开 ${label} · ${title}`}</title>
                <rect x="-15" y="-10" width="30" height="20" rx="6" />
                <text x="0" y="4" textAnchor="middle" className="port-number">
                  {label}
                </text>
                {!locked && (
                  <text x="0" y="5" textAnchor="middle" className="port-remove">
                    ×
                  </text>
                )}
              </g>
            )}
          </g>
        )
      })}
      {preview?.map((d, i) => (
        <path key={i} className="drag-wire" d={d} markerEnd="url(#tip-ref)" />
      ))}
    </svg>
  )
}
