import { useId, useState } from 'react'
import { MagnifyingGlassIcon, ImageIcon, FilmStripIcon, TextTIcon } from '@phosphor-icons/react'
import type { SharedCatalog } from '../../shared/admin.ts'
import type { ModelType } from '../../shared/types.ts'
import { isVideoModel } from '../../shared/video.ts'
import {
  banana3Id,
  canMapVideo,
  choiceFor,
  channelPresets,
  incompatibleModel,
  catalogMatches,
  modelTypeFor,
  modelTypeLabels,
  videoPresets,
  type ModelChoice,
  type ModelFilter,
  type ModelTypes,
} from './channel-models.ts'
import './channel-catalog.css'

const filters = [
  ['all', '全部', null],
  ['image', modelTypeLabels.image, ImageIcon],
  ['video', modelTypeLabels.video, FilmStripIcon],
  ['text', modelTypeLabels.text, TextTIcon],
] as const

export function ModelFilters({
  label,
  value,
  onChange,
  disabled,
  entries,
}: {
  label: string
  value: ModelFilter
  onChange: (value: ModelFilter) => void
  disabled: boolean
  entries?: { modelType?: ModelType; kind: string }[]
}) {
  return (
    <div role="group" className="st-categories" aria-label={label}>
      {filters.map(([type, title, Icon]) => {
        const count = entries?.filter(
          (c) => type === 'all' || (c.kind !== 'preview' && (c.modelType ?? 'image') === type),
        ).length
        return (
          <button
            type="button"
            key={type}
            aria-label={title}
            aria-pressed={value === type}
            disabled={disabled}
            onClick={() => onChange(type)}
          >
            {Icon && <Icon aria-hidden size={16} />}
            {title}
            {count !== undefined && <span>{count}</span>}
          </button>
        )
      })}
    </div>
  )
}

export type CatalogState =
  | { type: 'idle'; changed?: boolean }
  | { type: 'loading'; result?: SharedCatalog }
  | { type: 'error'; text: string; result?: SharedCatalog }
  | { type: 'ready'; result: SharedCatalog }

type Props = {
  filter: ModelFilter
  types: ModelTypes
  state: CatalogState
  kind: (typeof channelPresets)[number]['kind']
  query: string
  selected: string[]
  manual: string[]
  disabled: boolean
  onQuery: (query: string) => void
  onToggle: (id: string, checked: boolean) => void
  onUseGemini: () => void
  onSelectMany: (ids: string[]) => void
  onFetch: () => void
  automatic: boolean
  onAutomatic: (checked: boolean) => void
  wukong: boolean
}

