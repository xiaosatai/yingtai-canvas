import { useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from 'react'
import { X } from '@phosphor-icons/react'
export function Tool({
  label,
  active,
  className = '',
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      className={`tool ${active ? 'is-on' : ''} ${className}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      {...props}
    >
      {children}
    </button>
  )
}
export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog ref={ref} className="popup" onCancel={onClose} aria-label={title}>
      <div className="row between">
        <h2>{title}</h2>
        <Tool label="关闭" onClick={onClose}>
          <X />
        </Tool>
      </div>
      {children}
    </dialog>
  )
}
export type PromptBox = {
  title: string
  label: string
  value?: string
  button?: string
  long?: boolean
  danger?: boolean
  run: (v: string) => void | Promise<void>
}
export function Ask({
  box,
  onClose,
  fail,
}: {
  box: PromptBox
  onClose: () => void
  fail: (err: unknown) => void
}) {
  const props = {
    autoFocus: true,
    defaultValue: box.value,
    name: 'val',
    required: true,
    maxLength: box.long ? 4000 : 80,
  }
  return (
    <Dialog title={box.title} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          const form = e.currentTarget
          const v = String(new FormData(form).get('val') ?? '').trim()
          if (!v && !box.danger) return
          const b = form.querySelector('button')!
          b.disabled = true
          try {
            await box.run(v)
            onClose()
          } catch (e) {
            onClose()
            fail(e)
          }
        }}
      >
        <label className="field">
          {box.label}
          {box.danger ? null : box.long ? (
            <textarea {...props} rows={5} />
          ) : (
            <input {...props} onFocus={(e) => e.target.select()} />
          )}
        </label>
        <div className="row end">
          <button className={'btn solid ' + (box.danger ? 'remove' : '')}>{box.button || '确定'}</button>
        </div>
      </form>
    </Dialog>
  )
}
