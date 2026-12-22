import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type PointerEvent } from 'react'
import {
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  CornersOutIcon,
  CrosshairIcon,
  FilePlusIcon,
  ScanIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  cleanRetypeText,
  parseRetypeEdit,
  RETYPE_LIMIT,
  RETYPE_SIZE_LIMIT,
  RETYPE_TEXT_LIMIT,
  type RetypeBox,
  type RetypeEdit,
  type RetypeText,
} from '../../shared/retype.ts'
import type { Channel, Item } from '../../shared/types.ts'
import { api, asset, message } from './api.ts'
import {
  alignOcr,
  boxBetween,
  clamp,
  compositeRetype,
  drawRetypeBackground,
  exportRetype,
  manualText,
  mergeRetype,
  retypeFonts,
  retypeHistory,
  trackRetype,
} from './retype.ts'
import './retype.css'

type Props = {
  item: Item
  channels: Channel[]
  current: Channel
  close: () => void
  configure: () => void
  save: (file: File, edit: RetypeEdit) => Promise<void>
}

type Mode = 'edit' | 'preview' | 'original'
type Point = { x: number; y: number }
type Gesture = { id: number; start: Point; origin?: Point; text?: string }
const views: { id: Mode; label: string }[] = [
  { id: 'edit', label: '编辑' },
  { id: 'preview', label: '预览' },
  { id: 'original', label: '原图' },
]
const placement = ({ x, y, w, h }: RetypeBox) => ({
  left: `${x * 100}%`,
  top: `${y * 100}%`,
  width: `${w * 100}%`,
  height: `${h * 100}%`,
})

function NumberField({
  label,
  value,
  min,
  max,
  set,
  suffix = 'px',
}: {
  label: string
  value: number
  min: number
  max: number
  set: (value: number) => void
  suffix?: string
}) {
  const [draft, edit] = useState<string>()
  return (
    <label className="retype-field">
      <span>{label}</span>
      <span className="retype-number">
        <input
          type="number"
          min={min}
          max={max}
          step="1"
          value={draft ?? value}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
          onBlur={() => {
            if (draft?.trim() && Number.isFinite(Number(draft)))
              set(clamp(Math.round(Number(draft)), min, max))
            edit(undefined)
          }}
        />
        <small aria-hidden="true">{suffix}</small>
      </span>
    </label>
  )
}

