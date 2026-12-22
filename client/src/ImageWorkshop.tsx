import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowCounterClockwiseIcon,
  ArrowUpIcon,
  ArrowsOutSimpleIcon,
  CheckIcon,
  CornersOutIcon,
  CrosshairSimpleIcon,
  EyeIcon,
  EyedropperIcon,
  FilePlusIcon,
  GridFourIcon,
  LinkBreakIcon,
  LinkSimpleIcon,
  SparkleIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  dimensions,
  editError,
  encode,
  expanded,
  grid,
  initialEdits,
  maxSide,
  origin,
  preview,
  resizeAxis,
  sample,
  scaled,
  sourceSize,
  sizeError,
} from './image-ops.ts'
import type { Edit, Extend, Key, Resize, Size, Slice, Tile } from './image-ops.ts'
import type { Channel, ImageTarget, Recipe } from '../../shared/types.ts'
import { isImageModel, planImageTarget, type ModelEdit } from '../../shared/image-target.ts'
import { modelName } from '../../shared/image-options.ts'
import './workshop.css'

type Props = {
  mode: Edit['kind']
  src: string
  name: string
  channels: Channel[]
  current: Channel
  allow8k: boolean
  configure: () => void
  submit: (request: {
    channel: string
    action: ModelEdit
    tier: Recipe['tier']
    target: ImageTarget
    prompt: string
  }) => Promise<void>
  onClose: () => void
  onSave: (images: { file: Blob; name: string }[]) => Promise<void>
}

const tools = [
  ['resize', '改尺寸', ArrowsOutSimpleIcon],
  ['slice', '切片', GridFourIcon],
  ['extend', '扩边', CornersOutIcon],
  ['key', '抠图', EyedropperIcon],
] as const
const matching = (a: Size, b: Size) => a.w === b.w && a.h === b.h
const message = (error: unknown) =>
  error instanceof DOMException && error.name === 'SecurityError'
    ? '浏览器无法读取图片像素，请重新上传原图。'
    : error instanceof Error && error.message
      ? error.message
      : '未能处理图片，请重试。'

function NumberInput({
  label,
  value,
  set,
  min = 1,
  max = maxSide,
}: {
  label: string
  value: number
  set: (value: number) => void
  min?: number
  max?: number
}) {
  return (
    <label className="workshop-field">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="1"
        required
        value={Number.isFinite(value) ? value : ''}
        onChange={(e) => set(e.target.valueAsNumber)}
      />
    </label>
  )
}

function Pixels({
  source,
  edit,
  change,
  fixed,
}: {
  source: Size
  edit: Resize | Extend
  change: (next: Edit) => void
  fixed?: boolean
}) {
  const { size } = edit
  const resize = edit.kind === 'resize'
  const set = (axis: keyof Size, n: number) =>
    change({ ...edit, size: resizeAxis(source, size, axis, n, resize && edit.locked) })
  return (
    <section>
      <div className="workshop-row">
        <h3>
          {resize ? '像素尺寸' : '画布尺寸'} <span>px</span>
        </h3>
        {resize && fixed && (
          <span className="workshop-fixed">
            <LinkSimpleIcon />
            等比放大
          </span>
        )}
        {resize && !fixed && (
          <button
            type="button"
            aria-pressed={edit.locked}
            title={edit.locked ? '解除比例锁定' : '恢复原图比例'}
            onClick={() =>
              change({
                ...edit,
                locked: !edit.locked,
                size: edit.locked ? size : resizeAxis(source, size, 'w', size.w, true),
              })
            }
          >
            {edit.locked ? <LinkSimpleIcon /> : <LinkBreakIcon />}锁定比例
          </button>
        )}
      </div>
      <div className="workshop-pair">
        <NumberInput label="宽度" value={size.w} set={(v) => set('w', v)} min={resize ? 1 : source.w} />
        <NumberInput label="高度" value={size.h} set={(v) => set('h', v)} min={resize ? 1 : source.h} />
      </div>
    </section>
  )
}