export function ChannelCatalog({
  filter,
  types,
  state,
  kind,
  query,
  selected,
  manual,
  disabled,
  onQuery,
  onToggle,
  onUseGemini,
  onSelectMany,
  onFetch,
  automatic,
  onAutomatic,
  wukong,
}: Props) {
  const heading = useId()
  const loading = state.type === 'loading'
  const result = 'result' in state ? state.result : undefined
  const term = query.trim().toLowerCase()
  const shown = result && catalogMatches(result.models, filter, types, term)
  const selectedSet = new Set(selected)
  const manualSet = new Set(manual)
  const remaining = shown?.filter((id) => !selectedSet.has(id) && !incompatibleModel(id, kind, wukong)) ?? []

  return (
    <section className="st-upstream" aria-labelledby={heading}>
      <div className="st-upstream-heading">
        <h4 id={heading}>上游模型目录</h4>
        <label className="st-check st-auto-catalog" title="只对当前地址有效，填写密钥后离开输入框时查询一次">
          <input
            type="checkbox"
            name="automatic"
            checked={automatic}
            disabled={disabled || loading}
            onChange={(e) => onAutomatic(e.target.checked)}
          />
          自动获取
        </label>
        <button type="button" className="st-outline" disabled={disabled || loading} onClick={onFetch}>
          <MagnifyingGlassIcon size={16} aria-hidden />
          {loading ? '获取中…' : state.type === 'error' || result ? '重新获取模型' : '获取模型'}
        </button>
      </div>
      {state.type === 'error' ? (
        <p className="st-error" role="alert">
          {state.text}
        </p>
      ) : (
        <p className="st-note" role="status">
          {loading
            ? '正在读取目录，不会发起生成或保存渠道。'
            : result
              ? result.models.length
                ? `显示 ${shown?.length} / ${result.models.length} 个模型${result.truncated ? '（仅显示部分目录）' : ''}。未分类的型号可在各类中选择，保存前请核对分类。`
                : result.truncated
                  ? '本次返回的目录中没有可用的模型 ID。可手动填写，或重新获取。'
                  : '上游没有返回模型。可手动填写模型 ID，或重新获取。'
              : automatic
                ? '填写密钥并离开输入框后查询一次。更换地址或接口会关闭自动获取。'
                : state.type === 'idle' && state.changed
                  ? '连接信息已更改；重新获取后才能选择上游型号。'
                  : '确认地址可信后再获取，无需先保存渠道。'}
        </p>
      )}
      {wukong &&
        (filter === 'all' || filter === 'image') &&
        (state.type === 'error' || (state.type === 'ready' && !result?.models.includes(banana3Id))) && (
          <p className="st-note">
            未找到香蕉 3？请核对悟空密钥的「稳定生图」分组权限。已开通时也可手填 {banana3Id}。
          </p>
        )}
      {!!result?.models.length && (
        <>
          <div className="st-catalog-search">
            <input
              type="search"
              aria-label="搜索上游模型"
              placeholder="搜索模型名称或 ID"
              value={query}
              disabled={disabled}
              onChange={(event) => onQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault()
              }}
            />
            {remaining.length > 0 && remaining.length + selected.length <= 16 && (
              <button
                type="button"
                className="st-link"
                disabled={disabled || loading}
                onClick={() => onSelectMany(remaining)}
              >
                全选{term ? '匹配项' : '可用项'} ({remaining.length})
              </button>
            )}
          </div>
          {shown?.length ? (
            <ul className="st-upstream-list" aria-label="上游模型">
              {shown.map((id) => {
                const preset = channelPresets.find((model) => model.id === id)
                const routed = wukong && id === banana3Id && kind === 'openai'
                const incompatible = incompatibleModel(id, kind, wukong)
                const useGemini = incompatible && id === banana3Id
                const fromManual = manualSet.has(id)
                return (
                  <li key={id} className={useGemini ? 'st-catalog-switch' : undefined}>
                    <label className="st-model" title={id}>
                      <input
                        type="checkbox"
                        name="model"
                        value={id}
                        checked={!incompatible && selectedSet.has(id)}
                        disabled={disabled || loading || incompatible || fromManual}
                        onChange={(event) => onToggle(id, event.target.checked)}
                      />
                      <span>
                        {preset?.label ?? id}
                        {preset && <small className="st-note">{id}</small>}
                        {!isVideoModel(id) && (
                          <small className="st-note">
                            {!preset && !Object.hasOwn(types, id)
                              ? '未分类'
                              : modelTypeLabels[modelTypeFor(types, id)]}
                          </small>
                        )}
                        {routed && (
                          <small className="st-note">自动使用 Gemini 原生 · 可与 GPT 一起保存</small>
                        )}
                        {isVideoModel(id) && (
                          <small className="st-note">
                            {wukong && kind === 'gemini' ? '视频模型 · 自动使用同站 /v1' : '视频模型'}
                          </small>
                        )}
                        {incompatible ? (
                          <small className="st-note">
                            映台使用 {preset?.kind === 'gemini' ? 'Gemini 原生' : 'OpenAI 兼容'}
                          </small>
                        ) : (
                          fromManual && <small className="st-note">已手动填写</small>
                        )}
                      </span>
                    </label>
                    {useGemini && (
                      <button
                        type="button"
                        className="st-link"
                        disabled={disabled}
                        aria-label={`切换到 Gemini 原生并选中 ${id}`}
                        onClick={onUseGemini}
                      >
                        切换到 Gemini 原生并选中
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="st-note" role="status">
              没有匹配的模型。试试其他名称或 ID。
            </p>
          )}
        </>
      )}
    </section>
  )
}

export function ModelTypeSelect({
  id,
  label,
  value = 'image',
  profile,
  draft = false,
  allowVideo = true,
  disabled,
  onChange,
}: {
  id: string
  label: string
  value?: ModelType
  profile?: string
  draft?: boolean
  allowVideo?: boolean
  disabled: boolean
  onChange: (value: ModelChoice) => void
}) {
  const [choosing, setChoosing] = useState(false)
  const video = isVideoModel(id)
  if (video && value === 'video')
    return profile ? (
      <button type="button" className="st-link" disabled={disabled} onClick={() => onChange('video')}>
        改用内置规格
      </button>
    ) : (
      <span className="st-tag">{modelTypeLabels.video}</span>
    )
  const pending = choosing && value !== 'video'
  const custom = canMapVideo(id) && (pending || value === 'video')
  return (
    <div className="st-category-select">
      <select
        className="st-model-type"
        aria-label={`${label}的模型分类`}
        value={pending ? 'video' : value}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value
          if (next === 'video' && !video) {
            if (draft) onChange({ videoProfile: '' })
            else setChoosing(true)
          } else {
            setChoosing(false)
            if (next !== value) onChange(next as ModelType)
          }
        }}
      >
        {video ? (
          <>
            <option value={value} disabled>
              {modelTypeLabels[value]}（旧分类）
            </option>
            <option value="video">{modelTypeLabels.video}</option>
          </>
        ) : (
          <>
            <option value="image">{modelTypeLabels.image}</option>
            {allowVideo && canMapVideo(id) && <option value="video">{modelTypeLabels.video}</option>}
            <option value="text">{modelTypeLabels.text}</option>
          </>
        )}
      </select>
      {custom && (
        <select
          className="st-model-type st-video-profile"
          aria-label={`${label}的视频兼容规格`}
          required
          value={profile ?? ''}
          disabled={disabled}
          onChange={(e) => {
            setChoosing(false)
            onChange({ videoProfile: e.target.value })
          }}
        >
          <option disabled value="">
            选择兼容规格
          </option>
          {videoPresets.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      )}
      {pending && (
        <button type="button" className="st-link" disabled={disabled} onClick={() => setChoosing(false)}>
          取消
        </button>
      )}
    </div>
  )
}

export function ModelTypeFields({
  ids,
  types,
  disabled,
  onChange,
}: {
  ids: string[]
  types: ModelTypes
  disabled: boolean
  onChange: (id: string, value: ModelChoice) => void
}) {
  if (!ids.length || ids.length > 16) return null
  return (
    <fieldset className="st-models st-model-types">
      <legend>模型分类</legend>
      <p className="st-note">
        {ids.some((id) => typeof choiceFor(types, id) === 'object')
          ? '只选服务商确认兼容的规格。参数按所选规格发送，实际请求使用你填写的 ID。'
          : '反推与图片改字需要支持图像输入的文字模型。'}
      </p>
      <ul>
        {ids.map((id) => {
          const choice = choiceFor(types, id)
          return (
            <li key={id}>
              <span>{id}</span>
              <ModelTypeSelect
                id={id}
                label={id}
                draft
                profile={typeof choice === 'object' ? choice.videoProfile : undefined}
                value={modelTypeFor(types, id)}
                disabled={disabled}
                onChange={(value) => onChange(id, value)}
              />
            </li>
          )
        })}
      </ul>
    </fieldset>
  )
}
