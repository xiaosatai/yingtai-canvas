import { useEffect, useState, type FormEvent } from 'react'
import {
  cleanupConfirmation,
  storageModes,
  storageProviders,
  type CleanupPreview,
  type CleanupRun,
  type ProbeResult,
  type ProfileInput,
  type StorageMode,
  type StorageProfile,
  type StorageProvider,
  type StorageView,
} from '../../shared/storage.ts'
import { api, message } from './api'
import './storage-admin.css'

const base = '/admin/storage'
const modes: Record<StorageMode, { name: string; detail: string }> = {
  local: { name: '仅本地', detail: '原文件和预览图全部保存在服务端。' },
  hybrid: {
    name: '自动分流',
    detail: '本地可用空间无法检测，或写入后预计不足 512 MiB 时，新文件改存对象存储。',
  },
  object: {
    name: '仅对象存储',
    detail: '原文件和预览图全部存入私有 Bucket，不在本地保留副本。',
  },
  dual: { name: '本地与对象双写', detail: '两端均写入成功后才能使用文件。云端读取失败时可读本地副本。' },
}
const providers: Record<
  StorageProvider,
  { name: string; endpoint: string; region: string; virtualHosted: boolean }
> = {
  oss: {
    name: '阿里云 OSS',
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    virtualHosted: true,
  },
  s3: { name: '通用 S3 兼容', endpoint: '', region: 'us-east-1', virtualHosted: false },
  rains3: {
    name: '雨云 RainS3',
    endpoint: 'https://cn-nb1.rains3.com',
    region: 'us-east-1',
    virtualHosted: false,
  },
  obs: {
    name: '华为云 OBS（S3 接口）',
    endpoint: 'https://obs.cn-south-1.myhuaweicloud.com',
    region: 'cn-south-1',
    virtualHosted: true,
  },
}
const backendNames = { local: '仅本地', object: '仅对象存储', dual: '已双写' }
const timestamp = (time: number) => new Date(time).toLocaleString('zh-CN', { hour12: false })
const number = new Intl.NumberFormat('zh-CN')
function size(amount: number) {
  if (amount === 0) return '0 B'
  for (const [scale, suffix] of [
    [1024 ** 4, 'TiB'],
    [1024 ** 3, 'GiB'],
    [1024 ** 2, 'MiB'],
    [1024, 'KiB'],
  ] as const) {
    if (amount >= scale) return `${number.format(Math.round((amount / scale) * 10) / 10)} ${suffix}`
  }
  return `${number.format(amount)} B`
}

function draft(provider: StorageProvider): ProfileInput {
  const { endpoint, region, virtualHosted } = providers[provider]
  return {
    provider,
    name: '',
    endpoint,
    region,
    virtualHosted,
    bucket: '',
    prefix: 'images',
    accessKey: '',
    secretKey: '',
    sessionToken: '',
  }
}

function profileDraft({
  name,
  provider,
  endpoint,
  region,
  bucket,
  prefix,
  virtualHosted,
  revision,
}: StorageProfile): ProfileInput {
  return {
    name,
    provider,
    endpoint,
    region,
    bucket,
    prefix,
    virtualHosted,
    revision,
    accessKey: '',
    secretKey: '',
    sessionToken: '',
  }
}

