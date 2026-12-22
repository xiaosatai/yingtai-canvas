import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowsLeftRight,
  ArrowUpRight,
  CaretDown,
  Check,
  Checkerboard,
  Cpu,
  DiamondsFour,
  GearSix,
  LinkSimple,
  MagnifyingGlass,
  Minus,
  Plus,
  Shapes,
  SlidersHorizontal,
  Sparkle,
} from '@phosphor-icons/react'
import type { Channel, Recipe } from '../../shared/types.ts'
import { batchLimit, modelName } from '../../shared/image-options.ts'
import { matchesCatalogModel } from './channel-models.ts'
import {
  controls,
  issue,
  menuHint,
  pixelLabel,
  qualityNames,
  sizeText,
  thinkingNames,
  waiting,
  type Limits,
  type Thinking,
} from './drawing.ts'
import { Tool } from './ui.tsx'
import './drawing.css'

export type DrawingControls = {
  recipe: Recipe
  current: Channel
  choices: Channel[]
  limits: Limits
  photos: number
  scope: string
  locked: boolean
  change: (patch: Partial<Recipe>) => void
  choose: (channel: Channel) => void
  settings: () => void
  defaults: () => void
}
function Switch({
  label,
  value,
  change,
  disabled = false,
  hint,
}: {
  label: string
  value: boolean
  change: () => void
  disabled?: boolean
  hint?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      className="drawing-switch"
      aria-checked={value}
      aria-label={label}
      disabled={disabled}
      title={hint ?? label}
      onClick={change}
    >
      <i />
    </button>
  )
}
function ModelIcon({ c }: { c: Channel }) {
  return c.kind === 'preview' ? <Shapes /> : c.kind === 'gemini' ? <Sparkle /> : <Cpu />
}
function Models({ d, close }: { d: DrawingControls; close: () => void }) {
  const [query, filter] = useState('')
  const term = query.toLowerCase().trim()
  const result = d.choices.filter((c) =>
    matchesCatalogModel(c.model, `${c.name} ${c.model} ${modelName(c)}`, term),
  )
  return (
    <div className="drawing-menu model-menu float" role="dialog" aria-label="选择绘图模型">
      <div className="dm-heading row between">
        <strong>绘图模型</strong>
        <button
          onClick={() => {
            close()
            d.settings()
          }}
        >
          <GearSix />
          管理渠道
        </button>
      </div>
      {d.choices.length > 6 && (
        <label className="dm-search row">
          <MagnifyingGlass />
          <input
            aria-label="搜索模型和渠道"
            value={query}
            onChange={(e) => filter(e.target.value)}
            placeholder="搜索模型或渠道"
          />
        </label>
      )}
      <div className="dm-list">
        {['可用模型', '未连接 · 可预设参数'].map((group, index) => {
          const entries = result.filter((c) => waiting(c) === !!index)
          return entries.length ? (
            <section key={group}>
              <small>{group}</small>
              {entries.map((c) => (
                <button
                  key={c.id}
                  aria-pressed={d.current.id === c.id}
                  title={`${c.model} · ${c.name}`}
                  className="row model-row"
                  onClick={() => {
                    d.choose(c)
                    close()
                  }}
                >
                  <ModelIcon c={c} />
                  <span>
                    <strong>{modelName(c)}</strong>
                    <small>{menuHint(c)}</small>
                  </span>
                  {d.current.id === c.id ? <Check weight="bold" /> : waiting(c) ? <LinkSimple /> : null}
                </button>
              ))}
            </section>
          ) : null
        })}
        {!result.length && <p>没有匹配的模型，请更换关键词或添加渠道。</p>}
      </div>
    </div>
  )
}
const thinking = Object.keys(thinkingNames) as Thinking[]
function Levels({ d, close }: { d: DrawingControls; close?: () => void }) {
  const { current: c, recipe: r } = d
  const { qualities } = controls(c, d.limits, d.photos)
  const native = c.kind === 'gemini'
  const buttons = native
    ? thinking.map((t) => (
        <button
          key={t}
          type="button"
          aria-pressed={t === r.thinking}
          onClick={() => {
            d.change({ thinking: t })
            close?.()
          }}
        >
          {thinkingNames[t]}
          {close && <small>{t}</small>}
        </button>
      ))
    : qualities.map((q) => (
        <button
          type="button"
          key={q}
          aria-pressed={q === r.quality}
          title={q}
          onClick={() => {
            d.change({ quality: q })
            close?.()
          }}
        >
          {qualityNames[q]}
          {close && <small>{q}</small>}
        </button>
      ))
  return (
    <div
      role="group"
      aria-label={native ? '思考强度' : '绘图质量'}
      className={'dm-group levels ' + (buttons.length === 4 ? 'four' : 'three')}
    >
      {buttons}
    </div>
  )
}
function QuickLevel({ d, close }: { d: DrawingControls; close: () => void }) {
  return (
    <div className="drawing-menu level-menu float" role="dialog" aria-label="快捷画质设置">
      <strong>{d.current.kind === 'gemini' ? '思考强度' : '绘图质量'}</strong>
      <Levels d={d} close={close} />
      <small>
        {d.current.kind === 'preview'
          ? '调整绘制采样与细节，不会调用 AI。'
          : d.current.kind === 'gemini'
            ? '控制思考深度。请单独设置输出分辨率。'
            : '画质和像素尺寸分别设置。更高画质可能增加用时和费用。'}
      </small>
    </div>
  )
}
export function DrawingBar({
  d,
  options,
  run,
  busy,
  opened,
}: {
  d: DrawingControls
  options: () => void
  run: () => void
  busy: boolean
  opened: boolean
}) {
  const { current: c, recipe: r, limits, photos, change, locked } = d
  const { single, montage, transparent, preview, v21 } = controls(c, limits, photos)
  const pending = waiting(c),
    limit = batchLimit(r, limits.guest),
    reason = issue(c, r)
  const [menu, open] = useState<'model' | 'level'>(),
    host = useRef<HTMLDivElement>(null)
  const close = () => open(undefined)
  useEffect(() => {
    if (!menu) return
    function outside(e: PointerEvent) {
      if (!host.current?.contains(e.target as Node)) close()
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation()
        e.preventDefault()
        close()
        host.current?.querySelector<HTMLElement>('[aria-expanded=true]')?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', key, true)
    }
  }, [menu])
  const multiple = d.choices.filter((o) => o.model === c.model).length > 1
  const label = montage ? '仅拼版 · 非 AI' : modelName(c)
  const level =
    c.kind === 'gemini'
      ? `思考 ${thinkingNames[r.thinking ?? 'MEDIUM']}`
      : `${single ? '编码' : '画质'} ${qualityNames[r.quality ?? 'auto']}`
  const bgHint = !transparent
    ? single
      ? '单图调色保留源图透明度，不自动抠底'
      : '此模型不支持透明背景'
    : preview
      ? montage
        ? '拼版留白透明，导出 PNG'
        : '去掉试绘天空，保留风景主体，导出 PNG'
      : '输出带透明通道的 PNG'
  return (
    <>
      {(pending || reason || v21 || locked) && (
        <div className={'dm-status row ' + (reason ? 'warning' : '')}>
          <span>
            {locked
              ? '当前元素已锁定，解锁后可调参。'
              : reason ||
                (pending
                  ? `${label} 尚未连接，可先设参数。`
                  : 'Nano Banana 2.1 由画质决定清晰度，比例和格式可能被渠道忽略。')}
          </span>
          {pending && !locked && <button onClick={d.settings}>配置渠道</button>}
        </div>
      )}
      <div className="composer-actions draw-actions row" ref={host}>
        <button
          className="dm-trigger model-choice"
          disabled={locked}
          title={`选择绘图模型 · ${c.model} · ${c.name}`}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={menu === 'model'}
          onClick={() => open(menu === 'model' ? undefined : 'model')}
        >
          <ModelIcon c={c} />
          <span>
            <em>模型</em>
            {label}
            {multiple ? ` · ${c.name}` : ''}
          </span>
          <CaretDown />
        </button>
        <button
          className="dm-trigger level-choice"
          disabled={locked || (single && r.format === 'png')}
          title={single ? 'PNG 单图调色保留原始像素，JPEG 或 WebP 可选编码质量' : level}
          aria-haspopup="dialog"
          aria-expanded={menu === 'level'}
          onClick={() => open(menu === 'level' ? undefined : 'level')}
        >
          <span>{single && r.format === 'png' ? '无损调色' : level}</span>
          <CaretDown />
        </button>
        <button
          className="dm-trigger size-choice"
          onClick={() => {
            close()
            options()
          }}
          aria-pressed={opened}
          aria-label="生成参数"
          title={`比例、分辨率、格式和张数 · ${pixelLabel(c, r)}`}
        >
          <SlidersHorizontal />
          <span>{single ? `原比例 · ${r.tier}` : sizeText(r)}</span>
        </button>
        <button
          type="button"
          className="dm-trigger transparent-choice"
          role="switch"
          aria-label="透明背景"
          aria-checked={!!r.transparent}
          title={bgHint}
          disabled={locked || !transparent}
          onClick={() => {
            close()
            change({ transparent: !r.transparent })
          }}
        >
          <Checkerboard weight={r.transparent ? 'fill' : 'regular'} />
          <span>
            透明<em>背景</em>
          </span>
          {r.transparent && <Check weight="bold" />}
        </button>
        {!montage && (
          <div className="counter row" onPointerDown={close}>
            <Tool
              label="减少张数"
              disabled={locked || r.count <= 1}
              onClick={() => change({ count: r.count - 1 })}
            >
              <Minus />
            </Tool>
            <button
              title={`本次生成 ${r.count} 张，最多 ${limit} 张`}
              aria-label="设置生成张数"
              onClick={options}
            >
              {r.count} 张
            </button>
            <Tool
              label="增加张数"
              disabled={locked || r.count >= limit}
              onClick={() => change({ count: r.count + 1 })}
            >
              <Plus />
            </Tool>
          </div>
        )}
        <button
          className="btn solid run"
          disabled={busy || (!!reason && !pending)}
          onClick={() => {
            close()
            run()
          }}
          title={pending ? '配置该模型的渠道，未接入不会提交' : `Ctrl + Enter · ${montage ? 1 : r.count} 张`}
        >
          {busy ? '提交' : pending ? '连接模型' : montage ? '拼版' : preview ? '试绘' : '生成'}
          {pending ? <LinkSimple /> : <ArrowUpRight weight="bold" />}
        </button>
        {menu === 'model' && <Models d={d} close={close} />}
        {menu === 'level' && <QuickLevel d={d} close={close} />}
      </div>
    </>
  )
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="draw-section">
      <div className="row between">
        <h3>{title}</h3>
        {extra}
      </div>
      {children}
    </section>
  )
}
function PixelFields({ d }: { d: DrawingControls }) {
  const { recipe: r, current: c, change } = d
  const [snap, align] = useState(true),
    gpt = c.kind === 'openai'
  const value = r.pixels || pixelLabel(c, r).replace(' × ', 'x')
  const pair = /^\d+x\d+$/.test(value) ? value : '1536x1024'
  const [w, h] = pair.split('x')
  function update(index: number, raw: string) {
    const n = Number(raw)
    if (!n || !Number.isInteger(n) || n > 99999) return
    const dim = gpt && snap ? Math.ceil(n / 16) * 16 : n
    change({ pixels: index ? `${w}x${dim}` : `${dim}x${h}`, ratio: 'auto', autoScale: false, tier: '1K' })
  }
  return (
    <div className="pixel-fields">
      {gpt && (
        <div className="row between">
          <small>自定义像素</small>
          <label className="row">
            向上对齐 16 <Switch label="向上对齐 16" value={snap} change={() => align(!snap)} />
          </label>
        </div>
      )}
      <div className="px-pair row">
        {[w, h].map((v, i) => (
          <div key={i} className="px-unit row">
            {i === 1 && (
              <Tool
                label="交换宽高"
                onClick={() => change({ pixels: `${h}x${w}`, ratio: 'auto', autoScale: false, tier: '1K' })}
              >
                <ArrowsLeftRight />
              </Tool>
            )}
            <label>
              <span>{i ? 'H' : 'W'}</span>
              <input
                key={v}
                aria-label={i ? '输出高度' : '输出宽度'}
                type="number"
                defaultValue={v}
                min="1"
                max="99999"
                step={gpt && snap ? 16 : 1}
                onFocus={(e) => e.target.select()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.currentTarget.blur()
                  } else if (e.key === 'Escape') {
                    e.currentTarget.value = v
                    e.currentTarget.blur()
                  }
                }}
                onBlur={(e) => {
                  if (e.target.value !== v) update(i, e.target.value)
                  e.target.value = v
                }}
              />
            </label>
          </div>
        ))}
      </div>
      {issue(c, r) ? (
        <small role="alert" className="warning">
          {issue(c, r)}
        </small>
      ) : (
        r.pixels && (
          <small>
            {gpt ? '16 的倍数 · 长边 ≤ 3840 · 比例 ≤ 3:1' : '总像素 512² 至 2048² · 宽高比 1:8 至 8:1'}
          </small>
        )
      )}
    </div>
  )
}

