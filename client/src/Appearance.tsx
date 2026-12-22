import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, Monitor, Palette } from '@phosphor-icons/react'
import './themes.css'

const choices = [
  { id: 'system', name: '跟随系统', hint: '' },
  { id: 'pine', name: '松绿', hint: '默认' },
  { id: 'blue', name: '雾蓝', hint: '浅色' },
  { id: 'amber', name: '琥珀', hint: '浅色' },
  { id: 'graphite', name: '石墨黑', hint: '夜间' },
  { id: 'midnight', name: '午夜蓝', hint: '夜间' },
] as const
type Theme = (typeof choices)[number]['id']
const storageKey = 'yingtai.theme'
const dark = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null

function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(storageKey)
    return choices.find(({ id }) => id === saved)?.id ?? 'pine'
  } catch {
    return 'pine'
  }
}

function apply(theme: Theme) {
  const root = document.documentElement
  root.dataset.theme = theme === 'system' ? (dark?.matches ? 'graphite' : 'pine') : theme
  const tint = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (tint) tint.content = getComputedStyle(root).getPropertyValue('--surface').trim()
}

// The workspace may still be loading; paint its boot screen in the saved palette too.
if (typeof document !== 'undefined') apply(readTheme())

export function Appearance({ saved, persist }: { saved?: Theme; persist?: (theme: Theme) => void }) {
  const [theme, setTheme] = useState(() => saved ?? readTheme())
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()

  useLayoutEffect(() => {
    const update = () => apply(theme)
    update()
    if (theme !== 'system') return
    dark?.addEventListener('change', update)
    return () => dark?.removeEventListener('change', update)
  }, [theme])

  useEffect(() => {
    if (persist) return
    function sync(event: StorageEvent) {
      if (event.key === storageKey || event.key === null) setTheme(readTheme())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [persist])

  function position() {
    const { bottom, right } = trigger.current!.getBoundingClientRect()
    menu.current!.style.setProperty('--menu-top', `${bottom + 8}px`)
    menu.current!.style.setProperty('--menu-end', `${window.innerWidth - right}px`)
  }

  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [open])

  function close() {
    menu.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }

  function choose(id: Theme) {
    setTheme(id)
    if (persist) {
      persist(id)
      close()
      return
    }
    try {
      localStorage.setItem(storageKey, id)
    } catch {
      // The current tab can still change theme when storage is blocked.
    }
    close()
  }

  function onKeyDown(event: KeyboardEvent) {
    const popup = menu.current!
    const visible = popup.matches(':popover-open')
    const key = event.key
    if (!visible && key !== 'ArrowDown' && key !== 'ArrowUp') return
    // Canvas shortcuts must not act on the user's selection while navigating the menu.
    event.stopPropagation()
    if (key === 'Escape' || key === 'Tab') {
      if (key === 'Escape') event.preventDefault()
      close()
      return
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
    event.preventDefault()
    if (!visible) popup.showPopover()
    const items = [...popup.querySelectorAll('button')]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const last = items.length - 1
    if (key === 'Home') items[0].focus()
    if (key === 'End') items[last].focus()
    if (key === 'ArrowUp') items[index <= 0 ? last : index - 1].focus()
    if (key === 'ArrowDown') items[index === last ? 0 : index + 1].focus()
  }

  return (
    <div
      className="appearance"
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          menu.current?.hidePopover()
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`tool${open ? ' is-on' : ''}`}
        aria-label="外观主题"
        title={`外观主题：${choices.find(({ id }) => id === theme)?.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        popoverTarget={menuId}
      >
        <Palette size={18} aria-hidden="true" />
      </button>
      <div
        id={menuId}
        ref={menu}
        popover="auto"
        role="menu"
        aria-label="外观主题"
        className="appearance-menu float"
        onBeforeToggle={(event) => {
          if (event.newState === 'open') position()
        }}
        onToggle={(event) => {
          const shown = event.newState === 'open'
          setOpen(shown)
          if (shown && !event.currentTarget.contains(document.activeElement)) {
            event.currentTarget.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
          }
        }}
      >
        {choices.map(({ id, name, hint }) => (
          <button
            key={id}
            type="button"
            role="menuitemradio"
            aria-checked={theme === id}
            tabIndex={-1}
            onClick={() => choose(id)}
          >
            {id === 'system' ? (
              <Monitor size={19} aria-hidden="true" />
            ) : (
              <span className="appearance-swatch" data-preview={id} aria-hidden="true" />
            )}
            <span>{name}</span>
            <small>{hint}</small>
            {theme === id && <Check weight="bold" size={16} aria-hidden="true" />}
          </button>
        ))}
      </div>
    </div>
  )
}