function ProfileForm({
  initial,
  id,
  locked,
  hasToken,
  busy,
  submit,
  cancel,
}: {
  initial: ProfileInput
  id?: string
  locked: boolean
  hasToken: boolean
  busy: boolean
  submit: (input: ProfileInput) => void
  cancel: () => void
}) {
  const [value, setValue] = useState(initial)
  function set<K extends keyof ProfileInput>(key: K, field: ProfileInput[K]) {
    setValue((old) => ({ ...old, [key]: field }))
  }
  function save(event: FormEvent) {
    event.preventDefault()
    if (!busy) submit(value)
  }
  return (
    <form className="storage-form" onSubmit={save} aria-labelledby="storage-editor-heading">
      <h4 id="storage-editor-heading">{id ? '编辑对象存储配置' : '新增对象存储配置'}</h4>
      <p className="storage-help">
        保存前会在媒体目录上传随机测试内容，验证匿名不可读、授权回读及删除。请先将 Bucket 设为私有。
        {value.provider !== 'oss' && '兼容端点需支持 S3 SigV4 签名。'}
      </p>
      {locked && (
        <p className="storage-help">此位置仍有媒体文件或遗留对象。可以轮换密钥；更换存储位置请新建配置。</p>
      )}
      {id && !locked && (
        <p className="storage-help">
          更换服务商、端点、Bucket 或寻址方式时，请新建配置。已保存的凭据不会沿用到其他地址。
        </p>
      )}
      <fieldset disabled={busy}>
        <div className="storage-fields">
          <label>
            配置名称
            <input
              autoFocus
              required
              maxLength={64}
              value={value.name}
              onChange={(e) => set('name', e.target.value)}
            />
          </label>
          <label>
            服务商
            <select
              disabled={locked || !!id}
              value={value.provider}
              onChange={(e) => {
                const provider = e.target.value as StorageProvider
                const { endpoint, region, virtualHosted } = providers[provider]
                setValue((old) => ({ ...old, provider, endpoint, region, virtualHosted }))
              }}
            >
              {storageProviders.map((provider) => (
                <option key={provider} value={provider}>
                  {providers[provider].name}
                </option>
              ))}
            </select>
          </label>
          <label className="storage-wide">
            公网 HTTPS API 端点
            <input
              disabled={locked || !!id}
              required
              type="url"
              placeholder="https://s3.example.com"
              maxLength={300}
              value={value.endpoint}
              onChange={(e) => set('endpoint', e.target.value)}
            />
          </label>
          <label>
            Bucket
            <input
              disabled={locked || !!id}
              required
              minLength={3}
              maxLength={63}
              value={value.bucket}
              onChange={(e) => set('bucket', e.target.value)}
            />
          </label>
          <label>
            签名地域
            <input
              disabled={locked}
              required
              maxLength={63}
              value={value.region}
              onChange={(e) => set('region', e.target.value)}
            />
          </label>
          <label>
            对象前缀（选填）
            <input
              disabled={locked}
              maxLength={120}
              value={value.prefix}
              onChange={(e) => set('prefix', e.target.value)}
            />
          </label>
          <label>
            寻址方式
            <select
              disabled={locked || !!id || value.provider === 'oss'}
              value={value.virtualHosted ? 'virtual' : 'path'}
              onChange={(e) => set('virtualHosted', e.target.value === 'virtual')}
            >
              <option value="virtual">Bucket 子域名</option>
              <option value="path">Bucket 路径</option>
            </select>
          </label>
          <label>
            访问密钥 ID
            <input
              required={!id}
              type="password"
              autoComplete="new-password"
              placeholder={id ? '留空保留已保存的值' : undefined}
              maxLength={256}
              value={value.accessKey ?? ''}
              onChange={(e) => set('accessKey', e.target.value)}
            />
          </label>
          <label>
            访问密钥 Secret
            <input
              required={!id}
              type="password"
              autoComplete="new-password"
              placeholder={id ? '留空保留已保存的值' : undefined}
              maxLength={512}
              value={value.secretKey ?? ''}
              onChange={(e) => set('secretKey', e.target.value)}
            />
          </label>
          <label className="storage-wide">
            临时安全令牌（选填）
            <input
              disabled={value.clearSessionToken}
              type="password"
              autoComplete="new-password"
              placeholder={hasToken ? '留空保留已保存的令牌' : undefined}
              maxLength={8192}
              value={value.sessionToken ?? ''}
              onChange={(e) => set('sessionToken', e.target.value)}
            />
          </label>
          {hasToken && (
            <label className="storage-check storage-wide">
              <input
                type="checkbox"
                checked={value.clearSessionToken ?? false}
                onChange={(e) =>
                  setValue((old) => ({ ...old, clearSessionToken: e.target.checked, sessionToken: '' }))
                }
              />
              移除已保存的临时令牌
            </label>
          )}
        </div>
        <div className="storage-actions">
          <button type="button" className="st-outline" onClick={cancel}>
            取消
          </button>
          <button type="submit" className="st-primary">
            {busy ? '正在检测…' : '探测并保存'}
          </button>
        </div>
      </fieldset>
    </form>
  )
}