function CountField({ d }: { d: DrawingControls }) {
  const { recipe: r, limits, change } = d,
    limit = batchLimit(r, limits.guest)
  return (
    <Section
      title="生成张数"
      extra={
        <label className="dm-total">
          自定
          <input
            key={r.count}
            type="number"
            aria-label="自定张数"
            min={1}
            max={limit}
            defaultValue={r.count}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
            onBlur={(e) => {
              const count = Math.round(Math.min(limit, Math.max(1, +e.currentTarget.value || 1)))
              e.currentTarget.value = String(count)
              change({ count })
            }}
          />
          张
        </label>
      }
    >
      <div className="dm-group five">
        {Array.from({ length: Math.min(limit, 10) }, (_, i) => (
          <button key={i} aria-pressed={r.count === i + 1} onClick={() => change({ count: i + 1 })}>
            {i + 1} 张
          </button>
        ))}
      </div>
      <small>
        {limit === 1
          ? '8K 每次只能生成 1 张'
          : limit === 2
            ? '4K 或自定义长边超过 2048，每次最多 2 张'
            : limits.guest
              ? '访客每批最多 8 张，登录后普通规格最多 15 张。'
              : '普通规格每批最多 15 张，按张请求并计费。'}
      </small>
    </Section>
  )
}
export function DrawingOptions({ d }: { d: DrawingControls }) {
  const { current: c, recipe: r, change, limits, scope, photos } = d
  const a = controls(c, limits, photos)
  const dim = pixelLabel(c, r),
    native = c.kind === 'gemini'
  function tier(t: Recipe['tier'] | 'auto') {
    change({
      tier: t === 'auto' ? '1K' : t,
      autoScale: t === 'auto',
      pixels: undefined,
      ratio: a.gpt && r.ratio === 'auto' ? '1:1' : r.ratio,
    })
  }
  function ratio(v: string) {
    change({ ratio: v, pixels: undefined, ...(v === 'auto' && a.gpt ? { tier: '1K', autoScale: true } : {}) })
  }
  const bgHint = a.single
    ? '单图调色保留原图透明度。'
    : !a.transparent
      ? '此模型不支持透明背景。'
      : a.preview
        ? a.montage
          ? '让图片周围与拼版间隙透明。'
          : '保留风景主体，天空区域透明。'
        : '开启后锁定 PNG 输出。'
  const presets = a.tiers.length + (a.autoScale ? 1 : 0) + (a.custom ? 1 : 0)
  return (
    <div className="draw-options">
      <div className="draw-context">
        <div className="row between">
          <strong>绘图模型</strong>
          <button onClick={d.settings} title="管理模型渠道">
            {waiting(c) ? '连接模型' : '渠道设置'}
          </button>
        </div>
        <select
          aria-label="绘图模型"
          disabled={d.locked}
          value={c.id}
          onChange={(e) => {
            const next = d.choices.find((o) => o.id === e.target.value)
            if (next) d.choose(next)
          }}
        >
          {!d.choices.some((o) => o.id === c.id) && (
            <option disabled value={c.id}>
              {modelName(c)} · 原渠道不可用
            </option>
          )}
          {[false, true].map((unbound) => {
            const entries = d.choices.filter((o) => waiting(o) === unbound)
            return entries.length ? (
              <optgroup key={String(unbound)} label={unbound ? '未连接 · 可预设参数' : '可用模型'}>
                {entries.map((o) => (
                  <option value={o.id} key={o.id}>
                    {modelName(o)}
                    {o.kind === 'preview' ? '' : ` · ${o.name}`}
                  </option>
                ))}
              </optgroup>
            ) : null
          })}
        </select>
        <small>
          {scope} ·{' '}
          {waiting(c)
            ? '当前仅预设参数'
            : c.kind === 'preview'
              ? '不调用 AI'
              : c.shared
                ? '共享渠道'
                : '个人渠道'}
        </small>
      </div>
      <fieldset disabled={d.locked}>
        <Section
          title={native ? '思考强度' : a.single ? '编码质量' : '绘图质量'}
          extra={<small>{native ? r.thinking : a.single && r.format === 'png' ? 'PNG' : r.quality}</small>}
        >
          {a.single && r.format === 'png' ? <small>PNG 单图调色使用无损输出。</small> : <Levels d={d} />}
          {a.v21 && <small>该渠道通常最高输出 2K（选「高」），尺寸与格式以实际返回为准。</small>}
          {a.preview && !a.single && <small>控制本地采样细节，不调用 AI。</small>}
        </Section>
        <Section
          title={a.single ? '输出长边上限' : '分辨率'}
          extra={<small>{a.single ? '保持原比例' : dim}</small>}
        >
          <div
            className={
              'dm-group ' +
              (presets === 5 ? 'five' : presets === 4 ? 'four' : presets === 3 ? 'three' : 'two')
            }
          >
            {a.tiers.map((t) => (
              <button
                key={t}
                aria-pressed={!r.autoScale && !r.pixels && t === r.tier}
                onClick={() => tier(t)}
              >
                {t}
              </button>
            ))}
            {a.autoScale && (
              <button aria-label="自动分辨率" aria-pressed={!!r.autoScale} onClick={() => tier('auto')}>
                自动
              </button>
            )}
            {a.custom && (
              <button
                aria-pressed={!!r.pixels}
                onClick={() =>
                  change({
                    pixels:
                      r.pixels ||
                      (/^[0-9]+ × [0-9]+$/.test(dim) && (!native || r.tier === '1K')
                        ? dim.replace(' × ', 'x')
                        : '1536x1024'),
                    tier: '1K',
                    ratio: 'auto',
                    autoScale: false,
                  })
                }
              >
                自定
              </button>
            )}
          </div>
          {a.custom && (a.gpt || r.pixels) && <PixelFields d={d} />}
          {a.banana && !limits.allow8k && <small>当前服务器最高开放 4K。</small>}
        </Section>
        {!a.single && (
          <Section
            title="画面比例"
            extra={
              r.pixels ? (
                <small>选比例可退出自定</small>
              ) : (
                <small>
                  {a.preview && r.ratio === 'auto' ? '默认 3:2' : r.ratio === 'auto' ? '由模型决定' : r.ratio}
                </small>
              )
            }
          >
            <div className={'draw-ratios ' + (a.banana ? 'wide-grid' : '')}>
              {a.ratios.map((v) => {
                const [w, h] = v.split(':').map(Number)
                return (
                  <button
                    key={v}
                    aria-pressed={!r.pixels && r.ratio === v}
                    aria-label={v === 'auto' ? '自动比例' : v}
                    title={v === 'auto' ? '自动比例' : pixelLabel(c, { ...r, pixels: undefined, ratio: v })}
                    onClick={() => ratio(v)}
                  >
                    <span>
                      {v === 'auto' ? (
                        <DiamondsFour />
                      ) : (
                        <i
                          style={{
                            width: Math.max(4, (w * 21) / Math.max(w, h)),
                            height: Math.max(4, (h * 21) / Math.max(w, h)),
                          }}
                        />
                      )}
                    </span>
                    {v === 'auto' ? '自动' : v}
                  </button>
                )
              })}
            </div>
          </Section>
        )}
        <Section
          title="透明背景"
          extra={
            <Switch
              label="输出透明背景"
              disabled={!a.transparent}
              value={!!r.transparent}
              hint={bgHint}
              change={() => change({ transparent: !r.transparent })}
            />
          }
        >
          <small>{bgHint}</small>
        </Section>
        <Section title="输出格式">
          <div className="dm-group">
            {a.formats.map((f) => (
              <button
                key={f}
                aria-pressed={f === r.format}
                disabled={r.transparent && f !== 'png'}
                onClick={() => change({ format: f })}
              >
                {f.toUpperCase()}
              </button>
            ))}
          </div>
        </Section>
        {native && (
          <Section
            title="联网搜索"
            extra={
              <Switch label="联网搜索" value={!!r.search} change={() => change({ search: !r.search })} />
            }
          >
            <small>允许模型搜索网页，可能产生额外费用。</small>
          </Section>
        )}
        {a.montage ? <small>多图试绘按顺序拼成 1 张，不会融合图像。</small> : <CountField d={d} />}
        <button className="btn dm-default" onClick={d.defaults} disabled={!!issue(c, r)}>
          设为画板与新建画板的默认参数
        </button>
      </fieldset>
    </div>
  )
}
