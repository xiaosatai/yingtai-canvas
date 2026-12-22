import { At, ImageSquare, X } from '@phosphor-icons/react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Item } from '../../shared/types.ts'
import { asset } from './api.ts'
import {
  editMentionText,
  insertImageMention,
  mentionGroups,
  mentionLimit,
  removeImageMention,
  trimMentionText,
  type MentionText,
} from './mentions.ts'
import { Dialog } from './ui.tsx'
import './mentions.css'

type Query = { start: number; end: number; term: string }

export function MentionEditor({
  item,
  items,
  onSave,
  onClose,
  fail,
}: {
  item: Item
  items: Item[]
  onSave: (value: MentionText) => void | Promise<void>
  onClose: () => void
  fail: (error: unknown) => void
}) {
  const editor = useRef<HTMLTextAreaElement>(null)
  const savedSelection = useRef<[number, number] | undefined>(undefined)
  const pendingCaret = useRef<number | undefined>(undefined)
  const id = useId()
  const [draft, setDraft] = useState<MentionText>(() => ({
    text: item.text ?? '',
    mentions: item.mentions ?? [],
  }))
  const [query, setQuery] = useState<Query>()
  const [active, setActive] = useState(-1)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const composing = useRef(false)
  const groups = useMemo(() => mentionGroups(items, item.id), [items, item.id])
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items])
  const choices = groups.flatMap(({ frame, images }) =>
    images.map((image, index) => ({ frame, image, number: index + 1 })),
  )
  const term = query?.term.toLocaleLowerCase() ?? ''
  const results = choices.filter(({ frame, image, number }) =>
    `${frame.name} ${image.name} 图${number}`.toLocaleLowerCase().includes(term),
  )
  const matches = results.slice(0, 80)
  useEffect(() => {
    const node = editor.current!
    function remember() {
      savedSelection.current = [node.selectionStart, node.selectionEnd]
    }
    node.addEventListener('beforeinput', remember)
    return () => node.removeEventListener('beforeinput', remember)
  }, [])
  useLayoutEffect(() => {
    if (pendingCaret.current === undefined) return
    const cursor = pendingCaret.current
    pendingCaret.current = undefined
    editor.current?.focus()
    editor.current?.setSelectionRange(cursor, cursor)
  }, [draft])

  function inspectQuery(state: MentionText, cursor: number) {
    const match = /[@＠]([^\s@＠]{0,32})$/u.exec(state.text.slice(0, cursor))
    setActive(-1)
    setQuery(
      match && !state.mentions.some((m) => m.start <= match.index && match.index < m.end)
        ? { start: match.index, end: cursor, term: match[1] }
        : undefined,
    )
  }
  function choose(choice: (typeof choices)[number]) {
    if (!query) return
    const result = insertImageMention(draft, query.start, query.end, choice.image.id, choice.number)
    if (!result) {
      setError(`文字最多 4000 字、${mentionLimit} 个图片引用，请先删减再插入。`)
      return
    }
    pendingCaret.current = result.caret
    setDraft(result.state)
    setQuery(undefined)
    setError('')
  }

  const close = () => {
    if (!busy) onClose()
  }
  return (
    <Dialog title="编辑文字" onClose={close}>
      <form
        className="mention-editor"
        onSubmit={async (event) => {
          event.preventDefault()
          const value = trimMentionText(draft)
          if (busy || !value.text) return
          setBusy(true)
          try {
            await onSave(value)
            onClose()
          } catch (e) {
            setBusy(false)
            fail(e)
          }
        }}
      >
        <div className="row between mention-heading">
          <label htmlFor={`${id}-text`}>文字内容</label>
          <button
            type="button"
            className="soft row mention-trigger"
            aria-expanded={!!query}
            aria-controls={query ? `${id}-options` : undefined}
            onClick={() => {
              if (query) return setQuery(undefined)
              const node = editor.current!
              setActive(-1)
              setQuery({ start: node.selectionStart, end: node.selectionEnd, term: '' })
              node.focus()
            }}
          >
            <At aria-hidden="true" /> 引用图片
          </button>
        </div>
        <textarea
          ref={editor}
          id={`${id}-text`}
          name="val"
          autoFocus
          value={draft.text}
          rows={5}
          maxLength={4000}
          required
          aria-describedby={`${id}-hint`}
          aria-controls={query ? `${id}-options` : undefined}
          aria-activedescendant={query && matches[active] ? `${id}-choice-${active}` : undefined}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={(e) => {
            composing.current = false
            inspectQuery(draft, e.currentTarget.selectionEnd)
          }}
          onChange={(e) => {
            const node = e.currentTarget
            const next = editMentionText(draft, node.value, node.selectionEnd, savedSelection.current)
            savedSelection.current = undefined
            setDraft(next)
            setError('')
            if (!composing.current) inspectQuery(next, node.selectionEnd)
          }}
          onPointerDown={() => setQuery(undefined)}
          onKeyDown={(e) => {
            if (!query || e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setQuery(undefined)
            } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && matches.length) {
              e.preventDefault()
              const index =
                active < 0
                  ? e.key === 'ArrowDown'
                    ? 0
                    : matches.length - 1
                  : (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
              setActive(index)
              document.getElementById(`${id}-choice-${index}`)?.scrollIntoView({ block: 'nearest' })
            } else if (e.key === 'Enter' && matches[Math.max(active, 0)]) {
              e.preventDefault()
              choose(matches[Math.max(active, 0)])
            } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
              setQuery(undefined)
            }
          }}
        />
        {query && (
          <div id={`${id}-options`} className="mention-picker" role="group" aria-label="选择同框图片">
            {matches.length ? (
              groups.map(({ frame }) => {
                const group = matches.filter((choice) => choice.frame.id === frame.id)
                return (
                  group.length > 0 && (
                    <div key={frame.id} role="group" aria-label={frame.name}>
                      <div className="mention-group-name" title={frame.name}>
                        {frame.name}
                      </div>
                      {group.map((choice) => {
                        const index = matches.indexOf(choice)
                        return (
                          <button
                            key={choice.image.id}
                            id={`${id}-choice-${index}`}
                            type="button"
                            className="mention-choice"
                            data-active={index === active}
                            onClick={() => choose(choice)}
                          >
                            <img src={asset(choice.image.media!, 'thumb')} alt="" loading="lazy" />
                            <b>图{choice.number}</b>
                            <span title={choice.image.name}>{choice.image.name}</span>
                          </button>
                        )
                      })}
                    </div>
                  )
                )
              })
            ) : (
              <p role="status">
                {choices.length ? '没有匹配的图片。' : '请把这个文字节点和图片一起连接到同一个生成框。'}
              </p>
            )}
            {results.length > matches.length && (
              <p>已显示前 {matches.length} 项，可输入图名或生成框名称继续查找。</p>
            )}
          </div>
        )}
        <small className="mention-hint" id={`${id}-hint`}>
          输入 @
          或点击「引用图片」。生成时按连线顺序确定图号，调整顺序不会换掉已引用的原图。手改图号会解除绑定。
        </small>
        {draft.mentions.length > 0 && (
          <ul className="mention-bound" aria-label="文字中已绑定的图片">
            {draft.mentions.map((m) => {
              const image = byId.get(m.itemId)
              const caption = draft.text.slice(m.start, m.end)
              const available = choices.filter((choice) => choice.image.id === m.itemId)
              const unavailable =
                available.length === 0
                  ? '未连接或已隐藏'
                  : available.length < groups.length
                    ? '部分生成框不可用'
                    : ''
              return (
                <li key={m.start} className="mention-bound-row">
                  {image?.media ? (
                    <img src={asset(image.media, 'thumb')} alt="" loading="lazy" />
                  ) : (
                    <ImageSquare aria-hidden="true" />
                  )}
                  <b>{caption}</b>
                  <span title={image?.name}>{image?.name ?? '原图片不可用'}</span>
                  {unavailable && <small>{unavailable}</small>}
                  <button
                    className="tool"
                    type="button"
                    aria-label={`移除 ${caption}：${image?.name ?? '原图片'}`}
                    onClick={() => {
                      pendingCaret.current = m.start
                      setDraft(removeImageMention(draft, m))
                      setQuery(undefined)
                      setError('')
                    }}
                  >
                    <X />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
        <div className="row end mention-actions">
          <button className="soft" type="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="btn solid" disabled={busy || !draft.text.trim()}>
            {busy ? '正在保存…' : '确定'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
