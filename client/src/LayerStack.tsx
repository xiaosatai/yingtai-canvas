import { useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  DownloadSimple,
  Eye,
  EyeSlash,
  File,
  FileZip,
  GridFour,
  LockSimple,
  LockSimpleOpen,
  NotePencil,
  StackSimple,
  X,
} from '@phosphor-icons/react'
import type { Item, Media } from '../../shared/types.ts'
import { asset, message } from './api.ts'
import { bounds, type Board } from './board.ts'
import {
  isLayerResult,
  layerVisibility,
  layoutStack,
  moveLayer,
  stackComposition,
  stackLayers,
  stackMode,
  type ImageLayer,
} from './layer-stack.ts'
import { composite, originals } from './output.ts'
import { exportPsd } from './psd-export.ts'
import { Tool } from './ui.tsx'
import './layer-stack.css'

type Props = {
  board: Board
  item: Item
  frame: (items: Item[]) => void
  notify: (message: string) => void
  meta?: Map<string, Media>
}

export function LayerStack(props: Props) {
  const layers = stackLayers(props.board.items, props.item)
  const item = layers.find((i) => i.id === props.item.id)
  return item ? <StackEditor key={item.group} {...props} item={item} layers={layers} /> : null
}

function StackEditor({ board, item, frame, notify, meta, layers }: Props & { layers: ImageLayer[] }) {
  const [solo, setSolo] = useState<{ id: string; before: string[] }>()
  const [busy, setBusy] = useState<'psd' | 'png' | 'zip'>()
  const mode = stackMode(board.items, layers)
  const first = layers.find((i) => !i.hidden)
  const visible = stackComposition(layers, mode, first && meta?.get(first.media))
  const only = visible.length === 1 ? visible[0].id : undefined
  const restore = solo && solo.id === only ? solo.before : undefined
  const stacked = mode === 'stack'
  const locked = layers.some((i) => i.locked)
  const label = isLayerResult(layers) ? '分层结果' : '手动叠放'

  function arrange() {
    const items = layoutStack(board.items, layers, stacked ? 'spread' : 'stack')
    if (items === board.items) return
    board.edit(items)
    frame(stackLayers(items, item))
  }

  function isolate(layer: Item) {
    const exit = only === layer.id
    const show = exit ? (restore ?? layers.map((i) => i.id)) : [layer.id]
    setSolo(exit ? undefined : { id: layer.id, before: restore ?? visible.map((i) => i.id) })
    board.edit(layerVisibility(board.items, layers, show), [layer.id])
    if (!exit && !stacked) frame([layer])
  }

  async function save(type: 'psd' | 'png' | 'zip') {
    const title = board.get().doc.title.slice(0, 110)
    setBusy(type)
    try {
      if (type === 'psd') {
        await exportPsd(layers, `${title}-分层`, meta ?? new Map(), { stackMode: mode })
        notify(`已导出分层 PSD，包含全部 ${layers.length} 层`)
      } else if (type === 'zip') {
        await originals(layers, `${title}-全部图层`)
        notify(`已打包全部 ${layers.length} 层原图`)
      } else {
        const id = visible[0].media
        let size: Pick<Media, 'width' | 'height'> | undefined = meta?.get(id)
        if (!size) {
          const image = new Image()
          image.src = asset(id)
          await image.decode()
          size = { width: image.naturalWidth, height: image.naturalHeight }
        }
        await composite(stackComposition(layers, mode, size), `${title}-合成`, meta ?? new Map())
        notify('已导出可见图层的合成 PNG')
      }
    } catch (error) {
      notify(error instanceof DOMException ? '无法读取图层原图，请刷新后重试' : message(error))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <section className="layer-stack" aria-label={label}>
      <div className="row between">
        <strong>{label}</strong>
        <small className="grow" aria-live="polite">
          {visible.length}/{layers.length} 层可见
        </small>
        <button
          type="button"
          className="soft"
          disabled={locked}
          title={
            locked
              ? '请先解锁组内图层'
              : stacked
                ? '在画布上平铺，不影响合成'
                : mode === 'offset'
                  ? '清除图层偏移，重新对齐'
                  : '在原位置重新叠放'
          }
          onClick={arrange}
        >
          {stacked ? <GridFour /> : <StackSimple />}
          {stacked ? '展开平铺' : mode === 'offset' ? '对齐叠放' : '原位叠放'}
        </button>
      </div>
      <div className="stack-preview">
        {visible.length ? (
          <Preview layers={visible} />
        ) : (
          <div className="row">
            <small>图层均已隐藏</small>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSolo(undefined)
                board.edit(
                  layerVisibility(
                    board.items,
                    layers,
                    layers.map((i) => i.id),
                  ),
                )
              }}
            >
              全部显示
            </button>
          </div>
        )}
      </div>
      {!stacked && (
        <small className="stack-mode">
          {mode === 'spread' ? '按原位合成，平铺间距不会导出。' : '按画布位置合成，保留图层偏移。'}
        </small>
      )}
      <ol aria-label="图层，从顶层到底层">
        {layers
          .slice()
          .reverse()
          .map((layer) => {
            const selected = item.id === layer.id
            const name = layer.name || '未命名图层'
            const action = only !== layer.id ? '独显' : restore ? '恢复' : '全显'
            return (
              <li className="row" key={layer.id} data-selected={selected}>
                <Tool
                  label={`${layer.hidden ? '显示' : '隐藏'}「${name}」`}
                  onClick={() => {
                    setSolo(undefined)
                    board.patch((i) => ({ hidden: !i.hidden }), [layer.id])
                  }}
                >
                  {layer.hidden ? <EyeSlash /> : <Eye />}
                </Tool>
                <button
                  type="button"
                  className="row grow stack-pick"
                  title={name}
                  aria-label={`选中「${name}」`}
                  aria-pressed={selected}
                  data-hidden={!!layer.hidden}
                  onClick={() => {
                    board.select([layer.id])
                    if (!layer.hidden) frame([layer])
                  }}
                >
                  <img className="stack-checker" src={asset(layer.media, 'thumb')} alt="" />
                  <span>{name}</span>
                </button>
                <Tool
                  label={`${layer.locked ? '解锁' : '锁定'}「${name}」`}
                  onClick={() => board.patch((i) => ({ locked: !i.locked }), [layer.id])}
                >
                  {layer.locked ? <LockSimple weight="fill" /> : <LockSimpleOpen />}
                </Tool>
                <button
                  className="stack-solo"
                  type="button"
                  aria-label={
                    action === '独显' ? `独显「${name}」` : restore ? '恢复独显前的可见图层' : '显示全部图层'
                  }
                  aria-pressed={only === layer.id}
                  onClick={() => isolate(layer)}
                >
                  {action}
                </button>
              </li>
            )
          })}
      </ol>
      <LayerActions key={item.id} board={board} item={item} layers={layers} />
      {locked && <small>已锁定的图层不能改名、移动或调整层级。</small>}
      <div className="stack-actions" aria-busy={!!busy}>
        <button
          type="button"
          className="btn solid"
          disabled={!!busy}
          title="保留所有图层、透明和可见状态，可在 Photoshop 或 Photopea 打开"
          onClick={() => save('psd')}
        >
          <File />
          {busy === 'psd' ? '导出中…' : '分层 PSD'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!!busy || !visible.length}
          title="导出可见图层的合成 PNG，保留透明区域"
          onClick={() => save('png')}
        >
          <DownloadSimple />
          {busy === 'png' ? '合成中…' : '合成 PNG'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!!busy}
          title="打包全部图层原图，含隐藏层"
          onClick={() => save('zip')}
        >
          <FileZip />
          {busy === 'zip' ? '打包中…' : '原图 ZIP'}
        </button>
      </div>
    </section>
  )
}

