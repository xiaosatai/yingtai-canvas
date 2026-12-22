import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowClockwiseIcon,
  CheckCircleIcon,
  PlugsIcon,
  EyeIcon,
  EyeSlashIcon,
  PlugsConnectedIcon,
  PlusIcon,
  ShieldCheckIcon,
  SignOutIcon,
  TrashIcon,
  UserCircleIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import { builtinModels, modelName } from '../../shared/image-options.ts'
import type { SharedAccess, SharedCatalog } from '../../shared/admin.ts'
import { wukongRootForProtocol, wukongStandardAddress } from '../../shared/channel-routes.ts'
import type { Channel, User } from '../../shared/types.ts'
import { videoTitle } from '../../shared/video.ts'
import { AdminConsole } from './AdminConsole.tsx'
import { api, message, RequestError } from './api.ts'
import {
  ChannelCatalog,
  ModelFilters,
  ModelTypeFields,
  ModelTypeSelect,
  type CatalogState,
} from './ChannelCatalog.tsx'
import {
  banana3Id,
  categoryPatch,
  channelPresets,
  incompatibleModel,
  matchesCatalogModel,
  modelBindings,
  modelTypeFor,
  modelTypeLabels,
  profileIssue,
  retainedChoices,
  selectOnProtocolSwitch,
  validModelId,
  videoPresets,
  withCategory,
  type ModelChoice,
  type ModelFilter,
  type ChannelModelDraft,
} from './channel-models.ts'
import { McpAccess } from './McpAccess.tsx'
import './settings.css'

type Tab = 'account' | 'channels' | 'admin' | 'mcp'
type Props = {
  tab: Tab
  openVideoRelay?: boolean
  project: { id: string; title: string }
  user: User
  channels: Channel[]
  onClose: () => void
  suggestedModel?: string
  onChannels: (channels: Channel[], added?: Channel) => void
  beforeAuth: () => Promise<void>
}

const pages = [
  { id: 'account', label: '账户', Icon: UserCircleIcon },
  { id: 'channels', label: '模型渠道', Icon: PlugsConnectedIcon },
  { id: 'mcp', label: 'MCP', Icon: PlugsIcon },
  { id: 'admin', label: '管理', Icon: ShieldCheckIcon },
] as const
const roles = { guest: '访客', member: '普通用户', admin: '管理员' }

function errorText(e: unknown) {
  return e instanceof TypeError ? '无法连接画板服务，请检查网络后重试。' : message(e)
}

function useAction() {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error: boolean }>()
  function clear() {
    setNotice(undefined)
  }
  async function run(work: () => Promise<void>, success?: string) {
    if (busy) return
    clear()
    setBusy(true)
    try {
      await work()
      if (success) setNotice({ text: success, error: false })
    } catch (e) {
      setNotice({ text: errorText(e), error: true })
    } finally {
      setBusy(false)
    }
  }
  const feedback = notice && (
    <p className={notice.error ? 'st-error' : 'st-success'} role={notice.error ? 'alert' : 'status'}>
      {notice.error ? <WarningCircleIcon size={18} /> : <CheckCircleIcon size={18} />}
      {notice.text}
    </p>
  )
  return { busy, run, clear, feedback }
}
type Action = ReturnType<typeof useAction>

