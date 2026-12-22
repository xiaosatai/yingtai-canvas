import { useState } from 'react'
import { ArrowDown, ArrowUp, Check, LinkSimple, Plus, Sparkle, Stack, Trash } from '@phosphor-icons/react'
import type { Channel, Item, Media } from '../../shared/types.ts'
import { asset, message } from './api.ts'
import { nano, waiting } from './drawing.ts'
import { Dialog, Tool } from './ui.tsx'
import './layer-form.css'

type Props = {
  source: Item
  meta?: Media
  previous?: string[]
  channels: Channel[]
  current: Channel
  close: () => void
  configure: () => void
  submit: (channel: Channel, names: string[]) => Promise<void>
}
const suggestions = ['主体', '文字', '阴影', '道具', '标志', '装饰']

export function LayerForm({ source, meta, previous, channels, current, close, configure, submit }: Props) {
  const options = channels.filter((c) => nano(c) && !waiting(c))
  const [selected, choose] = useState(current.id),
    [auto, detect] = useState(true),
    [layers, set] = useState(previous?.length ? previous : ['主体', '文字', '阴影'])
  const [busy, wait] = useState(false),
    [error, fail] = useState('')
  const channel = options.find((c) => c.id === selected) ?? (options.length === 1 ? options[0] : undefined)
  const names = layers.map((s) => s.trim())
  const invalid = auto
    ? ''
    : names.some((s) => !s)
      ? '请填写每个前景的名称，或删除空行。'
      : new Set(names).size !== names.length
        ? '请用不同名称区分各个前景。'
        : ''
  function move(i: number, d: number) {
    const next = layers.slice()
    next.splice(i + d, 0, ...next.splice(i, 1))
    set(next)
  }
  async function confirm() {
    if (busy || invalid || !channel) return
    wait(true)
    fail('')
    try {
      await submit(channel, auto ? [] : names)
      close()
    } catch (e) {
      fail(message(e))
      wait(false)
    }
  }
  return (
    <Dialog title="图片分层" onClose={close}>
      <div className="split-form">
        <section className="split-source">
          <img src={asset(source.media!)} alt={source.name} />
          <strong title={source.name}>{source.name}</strong>
          <small>{meta ? `${meta.width} × ${meta.height} · ` : ''}仅使用这张原图</small>
          <p>在原图旁创建图层组。每层是一张独立的 PNG，原图保持不变。</p>
        </section>
        <fieldset disabled={busy}>
          <div className="split-brand row">
            <Sparkle weight="duotone" />
            <strong>Nano Banana 3</strong>
            <small>2K · PNG</small>
          </div>
          {options.length ? (
            <label className="field">
              分层渠道
              <select value={channel?.id ?? ''} onChange={(e) => choose(e.target.value)}>
                {!channel && (
                  <option value="" disabled>
                    请选择本次使用的渠道
                  </option>
                )}
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} · {o.shared ? '共享' : '个人'}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>尚未连接香蕉 3。可以先设置分层方式，配置渠道后再提交。</p>
          )}
          <div role="group" aria-label="分层方式" className="segmented">
            <button aria-pressed={auto} onClick={() => detect(true)}>
              自动识别
            </button>
            <button aria-pressed={!auto} onClick={() => detect(false)}>
              指定图层
            </button>
          </div>
          {auto ? (
            <div className="split-auto">
              <Stack size={24} weight="duotone" />
              <div>
                <strong>由模型识别 2–6 层</strong>
                <p>生成一张补全遮挡区域的背景，主体、文字等前景分别保留透明区域。文字层为位图。</p>
              </div>
            </div>
          ) : (
            <>
              <div className="row between">
                <small>由底到顶 · 含背景共 {1 + layers.length} 层</small>
                <button
                  className="split-add row"
                  disabled={layers.length >= 5}
                  onClick={() => set([...layers, ''])}
                >
                  <Plus />
                  添加前景
                </button>
              </div>
              <div className="split-list">
                <div className="row">
                  <b>1</b>
                  <span>背景板</span>
                  <small>固定 · 不透明</small>
                </div>
                {layers.map((layer, i) => (
                  <div className="row" key={i}>
                    <b>{i + 2}</b>
                    <input
                      aria-label={`前景 ${i + 1}`}
                      placeholder="描述要分出的元素"
                      value={layer}
                      maxLength={40}
                      onChange={(e) => set(layers.map((x, n) => (n === i ? e.target.value : x)))}
                    />
                    <Tool label={`前景 ${i + 1} 向前移`} disabled={i === 0} onClick={() => move(i, -1)}>
                      <ArrowUp />
                    </Tool>
                    <Tool
                      label={`前景 ${i + 1} 向后移`}
                      disabled={i === layers.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown />
                    </Tool>
                    <Tool
                      label={`删除前景 ${i + 1}`}
                      disabled={layers.length === 1}
                      onClick={() => set(layers.filter((_, n) => n !== i))}
                    >
                      <Trash />
                    </Tool>
                  </div>
                ))}
              </div>
              <div className="split-suggestions row wrap">
                {suggestions
                  .filter((s) => !names.includes(s))
                  .map((s) => (
                    <button
                      key={s}
                      disabled={layers.length >= 5 && !names.includes('')}
                      onClick={() => {
                        const i = names.indexOf('')
                        set(i < 0 ? [...layers, s] : layers.map((v, j) => (i === j ? s : v)))
                      }}
                    >
                      ＋{s}
                    </button>
                  ))}
              </div>
            </>
          )}
          {(invalid || error) && (
            <p className="warning" role="alert">
              {invalid || error}
            </p>
          )}
        </fieldset>
        <div className="split-footer row between">
          <small>确认提交后才会向所选渠道发送原图，可能按输出层数计费。</small>
          {options.length ? (
            <button
              className="btn solid"
              disabled={busy || !!invalid || !channel}
              onClick={() => void confirm()}
            >
              <Check />
              {busy ? '正在提交…' : '确认分层'}
            </button>
          ) : (
            <button className="btn solid" onClick={configure}>
              <LinkSimple />
              连接香蕉 3
            </button>
          )}
        </div>
      </div>
    </Dialog>
  )
}
