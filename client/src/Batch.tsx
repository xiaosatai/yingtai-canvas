import { useState } from 'react'
import { Graph, ArrowRight, Sparkle, WarningCircle } from '@phosphor-icons/react'
import { modelName } from '../../shared/image-options.ts'
import { asset, message } from './api.ts'
import { Dialog } from './ui.tsx'
import type { BatchRow, RunInput } from './batch.ts'
import { settingsSummary } from './drawing.ts'
import './batch.css'

export function Batch({
  rows,
  guest,
  run,
  close,
  focus,
}: {
  rows: BatchRow[]
  guest: boolean
  run: (items: RunInput[]) => Promise<void>
  close: () => void
  focus: (id: string) => void
}) {
  const [ids, select] = useState(() =>
    rows
      .filter((row) => !row.error)
      .map((r) => r.frame.id)
      .slice(0, 16),
  )
  const [busy, setBusy] = useState(false),
    [error, fail] = useState('')
  const selected = rows.filter((row) => !row.error && ids.includes(row.frame.id))
  const count = selected.reduce((n, v) => n + v.input.count, 0)
  const paid = selected.filter((row) => row.channel.kind !== 'preview').reduce((n, v) => n + v.input.count, 0)
  const ready = rows.filter((row) => !row.error)
  const over = count > (guest ? 8 : 32) || selected.length > 16
  const common =
    selected.length > 1
      ? selected[0].sources.filter((s) => selected.every((row) => row.sources.some((i) => i.id === s.id)))
      : []
  async function start() {
    if (busy || !selected.length || over) return
    fail('')
    setBusy(true)
    try {
      await run(selected.map((r) => r.input))
    } catch (e) {
      setBusy(false)
      fail(message(e))
    }
  }
  return (
    <Dialog
      title="批量生成"
      onClose={() => {
        if (!busy) close()
      }}
    >
      <div className="batch-review">
        <div className="row between">
          <small>分别按生成框的连线、描述和绘图参数执行</small>
          <button
            className="soft"
            disabled={busy || !ready.length}
            onClick={() =>
              select(
                selected.length === Math.min(16, ready.length)
                  ? []
                  : ready.slice(0, 16).map((r) => r.frame.id),
              )
            }
          >
            {selected.length === Math.min(16, ready.length) ? '取消全选' : '全选可用'}
          </button>
        </div>
        {!!common.length && (
          <div className="batch-common row">
            <Graph />
            共用上游
            {common.slice(0, 4).map((i) => (
              <span key={i.id}>
                {i.media && <img src={asset(i.media, 'thumb')} alt="" />}
                {i.name}
              </span>
            ))}
            {common.length > 4 && <small>共 {common.length} 项</small>}
          </div>
        )}
        <div className="batch-list">
          {rows.map((row) => {
            const { frame, channel, input, error, sources, images } = row
            const checked = !error && ids.includes(frame.id)
            return (
              <div key={frame.id} className="batch-entry" data-selected={checked}>
                <label>
                  <input
                    type="checkbox"
                    aria-label={frame.name}
                    checked={checked}
                    disabled={busy || !!error}
                    onChange={() =>
                      select(checked ? ids.filter((id) => id !== frame.id) : [...ids, frame.id])
                    }
                  />
                  <span>
                    <strong>{frame.name}</strong>
                    <span>
                      {modelName(channel)}
                      {channel.kind !== 'preview' && ` · ${channel.name}`}
                    </span>
                  </span>
                  <b>{input.count} 张</b>
                </label>
                <small>
                  {settingsSummary(input)} · {input.refs.length} 图 / {sources.filter((i) => !i.media).length}{' '}
                  段文字
                  {channel.kind === 'preview' && images.length > 1 && ' · 按顺序拼版'}
                </small>
                {error ? (
                  <div className="batch-issue row">
                    <WarningCircle />
                    {error}
                    <button className="soft" onClick={() => focus(frame.id)} disabled={busy}>
                      查看
                      <ArrowRight />
                    </button>
                  </div>
                ) : (
                  <details>
                    <summary>{input.prompt.split('\n')[0]}</summary>
                    <p>{input.prompt}</p>
                    {!!images.length && (
                      <small>图片提交顺序：{images.map((i, n) => `图${n + 1} ${i.name}`).join(' → ')}</small>
                    )}
                  </details>
                )}
              </div>
            )
          })}
        </div>
        {(error || over) && (
          <p role="alert" className="warning">
            {error || `每次最多 16 个生成框、${guest ? 8 : 32} 张图片，请减少选择`}
          </p>
        )}
        <div className="batch-total row between">
          <div>
            <strong>
              {selected.length} 个生成框 · 共 {count} 张
            </strong>
            <small>
              {paid ? `其中 ${paid} 张将发送至所列渠道，可能计费。` : '本地试绘，不会调用收费模型。'}
            </small>
          </div>
          <button
            className="btn solid"
            disabled={!selected.length || busy || over}
            onClick={() => void start()}
          >
            <Sparkle />
            {busy ? '正在提交…' : paid ? '确认批量生成' : '批量试绘'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
