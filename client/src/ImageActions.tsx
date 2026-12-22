import { useRef, useState, type ReactNode } from 'react'
import {
  ArrowsOut,
  ArrowsOutSimple,
  CameraRotate,
  ClipboardText,
  Copy,
  Crop,
  DownloadSimple,
  FileSvg,
  GridFour,
  ImageSquare,
  MagicWand,
  PaintBrush,
  PencilLine,
  SelectionBackground,
  SlidersHorizontal,
  SquareHalf,
  Stack,
  Swap,
  TextT,
  UploadSimple,
} from '@phosphor-icons/react'
import type { Channel, Item, Media } from '../../shared/types.ts'
import { api, asset, message } from './api.ts'
import { nano } from './drawing.ts'
import { Dialog } from './ui.tsx'
import './image-actions.css'

export type Workshop = 'resize' | 'slice' | 'extend' | 'key'
export type PhotoAction = 'crop' | 'adjust' | 'view' | 'mask' | 'click'
type Props = {
  item: Item
  media?: Media
  channel: Channel
  channels: Channel[]
  busy: boolean
  edit: (action: PhotoAction) => void
  retype: () => void
  work: (action: Workshop) => void
  apply: (prompt: string) => void
  replace: (file: File) => Promise<void>
  compare: () => void
  download: () => void
  copy: () => void
  reuse: () => void
  task: (type: 'layers' | 'svg') => void
  settings: () => void
  notify: (msg: string) => void
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      <div className="ia-grid">{children}</div>
    </section>
  )
}

export function ImageActions({
  item,
  media,
  channel,
  channels,
  busy,
  edit,
  retype,
  work,
  apply,
  replace,
  compare,
  download,
  copy,
  reuse,
  task,
  settings,
  notify,
}: Props) {
  const upload = useRef<HTMLInputElement>(null)
  const [dialog, set] = useState<'angle' | 'describe'>()
  const vector = media?.mime === 'image/svg+xml',
    preview = channel.kind === 'preview',
    nb3 = nano(channel)
  const [working, wait] = useState(false)
  const use = (text: string) => {
    set(undefined)
    apply(text)
  }
  const options = channels.filter((ch) => ch.kind !== 'preview' && ch.modelType === 'text')
  return (
    <div className="ia-tools">
      <button className="ia-head row" onClick={() => edit('view')} title="查看原图">
        <img src={asset(item.media!, 'thumb')} alt="" />
        <span>
          <strong>{item.name}</strong>
          <small>
            {media
              ? `${media.width} × ${media.height} · ${media.mime.split('/')[1].split('+')[0].toUpperCase()}`
              : '查看详情'}
          </small>
        </span>
        <ArrowsOutSimple />
      </button>
      {!vector && (
        <Group title="图片编辑">
          <button onClick={retype}>
            <TextT />
            图片改字
          </button>
          <button onClick={() => edit('click')}>
            <SelectionBackground />
            点选编辑
          </button>
          <button onClick={() => edit('crop')}>
            <Crop />
            裁剪旋转
          </button>
          <button onClick={() => edit('adjust')}>
            <SlidersHorizontal />
            调色
          </button>
          <button onClick={() => work('resize')}>
            <ArrowsOut />
            改尺寸
          </button>
          <button onClick={() => work('slice')}>
            <GridFour />
            切片
          </button>
          <button onClick={() => work('extend')} title="用图像模型补画原图以外的场景">
            <ImageSquare />
            AI 扩边
          </button>
          <button onClick={() => work('key')}>
            <SelectionBackground />
            颜色抠图
          </button>
          <button onClick={() => edit('mask')} disabled={!preview && !nb3 && channel.kind !== 'openai'}>
            <PaintBrush />
            局部编辑
          </button>
          <button onClick={() => set('angle')}>
            <CameraRotate />
            变换视角
          </button>
        </Group>
      )}
      <Group title="文件与版本">
        <button
          disabled={item.locked || working}
          onClick={() => upload.current?.click()}
          title="保留画布位置和连线，可撤销"
        >
          <Swap />
          替换图片
        </button>
        <button onClick={compare}>
          <SquareHalf />
          对比
        </button>
        <button onClick={copy}>
          <Copy />
          复制图片
        </button>
        <button onClick={download}>
          <DownloadSimple />
          下载原图
        </button>
      </Group>
      <input
        ref={upload}
        type="file"
        hidden
        aria-label="替换图片文件"
        accept="image/png,image/jpeg,image/webp"
        onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file) return
          wait(true)
          try {
            await replace(file)
          } catch (e) {
            notify(message(e))
          } finally {
            wait(false)
          }
        }}
      />
      <small>图片已保存在素材库。拖动角点等比缩放，按住 Shift 可自由变形。</small>
      {!vector && (
        <Group title="提示词与生成">
          <button onClick={() => use('')}>
            <PencilLine />
            继续编辑
          </button>
          <button onClick={() => set('describe')}>
            <TextT />
            反推提示词
          </button>
          <button
            onClick={() => task('layers')}
            disabled={busy}
            title="使用 Nano Banana 3 拆分图片，不覆盖原图"
          >
            <Stack />
            图片分层
          </button>
          {nb3 && (
            <button onClick={() => task('svg')} disabled={busy}>
              <FileSvg />
              分层 SVG
            </button>
          )}
          {item.prompt && (
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(item.prompt!)
                  notify('已复制提示词')
                } catch {
                  notify('当前浏览器不允许访问剪贴板')
                }
              }}
            >
              <ClipboardText />
              复制提示词
            </button>
          )}
          {item.generation && (!item.generation.target || item.prompt) && (
            <button onClick={reuse}>
              <MagicWand />
              {item.generation.target ? '复用描述' : '复用参数'}
            </button>
          )}
        </Group>
      )}
      {item.prompt && (
        <div className="ia-original">
          <strong>{item.model || '原始描述'}</strong>
          <p>{item.prompt}</p>
        </div>
      )}
      {!nb3 && !vector && (
        <button className="tip" onClick={settings}>
          在「改尺寸」中选择传统或模型超分。连接 Nano Banana 3 还可使用专用超分和图层拆分。
        </button>
      )}
      {dialog === 'angle' && <Angle close={() => set(undefined)} apply={use} />}
      {dialog === 'describe' && (
        <Describe
          item={item}
          channels={options}
          close={() => set(undefined)}
          apply={use}
          settings={() => {
            set(undefined)
            settings()
          }}
        />
      )}
    </div>
  )
}