function Slider({
  label,
  value,
  set,
  min = 0,
}: {
  label: string
  value: number
  set: (value: number) => void
  min?: number
}) {
  return (
    <label className="workshop-slider">
      {label}
      <span>{value}%</span>
      <input
        type="range"
        min={min}
        max="100"
        aria-label={label}
        aria-valuetext={`${value}%`}
        value={value}
        onChange={(e) => set(e.target.valueAsNumber)}
      />
    </label>
  )
}

function Color({ label, value, set }: { label: string; value: string; set: (value: string) => void }) {
  return (
    <div className="workshop-color">
      <input
        type="color"
        aria-label={label}
        title={label}
        value={/^#[\da-f]{6}$/i.test(value) ? value : '#ffffff'}
        onChange={(e) => set(e.target.value)}
      />
      <input
        type="text"
        aria-label={`${label}色值`}
        maxLength={7}
        spellCheck={false}
        value={value}
        onChange={(e) => set(e.target.value.replace(/^(?=[\da-f])/i, '#'))}
      />
    </div>
  )
}

type Panel<T extends Edit> = { edit: T; source: Size; change: (next: Edit) => void }

function ResizePanel({
  edit,
  source,
  change,
  model,
  switchMode,
  factor,
  setFactor,
  manual,
  setManual,
}: Panel<Resize> & {
  model: boolean
  switchMode: (useModel: boolean) => void
  factor: number
  setFactor: (f: number) => void
  manual: boolean
  setManual: (value: boolean) => void
}) {
  const byFactor = (f: number) => {
    setFactor(f)
    change({ ...edit, size: f > 0 ? scaled(source, f) : { w: NaN, h: NaN } })
  }
  const method = !edit.smooth ? '最近邻' : edit.detail ? '细节增强' : '平滑'
  return (
    <>
      <section>
        <div role="group" aria-label="超分方式" className="workshop-options workshop-method">
          <button type="button" aria-pressed={!model} onClick={() => switchMode(false)}>
            传统超分
          </button>
          <button type="button" aria-pressed={model} onClick={() => switchMode(true)}>
            <SparkleIcon />
            模型超分
          </button>
        </div>
        {!model && <p>本地处理，不调用模型，可缩小或转格式。</p>}
      </section>
      <section>
        <div className="workshop-row">
          <h3>目标尺寸</h3>
          <div className="workshop-by" role="group" aria-label="尺寸设置">
            <button
              type="button"
              aria-pressed={!manual}
              onClick={() => {
                setManual(false)
                byFactor(Number.isFinite(factor) ? factor : 2)
              }}
            >
              按倍率
            </button>
            <button type="button" aria-pressed={manual} onClick={() => setManual(true)}>
              按分辨率
            </button>
          </div>
        </div>
        {manual ? (
          <Pixels
            edit={edit}
            source={source}
            fixed={model}
            change={(next) => {
              if (next.kind === 'resize') setFactor(Math.round((next.size.w / source.w) * 10000) / 10000)
              change(next)
            }}
          />
        ) : (
          <>
            <div className="workshop-options" role="group" aria-label="相对原图缩放">
              {(model ? [1.5, 2, 3, 4] : [0.5, 1, 1.5, 2, 4]).map((value) => {
                const size = scaled(source, value)
                return (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={matching(edit.size, size)}
                    title={dimensions(size)}
                    onClick={() => byFactor(value)}
                  >
                    {value}×
                  </button>
                )
              })}
            </div>
            <label className="workshop-field workshop-factor">
              自定义倍率
              <input
                aria-label="自定义倍率"
                type="number"
                value={Number.isFinite(factor) ? factor : ''}
                min={model ? 1 : 0}
                step="any"
                required
                onChange={(e) => byFactor(e.target.valueAsNumber)}
              />
              <span>×</span>
            </label>
          </>
        )}
        <div className="workshop-goal" aria-live="polite">
          <span>输出</span>
          <strong>
            {[edit.size.w, edit.size.h].every((n) => Number.isSafeInteger(n) && n > 0)
              ? dimensions(edit.size)
              : '—'}
          </strong>
        </div>
      </section>
      {!model && (
        <>
          <section>
            <h3>重采样方式</h3>
            <div className="workshop-options" role="group" aria-label="插值方式">
              {['细节增强', '平滑', '最近邻'].map((label) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={method === label}
                  onClick={() =>
                    change({ ...edit, smooth: label !== '最近邻', detail: label === '细节增强' })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <p>
              {method === '细节增强'
                ? '放大保存用 Lanczos 3，缩小及预览用平滑采样。'
                : edit.smooth
                  ? '适合照片和插画。'
                  : '保留像素边界，适合像素画。'}
            </p>
          </section>
          <section className="workshop-output">
            <h3>导出格式</h3>
            <div className="workshop-options" role="group" aria-label="导出格式">
              {(
                [
                  ['png', 'PNG'],
                  ['jpeg', 'JPEG'],
                  ['webp', 'WebP'],
                ] as const
              ).map(([format, label]) => (
                <button
                  type="button"
                  key={format}
                  aria-pressed={format === edit.format}
                  onClick={() => change({ ...edit, format })}
                >
                  {label}
                </button>
              ))}
            </div>
            {edit.format !== 'png' && (
              <Slider
                label="质量"
                min={1}
                value={edit.quality}
                set={(quality) => change({ ...edit, quality })}
              />
            )}
            <p>
              {edit.format === 'jpeg'
                ? '透明区域将填充为白色。'
                : edit.format === 'png'
                  ? '无损保存，保留透明区域。'
                  : '压缩保存，保留透明区域。'}
            </p>
          </section>
        </>
      )}
    </>
  )
}

function SlicePanel({ edit, source, change, tiles, id }: Panel<Slice> & { tiles: Tile[]; id: string }) {
  const { rows, cols, omitted } = edit
  const set = (rows: number, cols: number) => change({ kind: 'slice', rows, cols, omitted: [] })
  const count = tiles.length - omitted.length
  return (
    <>
      <section>
        <h3>
          切片布局 <span>行 × 列</span>
        </h3>
        <div className="workshop-options workshop-presets" role="group" aria-label="切片预设">
          {[
            [1, 2],
            [2, 1],
            [1, 3],
            [3, 1],
            [2, 2],
            [2, 3],
            [3, 3],
            [4, 4],
          ].map(([r, c]) => (
            <button
              type="button"
              key={`${r}:${c}`}
              aria-pressed={rows === r && cols === c}
              disabled={r > source.h || c > source.w}
              title={`${r} 行 ${c} 列`}
              onClick={() => set(r, c)}
            >
              {r} × {c}
            </button>
          ))}
        </div>
        <div className="workshop-pair">
          <NumberInput label="行数" value={rows} max={Math.min(16, source.h)} set={(v) => set(v, cols)} />
          <NumberInput label="列数" value={cols} max={Math.min(16, source.w)} set={(v) => set(rows, v)} />
        </div>
        <p>最多 16 张。不能整除时，切片宽高最多相差 1 px。</p>
      </section>
      {!!tiles.length && (
        <section className="workshop-output">
          <div className="workshop-row">
            <h3>
              已选 {count} / {tiles.length}
            </h3>
            <button
              type="button"
              onClick={() => change({ ...edit, omitted: omitted.length ? [] : tiles.map((t) => t.number) })}
            >
              {omitted.length ? '全选' : '取消全选'}
            </button>
          </div>
          <div className="workshop-checks" role="group" aria-label="选择要保存的切片">
            {tiles.map((tile) => (
              <label key={tile.number} title={dimensions(tile)}>
                <input
                  id={id + tile.number}
                  type="checkbox"
                  aria-label={`切片 ${tile.number}`}
                  checked={!omitted.includes(tile.number)}
                  onChange={(e) =>
                    change({
                      ...edit,
                      omitted: e.target.checked
                        ? omitted.filter((n) => n !== tile.number)
                        : [...omitted, tile.number],
                    })
                  }
                />
                {tile.number}
              </label>
            ))}
          </div>
          <p>点击预览也能选择切片。按编号顺序保存为 PNG。</p>
        </section>
      )}
    </>
  )
}

const anchors = ['左上', '上方', '右上', '左侧', '居中', '右侧', '左下', '下方', '右下']
const rotations = [-45, 0, 45, -90, 0, 90, -135, 180, 135]
function ExtendPanel({
  edit,
  source,
  change,
  prompt,
  setPrompt,
}: Panel<Extend> & { prompt: string; setPrompt: (v: string) => void }) {
  return (
    <>
      <Pixels edit={edit} source={source} change={change} />
      <section>
        <h3>画面比例</h3>
        <div className="workshop-options workshop-ratios" role="group" aria-label="画面比例">
          {[
            [1, 1],
            [4, 5],
            [3, 4],
            [9, 16],
            [4, 3],
            [16, 9],
          ].map(([a, b]) => {
            const target = expanded(source, a, b)
            const size = matching(target, source) ? expanded(scaled(source, 1.2), a, b) : target
            return (
              <button
                type="button"
                key={`${a}:${b}`}
                aria-pressed={matching(size, edit.size)}
                title={dimensions(size)}
                onClick={() => change({ ...edit, size })}
              >
                {a}:{b}
              </button>
            )
          })}
        </div>
      </section>
      <section className="workshop-position">
        <div>
          <h3>原图位置</h3>
          <p>{anchors[edit.anchor]}</p>
        </div>
        <div className="workshop-options workshop-anchor" role="group" aria-label="原图位置">
          {anchors.map((label, anchor) => (
            <button
              type="button"
              key={label}
              aria-pressed={anchor === edit.anchor}
              aria-label={label}
              title={label}
              onClick={() => change({ ...edit, anchor })}
            >
              {anchor === 4 ? (
                <CrosshairSimpleIcon />
              ) : (
                <ArrowUpIcon style={{ transform: `rotate(${rotations[anchor]}deg)` }} />
              )}
            </button>
          ))}
        </div>
      </section>
      <section>
        <label className="workshop-field">
          <strong>补画描述（选填）</strong>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={2}
            maxLength={2000}
            placeholder="留空自动延续场景，或描述新区域，如：向右延伸湖面与远山"
          />
        </label>
      </section>
    </>
  )
}

function KeyPanel({ edit, change, pick }: Panel<Key> & { pick: () => void }) {
  return (
    <>
      <section>
        <div className="workshop-row">
          <h3>移除颜色</h3>
          <button type="button" onClick={pick}>
            <EyedropperIcon />
            从原图取色
          </button>
        </div>
        <Color label="移除颜色" value={edit.color} set={(color) => change({ ...edit, color })} />
        <p>点击预览即可取色。整张图片中相近的颜色都会变透明。</p>
      </section>
      <section className="workshop-output">
        <Slider label="容差" value={edit.tolerance} set={(tolerance) => change({ ...edit, tolerance })} />
        <p>提高容差，移除更多相近的颜色。</p>
        <Slider label="羽化" value={edit.feather} set={(feather) => change({ ...edit, feather })} />
        <p>提高羽化，让颜色边界逐渐过渡到透明。</p>
      </section>
    </>
  )
}

function Sampler({
  image,
  pick,
  error,
}: {
  image: HTMLImageElement
  pick: (color: string) => void
  error: (text: string) => void
}) {
  const { w, h } = sourceSize(image)
  const point = useRef({ x: Math.floor(w / 2), y: Math.floor(h / 2) })
  const cursor = useRef<HTMLSpanElement>(null)
  function move(x: number, y: number) {
    point.current = {
      x: Math.max(0, Math.min(w - 1, Math.floor(x))),
      y: Math.max(0, Math.min(h - 1, Math.floor(y))),
    }
    cursor.current!.style.left = `${((point.current.x + 0.5) / w) * 100}%`
    cursor.current!.style.top = `${((point.current.y + 0.5) / h) * 100}%`
  }
  return (
    <button
      type="button"
      className="workshop-sampler"
      aria-label="在预览中取色，方向键移动，按住 Shift 微调，回车取色"
      onKeyDown={(e) => {
        const { x, y } = point.current
        const step = e.shiftKey ? 1 : Math.max(1, Math.round(Math.min(w, h) / 50))
        if (e.key === 'ArrowLeft') move(x - step, y)
        else if (e.key === 'ArrowRight') move(x + step, y)
        else if (e.key === 'ArrowUp') move(x, y - step)
        else if (e.key === 'ArrowDown') move(x, y + step)
        else return
        e.preventDefault()
      }}
      onClick={(e) => {
        if (e.detail) {
          const rect = e.currentTarget.getBoundingClientRect()
          move(((e.clientX - rect.left) / rect.width) * w, ((e.clientY - rect.top) / rect.height) * h)
        }
        try {
          pick(sample(image, point.current.x, point.current.y))
        } catch (err) {
          error(message(err))
        }
      }}
    >
      <span ref={cursor} />
    </button>
  )
}

function Preview({
  image,
  edit,
  error,
}: {
  image: HTMLImageElement
  edit: Edit | null
  error: (text: string) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    const id = requestAnimationFrame(() => {
      preview(canvas.current!, image, edit, controller.signal).catch((err) => {
        if (!controller.signal.aborted) error(message(err))
      })
    })
    return () => {
      cancelAnimationFrame(id)
      controller.abort()
    }
  }, [image, edit, error])
  return (
    <canvas
      ref={canvas}
      aria-label="图片预览"
      role="img"
      data-pixelated={edit?.kind === 'resize' && !edit.smooth}
    />
  )
}

const defaults = (source: Size) => {
  const edits = initialEdits(source)
  const twice = scaled(source, 2)
  if (!sizeError(twice)) edits.resize.size = twice
  return edits
}
function Editor({
  image,
  mode,
  name,
  onSave,
  onClose,
  channels,
  current,
  allow8k,
  configure,
  submit,
  busy,
  setBusy,
}: Omit<Props, 'src'> & {
  image: HTMLImageElement
  busy: boolean
  setBusy: (state: boolean) => void
}) {
  const id = useId()
  const source = sourceSize(image)
  const [tool, setTool] = useState(mode)
  const [settings, setSettings] = useState(() => defaults(source))
  const [factor, setFactor] = useState(settings.resize.size.w / source.w)
  const [manual, setManual] = useState(false)
  const [model, setModel] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [choices, choose] = useState({ outpaint: current.id, upscale: current.id })
  const [original, setOriginal] = useState(false)
  const [error, setError] = useState('')
  const stage = useRef<HTMLDivElement>(null)
  const action = tool === 'extend' ? 'outpaint' : 'upscale'
  const remote = tool === 'extend' || (tool === 'resize' && model)
  const options = channels.filter((c) => isImageModel(c, action) && c.url)
  const channel =
    options.find((c) => c.id === choices[action]) ?? (options.length === 1 ? options[0] : undefined)
  const edit = settings[tool]
  const target =
    'size' in edit && remote
      ? { width: edit.size.w, height: edit.size.h, ...(edit.kind === 'extend' && { anchor: edit.anchor }) }
      : undefined
  const plan =
    channel &&
    target &&
    planImageTarget(channel, action, target, { width: source.w, height: source.h }, allow8k)
  // Model enlargements preview the original, so the local export canvas cap
  // doesn't apply. Use the model plan for both size bounds and validation.
  const geometryError = remote && edit.kind === 'resize' && plan ? '' : editError(source, edit)
  const invalid = geometryError || (typeof plan === 'string' ? plan : '')
  const needsSetup = remote && !options.length
  const tiles = edit.kind === 'slice' ? grid(source, edit.rows, edit.cols) : []
  const selected = edit.kind === 'slice' ? tiles.length - edit.omitted.length : 0
  const showOriginal =
    original || (edit.kind !== 'slice' && !!geometryError) || (edit.kind === 'resize' && !!invalid)
  const size = !showOriginal && 'size' in edit ? edit.size : source
  const format = remote
    ? '目标'
    : edit.kind === 'resize'
      ? edit.format === 'webp'
        ? 'WebP'
        : edit.format.toUpperCase()
      : 'PNG'
  const offset = edit.kind === 'extend' ? origin(source, edit.size, edit.anchor) : undefined
  function change(next: Edit) {
    setError('')
    setOriginal(false)
    setSettings({ ...settings, [next.kind]: next })
  }
  async function save() {
    if (needsSetup) {
      configure()
      return
    }
    if (busy || invalid) return
    setBusy(true)
    setError('')
    try {
      if (remote) {
        if (!channel || !target || !plan || typeof plan === 'string')
          throw Error('请先选择本次使用的图像模型')
        await submit({
          channel: channel.id,
          action,
          tier: plan.tier,
          target,
          prompt: action === 'outpaint' ? prompt.trim() : '',
        })
        onClose()
        return
      }
      // Let the browser paint the pending state before allocating the export canvas.
      await new Promise<void>((resolve) => setTimeout(resolve, 24))
      const images = await encode(image, name, edit)
      await onSave(images)
      onClose()
    } catch (err) {
      setError(message(err))
      setBusy(false)
    }
  }
  return (
    <>
      <header className="workshop-header">
        <h2>图片工具</h2>
        <span className="workshop-name" title={name}>
          {name}
        </span>
        <span className="workshop-source">原图 {dimensions(source)}</span>
        <button
          type="button"
          className="workshop-save"
          onClick={save}
          disabled={busy || (!needsSetup && (!!invalid || (remote && !channel)))}
        >
          {remote ? <SparkleIcon /> : <FilePlusIcon />}
          {busy
            ? remote
              ? '正在提交…'
              : '正在保存…'
            : needsSetup
              ? '连接图像模型'
              : remote
                ? tool === 'extend'
                  ? '确认 AI 扩边'
                  : '确认模型超分'
                : edit.kind === 'slice'
                  ? `保存 ${selected} 张切片`
                  : '保存为新图'}
        </button>
        <Close disabled={busy} onClose={onClose} />
      </header>
      <div className="workshop-body" inert={busy} aria-busy={busy}>
        <div className="workshop-stage" ref={stage}>
          <div className="workshop-screen">
            <div
              className="workshop-fit"
              data-extend={!showOriginal && edit.kind === 'extend'}
              style={{
                width: `min(100%, ${(size.w * 100) / size.h}cqh)`,
                aspectRatio: `${size.w}/${size.h}`,
              }}
            >
              <Preview
                image={image}
                edit={
                  showOriginal || edit.kind === 'slice' || (remote && edit.kind === 'resize') ? null : edit
                }
                error={setError}
              />
              {!showOriginal && offset && (
                <div
                  className="workshop-protected"
                  aria-hidden="true"
                  style={{
                    left: `${(offset.x / size.w) * 100}%`,
                    top: `${(offset.y / size.h) * 100}%`,
                    width: `${(source.w / size.w) * 100}%`,
                    height: `${(source.h / size.h) * 100}%`,
                  }}
                />
              )}
              {!showOriginal &&
                edit.kind === 'slice' &&
                tiles.map((tile) => (
                  <label
                    key={tile.number}
                    className="workshop-tile"
                    htmlFor={id + tile.number}
                    aria-hidden="true"
                    data-selected={!edit.omitted.includes(tile.number)}
                    title={`切片 ${tile.number} · ${dimensions(tile)}`}
                    style={{
                      left: `${(tile.x / size.w) * 100}%`,
                      top: `${(tile.y / size.h) * 100}%`,
                      width: `${(tile.w / size.w) * 100}%`,
                      height: `${(tile.h / size.h) * 100}%`,
                    }}
                  >
                    <span>
                      <CheckIcon weight="bold" />
                      {tile.number}
                    </span>
                  </label>
                ))}
              {edit.kind === 'key' && (
                <Sampler image={image} pick={(color) => change({ ...edit, color })} error={setError} />
              )}
            </div>
          </div>
          <div className="workshop-status">
            <button type="button" aria-pressed={original} onClick={() => setOriginal(!original)}>
              <EyeIcon />
              {original ? '返回预览' : '查看原图'}
            </button>
            {!showOriginal && remote && (
              <span className="workshop-caption">
                {tool === 'extend' ? '斜纹区域由 AI 补画' : '仅预览构图，生成后查看细节'}
              </span>
            )}
            <span>
              {showOriginal
                ? `原图 · ${dimensions(source)}`
                : edit.kind === 'slice'
                  ? `${selected} 张 PNG`
                  : `${format} · ${dimensions(size)}`}
            </span>
          </div>
        </div>
        <aside className="workshop-panel" aria-label="图片参数">
          <div className="workshop-tools" role="group" aria-label="切换图片工具">
            {tools.map(([key, label, Icon]) => (
              <button
                type="button"
                key={key}
                aria-pressed={tool === key}
                onClick={() => {
                  setTool(key)
                  setError('')
                  setOriginal(false)
                }}
              >
                <Icon />
                {label}
              </button>
            ))}
          </div>
          <div className="workshop-settings" key={tool} data-tool={tool}>
            {edit.kind === 'resize' && (
              <ResizePanel
                source={source}
                edit={edit}
                change={change}
                factor={factor}
                setFactor={setFactor}
                manual={manual}
                setManual={setManual}
                model={model}
                switchMode={(enabled) => {
                  setModel(enabled)
                  if (enabled) {
                    const f = Number.isFinite(factor) && factor > 1 ? factor : 2
                    setFactor(f)
                    change({
                      ...edit,
                      locked: true,
                      size:
                        edit.locked && edit.size.w > source.w && edit.size.h > source.h
                          ? edit.size
                          : scaled(source, f),
                    })
                  } else setError('')
                }}
              />
            )}
            {edit.kind === 'slice' && (
              <SlicePanel source={source} edit={edit} change={change} tiles={tiles} id={id} />
            )}
            {remote && (
              <section className="workshop-model">
                {options.length ? (
                  <label className="workshop-field">
                    <strong>图像模型</strong>
                    <select
                      aria-label="图像模型"
                      value={channel?.id ?? ''}
                      onChange={(e) => {
                        choose({ ...choices, [action]: e.target.value })
                        setError('')
                      }}
                    >
                      {!channel && (
                        <option value="" disabled>
                          选择本次使用的图像模型
                        </option>
                      )}
                      {options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {modelName(c)} · {c.name}（{c.shared ? '共享' : '个人'}）
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p>
                    {tool === 'extend'
                      ? '需要支持蒙版编辑的图像模型，如 GPT Image 或 Nano Banana 3。'
                      : '连接图像模型后可提交超分，也可使用本地传统超分。'}
                  </p>
                )}
                {plan && typeof plan !== 'string' && (
                  <p>
                    {plan.mode === 'mask'
                      ? `工作图 ${plan.work!.width} × ${plan.work!.height}，只补画原图外的区域。`
                      : plan.mode === 'native'
                        ? `使用 ${plan.tier} 专用超分，保持原图比例。`
                        : `参考图重建 · ${plan.work ? `${plan.work.width} × ${plan.work.height}` : plan.tier}，文字与纹理可能变化。`}
                    {tool === 'resize' && '超出目标时缩小，未达目标时保留实际尺寸。'}
                  </p>
                )}
              </section>
            )}
            {edit.kind === 'extend' && (
              <ExtendPanel
                source={source}
                edit={edit}
                change={change}
                prompt={prompt}
                setPrompt={setPrompt}
              />
            )}
            {edit.kind === 'key' && (
              <KeyPanel
                source={source}
                edit={edit}
                change={change}
                pick={() => {
                  setOriginal(true)
                  stage.current
                    ?.querySelector<HTMLButtonElement>('.workshop-sampler')
                    ?.focus({ preventScroll: true })
                }}
              />
            )}
          </div>
          {(invalid || error) && (
            <p className="workshop-error" role="alert">
              <WarningCircleIcon />
              {invalid || error}
            </p>
          )}
          <div className="workshop-footer">
            <span>
              {needsSetup
                ? '未连接可用模型，不会发送图片。'
                : remote
                  ? '确认后发送原图，调用一次，可能计费。'
                  : '只保存当前工具的结果，原图不变。'}
            </span>
            <button
              type="button"
              title="重置当前工具"
              onClick={() => {
                const fresh = defaults(source)
                if (tool === 'extend') setPrompt('')
                if (tool === 'resize') {
                  setManual(false)
                  setFactor(fresh.resize.size.w / source.w)
                }
                change(fresh[tool])
              }}
            >
              <ArrowCounterClockwiseIcon />
              重置
            </button>
          </div>
        </aside>
      </div>
    </>
  )
}

function Close({ onClose, disabled }: { onClose: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="workshop-close"
      disabled={disabled}
      aria-label="关闭"
      title="关闭 (Esc)"
      onClick={onClose}
    >
      <XIcon />
    </button>
  )
}

function Session({ src, ...props }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [image, setImage] = useState<HTMLImageElement | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const opener = document.activeElement
    const modal = dialog.current!
    modal.showModal()
    return () => {
      modal.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const photo = new Image()
    photo.onload = () => {
      const { w, h } = sourceSize(photo)
      if (!w || !h || w > 24576 || h > 24576 || w * h > 64 * 1024 * 1024) {
        setError('原图尺寸超出处理范围，请换用较小的图片。')
      } else setImage(photo)
    }
    photo.onerror = () => setError('无法读取原图，请检查网络后重试。')
    photo.src = src
    return () => {
      photo.onload = photo.onerror = null
    }
  }, [src, attempt])
  useLayoutEffect(() => {
    if (image)
      dialog.current
        ?.querySelector<HTMLButtonElement>('.workshop-tools [aria-pressed="true"]')
        ?.focus({ preventScroll: true })
  }, [image])
  return (
    <dialog
      ref={dialog}
      className="workshop-dialog"
      aria-label="图片工具"
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!busy) props.onClose()
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {image ? (
        <Editor {...props} image={image} busy={busy} setBusy={setBusy} />
      ) : (
        <>
          <header className="workshop-header">
            <h2>图片工具</h2>
            <span className="workshop-name">{props.name}</span>
            <Close onClose={props.onClose} />
          </header>
          <div className="workshop-loading">
            {error ? (
              <>
                <p role="alert">{error}</p>
                <button
                  type="button"
                  onClick={() => {
                    setError('')
                    setAttempt(attempt + 1)
                  }}
                >
                  重新加载
                </button>
              </>
            ) : (
              <span role="status">正在读取原图…</span>
            )}
          </div>
        </>
      )}
    </dialog>
  )
}

export function ImageWorkshop(props: Props) {
  return <Session key={`${props.mode}:${props.src}`} {...props} />
}
