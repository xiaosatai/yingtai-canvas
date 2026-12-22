import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { CopyIcon, PlusIcon, KeyIcon, CheckIcon } from '@phosphor-icons/react'
import type { AgentIssue, AgentKey } from '../../shared/mcp.ts'
import type { User } from '../../shared/types.ts'
import { api, message } from './api.ts'
import './mcp.css'

const endpoint = new URL('/api/mcp', window.location.origin).href
const example = JSON.stringify(
  {
    mcpServers: {
      yingtai: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer <替换为连接令牌>' } },
    },
  },
  null,
  2,
)
const date = (time: number) =>
  new Date(time).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
type Props = {
  user: User
  project: { id: string; title: string }
  flush: () => Promise<void>
  action: {
    busy: boolean
    clear: () => void
    run: (work: () => Promise<void>, success?: string) => Promise<void>
    feedback: ReactNode
  }
}

function Copy({ value, label }: { value: string; label: string }) {
  const [state, set] = useState<'idle' | 'done' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => set('idle'), 2500)
    return () => clearTimeout(timer)
  }, [state])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      set('done')
    } catch {
      set('failed')
    }
  }
  return (
    <button type="button" className="st-outline" onClick={() => void copy()} aria-live="polite">
      {state === 'done' ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
      {state === 'done' ? '已复制' : state === 'failed' ? '请手动复制' : label}
    </button>
  )
}