export function Settings({
  tab,
  openVideoRelay,
  user,
  channels,
  onClose,
  onChannels,
  beforeAuth,
  suggestedModel,
  project,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [page, setPage] = useState<Tab>(tab === 'admin' && user.role !== 'admin' ? 'account' : tab)
  const action = useAction()
  const inactive = { ...action, feedback: undefined }
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  function navigate(next: Tab) {
    if (next === page) return
    action.clear()
    setPage(next)
  }

  async function reloadChannels() {
    onChannels(await api<Channel[]>('/channels'))
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="st-title"
      className={page === 'admin' && user.role === 'admin' ? 'st-dialog st-dialog-admin' : 'st-dialog'}
      onCancel={(event) => {
        event.preventDefault()
        if (!action.busy) onClose()
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onKeyUp={(event) => event.stopPropagation()}
      onPaste={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <header className="st-header">
        <h2 id="st-title">设置</h2>
        <button
          type="button"
          className="st-icon"
          aria-label="关闭设置"
          onClick={onClose}
          disabled={action.busy}
        >
          <XIcon size={20} />
        </button>
      </header>
      <nav className="st-nav" aria-label="设置分类">
        {pages.map(
          ({ id, label, Icon }) =>
            (id !== 'admin' || user.role === 'admin') &&
            (id !== 'mcp' || user.role !== 'guest') && (
              <button
                type="button"
                key={id}
                aria-current={page === id ? 'page' : undefined}
                onClick={() => navigate(id)}
                disabled={action.busy}
              >
                <Icon size={18} aria-hidden />
                {label}
              </button>
            ),
        )}
      </nav>
      <section className="st-content" hidden={page !== 'account'}>
        <Account
          user={user}
          beforeAuth={beforeAuth}
          active={page === 'account'}
          action={page === 'account' ? action : inactive}
        />
      </section>
      <section className="st-content" hidden={page !== 'channels'}>
        <Channels
          user={user}
          channels={channels}
          active={page === 'channels'}
          suggestedModel={tab === 'channels' ? suggestedModel : undefined}
          onChannels={onChannels}
          reloadChannels={reloadChannels}
          action={page === 'channels' ? action : inactive}
          openAccount={() => navigate('account')}
        />
      </section>
      {page === 'mcp' && user.role !== 'guest' && (
        <section className="st-content">
          <McpAccess project={project} user={user} action={action} flush={beforeAuth} />
        </section>
      )}
      {page === 'admin' && user.role === 'admin' && (
        <section className="st-content ac-content">
          <AdminConsole
            openVideoRelay={openVideoRelay}
            action={action}
            reloadChannels={reloadChannels}
            renderAdd={(initialFilter, cancel, saved) => (
              <AddChannel
                admin
                sharedOnly
                initialFilter={initialFilter}
                action={inactive}
                cancel={cancel}
                saved={saved}
              />
            )}
          />
        </section>
      )}
    </dialog>
  )
}

function Account({
  user,
  beforeAuth,
  action,
  active,
}: Pick<Props, 'user' | 'beforeAuth'> & { action: Action; active: boolean }) {
  const [register, setRegister] = useState(true)
  const [registration, setRegistration] = useState<boolean>()
  const [policyReady, ready] = useState(false)
  const [visible, setVisible] = useState(false)
  const { busy, run, clear, feedback } = action
  const canRegister = registration === true
  const registering = canRegister && register
  useEffect(() => {
    if (!active || user.role !== 'guest') return
    let current = true
    void api<{ enabled: boolean }>('/registration')
      .then(
        ({ enabled }) => {
          if (current) setRegistration(enabled)
        },
        () => {
          if (current) setRegistration(undefined)
        },
      )
      .finally(() => {
        if (current) ready(true)
      })
    return () => {
      current = false
    }
  }, [active, user.role])
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const guest = user.role === 'guest'
    const fields = new FormData(event.currentTarget)
    void run(async () => {
      await beforeAuth()
      if (guest) {
        await api<User>(registering ? '/register' : '/login', 'POST', {
          name: fields.get('name'),
          password: fields.get('password'),
        })
      } else {
        await api<void>('/logout', 'POST')
      }
      // Drop the previous user's project hash and boot with the new session cookie.
      window.location.replace('/')
    })
  }
  if (user.role !== 'guest') {
    return (
      <form className="st-stack" onSubmit={submit}>
        <div className="st-row">
          <h3>{user.name}</h3>
          <span className="st-tag">{roles[user.role]}</span>
        </div>
        <p className="st-note">退出后将切换为访客。重新登录即可继续编辑这个账户的画板。</p>
        {feedback}
        <div>
          <button className="st-outline" disabled={busy}>
            <SignOutIcon size={18} />
            {busy ? '正在退出…' : '退出登录'}
          </button>
        </div>
      </form>
    )
  }
  if (!policyReady)
    return (
      <p className="st-note" role="status">
        正在读取账户设置…
      </p>
    )
  return (
    <form className="st-stack" onSubmit={submit}>
      <div className="st-row">
        <h3>{registering ? '注册新账户' : '登录已有账户'}</h3>
        {canRegister && (
          <button
            type="button"
            className="st-link"
            disabled={busy}
            onClick={() => {
              clear()
              setVisible(false)
              setRegister(!register)
            }}
          >
            {registering ? '已有账户？登录' : '注册新账户'}
          </button>
        )}
      </div>
      <p className="st-note">
        {registering
          ? '注册会保留当前访客的画板和素材，之后可以在其他设备上登录。'
          : registration === false
            ? '自助注册已关闭。如需新账户，请联系管理员。登录后将无法再访问当前访客的画板。'
            : canRegister
              ? '登录后将无法再访问当前访客的画板。若要保留这些画板，请先注册新账户。'
              : '登录后将无法再访问当前访客的画板。'}
      </p>
      <label className="st-field">
        账号
        <input
          name="name"
          required
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          disabled={busy}
          placeholder={registering ? '2–32 个字符' : '输入账号'}
        />
        {registering && <span className="st-note">可用中文、字母、数字、下划线、点或短横线。</span>}
      </label>
      <div className="st-field">
        <label htmlFor="st-password">密码</label>
        <div className="st-password">
          <input
            id="st-password"
            key={registering ? 'new' : 'current'}
            type={visible ? 'text' : 'password'}
            name="password"
            autoComplete={registering ? 'new-password' : 'current-password'}
            disabled={busy}
            required
            minLength={8}
            maxLength={128}
            placeholder={registering ? '8–128 个字符' : '输入密码'}
          />
          <button
            type="button"
            className="st-icon"
            aria-label={visible ? '隐藏密码' : '显示密码'}
            disabled={busy}
            onClick={() => setVisible(!visible)}
          >
            {visible ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
          </button>
        </div>
      </div>
      {feedback}
      <button className="st-primary" disabled={busy}>
        {busy ? '正在处理…' : registering ? '注册并保留画板' : '登录'}
      </button>
    </form>
  )
}

type ChannelProps = Pick<Props, 'user' | 'channels' | 'onChannels' | 'suggestedModel'> & {
  action: Action
  active: boolean
  reloadChannels: () => Promise<void>
  openAccount: () => void
}
const protocol = { openai: 'OpenAI 兼容', gemini: 'Gemini 原生' } as const
type Protocol = keyof typeof protocol

function Channels({
  user,
  channels,
  onChannels,
  action,
  openAccount,
  suggestedModel,
  active,
  reloadChannels,
}: ChannelProps) {
  const suggested = channelPresets.find((m) => m.id === suggestedModel)
  const [adding, setAdding] = useState(Boolean(suggested))
  const [filter, setFilter] = useState<ModelFilter>('all')
  const [search, setSearch] = useState('')
  const [removing, setRemoving] = useState('')
  const [access, setAccess] = useState<SharedAccess>()
  const { busy, run, clear, feedback } = action
  const admin = user.role === 'admin'
  const query = search.trim().toLowerCase()
  const matching = channels.filter(
    (c) =>
      (user.role !== 'guest' || c.kind === 'preview') &&
      (!c.shared || c.kind === 'preview' || !access || access.authorized) &&
      (c.name.toLowerCase().includes(query) ||
        (c.kind !== 'preview' && modelTypeLabels[c.modelType ?? 'image'].includes(query)) ||
        (c.videoProfile && videoTitle(c.videoProfile).toLowerCase().includes(query)) ||
        matchesCatalogModel(
          c.model,
          channelPresets.find((m) => m.id === c.model)?.label ?? modelName(c),
          query,
        )),
  )
  const visible = matching.filter(
    (c) => filter === 'all' || (c.kind !== 'preview' && (c.modelType ?? 'image') === filter),
  )
  useEffect(() => {
    if (!active || user.role === 'guest') return
    let current = true
    void api<SharedAccess>('/channel-access').then(
      (status) => {
        if (current) setAccess(status)
      },
      () => {
        if (current) setAccess(undefined)
      },
    )
    return () => {
      current = false
    }
  }, [active, user.role])

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const passcode = new FormData(form).get('passcode')
    void run(async () => {
      const status = await api<SharedAccess>('/channel-access', 'POST', { passcode })
      form.reset()
      await reloadChannels()
      setAccess(status)
    }, '已解锁共享渠道。')
  }
  function remove(channel: Channel) {
    void run(
      async () => {
        await api<void>('/channels/' + encodeURIComponent(channel.id), 'DELETE')
        onChannels(channels.filter((item) => item.id !== channel.id))
        setRemoving('')
      },
      `已移除 ${modelName(channel)}，其他模型不受影响。`,
    )
  }
  function classify(channel: Channel, choice: ModelChoice) {
    const patch = categoryPatch(choice)
    void run(
      async () => {
        const updated = await api<Channel>('/channels/' + encodeURIComponent(channel.id), 'PATCH', patch)
        onChannels(channels.map((item) => (item.id === updated.id ? updated : item)))
        if (filter !== 'all') setFilter(patch.modelType)
      },
      `已将 ${modelName(channel)} 设为${modelTypeLabels[patch.modelType]}。`,
    )
  }
  if (adding && user.role !== 'guest') {
    return (
      <AddChannel
        admin={admin}
        suggested={suggested}
        initialFilter={suggested?.id && videoPresets.some((m) => m.id === suggested.id) ? 'video' : filter}
        action={action}
        cancel={() => {
          clear()
          setAdding(false)
        }}
        saved={(added) => {
          onChannels(
            [...channels, ...added],
            added.find((channel) => channel.modelType === 'image'),
          )
          setSearch('')
          if (filter !== 'all' && added.some((c) => c.modelType !== filter)) setFilter('all')
          setAdding(false)
        }}
      />
    )
  }
  return (
    <div className="st-stack">
      <div className="st-row">
        <h3>可用渠道与模型</h3>
        {user.role !== 'guest' && (
          <div className="st-actions">
            <button
              type="button"
              className="st-icon"
              disabled={busy}
              title="刷新可用模型"
              aria-label="刷新可用模型"
              onClick={() =>
                void run(async () => {
                  const [status, latest] = await Promise.all([
                    api<SharedAccess>('/channel-access'),
                    api<Channel[]>('/channels'),
                  ])
                  setAccess(status)
                  onChannels(latest)
                  setRemoving('')
                }, '可用模型已刷新。')
              }
            >
              <ArrowClockwiseIcon size={18} />
            </button>
            <button
              type="button"
              className="st-primary"
              disabled={busy}
              onClick={() => {
                clear()
                setRemoving('')
                setAdding(true)
              }}
            >
              <PlusIcon size={16} />
              添加渠道
            </button>
          </div>
        )}
      </div>
      {user.role !== 'guest' && (
        <p className="st-note">
          图片模型用于绘图，视频模型用于视频生成框。反推和图片改字需要支持图像输入的文字模型。
        </p>
      )}
      {!removing && feedback}
      {user.role === 'member' && access?.enabled && access.passcodeRequired && !access.authorized && (
        <form className="st-stack st-shared-unlock" onSubmit={unlock}>
          <div>
            <h3>解锁共享渠道</h3>
            <p className="st-note">输入管理员提供的通行码，与你的登录密码不同。</p>
          </div>
          <label className="st-field">
            共享通行码
            <input
              name="passcode"
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete="off"
              disabled={busy}
            />
          </label>
          <div className="st-actions">
            <button className="st-primary" disabled={busy}>
              {busy ? '正在验证…' : '解锁共享渠道'}
            </button>
          </div>
        </form>
      )}
      {user.role === 'member' && access?.enabled === false && (
        <p className="st-note">站点共享已关闭，你仍可使用个人渠道和本地试绘。</p>
      )}
      {user.role !== 'guest' && (
        <ModelFilters
          label="可用模型分类"
          value={filter}
          entries={matching}
          disabled={busy}
          onChange={(next) => {
            setFilter(next)
            setRemoving('')
            clear()
          }}
        />
      )}
      {user.role !== 'guest' && (channels.length > 1 || search) && (
        <input
          type="search"
          aria-label="搜索渠道或模型"
          placeholder="搜索渠道、模型名称或 ID"
          disabled={busy}
          value={search}
          onChange={(event) => {
            clear()
            setRemoving('')
            setSearch(event.target.value)
          }}
        />
      )}
      {visible.length === 0 && (
        <p className="st-note">
          {filter === 'all' || query
            ? '没有匹配的渠道或模型。'
            : `暂无可用的${modelTypeLabels[filter]}。可添加个人渠道，或联系管理员启用共享模型。`}
        </p>
      )}
      <ul className="st-list">
        {visible.map((channel) => {
          const preview = channel.kind === 'preview'
          const canRemove = !preview && user.role !== 'guest' && (!channel.shared || admin)
          const confirm = removing === channel.id
          return (
            <li key={channel.id}>
              <div className="st-row">
                <div className="st-channel">
                  <strong>{preview ? channel.name : modelName(channel)}</strong>
                  <span className="st-tag">{preview ? '非 AI' : channel.shared ? '共享' : '个人'}</span>
                  {!preview && !canRemove && (
                    <span className="st-tag">{modelTypeLabels[channel.modelType ?? 'image']}</span>
                  )}
                </div>
                {canRemove && !confirm && (
                  <ModelTypeSelect
                    id={channel.model}
                    label={`${channel.model} · ${channel.name}`}
                    value={channel.modelType}
                    profile={channel.videoProfile}
                    allowVideo={channel.kind === 'openai' || !!wukongStandardAddress(channel.url)}
                    disabled={busy}
                    onChange={(value) => classify(channel, value)}
                  />
                )}
                {canRemove && !confirm && (
                  <button
                    type="button"
                    className="st-icon st-remove"
                    disabled={busy}
                    aria-label={`移除模型 ${channel.model} · ${channel.name}`}
                    title="仅移除此模型绑定"
                    onClick={() => {
                      clear()
                      setRemoving(channel.id)
                    }}
                  >
                    <TrashIcon size={18} />
                  </button>
                )}
              </div>
              {channel.kind === 'preview' ? (
                <p className="st-note">仅预览构图和色彩，不调用 AI 模型，也不产生模型费用。</p>
              ) : (
                <p className="st-note">
                  {channel.name} · {protocol[channel.kind]}
                  {channel.videoProfile && <> · 兼容 {videoTitle(channel.videoProfile)}</>}
                  {channel.model !== modelName(channel) && <> · {channel.model}</>}
                  <br />
                  {channel.url}
                </p>
              )}
              {canRemove && confirm && (
                <div className="st-confirm" role="group" aria-label="确认移除模型">
                  <p>
                    从「{channel.name}」移除 {modelName(channel)}？同一渠道的其他模型不受影响。
                    {channel.shared
                      ? '所有用户将无法再通过此绑定调用该模型。'
                      : '再次添加时需要重新输入密钥。'}
                  </p>
                  {feedback}
                  <div className="st-actions">
                    <button
                      type="button"
                      autoFocus
                      className="st-outline"
                      disabled={busy}
                      onClick={() => {
                        clear()
                        setRemoving('')
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="st-danger"
                      disabled={busy}
                      onClick={() => remove(channel)}
                    >
                      {busy ? '正在移除…' : '确认移除'}
                    </button>
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {user.role === 'guest' && (
        <div className="st-stack">
          <p className="st-note">
            {suggested
              ? `使用 ${suggested.label} 需要接入 ${protocol[suggested.kind]} 渠道。`
              : '访客可使用本地试绘。'}
            登录后，可以使用已获授权的共享模型，也可以添加自己的渠道。
          </p>
          <dl className="st-catalog">
            {(['openai', 'gemini'] as const).map((kind) => (
              <div key={kind}>
                <dt>{protocol[kind]}</dt>
                <dd>
                  {channelPresets
                    .filter((m) => m.kind === kind)
                    .map((m) => m.label)
                    .join('、')}
                </dd>
              </div>
            ))}
          </dl>
          <div>
            <button type="button" className="st-primary" onClick={openAccount}>
              注册或登录
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function checkModels(ids: string[], kind: Protocol, wukong: boolean) {
  if (ids.length > 16) return '每次最多添加 16 个模型。'
  if (ids.some((id) => !validModelId(id)))
    return '普通模型 ID 最多 128 个字符，以英文字母或数字开头，仅可额外使用点、短横线和下划线；指定的满参型号请用完整 ID。'
  if (ids.some((id) => incompatibleModel(id, kind, wukong)))
    return '有模型不适用于当前接口，请按接口类型分别添加。'
  if (new Set(ids).size !== ids.length) return '模型 ID 重复，请检查勾选项和手动输入。'
  return ''
}

function AddChannel({
  admin,
  sharedOnly = false,
  initialFilter,
  suggested,
  action,
  cancel,
  saved,
}: {
  admin: boolean
  sharedOnly?: boolean
  initialFilter: ModelFilter
  suggested?: (typeof channelPresets)[number]
  action: Action
  cancel: () => void
  saved: (channels: Channel[]) => void
}) {
  const errorId = useId()
  const [filter, setFilter] = useState<ModelFilter>(initialFilter)
  const [kind, setKind] = useState<Protocol>(suggested?.kind ?? 'openai')
  type Draft = ChannelModelDraft
  const [drafts, setDrafts] = useState<Partial<Record<Protocol, Draft>>>({})
  const [touched, setTouched] = useState(false)
  const [upstream, setUpstream] = useState<string[]>([])
  const [catalog, setCatalog] = useState<CatalogState>({ type: 'idle' })
  const [automatic, setAutomatic] = useState(false)
  const [query, setQuery] = useState('')
  const [wukong, setWukong] = useState(false)
  const [switched, setSwitched] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const request = useRef<object | null>(null)
  const { busy, run, feedback, clear } = action
  const result = 'result' in catalog ? catalog.result : undefined
  const returned = new Set(result?.models)
  const options = builtinModels.filter((m) => !incompatibleModel(m.id, kind, wukong) && !returned.has(m.id))
  const videoOptions = videoPresets.filter(
    (m) => !incompatibleModel(m.id, kind, wukong) && !returned.has(m.id),
  )
  const emptyDraft = (protocol: Protocol): Draft => ({
    selected: suggested?.kind === protocol ? [suggested.id] : [],
    custom: '',
    preferred: '',
  })
  const { selected, custom, preferred, types = {} } = drafts[kind] ?? emptyDraft(kind)
  const extra = custom.split(/[\s,，;；]+/).filter(Boolean)
  const ids = admin ? [...new Set([...selected, ...upstream, ...extra])] : [...selected, ...extra]
  const images = ids.filter((id) => modelTypeFor(types, id) === 'image')
  const first = images.includes(preferred) ? preferred : images[0]
  const invalid = checkModels(ids, kind, wukong)
  const issue = profileIssue(ids, types, kind === 'openai' || wukong)
  const showInvalid = !!invalid && (touched || (admin && ids.length > 16))
  const gemini = kind === 'gemini'

  useLayoutEffect(() => {
    return () => {
      request.current = null
    }
  }, [])

  function updateDraft(patch: Partial<Draft>) {
    setDrafts((previous) => ({ ...previous, [kind]: { ...(previous[kind] ?? emptyDraft(kind)), ...patch } }))
  }

  function invalidateCatalog(destinationChanged = false) {
    if (destinationChanged) setSwitched(false)
    if (!admin) return
    // Opt-in belongs to the current destination only, never to a different provider.
    if (destinationChanged) setAutomatic(false)
    request.current = null
    setCatalog((previous) => ({ type: 'idle', changed: previous.type !== 'idle' || previous.changed }))
    setQuery('')
    setUpstream([])
    if (upstream.length)
      updateDraft({
        types: retainedChoices(types, [...selected, ...extra]),
        ...(!selected.includes(preferred) && !extra.includes(preferred) && { preferred: '' }),
      })
  }

  function changeProtocol(next: Protocol, carryId?: string) {
    if (next === kind) return
    invalidateCatalog(true)
    const fields = formRef.current?.elements
    const address = fields?.namedItem('url')
    const key = fields?.namedItem('secret')
    if (address instanceof HTMLInputElement) {
      // Reuse the origin as entered. Consult the password only to avoid hiding an accidental
      // paste into the URL; changing the form never makes a request or stores the credential.
      const nextAddress = wukongRootForProtocol(
        address.value,
        next,
        key instanceof HTMLInputElement ? key.value.trim() : '',
      )
      if (address.value !== nextAddress) address.value = nextAddress
    }
    setKind(next)
    if (!admin) setDrafts({})
    if (carryId) {
      setDrafts((previous) => ({
        ...previous,
        [next]: selectOnProtocolSwitch(previous[next] ?? emptyDraft(next), carryId),
      }))
      setSwitched(true)
    }
    setTouched(false)
  }

  function useBanana3() {
    clear()
    changeProtocol('gemini', banana3Id)
    const select = formRef.current?.elements.namedItem('kind')
    if (select instanceof HTMLSelectElement) select.focus()
  }

  async function fetchCatalog() {
    const form = formRef.current
    if (!admin || !form || request.current || busy) return
    const fields = new FormData(form)
    const url = String(fields.get('url') ?? '').trim()
    const secret = String(fields.get('secret') ?? '').trim()
    const endpoint = URL.canParse(url) ? new URL(url) : undefined
    if (
      !endpoint ||
      endpoint.protocol !== 'https:' ||
      endpoint.username ||
      endpoint.password ||
      (secret && (url.includes(secret) || endpoint.href.includes(secret))) ||
      /[?#]/.test(url)
    ) {
      setCatalog({
        type: 'error',
        text: '请输入有效的 HTTPS API 根地址。地址不能含密钥、查询参数或片段。',
        result,
      })
      const input = form.elements.namedItem('url')
      if (input instanceof HTMLInputElement) input.focus()
      return
    }
    if (!secret) {
      setCatalog({ type: 'error', text: '请填写 API 密钥后再获取模型。', result })
      const input = form.elements.namedItem('secret')
      if (input instanceof HTMLInputElement) input.focus()
      return
    }

    const current = {}
    request.current = current
    setCatalog({ type: 'loading', result })
    try {
      // Read the uncontrolled password field only for this explicit request; never retain it in state.
      const response = await api<SharedCatalog>('/admin/channels/catalog', 'POST', { kind, url, secret })
      if (request.current !== current) return
      const models = [...new Set(response.models)].filter((id) => !id.includes(secret))
      const available = new Set(models)
      setUpstream((previous) => previous.filter((id) => available.has(id)))
      setCatalog({ type: 'ready', result: { models, truncated: response.truncated } })
    } catch (error) {
      if (request.current !== current) return
      const status = error instanceof RequestError ? error.status : undefined
      // Do not display arbitrary provider/server error strings which might contain credentials.
      const text =
        status === 429
          ? '获取太频繁，请稍后重试。也可手动填写模型 ID。'
          : status === 401 || status === 403
            ? '获取模型需要管理员权限。请确认登录状态后重试。'
            : error instanceof TypeError
              ? '无法读取模型目录。请检查网络后重试，或手动填写模型 ID。'
              : '无法获取模型目录。请核对接口类型、地址和密钥后重试，或手动填写模型 ID。'
      setCatalog({ type: 'error', text, result })
    } finally {
      if (request.current === current) request.current = null
    }
  }

  function toggleUpstream(id: string, checked: boolean) {
    if (checked) {
      updateDraft({ types: withCategory(types, [id], filter) })
      setUpstream((previous) => [...previous, id])
    } else {
      updateDraft({
        selected: selected.filter((v) => v !== id),
        types: retainedChoices(
          types,
          ids.filter((v) => v !== id),
        ),
      })
      setUpstream((previous) => previous.filter((value) => value !== id))
    }
  }

  function renderPresets(presets: ReadonlyArray<(typeof channelPresets)[number]>) {
    return (
      !!presets.length && (
        <div className="st-model-grid">
          {presets.map(({ id, label }) => (
            <label className="st-model" key={id} title={id}>
              <input
                type="checkbox"
                name="model"
                value={id}
                checked={(admin ? ids : selected).includes(id)}
                disabled={busy || (admin && extra.includes(id))}
                onChange={(e) =>
                  updateDraft({
                    selected: e.target.checked ? [...selected, id] : selected.filter((value) => value !== id),
                  })
                }
              />
              {label}
              {admin && extra.includes(id) && <small className="st-note">已手动填写</small>}
            </label>
          ))}
        </div>
      )
    )
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ids.length || invalid || issue || request.current) {
      setTouched(true)
      return
    }
    const form = event.currentTarget
    // The API key stays in the password input until submit, never in application state or storage.
    void run(
      async () => {
        const data = new FormData(form)
        const added = await api<Channel[]>('/channels/batch', 'POST', {
          name: data.get('name'),
          kind,
          models: modelBindings(first ? [first, ...ids.filter((id) => id !== first)] : ids, types),
          url: data.get('url'),
          secret: data.get('secret'),
          shared: admin && (sharedOnly || data.has('shared')),
          ...(sharedOnly && { startDisabled: true }),
        })
        form.reset()
        saved(added)
      },
      sharedOnly
        ? `已添加 ${ids.length} 个共享模型，默认停用。请确认后逐一启用。`
        : `已添加 ${ids.length} 个模型绑定。`,
    )
  }
  const nameField = (
    <label className="st-field">
      渠道名称
      <input
        autoFocus={!admin}
        name="name"
        required
        maxLength={64}
        disabled={busy}
        placeholder="例如：工作室"
      />
    </label>
  )
  const protocolField = (
    <label className="st-field">
      接口类型
      <select
        name="kind"
        value={kind}
        disabled={busy}
        onChange={(e) => changeProtocol(e.target.value as Protocol)}
      >
        <option value="openai">{protocol.openai}</option>
        <option value="gemini">{protocol.gemini}</option>
      </select>
    </label>
  )
  const urlField = (
    <label className="st-field">
      API 根地址
      <input
        autoFocus={admin}
        name="url"
        type="url"
        required
        maxLength={1024}
        disabled={busy}
        spellCheck={false}
        onChange={(e) => {
          setWukong(Boolean(wukongStandardAddress(e.currentTarget.value)))
          invalidateCatalog(true)
        }}
        placeholder={
          gemini ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.openai.com/v1'
        }
      />
      <span className="st-note">
        需使用 HTTPS，不能包含密钥或查询参数。只填域名时自动补 {gemini ? '/v1beta' : '/v1'}。
        {wukong && gemini && '悟空原生生成使用 /v1beta；获取模型使用同一主机的 /v1/models。'}
      </span>
    </label>
  )
  const secretField = (
    <label className="st-field">
      API 密钥
      <input
        name="secret"
        type="password"
        autoComplete="off"
        required
        maxLength={2048}
        disabled={busy}
        placeholder="粘贴 API Key"
        spellCheck={false}
        onChange={() => invalidateCatalog()}
        onBlur={(e) => {
          // Do not send partial keys, retry on each keystroke, or fetch when cancelling.
          if (!automatic || catalog.type !== 'idle' || !e.currentTarget.value.trim()) return
          const next = e.relatedTarget
          if (next instanceof Element && next.closest('button,[name="url"],[name="kind"]')) return
          void fetchCatalog()
        }}
      />
      <span className="st-note">
        {admin
          ? '获取只查询目录，保存后密钥加密存储。'
          : '服务端按模型分别加密保存。保存不调用模型，生成时可能产生费用。'}
      </span>
    </label>
  )
  return (
    <form
      ref={formRef}
      className="st-stack st-add-channel"
      autoComplete="off"
      onSubmit={submit}
      onChange={clear}
    >
      <div>
        <h3>{sharedOnly ? '添加共享渠道' : '添加模型渠道'}</h3>
        {sharedOnly && <p className="st-note">新模型默认停用。启用后，获授权的成员可使用此渠道的额度。</p>}
      </div>
      <ModelFilters label="添加模型分类" value={filter} onChange={setFilter} disabled={busy} />
      {admin ? (
        <>
          <div className="st-pair">
            {nameField}
            {protocolField}
          </div>
          {urlField}
          {secretField}
          <ChannelCatalog
            filter={filter}
            types={types}
            state={catalog}
            kind={kind}
            query={query}
            selected={ids}
            manual={extra}
            disabled={busy}
            onQuery={setQuery}
            onToggle={toggleUpstream}
            onUseGemini={useBanana3}
            onSelectMany={(models) => {
              updateDraft({ types: withCategory(types, models, filter) })
              setUpstream((previous) => [...new Set([...previous, ...models])])
            }}
            onFetch={() => void fetchCatalog()}
            automatic={automatic}
            wukong={wukong}
            onAutomatic={(checked) => {
              setAutomatic(checked)
              const fields = formRef.current?.elements
              const address = fields?.namedItem('url')
              const key = fields?.namedItem('secret')
              if (
                checked &&
                catalog.type === 'idle' &&
                address instanceof HTMLInputElement &&
                address.value.trim() &&
                key instanceof HTMLInputElement &&
                key.value.trim()
              )
                void fetchCatalog()
            }}
          />
        </>
      ) : (
        <div className="st-pair">
          {nameField}
          {protocolField}
        </div>
      )}
      {(filter === 'all' || filter === 'image') && (
        <fieldset className="st-models">
          <legend>
            图片模型 <span>{admin ? '本地预设 · 可多选' : '可多选'}</span>
          </legend>
          {renderPresets(options)}
          <p className="st-note">
            {admin
              ? options.length
                ? '本地预设不代表上游已开通。'
                : '此接口的预设已在上游目录中显示。'
              : '仅勾选服务商已开通的型号。'}
            {wukong && !gemini
              ? '香蕉 3 将通过同站的 Gemini 原生接口生成。'
              : gemini
                ? '使用 Nano Banana 2.1 请切换到 OpenAI 兼容。'
                : '使用 Nano Banana 3 请切换到 Gemini 原生。'}
          </p>
        </fieldset>
      )}
      {(filter === 'all' || filter === 'video') && (
        <fieldset className="st-models">
          <legend>
            视频模型 <span>按接口和分组选择已开通的型号</span>
          </legend>
          {renderPresets(videoOptions)}
          <p className="st-note">
            {gemini && !wukong
              ? '请切换到 OpenAI 兼容接口以添加视频模型。'
              : '仅选服务商已开通的型号。视频模型仅用于视频生成框；悟空标准地址自动使用同站 /v1。'}
          </p>
        </fieldset>
      )}
      {filter === 'text' && (
        <p className="st-note">选择支持图像输入的文字模型，或在下方填写其 ID，用于反推和图片改字。</p>
      )}
      <label className="st-field">
        自定义模型 ID（可选）
        <input
          name="customModels"
          value={custom}
          onChange={(e) => {
            const custom = e.target.value
            const parsed = custom.split(/[\s,，;；]+/).filter(Boolean)
            const keep = retainedChoices(types, [...parsed, ...selected, ...upstream])
            updateDraft({ custom, types: withCategory(keep, parsed, filter) })
            setTouched(false)
          }}
          onBlur={() => setTouched(true)}
          disabled={busy}
          maxLength={2144}
          spellCheck={false}
          autoCapitalize="none"
          placeholder="多个 ID 用逗号或空格分隔"
          aria-invalid={showInvalid}
          aria-describedby={showInvalid ? errorId : undefined}
        />
      </label>
      {showInvalid && (
        <p id={errorId} role="alert" className="st-error">
          {invalid}
        </p>
      )}
      {!gemini && !wukong && extra.includes(banana3Id) && (
        <div className="st-protocol-advice">
          <p className="st-note">映台使用 Gemini 原生接口调用 Nano Banana 3。</p>
          <button type="button" className="st-link" onClick={useBanana3} disabled={busy}>
            切换到 Gemini 原生并选中
          </button>
        </div>
      )}
      {switched && ids.includes(banana3Id) && (
        <p className="st-note" role="status">
          已切换为 Gemini 原生并选中 Nano Banana 3。核对 API 根地址后可直接保存，无须重新获取模型。
        </p>
      )}
      {!invalid && (
        <ModelTypeFields
          ids={ids}
          types={types}
          disabled={busy}
          onChange={(id, value) => updateDraft({ types: { ...types, [id]: value } })}
        />
      )}
      {!sharedOnly && !invalid && images.length > 1 && (
        <label className="st-field">
          保存后使用的图片模型
          <select value={first} disabled={busy} onChange={(e) => updateDraft({ preferred: e.target.value })}>
            {images.map((id) => (
              <option key={id} value={id}>
                {builtinModels.find((m) => m.id === id)?.label ?? id}
              </option>
            ))}
          </select>
        </label>
      )}
      {!admin && (
        <>
          {urlField}
          {secretField}
        </>
      )}
      {admin && !sharedOnly && (
        <label className="st-check">
          <input type="checkbox" name="shared" disabled={busy} />
          <span>
            加入站点共享渠道
            <small className="st-note">
              受管理控制台的共享开关与通行码限制。用户看不到密钥，但调用会消耗其额度。
            </small>
          </span>
        </label>
      )}
      {feedback}
      <div className={'st-actions st-model-actions' + (admin ? ' st-catalog-footer' : '')}>
        <span className="st-note" role="status">
          {!ids.length
            ? '请选择或填写模型'
            : invalid
              ? '请检查模型 ID'
              : issue || `已选 ${ids.length} 个模型`}
        </span>
        <button type="button" className="st-outline" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button
          className="st-primary"
          disabled={busy || catalog.type === 'loading' || !ids.length || !!invalid || !!issue}
        >
          {busy ? '正在保存…' : sharedOnly ? '保存共享渠道' : '保存渠道'}
        </button>
      </div>
    </form>
  )
}
