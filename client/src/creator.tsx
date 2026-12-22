import { useEffect, useState } from 'react'
import { CursorClick, Plus, X, BookBookmark, WarningCircle, ArrowsOut } from '@phosphor-icons/react'
import type { Job, JobInput, Recipe } from '../../shared/types.ts'
import { referenceLimit } from '../../shared/image-options.ts'
import { fullSeedance } from '../../shared/video.ts'
import { DrawingBar, type DrawingControls } from './DrawingOptions.tsx'
import { jobCategory, mediaCategory, settingsSummary } from './drawing.ts'
import { ReferenceTray, type RefControl } from './References.tsx'
import { api, asset } from './api.ts'
import { Tool } from './ui.tsx'

export const active = (job: Job) => ['pending', 'running'].includes(job.status)
type ComposerProps = {
  drawing: DrawingControls
  set: (r: Recipe) => void
  opened: boolean
  refs: RefControl
  pick: () => void
  prompts: () => void
  options: () => void
  run: () => void
  busy: boolean
  pending: number
  tasks: () => void
}
export function Composer({
  drawing,
  set,
  opened,
  refs,
  pick,
  prompts,
  options,
  run,
  busy,
  pending,
  tasks,
}: ComposerProps) {
  const { recipe: r, current: c } = drawing,
    preview = c.kind === 'preview'
  const images = refs.sources.filter((i) => i.media)
  const tooMany = images.length > referenceLimit(c) || refs.sources.length > 16
  const montage = preview && images.length > 1
  const help = montage
    ? '可先写下构思，选择 AI 模型后生效。当前仅按编号拼版。'
    : preview
      ? images.length
        ? '试试「暖色」「黑白」或「复古」，调整参考图色调'
        : '输入「海边的落日」试绘风景，或连接 AI 模型'
      : images.length
        ? '描述希望对选中图片做的修改…'
        : '描述你想要的画面…'
  return (
    <div
      className="composer float"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          ;(e.target as HTMLElement).blur()
        }
      }}
    >
      {pending > 0 && (
        <button className="running" onClick={tasks}>
          <span className="pulse" />
          {pending} 个任务进行中，查看进度
        </button>
      )}
      <ReferenceTray
        refs={refs}
        mention={(token) => {
          const el = document.querySelector<HTMLTextAreaElement>('#instruction')!
          const pos = el.selectionStart
          set({
            ...r,
            prompt: (r.prompt.slice(0, pos) + token + r.prompt.slice(el.selectionEnd)).slice(0, 8000),
          })
          requestAnimationFrame(() => {
            el.focus()
            el.setSelectionRange(pos + token.length, pos + token.length)
          })
        }}
      />
      <div className="entry row">
        <Tool label="上传参考图" className="insert" onClick={pick} disabled={!!refs.picking}>
          <Plus />
        </Tool>
        {!refs.sources.length && !refs.picking && !refs.target?.draft && (
          <button className="pick-start row" title="按顺序点选画布上的参考图" onClick={refs.begin}>
            <CursorClick />
            选参考
          </button>
        )}
        <textarea
          aria-label="创作描述"
          rows={2}
          maxLength={8000}
          id="instruction"
          value={r.prompt}
          readOnly={drawing.locked}
          onChange={(e) => set({ ...r, prompt: e.target.value })}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.nativeEvent.isComposing &&
              (e.ctrlKey || e.metaKey) &&
              !busy &&
              !refs.picking &&
              !tooMany
            ) {
              e.preventDefault()
              run()
            }
          }}
          placeholder={help}
        />
        <Tool label="提示词库" onClick={prompts}>
          <BookBookmark />
        </Tool>
      </div>
      {tooMany && (
        <div className="warning row" role="alert">
          <WarningCircle />
          当前模型最多 {referenceLimit(c)} 张图片、16 项输入，请调整参考或切换模型
        </div>
      )}
      <DrawingBar
        d={drawing}
        options={options}
        run={run}
        busy={busy || tooMany || !!refs.picking}
        opened={opened}
      />
    </div>
  )
}
export type TextPreset = { id: string; title: string; text: string }
const presets = [
  '橘红色的落日，层叠的山峦与平静的海面',
  '月夜下的松林，深蓝色的远山，细腻的纸张纹理',
  '柔和的粉色晨光，薄雾中的山谷',
  '高反差黑白摄影，保留暗部细节',
  '暖色复古胶片，柔和的高光',
]
export function PromptLibrary({
  text,
  apply,
  fail,
}: {
  text: string
  apply: (s: string) => void
  fail: (e: unknown) => void
}) {
  const [list, set] = useState<TextPreset[]>([])
  useEffect(() => {
    api<TextPreset[]>('/prompts').then(set).catch(fail)
  }, [fail])
  return (
    <div className="fields">
      <button
        className="btn"
        disabled={!text.trim()}
        onClick={() =>
          api<TextPreset>('/prompts', 'POST', { title: text.trim().slice(0, 32), text })
            .then((p) => set([p, ...list]))
            .catch(fail)
        }
      >
        <Plus />
        收藏当前描述
      </button>
      {list.length > 0 && (
        <div>
          <h3>我的收藏</h3>
          {list.map((p) => (
            <div key={p.id} className="row saved-phrase">
              <button onClick={() => apply(p.text)}>{p.text}</button>
              <Tool
                label="取消收藏"
                onClick={() =>
                  api('/prompts/' + p.id, 'DELETE')
                    .then(() => set(list.filter((s) => s.id !== p.id)))
                    .catch(fail)
                }
              >
                <X />
              </Tool>
            </div>
          ))}
        </div>
      )}
      <div>
        <h3>试试这些描述</h3>
        {presets.map((p) => (
          <button key={p} className="phrase" onClick={() => apply(p)}>
            {p}
          </button>
        ))}
      </div>
    </div>
  )
}
export function Jobs({
  jobs,
  empty = '本画板还没有生成任务。提交后可在这里查看进度和找回作品。',
  names,
  put,
  retry,
  refresh,
  fail,
  reuse,
}: {
  jobs: Job[]
  empty?: string
  names: Map<string, string>
  put: (j: Job) => void
  retry: (j: JobInput, model: string) => void
  refresh: () => void
  fail: (e: unknown) => void
  reuse: (j: Job) => void
}) {
  const labels = { pending: '排队中', running: '进行中', done: '完成', failed: '失败', cancelled: '已取消' }
  if (!jobs.length)
    return (
      <p className="subtle" role="status">
        {empty}
      </p>
    )
  return (
    <>
      {jobs.map((j) => {
        const errors = j.results.filter((o) => o.error)
        const outputs = j.results.flatMap((o) => o.media)
        const video = jobCategory(j.input) === 'video'
        const clip = outputs.find((m) => mediaCategory(m) === 'video')
        return (
          <section className="job" key={j.id}>
            {j.input.key.startsWith('group:') && (
              <small>批量生成 · {names.get(j.input.sources[0]) || '原生成框已移除'}</small>
            )}
            <div className="row between">
              <strong>
                {errors.length && outputs.length ? '部分失败' : labels[j.status]} · {video && '视频 · '}
                {j.input.action === 'layers' ? '图片分层' : j.model}
                {active(j) && j.progress !== undefined && ` · ${j.progress}%`}
              </strong>
              <small>{new Date(j.created).toLocaleTimeString('zh-CN')}</small>
            </div>
            <small>
              {j.input.action === 'layers'
                ? `Nano Banana 3 · 2K PNG${outputs.length ? ` · ${outputs.length} 层` : ''}`
                : settingsSummary(
                    j.input,
                    fullSeedance(j.input.video?.videoProfile ?? j.model) &&
                      j.input.video?.mode === 'frames' &&
                      !!(j.input.video.linkCount || j.input.refs.length),
                  )}
            </small>
            {!!outputs.length && (
              <small style={{ display: 'block' }}>
                实际输出 ·{' '}
                {[
                  ...new Set(
                    outputs.map((m) => `${m.width} × ${m.height} ${m.mime.split('/')[1].toUpperCase()}`),
                  ),
                ].join('、')}
              </small>
            )}
            <p>
              {j.input.action === 'layers'
                ? j.input.layers?.length
                  ? `背景 → ${j.input.layers.join(' → ')}`
                  : '自动识别图层'
                : j.input.prompt ||
                  (video ? '生成视频' : j.input.action === 'outpaint' ? '自然延续原图场景' : '放大图片')}
            </p>
            {!!outputs.length && (
              <div className="job-photos">
                {outputs.map((m) =>
                  mediaCategory(m) === 'video' ? (
                    <video
                      key={m.id}
                      controls
                      playsInline
                      preload="none"
                      poster={asset(m.id, 'thumb')}
                      src={asset(m.id)}
                      aria-label={m.name}
                    />
                  ) : (
                    <img loading="lazy" key={m.id} src={asset(m.id, 'thumb')} alt={m.name} />
                  ),
                )}
              </div>
            )}
            {j.results.map(({ index, warning, error }) => {
              if (!error && !warning) return null
              const label = j.input.count > 1 ? `第 ${index + 1} 张` : ''
              return (
                <p key={index} className={error ? 'warning' : 'job-notice'}>
                  {label}
                  {error ? '失败原因' : '规格提示'}：{error || warning}
                </p>
              )
            })}
            {active(j) && video && <small>停止等待后，上游可能仍会计费。</small>}
            <div className="row wrap">
              {active(j) ? (
                <button
                  className="soft"
                  onClick={() => api(`/jobs/${j.id}/cancel`, 'POST').then(refresh).catch(fail)}
                >
                  {video ? '停止等待' : '取消剩余任务'}
                </button>
              ) : (
                <>
                  {!!outputs.length && (
                    <button className="soft" onClick={() => put(j)}>
                      <ArrowsOut />
                      定位或找回
                    </button>
                  )}
                  {video && clip && (
                    <a className="soft" download href={asset(clip.id, 'download')}>
                      下载视频
                    </a>
                  )}
                  {j.input.action !== 'layers' && (!j.input.target || j.input.prompt) && (
                    <button className="soft" onClick={() => reuse(j)}>
                      {video ? '复用视频参数' : j.input.action === 'create' ? '复用生成参数' : '复用描述'}
                    </button>
                  )}
                  {!!errors.length && (
                    <button
                      className="soft"
                      onClick={() => retry({ ...j.input, count: errors.length }, j.model)}
                    >
                      重试失败项
                    </button>
                  )}
                </>
              )}
            </div>
          </section>
        )
      })}
    </>
  )
}