function Angle({ apply, close }: { apply: (t: string) => void; close: () => void }) {
  const [side, setSide] = useState(45),
    [pitch, setPitch] = useState(0),
    [distance, setDistance] = useState('保持景别')
  const desc = `以图1为原始主体，${side === 0 ? '保持正面' : `将相机绕主体向${side < 0 ? '左' : '右'}移动 ${Math.abs(side)}°`}，${pitch === 0 ? '平视' : `${pitch > 0 ? '俯视' : '仰视'} ${Math.abs(pitch)}°`}，${distance}。保持主体外形、比例、颜色和材质，按新机位重建透视、遮挡和阴影，保持光源与环境一致。`
  return (
    <Dialog title="变换视角" onClose={close}>
      <div className="fields ia-angle">
        <label className="field">
          水平环绕 · {side}°
          <input
            type="range"
            min={-180}
            max={180}
            step={5}
            value={side}
            onChange={(e) => setSide(+e.target.value)}
          />
        </label>
        <label className="field">
          仰视 / 俯视 · {pitch}°
          <input
            type="range"
            min={-90}
            max={90}
            step={5}
            value={pitch}
            onChange={(e) => setPitch(+e.target.value)}
          />
        </label>
        <div className="segmented">
          {['拉远全景', '保持景别', '近景特写'].map((d) => (
            <button key={d} aria-pressed={d === distance} onClick={() => setDistance(d)}>
              {d}
            </button>
          ))}
        </div>
        <p className="subtle">{desc}</p>
        <small>仅填入描述，不会直接调用模型。需选择 AI 图片渠道再生成。</small>
        <button className="btn solid" onClick={() => apply(desc)}>
          填入创作栏
        </button>
      </div>
    </Dialog>
  )
}

function Describe({
  item,
  channels,
  close,
  settings,
  apply,
}: {
  item: Item
  channels: Channel[]
  close: () => void
  settings: () => void
  apply: (text: string) => void
}) {
  const [id, choose] = useState(channels[0]?.id)
  const ch = channels.find((c) => c.id === id)
  const [result, set] = useState<string>(),
    [copied, setCopied] = useState(false),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  async function submit() {
    if (!ch || busy) return
    wait(true)
    fail('')
    try {
      set(
        (
          await api<{ prompt: string }>('/describe', 'POST', {
            media: item.media,
            channel: id,
          })
        ).prompt,
      )
    } catch (e) {
      fail(message(e))
    } finally {
      wait(false)
    }
  }
  return (
    <Dialog
      title="反推提示词"
      onClose={() => {
        if (!busy) close()
      }}
    >
      <div className="fields">
        {ch ? (
          <>
            <label className="field">
              文字模型
              <select
                disabled={busy || result !== undefined}
                value={id}
                onChange={(e) => {
                  choose(e.target.value)
                  fail('')
                }}
              >
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.model} · {c.name}
                  </option>
                ))}
              </select>
            </label>
            <small>请选择支持看图的文字模型。确认后会将「{item.name}」发给所选渠道，可能产生费用。</small>
            {error && (
              <div className="warning" role="alert">
                {error}
              </div>
            )}
            {result !== undefined ? (
              <>
                <textarea
                  aria-label="反推结果"
                  value={result}
                  maxLength={8000}
                  rows={5}
                  onChange={(e) => {
                    set(e.target.value)
                    setCopied(false)
                  }}
                />
                <div className="row between">
                  <button
                    className="btn"
                    disabled={!result.trim()}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(result)
                        setCopied(true)
                      } catch {
                        fail('请选中描述后手动复制')
                      }
                    }}
                  >
                    {copied ? '已复制' : '复制提示词'}
                  </button>
                  <button className="btn solid" disabled={!result.trim()} onClick={() => apply(result)}>
                    填入创作栏
                  </button>
                </div>
              </>
            ) : (
              <button className="btn solid" disabled={busy} onClick={() => void submit()}>
                {busy ? '正在分析图片…' : '确认并反推'}
              </button>
            )}
          </>
        ) : (
          <>
            <p>请在「模型渠道」中，把支持图像理解的模型分类为「文字模型」，然后再反推提示词。</p>
            <button className="btn solid" onClick={settings}>
              <UploadSimple />
              设置渠道
            </button>
          </>
        )}
      </div>
    </Dialog>
  )
}
