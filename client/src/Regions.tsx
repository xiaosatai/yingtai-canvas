import { useEffect, useRef, useState } from 'react'
import { CaretDown, CaretUp, DotsThree, LockSimple, Selection, Sparkle } from '@phosphor-icons/react'
import { REGION_NAME_LIMIT, REGION_TONES, type RegionTone } from '../../shared/regions.ts'
import type { Item, View } from '../../shared/types.ts'
import type { Board } from './board.ts'
import {
  canChangeMembership,
  changeMembership,
  dissolveRegions,
  moveRegion,
  REGION_HEADER_H,
  REGION_HEADER_OUTSET,
  REGION_HEADER_W,
  updateRegion,
  type Region,
} from './regions.ts'
import { Tool } from './ui.tsx'
import './regions.css'

const toneNames: Record<RegionTone, string> = {
  slate: '雾灰',
  blue: '雾蓝',
  teal: '松绿',
  amber: '琥珀',
  rose: '玫瑰',
  violet: '藤紫',
}

export function RegionBounds({ region, active }: { region: Region; active: boolean }) {
  const { rect, meta } = region
  return (
    <div
      aria-hidden="true"
      className="region-bounds"
      data-tone={meta.tone}
      data-active={active || undefined}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
    />
  )
}

export function RegionToolbar({
  board,
  region,
  selected,
  active,
  view,
  size,
  interactive,
  runGroup,
}: {
  board: Board
  region: Region
  selected: string[]
  active: boolean
  view: View
  size: { w: number; h: number }
  interactive: boolean
  runGroup?: (members: Item[]) => void
}) {
  const { meta, rect, locked, members } = region
  const header = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const show = open && interactive
  const left = rect.x * view.k + view.x
  const top = rect.y * view.k + view.y - (meta.collapsed ? 0 : REGION_HEADER_OUTSET)

  useEffect(() => {
    if (!show) return
    const close = (e: PointerEvent) => {
      if (!header.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', close, true)
    return () => window.removeEventListener('pointerdown', close, true)
  }, [show])

  function apply(items: Item[], selectRegion = false) {
    if (items === board.items) return
    board.edit(items, selectRegion ? [] : undefined)
    if (selectRegion) board.selectRegion(meta.id)
  }

  if (left + REGION_HEADER_W < 0 || left > size.w || top + REGION_HEADER_H < 0 || top > size.h) return null

  const canRun = members.some((item) => item.draft && !item.video && !item.hidden && !item.locked)
  const canAdd = show && canChangeMembership(board.items, meta.id, selected)
  const canRemove = show && !meta.collapsed && canChangeMembership(board.items, meta.id, selected, true)
  const shelfOffset = Math.max(6 - left, Math.min(0, size.w - left - REGION_HEADER_W - 6))
  const below = size.h - top - REGION_HEADER_H
  const above = below < 240 && top > below

  return (
    <div
      ref={header}
      className="region-toolbar"
      role="group"
      aria-label={`区域：${meta.name}`}
      aria-hidden={!interactive || undefined}
      data-region={meta.id}
      data-tone={meta.tone}
      data-active={active || undefined}
      data-folded={meta.collapsed || undefined}
      data-locked={locked || undefined}
      data-open={show || undefined}
      style={{ left, top, width: REGION_HEADER_W, height: REGION_HEADER_H }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !show) return
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }}
    >
      <button
        type="button"
        className="region-name"
        data-region-handle={meta.id}
        disabled={!interactive}
        aria-label={`选中区域：${meta.name}`}
        aria-pressed={active}
        aria-keyshortcuts={locked ? undefined : 'ArrowUp ArrowDown ArrowLeft ArrowRight'}
        title={locked ? `${meta.name} · 含锁定成员` : `${meta.name} · 拖动移动区域，方向键微调`}
        onClick={() => board.selectRegion(meta.id)}
        onKeyDown={(e) => {
          if (e.ctrlKey || e.metaKey || e.altKey || !e.key.startsWith('Arrow')) return
          e.preventDefault()
          e.stopPropagation()
          const step = e.shiftKey ? 10 : 1
          apply(
            moveRegion(board.items, meta.id, {
              x: e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0,
              y: e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0,
            }),
            true,
          )
        }}
      >
        {locked ? <LockSimple size={16} /> : <Selection size={16} />}
        <span>{meta.name}</span>
        <small aria-label={`${members.length} 个成员`}>{members.length}</small>
      </button>
      <div className="region-controls" data-ui>
        {runGroup && canRun && (
          <Tool
            label="批量生成"
            disabled={!interactive}
            onClick={() => runGroup(board.items.filter((item) => item.region?.id === meta.id))}
          >
            <Sparkle size={16} />
          </Tool>
        )}
        <Tool
          label={meta.collapsed ? '展开区域' : '折叠区域'}
          aria-expanded={!meta.collapsed}
          disabled={!interactive}
          onClick={() => apply(updateRegion(board.items, meta.id, { collapsed: !meta.collapsed }), true)}
        >
          {meta.collapsed ? <CaretDown size={16} /> : <CaretUp size={16} />}
        </Tool>
        <button
          ref={trigger}
          type="button"
          className="tool"
          aria-expanded={show}
          aria-label="区域设置"
          title="区域设置"
          disabled={!interactive}
          onClick={() => setOpen(!show)}
        >
          <DotsThree size={19} weight="bold" />
        </button>
      </div>
      {show && (
        <div
          className="region-settings"
          data-ui
          data-up={above || undefined}
          style={{ left: shelfOffset, maxHeight: Math.max(48, (above ? top : below) - 12) }}
          aria-label={`区域设置：${meta.name}`}
        >
          <form
            key={meta.name}
            onSubmit={(e) => {
              e.preventDefault()
              const name = String(new FormData(e.currentTarget).get('name') ?? '')
              apply(updateRegion(board.items, meta.id, { name }))
              trigger.current?.focus()
            }}
          >
            <label>
              <span>区域标题</span>
              <input
                name="name"
                defaultValue={meta.name}
                maxLength={REGION_NAME_LIMIT}
                required
                disabled={locked}
              />
            </label>
            <button type="submit" className="btn" disabled={locked}>
              保存
            </button>
          </form>
          <label className="region-color">
            <span>颜色</span>
            <select
              value={meta.tone}
              disabled={locked}
              onChange={(e) =>
                apply(updateRegion(board.items, meta.id, { tone: e.target.value as RegionTone }))
              }
            >
              {REGION_TONES.map((tone) => (
                <option key={tone} value={tone}>
                  {toneNames[tone]}
                </option>
              ))}
            </select>
          </label>
          <div className="region-actions">
            <button
              type="button"
              disabled={!canAdd}
              onClick={() => apply(changeMembership(board.items, meta.id, board.get().selected))}
            >
              添加选中节点
            </button>
            <button
              type="button"
              disabled={!canRemove}
              onClick={() => apply(changeMembership(board.items, meta.id, board.get().selected, true))}
            >
              移出选中节点
            </button>
            <button
              type="button"
              disabled={locked}
              onClick={() => apply(dissolveRegions(board.items, [], meta.id))}
            >
              解散区域（保留节点）
            </button>
          </div>
          {locked && <small>先解锁成员，再修改或移动区域。</small>}
          {!locked && !selected.length && <small>先在画布多选或框选节点，再添加或移出。</small>}
        </div>
      )}
    </div>
  )
}
