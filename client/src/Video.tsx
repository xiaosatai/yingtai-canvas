import { useEffect, useRef, useState } from 'react'
import { ArrowUp, DownloadSimple, Plus, VideoCamera, PlugsConnected } from '@phosphor-icons/react'
import type { Channel, Item, Job, VideoDraft } from '../../shared/types.ts'
import type { ImageOptions } from '../../shared/video-relay.ts'
import {
  videoDefaults,
  videoModels,
  videoProfileOf,
  fullSeedance,
  needsVideoLinks,
  videoBindingIssue,
  videoSpec,
  videoTitle,
} from '../../shared/video.ts'
import { api, asset, message } from './api.ts'
import type { RunInput } from './batch.ts'
import { settingsSummary } from './drawing.ts'
import { ReferenceTray, type RefControl } from './References.tsx'
import { Dialog, Tool } from './ui.tsx'
import { matchingVideoChannel } from './video-input.ts'
import './video.css'

const soraGroup = (seconds: number) => ([4, 8, 12].includes(seconds) ? '官转' : '逆向')
const roleFor = (mode: VideoDraft['mode'] | undefined, i: number) =>
  mode === 'last' ? '尾帧' : mode === 'frames' ? (i === 0 ? '首帧' : '尾帧') : `图${i + 1}`