export function Retype({ item, channels, current, close, configure, save }: Props) {
  const modal = useRef<HTMLDialogElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const background = useRef<{ canvas: HTMLCanvasElement; key: string }>(null)
  const gesture = useRef<Gesture>(null)
  const title = useId()
  const source = item.retype?.source ?? item.media ?? ''
  const [history, dispatch] = useReducer(trackRetype, item.retype?.texts ?? [], retypeHistory)
  const texts = history.present
  const [selected, select] = useState<string | undefined>(texts[0]?.id)
  const focused = texts.find((text) => text.id === selected)
  const [image, setImage] = useState<HTMLImageElement>()
  const [loadError, setLoadError] = useState('')
  const [renderError, renderFailed] = useState('')
  const [error, fail] = useState('')
  const [status, setStatus] = useState('')
  const [view, setView] = useState<Mode>('edit')
  const [drawing, setDrawing] = useState(false)
  const [draft, setDraft] = useState<RetypeBox>()
  const [moved, setMoved] = useState<Point>()
  const [bound, setBound] = useState({ w: 0, h: 0 })
  const [saving, setSaving] = useState(false)
  const saveLock = useRef(false)
  const saved = useRef<RetypeText[]>(texts)
  const [discard, setDiscard] = useState(false)
  const options = channels.filter((channel) => channel.modelType === 'text' && channel.kind !== 'preview')
  const [channelId, chooseChannel] = useState(
    options.find(({ id }) => id === current.id)?.id ?? options[0]?.id ?? '',
  )
  const channel = options.find(({ id }) => id === channelId) ?? options[0]
  const [consent, setConsent] = useState(false)
  const [recognizing, setRecognizing] = useState(false)
  const ocrLock = useRef(false)
  const count = texts.filter(({ edited }) => edited).length
  const canSave = !!image && !renderError && (count > 0 || (!!item.retype && texts !== saved.current))
  const w = image?.naturalWidth ?? 0
  const h = image?.naturalHeight ?? 0
  const scale = w && h ? Math.min(bound.w / w, bound.h / h, 3) : 0

  useLayoutEffect(() => {
    const node = modal.current!
    const opener = document.activeElement
    node.showModal()
    return () => {
      node.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  useLayoutEffect(() => {
    const node = stage.current!
    const observer = new ResizeObserver(([{ contentRect }]) =>
      setBound({ w: contentRect.width, h: contentRect.height }),
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!source) {
      setLoadError('找不到原始图片，无法编辑。')
      return
    }
    const photo = new Image()
    photo.onload = () => setImage(photo)
    photo.onerror = () => setLoadError('无法加载原始图片，可能已删除或当前无权读取。')
    photo.src = asset(source)
    return () => {
      photo.onload = photo.onerror = null
      background.current = null
    }
  }, [source])

  useEffect(() => {
    if (!image || !canvas.current) return
    const target = canvas.current
    const task = requestAnimationFrame(() => {
      try {
        const key = JSON.stringify(texts.filter(({ edited }) => edited).map(({ box }) => box))
        if (!background.current || background.current.key !== key) {
          const bg = background.current?.canvas ?? document.createElement('canvas')
          drawRetypeBackground(bg, image, texts, 2048)
          background.current = { canvas: bg, key }
        }
        const display =
          moved && gesture.current?.text
            ? texts.map((text) =>
                text.id === gesture.current?.text ? { ...text, ...moved, edited: true as const } : text,
              )
            : texts
        compositeRetype(target, background.current.canvas, image, display)
        renderFailed('')
      } catch (e) {
        background.current = null
        renderFailed(message(e))
      }
    })
    return () => cancelAnimationFrame(task)
  }, [image, texts, moved])

  function requestClose() {
    if (saveLock.current) return
    if (texts !== saved.current) setDiscard(true)
    else close()
  }

  function patch(id: string, changes: Partial<RetypeText>, group?: string) {
    dispatch({
      type: 'change',
      group,
      update: (all) => {
        const found = all.find((text) => text.id === id)
        if (
          !found ||
          (Object.keys(changes) as (keyof RetypeText)[]).every((key) => found[key] === changes[key])
        )
          return all
        return all.map((text) => (text.id === id ? { ...text, ...changes } : text))
      },
    })
  }

  function add(box: RetypeBox) {
    if (texts.length >= RETYPE_LIMIT || !image) return
    const next = manualText(box, { w, h })
    dispatch({ type: 'change', update: (all) => [...all, next] })
    select(next.id)
    setDrawing(false)
    setView('edit')
    setStatus('已添加文字框，可在右侧输入新文字。')
  }

  function remove(id: string) {
    dispatch({ type: 'change', update: (all) => all.filter((text) => text.id !== id) })
    select(undefined)
    setStatus('已删除这个文字框，并恢复这一框的原图。')
  }

  function point(e: PointerEvent): Point {
    const r = frame.current!.getBoundingClientRect()
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
  }

  function start(e: PointerEvent, text?: RetypeText) {
    if (!e.isPrimary || e.button !== 0 || view !== 'edit' || saving || gesture.current || (!drawing && !text))
      return
    e.preventDefault()
    e.stopPropagation()
    const start = point(e)
    gesture.current = { id: e.pointerId, start, origin: text, text: text?.id }
    frame.current!.setPointerCapture(e.pointerId)
    if (!text) setDraft(boxBetween(start, start))
  }

  function dragging(e: PointerEvent, finish = false) {
    const active = gesture.current
    if (!active || active.id !== e.pointerId) return
    const next = point(e)
    const dx = next.x - active.start.x
    const dy = next.y - active.start.y
    if (active.text && active.origin) {
      const position = {
        x: clamp(active.origin.x + dx, 0, (w - 1) / w),
        y: clamp(active.origin.y + dy, 0, (h - 1) / h),
      }
      if (!finish) setMoved(position)
      else if (Math.hypot(dx * w * scale, dy * h * scale) >= 2)
        patch(active.text, { ...position, edited: true })
    } else {
      const box = boxBetween(active.start, next)
      if (!finish) setDraft(box)
      else if (box.w * w >= 2 && box.h * h >= 2 && box.w * w * scale >= 5 && box.h * h * scale >= 5) add(box)
      else setStatus('请拖出大一点的文字框，覆盖旧文字。')
    }
    if (finish) stopGesture()
  }

  function stopGesture() {
    const active = gesture.current
    gesture.current = null
    if (active && frame.current?.hasPointerCapture(active.id)) frame.current.releasePointerCapture(active.id)
    setDraft(undefined)
    setMoved(undefined)
  }

  async function recognize() {
    if (!consent || !channel || !source || !image || ocrLock.current || saveLock.current) return
    ocrLock.current = true
    setRecognizing(true)
    fail('')
    setStatus('正在识别图片文字…')
    try {
      const result = await api<{ texts: RetypeText[] }>('/ocr', 'POST', {
        source,
        channelId: channel.id,
        confirmed: true,
      })
      const incoming = parseRetypeEdit({ source, texts: result.texts })?.texts
      if (!incoming) throw new Error('未收到可用的文字框，请改用手动框选。')
      if (incoming.length) {
        const aligned = alignOcr(image, incoming)
        dispatch({ type: 'change', update: (all) => mergeRetype(all, aligned) })
        setView('edit')
        setStatus(`识别到 ${incoming.length} 个文字框，已跳过重复项。点选文字框即可编辑。`)
      } else setStatus('没有识别到可用文字。可以改用手动框选。')
    } catch (e) {
      fail(message(e))
      setStatus('')
    } finally {
      ocrLock.current = false
      setRecognizing(false)
      setConsent(false)
    }
  }

  async function savePng() {
    if (!image || !canSave || saveLock.current || recognizing) return
    saveLock.current = true
    setSaving(true)
    stopGesture()
    fail('')
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
      const file = await exportRetype(image, item.name, texts)
      await save(file, { source, texts })
      saved.current = texts
      setStatus('已另存为 PNG 新节点。')
    } catch (e) {
      fail(message(e))
    } finally {
      saveLock.current = false
      setSaving(false)
    }
  }

  function updateBox(key: keyof RetypeBox, px: number) {
    if (!focused) return
    const divisor = key === 'x' || key === 'w' ? w : h
    const box = { ...focused.box, [key]: px / divisor }
    box.w = clamp(box.w, 1 / w, 1 - box.x)
    box.h = clamp(box.h, 1 / h, 1 - box.y)
    if (Object.keys(box).some((k) => box[k as keyof RetypeBox] !== focused.box[k as keyof RetypeBox]))
      patch(focused.id, { box })
  }

  const busy = saving || discard
  return (
    <dialog
      ref={modal}
      className="retype-dialog"
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (discard) setDiscard(false)
        else requestClose()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        const target = e.target as HTMLElement
        if (busy || target.closest('input, select, textarea, [contenteditable="true"]')) return
        const key = e.key.toLowerCase()
        if ((e.ctrlKey || e.metaKey) && ['z', 'y'].includes(key)) {
          e.preventDefault()
          dispatch({ type: key === 'y' || e.shiftKey ? 'redo' : 'undo' })
        }
      }}
      onKeyUp={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <header className="retype-top">
        <h2 id={title}>图片改字</h2>
        <span className="retype-filename" title={item.name}>
          {item.name}
        </span>
        <div className="retype-header-actions" role="group" aria-label="编辑历史">
          <button
            className="btn retype-icon"
            type="button"
            aria-label="撤销"
            title="撤销（Ctrl+Z）"
            disabled={busy || !history.past.length}
            onClick={() => dispatch({ type: 'undo' })}
          >
            <ArrowUUpLeftIcon />
          </button>
          <button
            className="btn retype-icon"
            type="button"
            aria-label="重做"
            title="重做（Ctrl+Shift+Z）"
            disabled={busy || !history.future.length}
            onClick={() => dispatch({ type: 'redo' })}
          >
            <ArrowUUpRightIcon />
          </button>
        </div>
        <button
          className="btn solid retype-save"
          type="button"
          disabled={busy || recognizing || !canSave}
          onClick={() => void savePng()}
        >
          <FilePlusIcon /> {saving ? '正在另存…' : '另存 PNG 新节点'}
        </button>
        <button
          className="btn retype-icon"
          type="button"
          aria-label="关闭图片改字"
          title="关闭"
          disabled={saving}
          onClick={requestClose}
        >
          <XIcon />
        </button>
      </header>
      {discard && (
        <div className="retype-notice" role="group" aria-label="未保存的修改">
          <span>这些文字修改还未另存。退出后不会保留。</span>
          <button className="btn" type="button" onClick={close}>
            放弃修改
          </button>
          <button className="btn solid" type="button" onClick={() => setDiscard(false)} autoFocus>
            继续编辑
          </button>
        </div>
      )}
      {(error || renderError || loadError) && (
        <p className="retype-error" role="alert">
          {error || renderError || loadError}
        </p>
      )}
      <div className="retype-workspace" inert={discard || saving}>
        <section className="retype-stage" aria-label="图片工作区">
          <div className="retype-stage-bar">
            <div className="retype-views" role="group" aria-label="图片视图">
              {views.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={view === id}
                  disabled={!image}
                  onClick={() => {
                    stopGesture()
                    setDrawing(false)
                    setView(id)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <span>{image ? `${w} × ${h} px` : ''}</span>
          </div>
          <div className="retype-screen" ref={stage}>
            {!image ? (
              <p role="status">{loadError ? '原图不可用' : '正在载入原图…'}</p>
            ) : (
              <div
                ref={frame}
                className={`retype-frame${drawing && view === 'edit' ? ' is-drawing' : ''}`}
                style={{ width: w * scale, height: h * scale }}
                onPointerDown={(e) => start(e)}
                onPointerMove={(e) => dragging(e)}
                onPointerUp={(e) => dragging(e, true)}
                onPointerCancel={stopGesture}
                onLostPointerCapture={stopGesture}
              >
                <canvas
                  ref={canvas}
                  aria-label="图片文字修改预览"
                  hidden={view === 'original' || !!renderError}
                />
                {(view === 'original' || renderError) && (
                  <img src={image.src} alt={`「${item.name}」原图`} draggable={false} />
                )}
                {view === 'edit' &&
                  texts.map((text, i) => (
                    <button
                      key={text.id}
                      type="button"
                      className="retype-box"
                      style={placement(text.box)}
                      aria-label={`文字框 ${i + 1}：${text.original || text.text || '手动选区'}`}
                      aria-pressed={focused?.id === text.id}
                      tabIndex={drawing ? -1 : 0}
                      onClick={() => select(text.id)}
                    >
                      <span>{i + 1}</span>
                    </button>
                  ))}
                {view === 'edit' && focused && !drawing && (
                  <button
                    className="retype-anchor"
                    type="button"
                    style={{
                      left: `${(moved?.x ?? focused.x) * 100}%`,
                      top: `${(moved?.y ?? focused.y) * 100}%`,
                    }}
                    aria-label="移动新文字"
                    title="拖动以移动新文字；也可在右侧输入坐标"
                    onPointerDown={(e) => start(e, focused)}
                    onKeyDown={(e) => {
                      const offset = {
                        ArrowLeft: [-1, 0],
                        ArrowRight: [1, 0],
                        ArrowUp: [0, -1],
                        ArrowDown: [0, 1],
                      }[e.key]
                      if (!offset) return
                      e.preventDefault()
                      const step = e.shiftKey ? 10 : 1
                      patch(focused.id, {
                        x: clamp(focused.x + (offset[0] * step) / w, 0, (w - 1) / w),
                        y: clamp(focused.y + (offset[1] * step) / h, 0, (h - 1) / h),
                        edited: true,
                      })
                    }}
                  >
                    <CrosshairIcon weight="bold" />
                  </button>
                )}
                {view === 'edit' && draft && <span className="retype-draft" style={placement(draft)} />}
              </div>
            )}
          </div>
          <div className="retype-stage-caption">
            {view === 'preview'
              ? '预览不显示文字框，导出保留原图像素。'
              : view === 'original'
                ? '正在查看原图，所有修改仍保留。'
                : drawing
                  ? '在图上拖出一个矩形，完整包住要去掉的旧字。'
                  : focused
                    ? '选框标记旧字区；拖十字移动新字，不会移动旧字区。'
                    : '先识别文字或手动框选，再点选你要修改的文字框。'}
          </div>
        </section>

        <aside className="retype-side" aria-label="文字编辑工具">
          <section className="retype-section">
            <div className="retype-section-head">
              <h3>查找文字</h3>
              <span>识别或手动添加</span>
            </div>
            <div className="retype-source-actions">
              <button
                className="btn"
                type="button"
                aria-expanded={consent}
                disabled={!image || recognizing || texts.length >= RETYPE_LIMIT}
                onClick={() => {
                  fail('')
                  setConsent(!consent)
                }}
              >
                <ScanIcon /> 识别文字
              </button>
              <button
                className="btn"
                type="button"
                aria-pressed={drawing && view === 'edit'}
                disabled={!image || texts.length >= RETYPE_LIMIT}
                onClick={() => {
                  setDrawing(!drawing)
                  setView('edit')
                  if (!drawing) select(undefined)
                }}
              >
                <CornersOutIcon /> 手动框选
              </button>
            </div>
            {consent && (
              <div className="retype-consent">
                {channel ? (
                  <>
                    <label className="retype-field">
                      <span>文字模型</span>
                      <select
                        value={channel.id}
                        disabled={recognizing}
                        onChange={(e) => chooseChannel(e.target.value)}
                      >
                        {options.map((ch) => (
                          <option key={ch.id} value={ch.id}>
                            {ch.model} · {ch.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <p>
                      所选模型需要支持图像输入。确认后会把重新编码的原图副本发给「{channel.name}」（
                      {URL.parse(channel.url)?.hostname || '所选上游'}），可能产生费用。手动框选不发送图片。
                    </p>
                    <button
                      className="btn solid"
                      type="button"
                      disabled={recognizing}
                      onClick={() => void recognize()}
                    >
                      {recognizing ? '识别中…' : '确认发送并识别'}
                    </button>
                  </>
                ) : (
                  <>
                    <p>登录后，在「模型渠道」配置一个支持图像输入的文字模型。现在也可以手动框选改字。</p>
                    <button className="btn" type="button" onClick={configure}>
                      设置模型渠道
                    </button>
                  </>
                )}
              </div>
            )}
            {drawing && (
              <p className="retype-draw-help">
                在图片上拖动框选，也可以
                <button
                  className="retype-link"
                  type="button"
                  onClick={() => add({ x: 0.35, y: 0.45, w: 0.3, h: 0.1 })}
                >
                  添加默认框
                </button>
                后填写范围。
              </p>
            )}
            <p className="retype-status" role="status">
              {status}
            </p>
          </section>

          <section className="retype-section">
            <div className="retype-section-head">
              <h3>文字框</h3>
              <span>
                {texts.length} / {RETYPE_LIMIT}
              </span>
            </div>
            {texts.length ? (
              <ol className="retype-list">
                {texts.map((text, i) => (
                  <li key={text.id}>
                    <button
                      type="button"
                      aria-pressed={selected === text.id}
                      onClick={() => {
                        select(text.id)
                        setDrawing(false)
                        setView('edit')
                      }}
                    >
                      <span className="retype-index">{i + 1}</span>
                      <span className="retype-list-name">
                        {text.text || (text.edited ? '仅去字' : '手动选区')}
                      </span>
                      <span className="retype-list-state">{text.edited ? '已启用' : '保留原图'}</span>
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="retype-muted">还没有文字框。识别结果只会标出位置，不会自动修改图片。</p>
            )}
          </section>

          {focused && (
            <section className="retype-section retype-properties" key={focused.id}>
              <div className="retype-section-head">
                <h3>编辑选中文字</h3>
                <button
                  className="btn retype-icon"
                  type="button"
                  aria-label="删除文字框"
                  title="删除文字框"
                  onClick={() => remove(focused.id)}
                >
                  <TrashIcon />
                </button>
              </div>
              {focused.original && <p className="retype-original">识别原文：{focused.original}</p>}
              <label className="retype-field">
                <span>新文字</span>
                <textarea
                  rows={3}
                  maxLength={RETYPE_TEXT_LIMIT}
                  placeholder="留空则只去掉旧文字"
                  value={focused.text}
                  onChange={(e) =>
                    patch(
                      focused.id,
                      { text: cleanRetypeText(e.target.value), edited: true },
                      `${focused.id}:text`,
                    )
                  }
                  onBlur={() => dispatch({ type: 'break' })}
                />
              </label>
              <div className="retype-pair">
                <label className="retype-field">
                  <span>字体</span>
                  <select
                    value={focused.font}
                    onChange={(e) =>
                      patch(focused.id, { font: e.target.value as RetypeText['font'], edited: true })
                    }
                  >
                    {Object.entries(retypeFonts).map(([id, { label }]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <NumberField
                  label="字号"
                  value={focused.size}
                  min={1}
                  max={RETYPE_SIZE_LIMIT}
                  set={(size) => {
                    if (size !== focused.size) patch(focused.id, { size, edited: true })
                  }}
                />
              </div>
              <label className="retype-field">
                <span>文字颜色</span>
                <span className="retype-color">
                  <input
                    type="color"
                    value={focused.color}
                    onChange={(e) =>
                      patch(focused.id, { color: e.target.value, edited: true }, `${focused.id}:color`)
                    }
                    onBlur={() => dispatch({ type: 'break' })}
                  />
                  {focused.color.toUpperCase()}
                </span>
              </label>
              <div className="retype-pair">
                <NumberField
                  label="新字 X"
                  value={Math.round(focused.x * w)}
                  min={0}
                  max={w - 1}
                  set={(x) => {
                    if (x !== Math.round(focused.x * w)) patch(focused.id, { x: x / w, edited: true })
                  }}
                />
                <NumberField
                  label="新字 Y"
                  value={Math.round(focused.y * h)}
                  min={0}
                  max={h - 1}
                  set={(y) => {
                    if (y !== Math.round(focused.y * h)) patch(focused.id, { y: y / h, edited: true })
                  }}
                />
              </div>
              <label className="retype-check">
                <input
                  type="checkbox"
                  checked={!!focused.edited}
                  onChange={(e) => patch(focused.id, { edited: e.target.checked ? true : undefined })}
                />
                去掉旧字并应用修改
              </label>
              <details className="retype-erase">
                <summary>调整旧字区范围</summary>
                <div className="retype-pair">
                  <NumberField
                    label="左侧 X"
                    value={Math.round(focused.box.x * w)}
                    min={0}
                    max={w - 1}
                    set={(x) => updateBox('x', x)}
                  />
                  <NumberField
                    label="顶部 Y"
                    value={Math.round(focused.box.y * h)}
                    min={0}
                    max={h - 1}
                    set={(y) => updateBox('y', y)}
                  />
                  <NumberField
                    label="宽度"
                    value={Math.max(1, Math.round(focused.box.w * w))}
                    min={1}
                    max={Math.max(1, Math.floor((1 - focused.box.x) * w + 1e-7))}
                    set={(x) => updateBox('w', x)}
                  />
                  <NumberField
                    label="高度"
                    value={Math.max(1, Math.round(focused.box.h * h))}
                    min={1}
                    max={Math.max(1, Math.floor((1 - focused.box.y) * h + 1e-7))}
                    set={(y) => updateBox('h', y)}
                  />
                </div>
              </details>
            </section>
          )}
          <p className="retype-tips">
            补底在本机完成，适合纯色或渐变。照片、花纹和跨边界区域可能留下痕迹，可缩小框或分成几框。另存不会改动原图。
          </p>
        </aside>
      </div>
    </dialog>
  )
}
