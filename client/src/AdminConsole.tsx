import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowClockwiseIcon, PlusIcon } from '@phosphor-icons/react'
import { MAX_CONCURRENCY } from '../../shared/admin.ts'
import type {
  AdminAudit,
  AdminError,
  AdminJob,
  AdminPage,
  AdminUser,
  QueueSettings,
  QueueState,
  SharedCatalog,
  SharedChannel,
  SharedSettings,
} from '../../shared/admin.ts'
import type { Channel } from '../../shared/types.ts'
import { videoTitle } from '../../shared/video.ts'
import type { VideoRelayView } from '../../shared/video-relay.ts'
import { api, message } from './api.ts'
import {
  channelPresets,
  categoryPatch,
  incompatibleModel,
  matchesCatalogModel,
  catalogMatches,
  retainedChoices,
  modelBindings,
  modelTypeLabels,
  profileIssue,
  validModelId,
  withCategory,
  type ModelFilter,
  type ModelChoice,
  type ModelTypes,
} from './channel-models.ts'
import { ModelFilters, ModelTypeFields, ModelTypeSelect } from './ChannelCatalog.tsx'
import { HistoryFilters } from './HistoryFilters.tsx'
import type { MediaFilter } from './drawing.ts'
import { StorageAdmin } from './StorageAdmin.tsx'
import { VideoRelayAdmin } from './VideoRelayAdmin.tsx'
import { BrandEditor } from './BrandEditor.tsx'
import type { Branding } from '../../shared/branding.ts'
import './admin-console.css'

type Action = {
  busy: boolean
  clear: () => void
  feedback: ReactNode
  run: (work: () => Promise<void>, success?: string) => Promise<void>
}

const sections = [
  ['users', '账户与注册'],
  ['branding', '站点品牌'],
  ['shared', '共享渠道'],
  ['queue', '任务队列'],
  ['storage', '对象存储'],
  ['video-relay', '视频参考图'],
  ['errors', '错误日志'],
  ['audit', '操作审计'],
] as const
type Section = (typeof sections)[number][0]

const pageSize = 20
const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const dateTime = (value: number) => (
  <time dateTime={new Date(value).toISOString()}>{timestamp.format(value)}</time>
)
const field = (event: FormEvent<HTMLFormElement>) => new FormData(event.currentTarget)

function useResource<T>(path: string) {
  const [revision, refresh] = useState(0)
  const key = `${path}:${revision}`
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>()
  useEffect(() => {
    if (!path) return
    let current = true
    void api<T>(path).then(
      (data) => current && setResult({ key, data }),
      (reason) => current && setResult({ key, error: message(reason) }),
    )
    return () => {
      current = false
    }
  }, [key, path])
  return {
    data: result?.key === key ? result.data : undefined,
    error: result?.key === key ? result.error : undefined,
    pending: Boolean(path) && result?.key !== key,
    refresh: () => refresh((n) => n + 1),
    setData: (data: T) => setResult({ key, data }),
  }
}

type Resource<T> = ReturnType<typeof useResource<T>>

function Load<T>({ resource, children }: { resource: Resource<T>; children: (data: T) => ReactNode }) {
  if (resource.error) {
    return (
      <div className="ac-row">
        <p className="st-error" role="alert">
          {resource.error}
        </p>
        <button type="button" className="st-outline" onClick={resource.refresh}>
          重试
        </button>
      </div>
    )
  }
  if (resource.pending)
    return (
      <p className="ac-loading" role="status">
        正在读取…
      </p>
    )
  return resource.data === undefined ? null : children(resource.data)
}

function Heading({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children?: ReactNode
}) {
  return (
    <header className="ac-row ac-heading">
      <div>
        <h3>{title}</h3>
        <p className="st-note">{description}</p>
      </div>
      {children}
    </header>
  )
}

function Refresh<T>({ resource, action }: { resource: Resource<T>; action: Action }) {
  return (
    <button
      className="st-outline"
      type="button"
      disabled={resource.pending || action.busy}
      onClick={() => {
        action.clear()
        resource.refresh()
      }}
    >
      <ArrowClockwiseIcon aria-hidden size={15} />
      刷新
    </button>
  )
}