export function VideoComposer({
  frame,
  spec,
  refs,
  channels,
  autoLinks,
  update,
  connect,
  pick,
  run,
  busy,
  job,
  tasks,
}: {
  frame: Item
  spec: VideoDraft
  refs: RefControl
  channels: Channel[]
  autoLinks: boolean
  update: (spec: VideoDraft, prompt?: string) => void
  connect: () => void
  pick: () => void
  run: () => void
  busy: boolean
  job?: Job
  tasks: () => void
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  const modelSelect = useRef<HTMLSelectElement>(null)
  const text = frame.prompt ?? ''
  const channel = matchingVideoChannel(channels, spec)
  const profile = videoProfileOf(spec)
  const stale = !!spec.channel && !channel
  const changed = stale && channels.some((c) => c.id === spec.channel)
  const unbound = `new:${spec.model}`
  const locked = !!frame.locked || !!refs.picking
  const paramsLocked = locked || stale || !profile
  const hasWords = refs.sources.some((i) => i.text?.trim())
  const local = refs.sources.filter((i) => i.media).length
  const images = local || spec.linkCount || 0
  const limits = videoSpec(profile ?? spec.model, spec, images)
  const viaLinks = !!channel && needsVideoLinks(channel)
  const standalone = viaLinks && !local
  const forcedRatio = !!profile && fullSeedance(profile) && images > 0 && spec.mode === 'frames'
  const h3 = profile === 'minimax-h3-特惠'
  const invalidMode =
    (spec.mode === 'last'
      ? !h3 || images !== 1
      : spec.mode === 'frames'
        ? !limits.frames
        : !limits.references) || !!(local && spec.linkCount)
  const invalidTime = !limits.seconds.includes(spec.seconds)
  const invalidSize = !limits.resolutions.includes(spec.resolution)
  const invalidRatio = !forcedRatio && !limits.ratios.includes(spec.ratio)
  const binding = channel && videoBindingIssue(channel)
  const hint =
    binding ||
    (invalidTime
      ? `原时长 ${spec.seconds} 秒不适用，请重新选择。`
      : invalidMode || invalidSize || invalidRatio
        ? '原规格不适用，请重新选择标出的参数。'
        : images && viaLinks
          ? autoLinks && local && !spec.linkCount
            ? '提交时自动转发画板参考图，无需填写直链。'
            : '确认时填写每张图片的公网 HTTPS 直链，不会上传本地原图。'
          : profile?.startsWith('veo3.1')
            ? 'Veo 请用英文描述，固定生成 8 秒。'
            : profile?.startsWith('sora-2')
              ? `当前时长适用于${soraGroup(spec.seconds)}分组；请先核对渠道，首帧将等比补边。`
              : standalone
                ? '可在「文生视频」中改选直链参考。'
                : '')
  const missing = videoModels.filter((model) => !channels.some((c) => c.model === model))
  const canSelect = !channel && channels.some((c) => c.model === spec.model)
  const unavailable = () => {
    if (canSelect) modelSelect.current?.focus()
    else connect()
  }
  function mention(label: string) {
    const el = area.current
    if (!el || locked) return
    const { selectionStart: start, selectionEnd: end } = el
    const next = text.slice(0, start) + label + text.slice(end)
    if (next.length > 8000) return
    update(spec, next)
    el.focus()
    requestAnimationFrame(() => el.setSelectionRange(start + label.length, start + label.length))
  }
  return (
    <section className="composer float video-composer" aria-label="视频生成参数">
      <ReferenceTray refs={refs} mention={mention} />
      <div className="entry row">
        <Tool label="导入图片作为视频参考" className="insert" disabled={locked || busy} onClick={pick}>
          <Plus />
        </Tool>
        <textarea
          ref={area}
          id="instruction"
          rows={2}
          aria-label="视频描述"
          maxLength={8000}
          disabled={locked}
          value={text}
          placeholder={
            hasWords ? '已引用文字，可补充动作、运镜或节奏…' : '描述画面如何变化，或连接画布上的文字…'
          }
          onChange={(e) => update(spec, e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              (e.ctrlKey || e.metaKey) &&
              !e.nativeEvent.isComposing &&
              !busy &&
              !job
            ) {
              e.preventDefault()
              if (channel) run()
              else unavailable()
            }
          }}
        />
      </div>
      <div className="composer-actions video-controls">
        <label className="video-channel" title={channel ? `${channel.name} · ${channel.model}` : spec.model}>
          <VideoCamera size={18} />
          <select
            ref={modelSelect}
            aria-label="视频模型"
            aria-describedby={stale || spec.videoProfile ? 'video-profile-notice' : undefined}
            value={channel?.id ?? (stale ? 'stale' : unbound)}
            disabled={locked}
            onChange={(e) => {
              const id = e.target.value
              if (id.startsWith('new:')) {
                const model = id.slice(4)
                update(videoDefaults(undefined, { ...spec, model, videoProfile: undefined }, local))
              } else {
                const next = channels.find((c) => c.id === id)
                if (next) update(videoDefaults(next, spec, local))
              }
            }}
          >
            {stale ? (
              <option disabled value="stale">
                {videoTitle(spec.model)} · {changed ? '规格已变更' : '原渠道不可用'}
              </option>
            ) : !channel && !missing.includes(spec.model) ? (
              <option disabled value={unbound}>
                {videoTitle(spec.model)} · 请选择渠道
              </option>
            ) : null}
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {videoTitle(c.model)}
                {c.videoProfile ? ` · ${videoTitle(c.videoProfile)}` : ''}
                {channels.some((a) => a !== c && a.model === c.model) ? ` · ${c.name}` : ''}
              </option>
            ))}
            {!!missing.length && (
              <optgroup label="待连接">
                {missing.map((id) => (
                  <option key={id} value={`new:${id}`}>
                    {videoTitle(id)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <select
          aria-label="参考模式"
          disabled={
            paramsLocked ||
            (!invalidMode &&
              !standalone &&
              (!limits.references || !limits.frames || !images) &&
              !spec.linkCount)
          }
          value={spec.linkCount ? `${spec.mode}:${spec.linkCount}` : spec.mode}
          onChange={(e) => {
            const [mode, count] = e.target.value.split(':')
            update({
              ...spec,
              mode: mode as VideoDraft['mode'],
              linkCount: count ? Number(count) : undefined,
            })
          }}
        >
          {invalidMode && (
            <option disabled value={spec.linkCount ? `${spec.mode}:${spec.linkCount}` : spec.mode}>
              重选用途
            </option>
          )}
          {!!limits.references && (local || spec.mode !== 'frames' || !!spec.linkCount || !limits.frames) && (
            <option value="reference">
              {local ? '图片参考' : limits.required ? '需参考图' : '文生视频'}
            </option>
          )}
          {!!limits.frames &&
            (local || !limits.references || (!spec.linkCount && spec.mode === 'frames')) && (
              <option value="frames">
                {!local ? '文生视频' : local === 1 || limits.frames === 1 ? '首帧' : '首尾帧'}
              </option>
            )}
          {h3 && local === 1 && <option value="last">仅尾帧</option>}
          {standalone && (
            <optgroup label="公网 HTTPS 图片">
              {!!limits.frames && <option value="frames:1">直链首帧</option>}
              {h3 && <option value="last:1">直链尾帧</option>}
              {limits.frames === 2 && <option value="frames:2">直链首尾帧</option>}
              {Array.from({ length: limits.references }, (_, i) => (
                <option value={`reference:${i + 1}`} key={i}>
                  直链参考 {i + 1} 张
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <select
          aria-label="视频画幅"
          disabled={paramsLocked || forcedRatio}
          value={spec.ratio}
          onChange={(e) => update({ ...spec, ratio: e.target.value })}
        >
          {invalidRatio && (
            <option value={spec.ratio} disabled>
              重选画幅
            </option>
          )}
          {(forcedRatio ? [spec.ratio] : limits.ratios).map((r) => (
            <option key={r} value={r}>
              {forcedRatio ? '随首帧' : r === 'adaptive' ? '自适应' : r}
            </option>
          ))}
        </select>
        <select
          aria-label="视频清晰度"
          disabled={paramsLocked || (!invalidSize && limits.resolutions.length === 1)}
          value={spec.resolution}
          onChange={(e) => update({ ...spec, resolution: e.target.value as VideoDraft['resolution'] })}
        >
          {invalidSize && (
            <option value={spec.resolution} disabled>
              重选规格
            </option>
          )}
          {limits.resolutions.map((r) => (
            <option key={r} value={r}>
              {r === '4k' ? '4K' : r}
            </option>
          ))}
        </select>
        <select
          aria-label="视频时长"
          disabled={paramsLocked || (!invalidTime && limits.seconds.length === 1)}
          value={spec.seconds}
          onChange={(e) => update({ ...spec, seconds: Number(e.target.value) })}
        >
          {invalidTime && (
            <option disabled value={spec.seconds}>
              选时长
            </option>
          )}
          {profile?.startsWith('sora-2')
            ? ['官转', '逆向'].map((group) => (
                <optgroup key={group} label={`${group}分组`}>
                  {limits.seconds
                    .filter((n) => soraGroup(n) === group)
                    .map((n) => (
                      <option value={n} key={n}>
                        {n} 秒
                      </option>
                    ))}
                </optgroup>
              ))
            : limits.seconds.map((n) => (
                <option value={n} key={n}>
                  {n} 秒
                </option>
              ))}
        </select>
        {job ? (
          <button className="btn solid run" onClick={tasks}>
            {job.progress === undefined ? '排队中' : `生成 ${job.progress}%`}
          </button>
        ) : (
          <button className="btn solid run" disabled={busy || locked} onClick={channel ? run : unavailable}>
            {channel ? (
              <>
                生成视频
                <ArrowUp />
              </>
            ) : (
              <>
                <PlugsConnected />
                {canSelect ? '选择渠道' : stale ? '管理渠道' : '连接模型'}
              </>
            )}
          </button>
        )}
      </div>
      {(stale || spec.videoProfile || hint) && (
        <small className="video-profile-notice" id="video-profile-notice" role="status">
          {stale
            ? '原视频渠道不可用或兼容规格已变更。参数已保留，请从模型列表重新选择。'
            : [spec.videoProfile && `兼容规格：${videoTitle(spec.videoProfile)}`, hint]
                .filter(Boolean)
                .join(' · ')}
        </small>
      )}
    </section>
  )
}

export type VideoReview = { channel: Channel; input: RunInput; retry?: boolean }
export function ConfirmVideo({
  review,
  onRelay,
  configure,
  close,
  send,
  fail,
}: {
  review: VideoReview
  onRelay: (relay: ImageOptions['videoRelay']) => void
  configure?: () => void
  close: () => void
  send: (body: RunInput, urls?: string[], revision?: number) => Promise<unknown>
  fail: (e: unknown) => void
}) {
  const [busy, setBusy] = useState(false)
  const { channel, input, retry } = review
  const profile = videoProfileOf(channel)!
  const linked = needsVideoLinks(channel) && input.refs.length > 0 && !input.video?.linkCount
  const [options, setOptions] = useState<ImageOptions>()
  const [problem, setProblem] = useState('')
  // Snapshot the actual destination at confirmation, even when another admin changed it
  // after boot. Never flip an existing manual retry into an upload of a different picture.
  useEffect(() => {
    if (!linked) return
    let closed = false
    void api<ImageOptions>('/image-options').then(
      (snapshot) => {
        if (closed) return
        setOptions(snapshot)
        onRelay(snapshot.videoRelay)
      },
      () => {
        if (!closed) setProblem('无法确认参考图发送方式，请返回修改后重试。')
      },
    )
    return () => {
      closed = true
    }
  }, [linked, onRelay])
  const checking = linked && !options
  const relay = options?.videoRelay
  const [useManual, setManual] = useState(false)
  const manual =
    input.video?.linkCount ?? (linked && !checking && (!relay || useManual) ? input.refs.length : 0)
  const [urls, setUrls] = useState<string[]>(() =>
    Array(input.video?.linkCount ?? input.refs.length).fill(''),
  )
  const valid =
    !checking &&
    (!manual ||
      urls.every((raw) => {
        if (!/^https:\/\//i.test(raw) || /[\s\\#]/.test(raw) || !URL.canParse(raw)) return false
        const url = new URL(raw)
        return (
          !url.port &&
          !url.username &&
          !url.password &&
          /\.[a-z]{2,63}$/.test(url.hostname) &&
          !/(?:^|\.)(?:localhost|local|internal|home|lan|arpa|onion|invalid|test|example|example\.(?:com|net|org))$/.test(
            url.hostname,
          )
        )
      }))
  const follows = fullSeedance(profile) && input.video?.mode === 'frames' && !!(input.refs.length || manual)
  return (
    <Dialog
      title={retry ? '重新提交视频？' : '确认生成视频'}
      onClose={() => {
        if (!busy) close()
      }}
    >
      <div className="video-review fields">
        <div>
          <strong title={channel.model}>
            {videoTitle(channel.model)} · {channel.name}
          </strong>
          <small>{settingsSummary(input, follows)}</small>
        </div>
        {!!input.refs.length && (
          <div className="row">
            {input.refs.map((id, i) => (
              <figure key={i}>
                <img src={asset(id, 'thumb')} alt={`图${i + 1}`} />
                <figcaption>{roleFor(input.video?.mode, i)}</figcaption>
              </figure>
            ))}
          </div>
        )}
        <p>{input.prompt}</p>
        {checking ? (
          !problem && <small role="status">正在确认参考图发送方式…</small>
        ) : manual > 0 ? (
          <div className="video-links">
            <div className="row between">
              <strong>参考图直链</strong>
              {relay ? (
                <button type="button" className="soft" disabled={busy} onClick={() => setManual(false)}>
                  恢复自动转发
                </button>
              ) : (
                linked &&
                configure && (
                  <button type="button" className="soft" disabled={busy} onClick={configure}>
                    设置自动转发
                  </button>
                )
              )}
            </div>
            <small>
              {input.refs.length ? '上图仅用于核对顺序，实际发送下方链接。' : ''}
              {linked && !relay && !configure ? '可联系管理员开启自动转发。' : ''}
              请使用有权分享、无需登录的公网 HTTPS 图片。链接不保存到画板或历史。
            </small>
            <div>
              {urls.map((url, i) => {
                const role = roleFor(input.video?.mode, i)
                return (
                  <label key={i}>
                    {role}
                    <input
                      type="url"
                      placeholder="https://…"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={`${role} HTTPS 直链`}
                      maxLength={8192}
                      disabled={busy}
                      value={url}
                      onChange={(e) => setUrls(urls.map((v, n) => (n === i ? e.target.value.trim() : v)))}
                    />
                  </label>
                )
              })}
            </div>
            {!valid && urls.every(Boolean) && (
              <small role="alert">请使用公网 HTTPS 域名，不能含用户名、密码或片段。</small>
            )}
          </div>
        ) : relay ? (
          <div className="video-relay-note">
            <strong>
              自动转发 {input.refs.length} 张参考图 ·{' '}
              {relay.mode === 'object' ? '私有对象存储' : '公司 HTTPS 入口'}
            </strong>
            <small>
              {relay.mode === 'object'
                ? '确认后上传图片副本，向模型发送有效期 15 分钟的签名链接。任务结束后自动清理副本。'
                : '确认后向模型发送图片副本的临时链接。任务结束即撤销，最长 15 分钟。'}
            </small>
            <button type="button" className="relay-switch" disabled={busy} onClick={() => setManual(true)}>
              本次改用手动直链
            </button>
          </div>
        ) : null}
        {fullSeedance(profile) && input.video?.mode === 'reference' && !!(input.refs.length || manual) && (
          <small>请用 @image1、@image2 等按顺序引用图片。</small>
        )}
        {input.video?.videoProfile ? (
          <small>自定义型号按所示兼容规格提交。请先核对渠道支持的时长和图片用法。</small>
        ) : profile.startsWith('grok-imagine-video') ? (
          <small>Grok 使用兼容字段，请先确认渠道支持这些参数。</small>
        ) : profile.startsWith('sora-2') ? (
          <small>
            该时长适用于{soraGroup(input.video!.seconds)}分组。请先核对渠道，首帧等比补边，不裁切。
          </small>
        ) : null}
        <div className="subtle">
          所选渠道可能按秒或按次{retry ? '再次' : ''}计费。停止等待不代表上游取消或退款。
        </div>
        {problem && <small role="alert">{problem}</small>}
        <div className="row end">
          <button className="soft" disabled={busy} onClick={close}>
            返回修改
          </button>
          <button
            className="btn solid"
            disabled={busy || !valid}
            onClick={async () => {
              if (busy || !valid) return
              setBusy(true)
              setProblem('')
              try {
                await send(
                  {
                    ...input,
                    videoConfirmed: true,
                    video: manual ? { ...input.video!, linkCount: manual } : input.video,
                  },
                  manual ? urls : undefined,
                  manual ? undefined : relay?.revision,
                )
                close()
              } catch (e) {
                setProblem(message(e))
                fail(e)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? '正在提交…' : '确认并提交'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

export function VideoPlayer({ item, close }: { item: Item; close: () => void }) {
  const [error, failed] = useState(false)
  return (
    <Dialog title="播放视频" onClose={close}>
      <video
        className="video-player"
        src={asset(item.media!)}
        poster={asset(item.media!, 'thumb')}
        controls
        autoPlay
        playsInline
        onError={() => failed(true)}
      />
      <div className="row between">
        <small>{error ? '浏览器无法解码，可下载原片播放。' : item.name}</small>
        <a className="btn solid" href={asset(item.media!, 'download')} download>
          <DownloadSimple />
          下载 MP4
        </a>
      </div>
    </Dialog>
  )
}