export function McpAccess({ project, action, flush, user }: Props) {
  const path = `/projects/${encodeURIComponent(project.id)}/mcp-keys`
  const [list, setList] = useState<AgentKey[]>()
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  const [adding, add] = useState(false)
  const [issued, setIssued] = useState<AgentIssue>()
  const [show, reveal] = useState(false)
  const [access, choose] = useState<AgentKey['access']>('read')
  const [confirmed, confirm] = useState(false)
  const full = access === 'full'
  const scopeFull = user.role === 'admin' ? '管理员全权' : '账号全权'
  const atLimit = (scope: boolean) => (list?.filter((k) => (k.access === 'full') === scope).length ?? 0) >= 10
  const [removing, remove] = useState('')
  const { busy, run, feedback, clear } = action
  useEffect(() => {
    let active = true
    setError('')
    void api<AgentKey[]>(path).then(
      (rows) => {
        if (active) setList(rows)
      },
      (err) => {
        if (active) setError(message(err))
      },
    )
    return () => {
      active = false
    }
  }, [path, refresh])
  function reset() {
    add(false)
    setIssued(undefined)
    reveal(false)
    remove('')
    clear()
    choose('read')
    confirm(false)
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    void run(async () => {
      await flush()
      const result = await api<AgentIssue>(path, 'POST', {
        name: data.get('name'),
        access,
        ...(full && { confirmed, account: user.id, role: user.role }),
        days: Number(data.get('days')),
      })
      setIssued(result)
      add(false)
      setList((prev) => [result.key, ...(prev ?? [])])
    })
  }
  function revoke(id: string) {
    void run(async () => {
      await api(`${path}/${id}`, 'DELETE')
      setList((prev) => prev?.filter((k) => k.id !== id))
      reset()
    }, '连接已撤销，原令牌已失效。')
  }
  return (
    <div className="st-stack mc-access">
      <div>
        <h3>连接 Agent</h3>
        <p className="st-note">
          默认仅授权画板「<bdi>{project.title}</bdi>」。要让 Agent 代你使用整个站点，请新建{scopeFull}连接。
        </p>
      </div>
      <div className="mc-address">
        <div>
          <strong>服务地址</strong> <span className="st-note">Streamable HTTP</span>
        </div>
        <div className="mc-line">
          <code>{endpoint}</code>
          <Copy label="复制地址" value={endpoint} />
        </div>
      </div>
      {issued ? (
        <div className="mc-token st-stack">
          <strong role="status">已创建「{issued.key.name}」· 请立即保存令牌</strong>
          <span className="st-note">
            {issued.key.access === 'full' && '此连接可操作整个账号，退出网页后仍有效。'}
            关闭或切换页面后不能再次查看。仅交给可信的 Agent，不要粘贴到聊天中。
          </span>
          <div className="mc-line">
            <input
              type={show ? 'text' : 'password'}
              aria-label="连接令牌"
              readOnly
              autoComplete="off"
              value={issued.token}
              onFocus={(e) => e.currentTarget.select()}
            />
            <Copy label="复制令牌" value={issued.token} />
          </div>
          <div className="st-row">
            <button type="button" className="st-link" onClick={() => reveal(!show)}>
              {show ? '隐藏令牌' : '显示令牌'}
            </button>
            <button type="button" className="st-primary" onClick={reset}>
              已保存，关闭
            </button>
          </div>
        </div>
      ) : adding ? (
        <form onSubmit={create} className="st-stack mc-form" autoComplete="off">
          <label className="st-field">
            连接名称
            <input
              name="name"
              required
              autoFocus
              maxLength={48}
              disabled={busy}
              placeholder="例如：设计助手"
            />
          </label>
          <div className="st-pair">
            <label className="st-field">
              访问权限
              <select
                value={access}
                disabled={busy}
                onChange={(e) => {
                  choose(e.target.value as AgentKey['access'])
                  confirm(false)
                }}
              >
                <option value="read">只读</option>
                <option value="edit">读取和编辑</option>
                <option value="full">{scopeFull} · 所有画板</option>
              </select>
            </label>
            <label className="st-field">
              有效期
              <select key={String(full)} name="days" defaultValue={full ? '1' : '7'} disabled={busy}>
                <option value="1">1 天</option>
                <option value="7">7 天</option>
                <option value="30">30 天</option>
              </select>
            </label>
          </div>
          <p className="st-note" aria-live="polite">
            {full ? (
              <>
                可读取和删除所有画板、导出原图、管理渠道，调用模型可能产生费用。
                {user.role === 'admin' && '还可管理全站用户、共享渠道、队列和存储，影响所有人。'}
                退出网页后仍有效，可从任一画板撤销。
              </>
            ) : access === 'read' ? (
              '可读取可见节点、提示词和图片预览。'
            ) : (
              '可读取可见内容，添加便签、图片和生成框，移动独立元素。图片会占用素材空间。'
            )}
          </p>
          {full && (
            <label className="st-check mc-consent">
              <input
                type="checkbox"
                required
                checked={confirmed}
                disabled={busy}
                onChange={(e) => confirm(e.currentTarget.checked)}
              />
              <span>
                我授权此 Agent 以「<bdi>{user.name}</bdi>」的{scopeFull}操作，包含付费请求和删除。
              </span>
            </label>
          )}
          {atLimit(full) && <p className="st-error">此范围已有 10 个连接，请先撤销一个。</p>}
          <div className="st-actions">
            <button className="st-outline" disabled={busy} type="button" onClick={reset}>
              取消
            </button>
            <button className="st-primary" disabled={busy || atLimit(full) || (full && !confirmed)}>
              <KeyIcon size={16} />
              {busy ? '正在创建…' : '创建令牌'}
            </button>
          </div>
        </form>
      ) : (
        <div>
          <div className="st-row">
            <strong>有效连接{list?.length ? ` · ${list.length}` : ''}</strong>
            <button
              className="st-primary"
              disabled={busy || !list || (atLimit(false) && atLimit(true))}
              onClick={() => {
                reset()
                add(true)
              }}
            >
              <PlusIcon size={16} />
              新建连接
            </button>
          </div>
          {error ? (
            <p role="alert" className="st-error">
              {error}
              <button className="st-link" onClick={() => reload((n) => n + 1)}>
                重试
              </button>
            </p>
          ) : !list ? (
            <p className="st-note" role="status">
              正在读取连接…
            </p>
          ) : !list.length ? (
            <p className="st-note">还没有连接。请为每个 Agent 单独创建令牌。</p>
          ) : (
            <ul className="st-list">
              {list.map((k) => (
                <li key={k.id}>
                  <div className="mc-line">
                    <div>
                      <div className="st-channel">
                        <strong>{k.name}</strong>
                        <span className="st-tag">
                          {k.access === 'full'
                            ? k.admin
                              ? '管理员全权'
                              : '账号全权'
                            : k.access === 'read'
                              ? '只读'
                              : '可编辑'}
                        </span>
                      </div>
                      <p className="st-note">
                        {k.access === 'full' ? '所有画板' : '当前画板'} · {date(k.expires)} 到期 ·{' '}
                        {k.lastUsed ? `最近使用 ${date(k.lastUsed)}` : '尚未使用'}
                      </p>
                    </div>
                    {removing !== k.id && (
                      <button
                        type="button"
                        className="st-link st-remove"
                        disabled={busy}
                        onClick={() => {
                          clear()
                          remove(k.id)
                        }}
                      >
                        撤销
                      </button>
                    )}
                  </div>
                  {removing === k.id && (
                    <div className="st-confirm">
                      <p>撤销后，使用此令牌的 Agent 将无法继续访问画板。</p>
                      <div className="st-actions">
                        <button type="button" className="st-outline" disabled={busy} onClick={reset}>
                          取消
                        </button>
                        <button
                          className="st-danger"
                          type="button"
                          disabled={busy}
                          onClick={() => revoke(k.id)}
                        >
                          确认撤销
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {feedback}
      <details className="mc-guide">
        <summary>如何在 Agent 中配置？</summary>
        <p className="st-note">
          添加远程 MCP 服务，填入上面的地址。身份验证选
          Bearer，粘贴令牌；若使用自定义请求头，请参考下方模板。模板不包含真实令牌。
        </p>
        <pre>{example}</pre>
        <Copy value={example} label="复制配置模板" />
        <p className="st-note">连接后可尝试：“读取当前画板，概括画面和便签。” 本机地址仅供同一台电脑使用。</p>
      </details>
    </div>
  )
}