function Pager({
  page,
  more,
  onChange,
  busy,
}: {
  page: number
  more: boolean
  onChange: (p: number) => void
  busy: boolean
}) {
  if (!page && !more) return null
  return (
    <nav className="ac-pager" aria-label="列表分页">
      <button
        type="button"
        className="st-outline"
        disabled={busy || page === 0}
        onClick={() => onChange(page - 1)}
      >
        上一页
      </button>
      <span className="st-note">第 {page + 1} 页</span>
      <button
        type="button"
        className="st-outline"
        disabled={busy || !more}
        onClick={() => onChange(page + 1)}
      >
        下一页
      </button>
    </nav>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="ac-empty st-note">{children}</p>
}

type SharedProps = {
  action: Action
  reloadChannels: () => Promise<void>
  renderAdd: (
    initialFilter: ModelFilter,
    cancel: () => void,
    saved: (channels: Channel[]) => void,
  ) => ReactNode
}

export function AdminConsole({
  action,
  reloadChannels,
  renderAdd,
  openVideoRelay,
}: SharedProps & { openVideoRelay?: boolean }) {
  const [section, setSection] = useState<Section>(openVideoRelay ? 'video-relay' : 'users')
  const storageTab = useRef<HTMLButtonElement>(null)
  const relayTab = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (section !== 'video-relay') return
    const reveal = () => relayTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (openVideoRelay) relayTab.current?.focus()
    reveal()
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [openVideoRelay, section])
  function changeSection(next: Section) {
    if (section === next) return
    action.clear()
    setSection(next)
  }
  return (
    <div className="ac-layout">
      <nav className="ac-nav" aria-label="管理控制台分区">
        {sections.map(([id, label]) => (
          <button
            key={id}
            ref={id === 'storage' ? storageTab : id === 'video-relay' ? relayTab : undefined}
            type="button"
            aria-current={section === id ? 'page' : undefined}
            disabled={action.busy}
            onClick={() => changeSection(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="ac-main" key={section} aria-busy={action.busy || undefined}>
        {action.feedback && <div className="ac-feedback">{action.feedback}</div>}
        {section === 'users' && <Accounts action={action} />}
        {section === 'branding' && <BrandSettings action={action} />}
        {section === 'shared' && (
          <Sharing action={action} reloadChannels={reloadChannels} renderAdd={renderAdd} />
        )}
        {section === 'queue' && <Queue action={action} />}
        {section === 'storage' && <StorageAdmin />}
        {section === 'video-relay' && (
          <VideoRelaySettings
            action={action}
            openStorage={() => {
              storageTab.current?.focus()
              changeSection('storage')
            }}
          />
        )}
        {section === 'errors' && <Errors action={action} />}
        {section === 'audit' && <Audit action={action} />}
      </div>
    </div>
  )
}

function VideoRelaySettings({ action, openStorage }: { action: Action; openStorage: () => void }) {
  const resource = useResource<VideoRelayView>('/admin/video-relay')
  return (
    <>
      <Heading
        title="视频参考图"
        description="为需要公网图片链接的视频模型选择全站发送方式。不改变原图和成片的保存位置。"
      >
        <Refresh resource={resource} action={action} />
      </Heading>
      <Load resource={resource}>
        {(value) => (
          <VideoRelayAdmin
            key={value.revision}
            value={value}
            action={action}
            saved={resource.setData}
            openStorage={openStorage}
          />
        )}
      </Load>
    </>
  )
}

function BrandSettings({ action }: { action: Action }) {
  const resource = useResource<Branding>('/admin/branding')
  return (
    <>
      <Heading
        title="站点品牌"
        description="设置所有人看到的画板标识和浏览器标签。不会更改画板名称或作品。"
      />
      <Load resource={resource}>
        {(value) => (
          <BrandEditor
            key={value.revision}
            value={value}
            action={action}
            saved={resource.setData}
            reload={resource.refresh}
          />
        )}
      </Load>
    </>
  )
}

function Registration({ action }: { action: Action }) {
  const policy = useResource<{ enabled: boolean }>('/admin/registration')
  return (
    <Load resource={policy}>
      {({ enabled }) => (
        <div className="ac-summary ac-row">
          <div>
            <h4>
              自助注册 <span className="st-tag">{enabled ? '已开放' : '已关闭'}</span>
            </h4>
            <p className="st-note">关闭后，仅管理员可以添加账户；现有账户仍可登录。</p>
          </div>
          <button
            type="button"
            className="st-outline"
            disabled={action.busy}
            onClick={() =>
              void action.run(
                async () => {
                  policy.setData(await api('/admin/registration', 'PUT', { enabled: !enabled }))
                },
                enabled ? '已关闭自助注册。' : '已开放自助注册。',
              )
            }
          >
            {enabled ? '关闭注册' : '开放注册'}
          </button>
        </div>
      )}
    </Load>
  )
}

type EditingUser = { user: AdminUser; mode: 'rename' | 'reset' | 'status' }
function Accounts({ action }: { action: Action }) {
  const [page, setPage] = useState(0)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [edit, setEdit] = useState<EditingUser>()
  const users = useResource<AdminPage<AdminUser>>(
    `/admin/users?limit=${pageSize}&offset=${page * pageSize}&q=${encodeURIComponent(query)}`,
  )
  function changeEdit(edit?: EditingUser) {
    action.clear()
    setCreating(false)
    setEdit(edit)
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = field(event)
    void action.run(async () => {
      await api('/admin/users', 'POST', { name: data.get('name'), password: data.get('password') })
      setCreating(false)
      setQuery('')
      setPage(0)
      users.refresh()
    }, '已创建账户，可以使用初始密码登录。')
  }
  function save(event: FormEvent<HTMLFormElement>, { user, mode }: EditingUser) {
    event.preventDefault()
    const data = field(event)
    const endpoint = `/admin/users/${user.id}`
    const feedback =
      mode === 'rename'
        ? '账户名称已更新。'
        : mode === 'reset'
          ? '密码已重置；旧登录与共享授权均已失效。'
          : user.disabled
            ? '账户已恢复，用户可以重新登录。'
            : '账户已禁用，旧登录已失效，未完成任务已停止。'
    void action.run(async () => {
      if (mode === 'rename') await api(endpoint, 'PATCH', { name: data.get('name') })
      if (mode === 'reset')
        await api(`${endpoint}/reset-password`, 'POST', { password: data.get('password') })
      if (mode === 'status') await api(endpoint, 'PATCH', { disabled: !user.disabled })
      setEdit(undefined)
      users.refresh()
    }, feedback)
  }
  return (
    <>
      <Heading title="账户与注册" description="管理可登录的账户。访客不在此列表中。">
        <button
          type="button"
          className="st-primary"
          disabled={action.busy || creating}
          onClick={() => {
            changeEdit()
            setCreating(true)
          }}
        >
          <PlusIcon size={16} aria-hidden />
          新建账户
        </button>
      </Heading>
      <Registration action={action} />
      {creating && (
        <form className="ac-editor" onSubmit={create}>
          <h4>新建普通账户</h4>
          <div className="ac-fields">
            <label className="st-field">
              账户名称
              <input
                autoFocus
                name="name"
                required
                minLength={2}
                maxLength={32}
                autoComplete="off"
                disabled={action.busy}
              />
            </label>
            <label className="st-field">
              初始密码
              <input
                name="password"
                type="password"
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                disabled={action.busy}
              />
            </label>
          </div>
          <p className="st-note">
            名称支持中文、字母、数字、点、下划线和短横线；密码至少 8 个字符，保存后不可查看。
          </p>
          <div className="st-actions">
            <button type="button" className="st-outline" disabled={action.busy} onClick={() => changeEdit()}>
              取消
            </button>
            <button className="st-primary" disabled={action.busy}>
              {action.busy ? '创建中…' : '创建账户'}
            </button>
          </div>
        </form>
      )}
      <form
        className="ac-filter"
        onSubmit={(event) => {
          event.preventDefault()
          const q = String(field(event).get('query') ?? '').trim()
          changeEdit()
          setQuery(q)
          setPage(0)
        }}
      >
        <input
          type="search"
          name="query"
          aria-label="按账户名称搜索"
          placeholder="按账户名称搜索"
          maxLength={64}
          disabled={action.busy}
        />
        <button className="st-outline" disabled={action.busy}>
          搜索
        </button>
        <Refresh resource={users} action={action} />
      </form>
      <Load resource={users}>
        {({ items, more }) => (
          <>
            {items.length === 0 && (
              <Empty>{query ? '未找到匹配的账户。清空搜索词可查看全部。' : '没有可管理的账户。'}</Empty>
            )}
            <ul className="ac-list" aria-label="账户列表">
              {items.map((user) => (
                <li key={user.id}>
                  <div className="ac-row">
                    <div className="ac-item">
                      <div>
                        <strong>{user.name}</strong>{' '}
                        <span className="st-tag">
                          {user.role === 'admin' ? '管理员' : user.disabled ? '已禁用' : '已启用'}
                        </span>
                      </div>
                      <p className="st-note">{dateTime(user.created)} 创建</p>
                    </div>
                    {user.role !== 'admin' && (
                      <div className="ac-actions">
                        <button
                          type="button"
                          className="st-link"
                          disabled={action.busy}
                          onClick={() => changeEdit({ user, mode: 'rename' })}
                        >
                          改名
                        </button>
                        <button
                          type="button"
                          className="st-link"
                          disabled={action.busy}
                          onClick={() => changeEdit({ user, mode: 'reset' })}
                        >
                          重置密码
                        </button>
                        <button
                          type="button"
                          className="st-outline"
                          disabled={action.busy}
                          onClick={() => changeEdit({ user, mode: 'status' })}
                        >
                          {user.disabled ? '恢复' : '禁用'}
                        </button>
                      </div>
                    )}
                  </div>
                  {edit?.user.id === user.id && (
                    <form
                      className="ac-editor"
                      key={`${user.id}:${edit.mode}`}
                      onSubmit={(event) => save(event, edit)}
                    >
                      {edit.mode === 'rename' && (
                        <label className="st-field">
                          新账户名称
                          <input
                            autoFocus
                            name="name"
                            defaultValue={user.name}
                            required
                            minLength={2}
                            maxLength={32}
                            disabled={action.busy}
                          />
                        </label>
                      )}
                      {edit.mode === 'reset' && (
                        <>
                          <label className="st-field">
                            新密码（8–128 个字符）
                            <input
                              autoFocus
                              name="password"
                              type="password"
                              autoComplete="new-password"
                              required
                              minLength={8}
                              maxLength={128}
                              disabled={action.busy}
                            />
                          </label>
                          <p className="st-note">旧登录和此账户的共享授权会立即失效。不会显示旧密码。</p>
                        </>
                      )}
                      {edit.mode === 'status' && (
                        <p>
                          {user.disabled
                            ? `恢复「${user.name}」的登录权限？`
                            : `禁用「${user.name}」将使旧登录失效，并取消其未完成任务。画板和素材会保留。`}
                        </p>
                      )}
                      <div className="st-actions">
                        <button
                          type="button"
                          className="st-outline"
                          disabled={action.busy}
                          onClick={() => changeEdit()}
                        >
                          取消
                        </button>
                        <button
                          className={edit.mode === 'status' && !user.disabled ? 'st-danger' : 'st-primary'}
                          disabled={action.busy}
                        >
                          {action.busy
                            ? '处理中…'
                            : edit.mode === 'rename'
                              ? '保存名称'
                              : edit.mode === 'reset'
                                ? '确认重置'
                                : user.disabled
                                  ? '确认恢复'
                                  : '确认禁用'}
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              ))}
            </ul>
            <Pager
              page={page}
              more={more}
              busy={action.busy}
              onChange={(next) => {
                changeEdit()
                setPage(next)
              }}
            />
          </>
        )}
      </Load>
    </>
  )
}

function Sharing({ action, reloadChannels, renderAdd }: SharedProps) {
  const resource = useResource<SharedSettings>('/admin/shared')
  const [adding, setAdding] = useState(false)
  const [filter, setFilter] = useState<ModelFilter>('all')
  const [editor, setEditor] = useState<'code' | 'clear' | 'switch'>()
  const [search, setSearch] = useState('')
  const [binding, setBinding] = useState('')
  const [removing, setRemoving] = useState('')
  const query = search.normalize('NFKC').trim().toLowerCase()
  const protocol = { openai: 'OpenAI 兼容', gemini: 'Gemini 原生', preview: '试绘' }
  const searchMatches = (channel: SharedChannel) =>
    matchesCatalogModel(channel.model, channelPresets.find((m) => m.id === channel.model)?.label, query) ||
    (channel.videoProfile && videoTitle(channel.videoProfile).toLowerCase().includes(query)) ||
    modelTypeLabels[channel.modelType ?? 'image'].includes(query) ||
    [channel.name, channel.ownerName].some((s) => s.normalize('NFKC').toLowerCase().includes(query))
  const matches = (c: SharedChannel) =>
    searchMatches(c) && (filter === 'all' || filter === (c.modelType ?? 'image'))
  function clearEdits() {
    action.clear()
    setEditor(undefined)
    setBinding('')
    setRemoving('')
  }
  function groups(channels: SharedChannel[]) {
    const value = new Map<string, SharedChannel[]>()
    for (const channel of channels) {
      const group = value.get(channel.group)
      if (group) group.push(channel)
      else value.set(channel.group, [channel])
    }
    return Array.from(value)
  }
  function update(path: string, method: string, input: unknown, feedback: string) {
    void action.run(async () => {
      resource.setData(await api(path, method, input))
      setEditor(undefined)
      await reloadChannels()
    }, feedback)
  }
  function remove(id: string) {
    void action.run(async () => {
      await api(`/admin/shared/channels/${id}`, 'DELETE')
      setRemoving('')
      resource.refresh()
      await reloadChannels()
    }, '已移除该共享模型绑定。')
  }
  function classify(id: string, choice: ModelChoice) {
    const patch = categoryPatch(choice)
    void action.run(async () => {
      await api(`/channels/${id}`, 'PATCH', patch)
      if (filter !== 'all') setFilter(patch.modelType)
      setBinding('')
      setRemoving('')
      resource.setData(await api<SharedSettings>('/admin/shared'))
      await reloadChannels()
    }, `已设为${modelTypeLabels[patch.modelType]}。`)
  }
  if (adding)
    return renderAdd(
      filter,
      () => {
        action.clear()
        setAdding(false)
      },
      (added) => {
        setAdding(false)
        setSearch('')
        setFilter(
          added.every((c) => c.modelType === added[0]?.modelType) ? (added[0]?.modelType ?? 'all') : 'all',
        )
        resource.refresh()
      },
    )
  return (
    <>
      <Heading title="共享渠道" description="管理全站可用的图片、视频和文字模型。个人渠道不受影响。">
        <button
          className="st-primary"
          type="button"
          disabled={action.busy}
          onClick={() => {
            clearEdits()
            setAdding(true)
          }}
        >
          <PlusIcon size={16} aria-hidden />
          添加共享渠道
        </button>
      </Heading>
      <Load resource={resource}>
        {({ channels, enabled, passcodeRequired }) => (
          <>
            <div className="ac-site-settings">
              <div className="ac-summary ac-row">
                <div>
                  <h4>
                    站点共享 <span className="st-tag">{enabled ? '已开启' : '已关闭'}</span>
                  </h4>
                  <p className="st-note">关闭后不再接受新的共享请求。</p>
                </div>
                <button
                  type="button"
                  className="st-outline"
                  disabled={action.busy}
                  onClick={() => {
                    action.clear()
                    setEditor('switch')
                  }}
                >
                  {enabled ? '关闭共享' : '开启共享'}
                </button>
              </div>
              {editor === 'switch' && (
                <div className="ac-editor">
                  <p>
                    {enabled
                      ? '确认关闭共享？关闭期间，尚未开始的共享生成会被拒绝，已发出的请求继续。'
                      : `确认开启共享？${passcodeRequired ? '普通账户必须使用当前通行码解锁。' : '所有已登录账户无需通行码即可使用。'}`}
                  </p>
                  <div className="st-actions">
                    <button
                      className="st-outline"
                      type="button"
                      disabled={action.busy}
                      onClick={() => setEditor(undefined)}
                    >
                      取消
                    </button>
                    <button
                      className="st-primary"
                      type="button"
                      disabled={action.busy}
                      onClick={() =>
                        update(
                          '/admin/shared',
                          'PUT',
                          { enabled: !enabled },
                          enabled ? '共享渠道已关闭。' : '共享渠道已开启。',
                        )
                      }
                    >
                      确认{enabled ? '关闭' : '开启'}
                    </button>
                  </div>
                </div>
              )}
              <div className="ac-summary ac-row">
                <div>
                  <h4>
                    通行码 <span className="st-tag">{passcodeRequired ? '已设置' : '未设置'}</span>
                  </h4>
                  <p className="st-note">
                    {passcodeRequired ? '更换后，成员需要重新解锁。' : '共享开启后，登录成员无需解锁。'}
                  </p>
                </div>
                <div className="ac-actions">
                  {passcodeRequired && (
                    <button
                      className="st-link"
                      type="button"
                      disabled={action.busy}
                      onClick={() => {
                        action.clear()
                        setEditor('clear')
                      }}
                    >
                      移除通行码
                    </button>
                  )}
                  <button
                    className="st-outline"
                    type="button"
                    disabled={action.busy}
                    onClick={() => {
                      action.clear()
                      setEditor('code')
                    }}
                  >
                    {passcodeRequired ? '更换通行码' : '设置通行码'}
                  </button>
                </div>
              </div>
              {editor === 'code' && (
                <form
                  className="ac-editor"
                  onSubmit={(event) => {
                    event.preventDefault()
                    update(
                      '/admin/shared/passcode',
                      'PUT',
                      { passcode: field(event).get('passcode') },
                      '已更新通行码，旧授权已失效。',
                    )
                  }}
                >
                  <label className="st-field">
                    新通行码（8–128 个字符）
                    <input
                      autoFocus
                      name="passcode"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={8}
                      maxLength={128}
                      disabled={action.busy}
                    />
                  </label>
                  <div className="st-actions">
                    <button
                      className="st-outline"
                      type="button"
                      disabled={action.busy}
                      onClick={() => setEditor(undefined)}
                    >
                      取消
                    </button>
                    <button className="st-primary" disabled={action.busy}>
                      {action.busy ? '保存中…' : '保存通行码'}
                    </button>
                  </div>
                </form>
              )}
              {editor === 'clear' && (
                <div className="ac-editor">
                  <p>移除后，只要站点共享开启，所有已登录账户都能调用共享模型，并可能产生费用。</p>
                  <div className="st-actions">
                    <button
                      className="st-outline"
                      type="button"
                      disabled={action.busy}
                      onClick={() => setEditor(undefined)}
                    >
                      取消
                    </button>
                    <button
                      className="st-danger"
                      type="button"
                      disabled={action.busy}
                      onClick={() =>
                        update('/admin/shared/passcode', 'PUT', { passcode: null }, '已移除通行码要求。')
                      }
                    >
                      确认移除通行码
                    </button>
                  </div>
                </div>
              )}
            </div>
            <div className="ac-row ac-model-tools">
              <ModelFilters
                label="共享模型分类"
                value={filter}
                entries={channels.filter(searchMatches)}
                disabled={action.busy}
                onChange={(next) => {
                  if (next !== filter) {
                    clearEdits()
                    setFilter(next)
                  }
                }}
              />
              {channels.length > 0 && (
                <label className="ac-binding-filter">
                  <input
                    type="search"
                    aria-label="搜索共享渠道或模型"
                    placeholder="搜索渠道、模型或账户"
                    value={search}
                    disabled={action.busy}
                    onChange={(event) => {
                      clearEdits()
                      setSearch(event.target.value)
                    }}
                  />
                </label>
              )}
            </div>
            {channels.length === 0 && (
              <Empty>还没有共享模型。点击「添加共享渠道」，填写连接信息后选择模型。</Empty>
            )}
            {channels.length > 0 && !channels.some(matches) && (
              <Empty>
                {query || filter === 'all'
                  ? '没有匹配的共享模型，试试渠道名或完整模型 ID。'
                  : `还没有共享的${modelTypeLabels[filter]}。可添加共享渠道，或在「全部」中选择已有渠道绑定其他模型。`}
              </Empty>
            )}
            {groups(channels).map(([key, items]) => {
              const filtered = items.filter(matches)
              const first = filtered[0]
              if (!first) return null
              return (
                <section className="ac-model-group" key={key}>
                  <div className="ac-row">
                    <h4>{first.name}</h4>
                    <span className="st-note">
                      {protocol[first.kind]} · {first.ownerName}
                    </span>
                  </div>
                  <ul className="ac-list" aria-label={`${first.name}模型列表`}>
                    {filtered.map((channel) => (
                      <li key={channel.id}>
                        <div className="ac-row">
                          <div className="ac-item">
                            <strong>{channel.model}</strong>{' '}
                            <span className={channel.enabled && enabled ? 'st-tag' : 'st-tag ac-off'}>
                              {channel.enabled ? (enabled ? '已启用' : '随站点暂停') : '已停用'}
                            </span>
                            {channel.videoProfile && (
                              <small className="st-note">兼容 {videoTitle(channel.videoProfile)}</small>
                            )}
                          </div>
                          <div className="ac-actions">
                            <ModelTypeSelect
                              id={channel.model}
                              label={`${channel.model} · ${channel.name}`}
                              value={channel.modelType}
                              profile={channel.videoProfile}
                              allowVideo={channel.kind === 'openai' || !!channel.supportsNativeBanana}
                              disabled={action.busy}
                              onChange={(value) => classify(channel.id, value)}
                            />
                            <button
                              className="st-link"
                              type="button"
                              disabled={action.busy}
                              onClick={() => {
                                action.clear()
                                setBinding(binding === channel.id ? '' : channel.id)
                                setRemoving('')
                              }}
                            >
                              {binding === channel.id ? '收起绑定' : '绑定其他模型'}
                            </button>
                            <button
                              className="st-link"
                              type="button"
                              disabled={action.busy}
                              onClick={() => {
                                action.clear()
                                setRemoving(channel.id)
                                setBinding('')
                              }}
                            >
                              移除
                            </button>
                            <button
                              className="st-outline"
                              type="button"
                              disabled={action.busy}
                              onClick={() =>
                                update(
                                  `/admin/shared/channels/${channel.id}`,
                                  'PATCH',
                                  { enabled: !channel.enabled },
                                  channel.enabled ? '该模型绑定已停用。' : '该模型绑定已启用。',
                                )
                              }
                            >
                              {channel.enabled ? '停用' : '启用'}
                            </button>
                          </div>
                        </div>
                        {binding === channel.id && (
                          <BindModels
                            channel={channel}
                            action={action}
                            siblings={items.map((item) => item.model)}
                            onSaved={(data) => {
                              resource.setData(data)
                              setBinding('')
                              setSearch('')
                              setFilter('all')
                            }}
                          />
                        )}
                        {removing === channel.id && (
                          <div className="ac-editor">
                            <p>确认移除「{channel.model}」？同一渠道的其他模型不受影响。</p>
                            <div className="st-actions">
                              <button
                                className="st-outline"
                                type="button"
                                disabled={action.busy}
                                onClick={() => setRemoving('')}
                              >
                                取消
                              </button>
                              <button
                                className="st-danger"
                                type="button"
                                disabled={action.busy}
                                onClick={() => remove(channel.id)}
                              >
                                确认移除
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </>
        )}
      </Load>
    </>
  )
}

function BindModels({
  action,
  channel,
  siblings,
  onSaved,
}: {
  action: Action
  channel: SharedChannel
  siblings: string[]
  onSaved: (data: SharedSettings) => void
}) {
  const [catalog, setCatalog] = useState<SharedCatalog>()
  const [selected, setSelected] = useState<string[]>([])
  const [types, setTypes] = useState<ModelTypes>({})
  const [category, setCategory] = useState<ModelFilter>('all')
  const [search, setSearch] = useState('')
  const [manual, setManual] = useState('')
  const bound = new Set(siblings)
  const filter = search.trim().toLowerCase()
  const models = catalogMatches(catalog?.models ?? [], category, types, filter)
  const incompatible = (model: string) =>
    channel.kind === 'preview' || incompatibleModel(model, channel.kind, !!channel.supportsNativeBanana)
  const manualIds = manual.split(/[\s,，]+/).filter(Boolean)
  const requested = Array.from(new Set([...selected, ...manualIds]))
  const invalid = requested.some((id) => !validModelId(id) || bound.has(id) || incompatible(id))
  const issue = profileIssue(requested, types, channel.kind === 'openai' || !!channel.supportsNativeBanana)
  const presetIds = new Set(
    catalogMatches(
      channelPresets.map((m) => m.id),
      category,
      types,
      filter,
    ),
  )
  const presets = channelPresets.filter(
    ({ id }) => presetIds.has(id) && !bound.has(id) && !incompatible(id) && !catalog?.models.includes(id),
  )
  function toggle(id: string, checked: boolean) {
    if (checked) setTypes(withCategory(types, [id], category))
    else
      setTypes(
        retainedChoices(
          types,
          requested.filter((m) => m !== id),
        ),
      )
    setSelected(checked ? [...selected, id] : selected.filter((m) => m !== id))
  }
  const endpoint = `/admin/shared/channels/${channel.id}`
  return (
    <form
      className="ac-editor"
      onSubmit={(event) => {
        event.preventDefault()
        if (!requested.length || requested.length > 16 || invalid || issue) return
        void action.run(
          async () =>
            onSaved(await api(`${endpoint}/models`, 'POST', { models: modelBindings(requested, types) })),
          '新模型已绑定并默认停用。确认后可逐一启用。',
        )
      }}
    >
      <div className="ac-row">
        <div>
          <h4>复用此绑定的已保存渠道配置</h4>
          <p className="st-note">只获取目录，不会发起生成。新增模型默认停用。</p>
          {channel.supportsNativeBanana && category !== 'text' && category !== 'video' && (
            <p className="st-note">香蕉 3 将使用同站 Gemini 原生接口。未列出时请检查「稳定生图」分组权限。</p>
          )}
        </div>
        <button
          type="button"
          className="st-outline"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              setCatalog(await api<SharedCatalog>(`${endpoint}/catalog`, 'POST'))
            }, '模型目录已读取，请选择需要绑定的模型。')
          }
        >
          获取模型
        </button>
      </div>
      <ModelFilters label="补绑模型分类" value={category} disabled={action.busy} onChange={setCategory} />
      {catalog && (
        <>
          {catalog.truncated && <p className="st-note">只显示目录第一批结果；其他模型可手动填写 ID。</p>}
          <input
            type="search"
            aria-label="搜索模型目录"
            placeholder="搜索模型 ID"
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
            value={search}
            disabled={action.busy}
            onChange={(event) => setSearch(event.target.value)}
          />
          {models.length === 0 && (
            <Empty>{filter ? '没有匹配的模型。' : '未发现可以识别的模型 ID，请手动填写。'}</Empty>
          )}
          {models.length > 0 && (
            <fieldset className="st-models">
              <legend>
                可选模型 <span>{models.length} 个匹配</span>
              </legend>
              <div className="st-model-grid ac-catalog-options">
                {models.map((model) => (
                  <label className="st-model" key={model}>
                    <input
                      type="checkbox"
                      checked={requested.includes(model)}
                      disabled={
                        action.busy ||
                        manualIds.includes(model) ||
                        bound.has(model) ||
                        incompatible(model) ||
                        (!selected.includes(model) && requested.length >= 16)
                      }
                      onChange={(event) => toggle(model, event.target.checked)}
                    />
                    <span>
                      {model}
                      {!channelPresets.some((m) => m.id === model) &&
                        !Object.hasOwn(types, model) &&
                        '（未分类）'}
                      {bound.has(model) && '（已绑定）'}
                      {incompatible(model) && '（请另建对应协议的渠道）'}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
        </>
      )}
      {!!presets.length && (
        <fieldset className="st-models">
          <legend>
            本地预设 <span>仅绑定已开通的型号</span>
          </legend>
          <div className="st-model-grid ac-catalog-options">
            {presets.map(({ id, label }) => (
              <label className="st-model" key={id} title={id}>
                <input
                  type="checkbox"
                  checked={requested.includes(id)}
                  disabled={
                    action.busy ||
                    manualIds.includes(id) ||
                    (!selected.includes(id) && requested.length >= 16)
                  }
                  onChange={(event) => toggle(id, event.target.checked)}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <label className="st-field">
        手动填写模型 ID
        <input
          value={manual}
          maxLength={2100}
          disabled={action.busy}
          placeholder="多个 ID 用空格或逗号隔开"
          onChange={(event) => {
            const next = event.target.value
            const ids = next.split(/[\s,，]+/).filter(Boolean)
            setTypes(withCategory(retainedChoices(types, [...selected, ...ids]), ids, category))
            setManual(next)
          }}
        />
      </label>
      {!invalid && (
        <ModelTypeFields
          ids={requested}
          types={types}
          disabled={action.busy}
          onChange={(id, value) => setTypes((previous) => ({ ...previous, [id]: value }))}
        />
      )}
      <div className="ac-row">
        <p className="st-note" role="status">
          {issue ||
            (requested.some(incompatible)
              ? '此模型需要其他接口，请单独添加共享渠道。'
              : invalid
                ? '请检查模型 ID 格式或是否已绑定。'
                : `已选择 ${requested.length} / 16 个模型`)}
        </p>
        <button
          className="st-primary"
          disabled={action.busy || !requested.length || requested.length > 16 || invalid || !!issue}
        >
          绑定模型
        </button>
      </div>
    </form>
  )
}

function Queue({ action }: { action: Action }) {
  const resource = useResource<QueueState>('/admin/queue')
  const [category, setCategory] = useState<MediaFilter>('all')
  const [page, setPage] = useState(0)
  const [cancel, setCancel] = useState('')
  const jobs = useResource<AdminPage<AdminJob>>(
    `/admin/queue/jobs?limit=${pageSize}&offset=${page * pageSize}${category === 'all' ? '' : `&modelType=${category}`}`,
  )
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = field(event)
    const settings: QueueSettings = {
      concurrency: Number(data.get('concurrency')),
      timeoutSeconds: Number(data.get('timeout')),
      paused: data.get('paused') === 'on',
    }
    void action.run(async () => {
      resource.setData(await api('/admin/queue', 'PUT', settings))
      jobs.refresh()
    }, '队列设置已保存。')
  }
  return (
    <>
      <Heading title="任务队列" description="配置全站生成调度，并查看或取消尚未结束的任务。">
        <button
          type="button"
          className="st-outline"
          disabled={resource.pending || jobs.pending || action.busy}
          onClick={() => {
            action.clear()
            setCancel('')
            resource.refresh()
            jobs.refresh()
          }}
        >
          <ArrowClockwiseIcon aria-hidden size={15} />
          刷新
        </button>
      </Heading>
      <Load resource={resource}>
        {(state) => (
          <>
            <dl className="ac-stats">
              <div>
                <dt>排队任务</dt>
                <dd>{state.waiting}</dd>
              </div>
              <div>
                <dt>运行任务</dt>
                <dd>{state.running}</dd>
              </div>
              <div>
                <dt>并行生成</dt>
                <dd>
                  {state.active} / {state.concurrency}
                </dd>
              </div>
              <div>
                <dt>累计任务</dt>
                <dd>{state.jobs}</dd>
              </div>
              <div>
                <dt>画板 / 素材</dt>
                <dd>
                  {state.projects} / {state.media}
                </dd>
              </div>
            </dl>
            <form
              className="ac-editor"
              onSubmit={save}
              key={`${state.concurrency}:${state.timeoutSeconds}:${state.paused}`}
            >
              <h4>
                调度设置 <span className="st-tag">{state.paused ? '已暂停' : '运行中'}</span>
              </h4>
              <div className="ac-fields">
                <label className="st-field">
                  全站并发数（1–{MAX_CONCURRENCY}）
                  <input
                    name="concurrency"
                    type="number"
                    min={1}
                    max={MAX_CONCURRENCY}
                    required
                    defaultValue={state.concurrency}
                    disabled={action.busy}
                  />
                </label>
                <label className="st-field">
                  单张图片最长等待（秒）
                  <input
                    name="timeout"
                    type="number"
                    min={30}
                    max={360}
                    required
                    defaultValue={state.timeoutSeconds}
                    disabled={action.busy}
                  />
                </label>
              </div>
              <label className="st-check">
                <input name="paused" type="checkbox" defaultChecked={state.paused} disabled={action.busy} />
                暂停领取新任务
              </label>
              <p className="st-note">
                各账号轮流领取任务。视频最多等待 15 分钟，另有并发限制；上方等待时间只适用于图片。
              </p>
              <p className="st-note">
                暂停或降低并发不会中断已发出的请求。超时不会自动重试；部分上游接口可能先行超时。
              </p>
              <div className="st-actions">
                <button className="st-primary" disabled={action.busy}>
                  {action.busy ? '保存中…' : '保存队列设置'}
                </button>
              </div>
            </form>
          </>
        )}
      </Load>
      <div className="ac-row">
        <h4>未完成任务</h4>
        <HistoryFilters
          label="任务类型"
          value={category}
          onChange={(next) => {
            setPage(0)
            setCancel('')
            setCategory(next)
          }}
        />
      </div>
      <Load resource={jobs}>
        {({ items, more }) => (
          <>
            {items.length === 0 && <Empty>目前没有运行或排队的任务。</Empty>}
            <ul className="ac-list" aria-label="未完成任务列表">
              {items.map((job) => (
                <li key={job.id}>
                  <div className="ac-row">
                    <div className="ac-item">
                      <div>
                        <strong>{job.model}</strong>{' '}
                        <span className="st-tag">{job.status === 'pending' ? '等待中' : '运行中'}</span>
                      </div>
                      <p className="st-note">
                        {job.ownerName} ·{' '}
                        {job.modelType === 'video'
                          ? `视频${job.progress == null ? '' : ` · ${job.progress}%`}`
                          : `图片 · ${job.finished}/${job.total} 张已处理`}{' '}
                        · {dateTime(job.created)}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="st-outline"
                      disabled={action.busy}
                      onClick={() => {
                        action.clear()
                        setCancel(job.id)
                      }}
                    >
                      取消任务
                    </button>
                  </div>
                  {cancel === job.id && (
                    <div className="ac-editor">
                      <p>
                        {job.modelType === 'video'
                          ? '停止等待此视频？上游可能继续生成并计费，本站将不再接收成片。'
                          : '停止这个任务？已生成的图片会保留，但已经发给模型的请求仍可能计费。'}
                      </p>
                      <div className="st-actions">
                        <button
                          className="st-outline"
                          type="button"
                          disabled={action.busy}
                          onClick={() => setCancel('')}
                        >
                          保留任务
                        </button>
                        <button
                          className="st-danger"
                          type="button"
                          disabled={action.busy}
                          onClick={() =>
                            void action.run(async () => {
                              await api(`/admin/queue/jobs/${job.id}/cancel`, 'POST')
                              setCancel('')
                              resource.refresh()
                              jobs.refresh()
                            }, '已取消任务。')
                          }
                        >
                          确认取消
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <Pager
              page={page}
              more={more}
              busy={action.busy}
              onChange={(next) => {
                setCancel('')
                setPage(next)
              }}
            />
          </>
        )}
      </Load>
    </>
  )
}

const errorSources = { generation: '生成', text: '反推提示词', storage: '对象存储', server: '服务' } as const
function Errors({ action }: { action: Action }) {
  const [source, setSource] = useState('')
  const [page, setPage] = useState(0)
  const [jobId, setJobId] = useState('')
  const filters = new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize) })
  if (source) filters.set('source', source)
  if (jobId) filters.set('jobId', jobId)
  const resource = useResource<AdminPage<AdminError>>(`/admin/errors?${filters}`)
  return (
    <>
      <Heading title="错误日志" description="查看脱敏摘要；不会显示用户提示词、密钥或上游原始响应。">
        <Refresh resource={resource} action={action} />
      </Heading>
      <form
        className="ac-filter"
        onSubmit={(event) => {
          event.preventDefault()
          setJobId(String(field(event).get('id') ?? '').trim())
          setPage(0)
        }}
      >
        <select
          aria-label="错误来源"
          value={source}
          onChange={(event) => {
            setSource(event.target.value)
            setPage(0)
          }}
        >
          <option value="">全部来源</option>
          {Object.entries(errorSources).map(([key, label]) => (
            <option value={key} key={key}>
              {label}
            </option>
          ))}
        </select>
        <input
          type="search"
          name="id"
          aria-label="按任务 ID 查询错误"
          placeholder="按任务 ID 查询"
          maxLength={36}
        />
        <button className="st-outline">查询</button>
      </form>
      <Load resource={resource}>
        {({ items, more }) => (
          <>
            {items.length === 0 && <Empty>没有符合筛选条件的错误。</Empty>}
            <ul className="ac-list" aria-label="错误记录">
              {items.map((error) => (
                <li key={error.id}>
                  <p>
                    <span className="st-tag">{errorSources[error.source]}</span> {error.message}
                  </p>
                  <p className="st-note">
                    {dateTime(error.created)}
                    {error.jobId && (
                      <>
                        {' '}
                        · 任务 {error.jobId}
                        {error.index !== null && ` · 第 ${error.index + 1} 张`}
                      </>
                    )}
                  </p>
                </li>
              ))}
            </ul>
            <Pager page={page} more={more} busy={action.busy} onChange={setPage} />
          </>
        )}
      </Load>
    </>
  )
}

function auditLabel(action: AdminAudit['action']) {
  const labels: Record<string, string> = {
    'user.create': '新建账户',
    'user.rename': '修改账户名称',
    'user.disable': '禁用账户',
    'user.restore': '恢复账户',
    'user.reset-password': '重置密码',
    'registration.update': '修改注册设置',
    'branding.update': '更新站点品牌',
    'shared.update': '切换站点共享',
    'shared.passcode': '更新共享通行码',
    'shared.grant': '尝试解锁共享',
    'channel.create': '添加共享模型',
    'channel.delete': '移除共享模型',
    'channel.update': '切换共享模型',
    'queue.update': '修改队列设置',
    'job.cancel': '取消任务',
    'storage.mode': '切换存储模式',
    'storage.create': '新建存储连接',
    'storage.update': '更新存储连接',
    'storage.probe': '测试存储连接',
    'storage.delete': '删除存储连接',
    'storage.cleanup': '启动存储清理',
    'storage.video-relay': '设置视频参考图转发',
  }
  return labels[action] ?? '管理操作'
}

const auditTargets: Record<string, string> = {
  open: '开启',
  closed: '关闭',
  required: '要求通行码',
  removed: '移除通行码',
  manual: '手动直链',
  origin: '公司 HTTPS 入口',
  object: '对象存储',
  inherit: '沿用服务器环境设置',
}
function Audit({ action }: { action: Action }) {
  const [page, setPage] = useState(0)
  const resource = useResource<AdminPage<AdminAudit>>(
    `/admin/audit-events?limit=${pageSize}&offset=${page * pageSize}`,
  )
  return (
    <>
      <Heading title="操作审计" description="核对管理变更的执行人、时间和结果。最近保留 10,000 条记录。">
        <Refresh resource={resource} action={action} />
      </Heading>
      <Load resource={resource}>
        {({ items, more }) => (
          <>
            {items.length === 0 && <Empty>控制台操作和共享解锁记录会出现在这里。</Empty>}
            <ul className="ac-list" aria-label="审计记录">
              {items.map((entry) => (
                <li className="ac-row" key={entry.id}>
                  <div className="ac-item">
                    <div>
                      <strong>{auditLabel(entry.action)}</strong>{' '}
                      <span className="st-tag">{entry.success ? '成功' : '失败'}</span>
                    </div>
                    <p className="st-note">
                      {entry.actorName} · {dateTime(entry.created)}
                      {entry.targetId && <> · {auditTargets[entry.targetId] ?? entry.targetId}</>}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            <Pager page={page} more={more} busy={action.busy} onChange={setPage} />
          </>
        )}
      </Load>
    </>
  )
}
