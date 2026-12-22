import { useState, type FormEvent } from 'react'
import type { VideoRelayMode, VideoRelayView } from '../../shared/video-relay.ts'
import { api, RequestError } from './api.ts'
import './video-relay-admin.css'

type Props = {
  value: VideoRelayView
  action: {
    busy: boolean
    clear: () => void
    run: (work: () => Promise<void>, success?: string) => Promise<void>
  }
  saved: (value: VideoRelayView) => void
  openStorage: () => void
}

const labels = { manual: '手动直链', origin: '公司 HTTPS 入口', object: '对象存储' }
const modes = ['manual', 'origin', 'object'] as const

function localIPv4(host: string) {
  if (!/^[\d.]+$/.test(host)) return false
  const [a, b] = host.split('.').map(Number)
  return (
    [0, 10, 127].includes(a) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

// Check the literal root before submitting. Public DNS, TLS and reachability are verified by the server.
function originIssue(raw: string, addresses: VideoRelayView['addresses']) {
  if (!raw) return ''
  const host = /^https:\/\/([a-z\d.-]+)(?::443)?\/?$/i.exec(raw)?.[1].toLowerCase()
  if (!host || !URL.canParse(raw) || new URL(raw).hostname !== host)
    return '请填写 HTTPS 根地址，只支持 443 端口，不能包含路径、参数或凭据。'
  if (
    !host.includes('.') ||
    /(?:^|\.)(?:localhost|local|internal|lan|home)$/.test(host) ||
    localIPv4(host) ||
    addresses.some((ip) => !ip.public && ip.address === host)
  )
    return '内网地址无法供模型读取，请使用公网域名或公网 IPv4。'
  return ''
}

function ServerAddresses({
  addresses,
  fill,
  busy,
}: {
  addresses: VideoRelayView['addresses']
  fill: (origin: string) => void
  busy: boolean
}) {
  const external = addresses.filter((ip) => ip.public)
  const internal = addresses.filter((ip) => !ip.public)
  return (
    <div className="vr-addresses">
      <h4>服务器 IPv4</h4>
      {external.length > 0 && (
        <div className="ac-actions">
          {external.map(({ address }) => (
            <button
              key={address}
              type="button"
              className="st-outline"
              disabled={busy}
              onClick={() => fill(`https://${address}`)}
            >
              填入 {address}
            </button>
          ))}
        </div>
      )}
      {internal.length > 0 && (
        <p className="st-note">非公网地址（仅供排查）：{internal.map((ip) => ip.address).join('、')}</p>
      )}
      {!external.length && (
        <p className="st-note">未识别到公网 IPv4。如果服务器位于 NAT 后，请填写对外的 HTTPS 入口。</p>
      )}
      <details>
        <summary>反向代理与验证要求</summary>
        <ul className="st-note">
          <li>
            仅将 GET/HEAD <code>{'/api/video-reference/<64 位小写十六进制>.jpg'}</code> 转发到同机画板 API。
          </li>
          <li>关闭该路径的缓存和访问日志。不要公开整站、其他 API 或后端端口。</li>
          <li>NAT 内网地址不是公网入口。验证时服务器须能经公网地址回环，读取自己的测试图。</li>
        </ul>
      </details>
    </div>
  )
}

export function VideoRelayAdmin({ value, action, saved, openStorage }: Props) {
  const [mode, setMode] = useState(value.mode)
  const [origin, setOrigin] = useState(value.origin)
  const [profileId, setProfileId] = useState(value.profileId ?? '')
  const [stale, setStale] = useState(false)
  const { busy } = action
  const { revision, profiles, inherited, hasEnvironment, pendingCleanup } = value
  const verified = profiles.filter((p) => p.verified)
  const current = profiles.find((p) => p.id === value.profileId)
  const validProfile = verified.some((p) => p.id === profileId)
  const root = origin.trim()
  const issue = mode === 'origin' ? originIssue(root, value.addresses) : ''
  const changed =
    mode !== value.mode ||
    (mode === 'origin' && root !== value.origin) ||
    (mode === 'object' && profileId !== value.profileId)
  const canSave = mode === 'manual' ? changed : mode === 'origin' ? !!root && !issue : validProfile
  function editOrigin(next: string) {
    action.clear()
    setOrigin(next)
  }
  function apply(target: VideoRelayMode | 'inherit') {
    if (busy || stale) return
    const body = {
      revision,
      mode: target,
      ...(target === 'origin' && { origin: root }),
      ...(target === 'object' && { profileId }),
    }
    void action.run(
      async () => {
        try {
          const next = await api<VideoRelayView>('/admin/video-relay', 'PUT', body)
          saved(next)
          window.dispatchEvent(new Event('studio-video-relay'))
        } catch (e) {
          if (e instanceof RequestError && e.status === 409) setStale(true)
          throw e
        }
      },
      target === 'manual'
        ? '已切换为手动直链。'
        : target === 'inherit'
          ? '验证通过，已使用服务器环境设置。'
          : `验证通过，已启用${labels[target]}。`,
    )
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSave) return
    // Testing an inherited origin must not pin the current environment variable in the database.
    apply(inherited && hasEnvironment && !changed ? 'inherit' : mode)
  }
  return (
    <form className="vr-admin st-stack" onSubmit={submit} autoComplete="off">
      <div className="vr-current">
        <h4>
          当前方式 <span className="st-tag">{labels[value.mode]}</span>
        </h4>
        {value.mode !== 'manual' && (
          <p className="st-note">
            {value.mode === 'origin' ? value.origin : (current?.name ?? '原配置不可用')}
            {inherited && ' · 沿用服务器环境设置'}
            {' · '}
            {value.verifiedAt
              ? `上次验证：${new Date(value.verifiedAt).toLocaleString('zh-CN', { hour12: false })}`
              : '尚未验证'}
          </p>
        )}
        {pendingCleanup > 0 && (
          <p role="status" className="st-error">
            {pendingCleanup} 个临时对象待清理，系统会自动重试。若数量持续增加，请检查删除权限和生命周期规则。
          </p>
        )}
      </div>
      <fieldset className="vr-options">
        <legend>参考图发送方式</legend>
        <div className="vr-modes">
          {modes.map((choice) => (
            <label key={choice} className="st-model">
              <input
                type="radio"
                name="video-relay-mode"
                value={choice}
                checked={mode === choice}
                disabled={busy}
                onChange={() => {
                  action.clear()
                  setMode(choice)
                }}
              />
              {labels[choice]}
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'manual' && <p>用户在生成前按图片顺序填写公网 HTTPS 直链。画板不会自动上传参考图副本。</p>}
      {mode === 'origin' && (
        <>
          <label className="st-field">
            公网 HTTPS 根地址
            <input
              type="url"
              aria-label="公网 HTTPS 根地址"
              aria-describedby="vr-origin-help"
              aria-invalid={!!issue}
              required
              maxLength={300}
              autoComplete="off"
              spellCheck={false}
              placeholder="https://media.example.com"
              disabled={busy}
              value={origin}
              onChange={(event) => editOrigin(event.target.value)}
            />
            <span id="vr-origin-help" className={issue ? 'st-error' : 'st-note'}>
              {issue || '使用公网域名或公网 IPv4，端口为 443。证书必须有效且与填写的域名或 IP 匹配。'}
            </span>
          </label>
          <ServerAddresses addresses={value.addresses} fill={editOrigin} busy={busy} />
        </>
      )}
      {mode === 'object' && (
        <>
          <div className="vr-profile">
            <label className="st-field">
              私有对象存储配置
              <select
                required
                disabled={busy || !verified.length}
                value={validProfile ? profileId : ''}
                onChange={(event) => {
                  action.clear()
                  setProfileId(event.target.value)
                }}
              >
                <option value="" disabled>
                  {verified.length ? '请选择已验证的配置' : '暂无已验证的配置'}
                </option>
                {verified.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="st-link" disabled={busy} onClick={openStorage}>
              前往对象存储
            </button>
          </div>
          {!verified.length && (
            <p className="st-note">请先到「对象存储」新增并验证私有配置，无需切换原图的写入模式。</p>
          )}
          <div className="vr-notes">
            <p>
              画板上传临时副本，向所选渠道发送有效期为 15 分钟的签名链接。链接包含访问密钥
              ID，可能含临时令牌，不含密钥 Secret。建议使用仅授予必要权限的专用账号。
            </p>
            <p className="st-note">
              任务结束后画板会删除副本。建议只给临时目录设置过期清理规则，不要覆盖原图目录。
              <br />
              <code>{'<配置前缀>/studio-web/video-reference/'}</code>
            </p>
          </div>
        </>
      )}
      {mode !== 'manual' && (
        <p className="st-note">
          {mode === 'origin' && '渠道通过临时链接读取副本，任务结束或 15 分钟后失效。'}
          启用前会回读一张临时测试 JPEG，不调用视频模型。{mode === 'object' && '存储服务商可能收取请求费用。'}
          验证失败会保留原设置。
        </p>
      )}
      {stale && (
        <p className="st-error" role="alert">
          设置可能已变更，请点击上方「刷新」载入最新设置。未保存的修改会被清除。
        </p>
      )}
      <div className="ac-row vr-footer">
        {hasEnvironment && !inherited && (
          <button className="st-link" type="button" disabled={busy || stale} onClick={() => apply('inherit')}>
            恢复环境设置
          </button>
        )}
        <div className="ac-actions">
          {changed && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                action.clear()
                setMode(value.mode)
                setOrigin(value.origin)
                setProfileId(value.profileId ?? '')
              }}
            >
              撤销更改
            </button>
          )}
          <button type="submit" className="st-primary" disabled={busy || stale || !canSave}>
            {busy ? '正在应用…' : mode === 'manual' ? '启用手动直链' : changed ? '验证并启用' : '重新验证'}
          </button>
        </div>
      </div>
      {hasEnvironment && !inherited && (
        <p className="st-note">恢复后将沿用服务器的 HTTPS 入口。先用测试 JPEG 验证，成功后再替换当前设置。</p>
      )}
    </form>
  )
}
