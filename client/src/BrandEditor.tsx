import { useRef, useState, type FormEvent } from 'react'
import { ArrowCounterClockwiseIcon, CaretDownIcon, UploadSimpleIcon } from '@phosphor-icons/react'
import {
  defaultBranding,
  logoTypes,
  maxBrandChars,
  maxLogoBytes,
  nameProblem,
  type Branding,
} from '../../shared/branding.ts'
import { api, message, RequestError } from './api.ts'
import { BrandMark, useBrand } from './Brand.tsx'

async function readLogo(file: File) {
  if (!logoTypes.includes(file.type)) throw Error('请选择 PNG、JPEG 或 WebP 图片')
  if (file.size > maxLogoBytes) throw Error('Logo 不能超过 1 MB，请压缩后再选择')
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(Error('无法读取文件，请重新选择'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })
  const img = new Image()
  img.src = url
  try {
    await img.decode()
  } catch {
    throw Error('无法打开这张图片，请更换文件')
  }
  if (img.naturalWidth * img.naturalHeight > 16_000_000) throw Error('图片超过 1600 万像素，请先缩小')
  return url
}

type Props = {
  value: Branding
  action: {
    busy: boolean
    clear: () => void
    run: (work: () => Promise<void>, success?: string) => Promise<void>
  }
  saved: (value: Branding) => void
  reload: () => void
}

export function BrandEditor({ value, action, saved, reload }: Props) {
  const { brand, publish } = useBrand()
  const [name, rename] = useState(value.name)
  const [logo, setLogo] = useState(value.logo)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const changed = name.trim() !== value.name || logo !== value.logo
  const invalid = nameProblem(name)
  const stale = conflict || brand.revision > value.revision
  const busy = action.busy || reading
  function reset(next: Branding) {
    action.clear()
    setError('')
    rename(next.name)
    setLogo(next.logo)
  }
  async function select(image: File) {
    action.clear()
    setReading(true)
    setError('')
    try {
      setLogo(await readLogo(image))
    } catch (e) {
      setError(message(e))
    } finally {
      setReading(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!changed || busy || invalid || stale || error) return
    void action.run(async () => {
      try {
        const next = await api<Branding>('/admin/branding', 'PUT', {
          revision: value.revision,
          name: name.trim(),
          ...(logo !== value.logo && { logo }),
        })
        publish(next)
        saved(next)
      } catch (e) {
        if (e instanceof RequestError && e.status === 409) setConflict(true)
        throw e
      }
    }, '站点品牌已保存。其他用户刷新或切回画板时即可看到。')
  }
  return (
    <form className="ac-brand st-stack" onSubmit={submit}>
      <div className="ac-brand-preview">
        <div className="ac-row">
          <h4>左上角预览</h4>
          {changed && <span className="st-tag">尚未保存</span>}
        </div>
        <div className="ac-brand-bar row" aria-label="画板顶栏预览">
          <span className="brand row" title={name.trim()}>
            <BrandMark name={name.trim() || '站点名称'} logo={logo} />
          </span>
          <b className="divider" />
          <span>我的画板</span>
          <CaretDownIcon aria-hidden size={14} />
        </div>
      </div>
      <label className="st-field">
        <span className="ac-row">
          站点名称{' '}
          <span className="st-note" aria-hidden>
            {Array.from(name.trim()).length} / {maxBrandChars}
          </span>
        </span>
        <input
          type="text"
          aria-label="站点名称"
          value={name}
          maxLength={48}
          required
          disabled={busy}
          aria-invalid={!!invalid}
          aria-describedby="brand-name-help"
          onChange={(e) => {
            action.clear()
            rename(e.target.value)
          }}
        />
        <span id="brand-name-help" className={invalid ? 'st-error' : 'st-note'}>
          {invalid || '建议使用简短名称。空间不足时省略长名称，手机顶栏只显示 Logo。'}
        </span>
      </label>
      <section aria-label="站点 Logo" className="ac-logo-setting">
        <h4>站点 Logo</h4>
        <div className="row ac-logo-row">
          <div className="ac-logo-art brand row" aria-hidden>
            <BrandMark name="" logo={logo} />
          </div>
          <div>
            <input
              hidden
              ref={file}
              type="file"
              aria-label="选择 Logo 文件"
              accept={logoTypes.join(',')}
              disabled={busy}
              onChange={(e) => {
                const selected = e.target.files?.[0]
                e.target.value = ''
                if (selected) void select(selected)
              }}
            />
            <div className="ac-actions">
              <button
                type="button"
                className="st-outline"
                disabled={busy}
                onClick={() => file.current?.click()}
              >
                <UploadSimpleIcon size={17} aria-hidden />
                {reading ? '读取中…' : logo ? '更换 Logo' : '上传 Logo'}
              </button>
              {logo && (
                <button
                  type="button"
                  className="st-link"
                  disabled={busy}
                  onClick={() => {
                    action.clear()
                    setError('')
                    setLogo(null)
                  }}
                >
                  使用默认图标
                </button>
              )}
            </div>
            <p className="st-note">建议使用方形透明 PNG。支持 PNG、JPEG、WebP，最大 1 MB。</p>
          </div>
        </div>
        {error && (
          <p className="st-error" role="alert">
            {error}{' '}
            <button type="button" className="st-link" onClick={() => setError('')}>
              保留当前图标
            </button>
          </p>
        )}
      </section>
      {stale && (
        <div className="ac-row">
          <p className="st-note">已有更新的设置。重新载入会丢弃本页草稿。</p>
          <button
            type="button"
            className="st-outline"
            onClick={() => {
              action.clear()
              reload()
            }}
          >
            重新载入
          </button>
        </div>
      )}
      <div className="ac-row ac-brand-footer">
        <button
          type="button"
          className="st-link"
          disabled={busy || (name === defaultBranding.name && !logo && !error)}
          onClick={() => reset(defaultBranding)}
        >
          <ArrowCounterClockwiseIcon aria-hidden size={16} />
          恢复默认
        </button>
        <div className="ac-actions">
          {(changed || error) && (
            <button type="button" disabled={busy} onClick={() => reset(value)}>
              撤销更改
            </button>
          )}
          <button
            className="st-primary"
            type="submit"
            disabled={busy || !!invalid || stale || !changed || !!error}
          >
            {action.busy ? '正在保存…' : '保存品牌'}
          </button>
        </div>
      </div>
    </form>
  )
}