export function StorageAdmin() {
  const [storage, setStorage] = useState<StorageView>()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>()
  const [mode, setMode] = useState<StorageMode>('local')
  const [active, setActive] = useState('')
  const [editor, setEditor] = useState<'new' | StorageProfile>()
  const [deleting, setDeleting] = useState('')
  const [days, setDays] = useState<7 | 30>(7)
  const [preview, setPreview] = useState<CleanupPreview>()
  const [confirm, setConfirm] = useState('')
  const [runs, setRuns] = useState<CleanupRun[]>([])
  const [showRuns, setShowRuns] = useState(false)
  const running = runs.some((run) => run.status === 'running')
  const changed = storage && (mode !== storage.mode || active !== (storage.activeProfileId ?? ''))

  function commit(view: StorageView) {
    setStorage(view)
    setMode(view.mode)
    setActive(view.activeProfileId ?? '')
  }
  async function refreshRuns() {
    setRuns((await api<{ runs: CleanupRun[] }>(`${base}/cleanup`)).runs)
  }
  useEffect(() => {
    let cancelled = false
    start()
    async function start() {
      try {
        const [view, { runs }] = await Promise.all([
          api<StorageView>(base),
          api<{ runs: CleanupRun[] }>(`${base}/cleanup`),
        ])
        if (!cancelled) {
          commit(view)
          setRuns(runs)
        }
      } catch (e) {
        if (!cancelled) setFeedback({ text: message(e), error: true })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    return () => {
      cancelled = true
    }
  }, [])
  useEffect(() => {
    if (!running) return
    let cancelled = false
    let request = false
    const timer = window.setInterval(async () => {
      if (request) return
      request = true
      try {
        const { runs: latest } = await api<{ runs: CleanupRun[] }>(`${base}/cleanup`)
        if (!latest.some((run) => run.status === 'running')) {
          const view = await api<StorageView>(base)
          if (!cancelled) setStorage(view)
        }
        if (!cancelled) setRuns(latest)
      } catch {
        // Background status refresh can resume; the explicit refresh shows an error if disconnected.
      } finally {
        request = false
      }
    }, 1800)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [running])

  async function perform(action: string, operation: () => Promise<string | void>) {
    if (busy) return
    setBusy(action)
    setFeedback(undefined)
    try {
      const text = await operation()
      if (text) setFeedback({ text })
    } catch (e) {
      setFeedback({ text: message(e), error: true })
    } finally {
      setBusy('')
    }
  }
  async function reload() {
    commit(await api<StorageView>(base))
    await refreshRuns()
  }
  const probeText = ({ uploadMs, downloadMs }: ProbeResult) =>
    `私有访问、上传（${uploadMs} ms）、回读（${downloadMs} ms）和删除均通过。`
  const edited = editor && editor !== 'new' ? editor : undefined

  return (
    <section className="storage-admin" aria-label="对象存储管理" aria-busy={loading || Boolean(busy)}>
      <div className="storage-row storage-top">
        <div>
          <h3>对象存储</h3>
          <p className="storage-help">为新图片和视频选择保存位置。切换模式不会迁移已保存的原文件或预览图。</p>
        </div>
        <button
          type="button"
          className="st-outline"
          disabled={loading || Boolean(busy)}
          onClick={() => void perform('refresh', reload)}
        >
          {busy === 'refresh' ? '正在刷新…' : '刷新'}
        </button>
      </div>
      {feedback && (
        <p
          className={`storage-feedback${feedback.error ? ' storage-error' : ''}`}
          role={feedback.error ? 'alert' : 'status'}
        >
          {feedback.text}
        </p>
      )}
      {loading && (
        <div className="storage-skeleton" role="status">
          正在读取存储设置…
        </div>
      )}
      {storage && (
        <>
          <section className="storage-section" aria-labelledby="storage-mode-heading">
            <h4 id="storage-mode-heading">
              写入模式 <span className="storage-current">当前：{modes[storage.mode].name}</span>
            </h4>
            <p className="storage-totals">
              本地可用空间：{storage.availableBytes === null ? '无法读取' : size(storage.availableBytes)}
              <br />
              {storage.media.length
                ? storage.media
                    .map(
                      ({ backend, count, bytes }) =>
                        `${backendNames[backend]} ${number.format(count)} 项 / ${size(bytes)}`,
                    )
                    .join('；')
                : '暂无已保存的图片或视频'}
            </p>
            <div className="storage-fields">
              <label>
                新媒体写入
                <select
                  disabled={Boolean(busy)}
                  value={mode}
                  onChange={(e) => setMode(e.target.value as StorageMode)}
                >
                  {storageModes.map((key) => (
                    <option value={key} key={key}>
                      {modes[key].name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                启用的对象存储配置
                <select disabled={Boolean(busy)} value={active} onChange={(e) => setActive(e.target.value)}>
                  <option value="">不启用</option>
                  {storage.profiles.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.verifiedAt}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="storage-help">{modes[mode].detail} 对象写入失败会明确报错，不会悄悄改存本地。</p>
            <div className="storage-actions">
              <button
                type="button"
                className="st-primary"
                disabled={!changed || Boolean(busy) || (mode !== 'local' && !active)}
                onClick={() =>
                  void perform('mode', async () => {
                    commit(
                      await api<StorageView>(base, 'PUT', {
                        mode,
                        activeProfileId: active || null,
                        revision: storage.revision,
                      }),
                    )
                    return '写入模式已保存。'
                  })
                }
              >
                {busy === 'mode' ? '正在应用…' : '应用写入模式'}
              </button>
            </div>
          </section>
          <section className="storage-section" aria-labelledby="storage-profiles-heading">
            <div className="storage-row">
              <h4 id="storage-profiles-heading">服务商配置</h4>
              <button
                type="button"
                className="st-outline"
                disabled={Boolean(editor || busy)}
                onClick={() => {
                  setDeleting('')
                  setEditor('new')
                }}
              >
                新增配置
              </button>
            </div>
            {!storage.profiles.length && !editor && (
              <p className="storage-help">尚未配置私有 Bucket。新增并验证配置后，即可在上方启用。</p>
            )}
            <ul className="storage-profiles">
              {storage.profiles.map((p) => {
                const isActive = storage.activeProfileId === p.id
                const locked = Boolean(p.mediaCount || p.retainedCount)
                return (
                  <li key={p.id}>
                    <div className="storage-profile-info">
                      <strong>{p.name}</strong>
                      {isActive && <span className="storage-current">已启用</span>}
                      <p>
                        {providers[p.provider].name} · {p.bucket} · {p.region}
                      </p>
                      <p>
                        {p.verifiedAt ? `最近验证 ${timestamp(p.verifiedAt)}` : '尚未验证'} · {p.mediaCount}{' '}
                        项媒体使用此配置{p.retainedCount ? ` · ${p.retainedCount} 条暂存或残留记录` : ''}
                      </p>
                      {(isActive || locked) && (
                        <p>
                          {isActive
                            ? '停用后且不再有存储记录，才能移除此配置。'
                            : '仍有存储记录，不能移除此配置。'}
                        </p>
                      )}
                    </div>
                    <div className="storage-actions">
                      <button
                        type="button"
                        className="st-outline"
                        disabled={Boolean(busy || editor)}
                        onClick={() =>
                          void perform(`probe:${p.id}`, async () => {
                            const result = await api<ProbeResult>(`${base}/profiles/${p.id}/test`, 'POST')
                            setStorage(await api<StorageView>(base))
                            return probeText(result)
                          })
                        }
                      >
                        {busy === `probe:${p.id}` ? '探测中…' : '探测'}
                      </button>
                      <button
                        type="button"
                        className="st-outline"
                        disabled={Boolean(busy || editor)}
                        onClick={() => {
                          setDeleting('')
                          setEditor(p)
                        }}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="st-outline"
                        disabled={Boolean(busy || editor || isActive || locked)}
                        onClick={() => setDeleting(p.id)}
                      >
                        移除
                      </button>
                    </div>
                    {deleting === p.id && (
                      <div className="storage-delete storage-wide">
                        <p>移除「{p.name}」及保存的密钥？不会删除 Bucket。</p>
                        <div className="storage-actions">
                          <button
                            type="button"
                            className="st-outline"
                            onClick={() => setDeleting('')}
                            disabled={Boolean(busy)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="st-danger"
                            disabled={Boolean(busy)}
                            onClick={() =>
                              void perform('delete', async () => {
                                await api(`${base}/profiles/${p.id}`, 'DELETE')
                                setDeleting('')
                                if (active === p.id) setActive('')
                                setStorage(await api<StorageView>(base))
                                return '配置及密钥已移除。'
                              })
                            }
                          >
                            确认移除
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {editor && (
              <ProfileForm
                key={edited?.id ?? 'new'}
                initial={edited ? profileDraft(edited) : draft('oss')}
                id={edited?.id}
                hasToken={Boolean(edited?.hasSessionToken)}
                locked={Boolean(edited?.mediaCount || edited?.retainedCount)}
                busy={busy === 'save'}
                cancel={() => setEditor(undefined)}
                submit={(input) =>
                  void perform('save', async () => {
                    const result = await api<{ probe: ProbeResult }>(
                      edited ? `${base}/profiles/${edited.id}` : `${base}/profiles`,
                      edited ? 'PUT' : 'POST',
                      input,
                    )
                    setEditor(undefined)
                    setStorage(await api<StorageView>(base))
                    return `配置已保存。${probeText(result.probe)}`
                  })
                }
              />
            )}
          </section>
          <section className="storage-section" aria-labelledby="storage-cleanup-heading">
            <h4 id="storage-cleanup-heading">清理过期生成图片和视频</h4>
            <p className="storage-help">
              此操作会清理未被画布或进行中任务引用的旧生成图片和视频，以及云端残留。上传文件和其他工具产物不受影响。删除后，任务历史中的对应结果将无法打开。
            </p>
            <div className="storage-row storage-cleanup-picker">
              <label>
                生成结果保留时长
                <select
                  value={days}
                  disabled={Boolean(busy || running)}
                  onChange={(e) => {
                    setDays(e.target.value === '7' ? 7 : 30)
                    setPreview(undefined)
                    setConfirm('')
                  }}
                >
                  <option value="7">超过 7 天</option>
                  <option value="30">超过 30 天</option>
                </select>
              </label>
              <button
                type="button"
                className="st-outline"
                disabled={Boolean(busy || running)}
                onClick={() =>
                  void perform('preview', async () => {
                    setConfirm('')
                    setPreview(await api<CleanupPreview>(`${base}/cleanup/preview`, 'POST', { days }))
                  })
                }
              >
                预览清理
              </button>
            </div>
            {preview && (
              <div className="storage-preview">
                <p>
                  <strong>
                    这批可清理 {preview.count} 条 · 原文件约 {size(preview.bytes)}
                  </strong>
                </p>
                <p>
                  本地 {preview.localCount} 项、对象存储 {preview.objectCount} 项（双写计入两端），残留{' '}
                  {preview.retainedCount} 条，已保护 {preview.protectedCount} 项。
                  {preview.more && '仅显示本批，清理后可继续预览。'}
                </p>
                <p className="storage-help">
                  生成结果创建早于 {timestamp(preview.cutoff)}。预览有效至 {timestamp(preview.expires)}。
                  云端实际释放空间取决于 Bucket 的版本与保留策略。
                </p>
                {preview.count > 0 && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (confirm !== cleanupConfirmation || busy || running) return
                      void perform('cleanup', async () => {
                        const run = await api<CleanupRun>(`${base}/cleanup`, 'POST', {
                          previewId: preview.id,
                          confirmation: confirm,
                        })
                        setRuns((old) => [run, ...old.filter((entry) => entry.id !== run.id)])
                        setPreview(undefined)
                        setConfirm('')
                        setShowRuns(true)
                        return '已提交清理。可在清理记录中查看结果。'
                      })
                    }}
                  >
                    <label>
                      删除不可撤销。请输入「{cleanupConfirmation}」
                      <input
                        disabled={Boolean(busy || running)}
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        autoComplete="off"
                        maxLength={32}
                      />
                    </label>
                    <div className="storage-actions">
                      <button
                        type="button"
                        className="st-outline"
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setPreview(undefined)
                          setConfirm('')
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="st-danger"
                        disabled={confirm !== cleanupConfirmation || Boolean(busy || running)}
                      >
                        永久删除本批
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
            <details open={showRuns || running} onToggle={(e) => setShowRuns(e.currentTarget.open)}>
              <summary>清理记录{running ? ' · 进行中' : ''}</summary>
              {runs.length ? (
                <ul className="storage-runs">
                  {runs.map((run) => (
                    <li key={run.id}>
                      <strong>
                        {run.status === 'done' ? '已结束' : run.status === 'running' ? '进行中' : '已中断'}
                      </strong>{' '}
                      · {timestamp(run.created)}
                      <p>
                        计划 {run.count} 条，已清理 {run.deleted} 条，失败 {run.failed} 条，跳过 {run.skipped}{' '}
                        条。
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="storage-help">暂无清理记录。</p>
              )}
            </details>
          </section>
        </>
      )}
    </section>
  )
}