function Preview({ layers }: { layers: ImageLayer[] }) {
  const [failed, setFailed] = useState<string>()
  const { w, h } = bounds(layers)
  if (layers.some((i) => i.media === failed))
    return (
      <button type="button" className="btn" onClick={() => setFailed(undefined)}>
        预览加载失败，重试
      </button>
    )
  return (
    <div
      className="stack-checker"
      role="img"
      aria-label="合成预览"
      style={{ aspectRatio: w / h, width: `min(100%, calc(var(--preview-height) * ${w / h}))` }}
    >
      {layers.map((layer) => (
        <img
          key={layer.id}
          alt=""
          src={asset(layer.media, 'thumb')}
          style={{
            left: `${(layer.x / w) * 100}%`,
            top: `${(layer.y / h) * 100}%`,
            width: `${(layer.w / w) * 100}%`,
            height: `${(layer.h / h) * 100}%`,
          }}
          onError={(e) => {
            if (e.currentTarget.src.includes('?thumb')) e.currentTarget.src = asset(layer.media)
            else setFailed(layer.media)
          }}
        />
      ))}
    </div>
  )
}

function LayerActions({ board, item, layers }: { board: Board; item: Item; layers: Item[] }) {
  const [editing, setEditing] = useState(false)
  if (editing && !item.locked)
    return (
      <form
        className="row stack-edit"
        onSubmit={(e) => {
          e.preventDefault()
          const name = String(new FormData(e.currentTarget).get('name')).trim()
          if (name && name !== item.name) board.patch(() => ({ name }), [item.id])
          setEditing(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.stopPropagation()
            setEditing(false)
          }
        }}
      >
        <input
          autoFocus
          aria-label="图层名称"
          name="name"
          required
          maxLength={256}
          defaultValue={item.name}
          onFocus={(e) => e.target.select()}
        />
        <Tool label="确认改名" type="submit">
          <Check />
        </Tool>
        <Tool label="取消改名" onClick={() => setEditing(false)}>
          <X />
        </Tool>
      </form>
    )
  const index = layers.indexOf(item)
  return (
    <div className="stack-actions">
      <button type="button" className="soft" disabled={item.locked} onClick={() => setEditing(true)}>
        <NotePencil />
        改名
      </button>
      {([1, -1] as const).map((step) => {
        const neighbor = layers[index + step]
        return (
          <button
            key={step}
            type="button"
            className="soft"
            disabled={item.locked || !neighbor || neighbor.locked}
            onClick={() => {
              const next = moveLayer(board.items, item, step)
              if (next !== board.items) board.edit(next)
            }}
          >
            {step > 0 ? <ArrowUp /> : <ArrowDown />}
            {step > 0 ? '上移' : '下移'}
          </button>
        )
      })}
    </div>
  )
}
