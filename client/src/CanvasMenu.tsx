import { FolderOpen, ImageSquare, Sparkle, TextT, VideoCamera } from '@phosphor-icons/react'
import { useLayoutEffect, useRef } from 'react'
import type { Point } from './board.ts'

const commands = [
  ['image', '导入图片', ImageSquare],
  ['assets', '从素材库添加', FolderOpen],
  ['note', '添加文字', TextT],
  ['draft', '新建生成框', Sparkle],
  ['video', '新建视频生成框', VideoCamera],
] as const
export type Insertion = { screen: Point; point: Point }

export function CanvasMenu({
  insertion,
  close,
  select,
}: {
  insertion: Insertion
  close: () => void
  select: (command: (typeof commands)[number][0], point: Point) => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const popup = menu.current!
    // Keep the action anchored to the original world coordinate, even when the
    // menu has to flip at the viewport edge or the picker outlives the menu.
    const { x, y } = insertion.screen
    popup.style.left = `${Math.max(8, Math.min(x, window.innerWidth - popup.offsetWidth - 8))}px`
    popup.style.top = `${Math.max(8, Math.min(y, window.innerHeight - popup.offsetHeight - 8))}px`
    popup.querySelector('button')?.focus({ preventScroll: true })
    const dismiss = (event: Event) => {
      if (!popup.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('wheel', dismiss, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('wheel', dismiss, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [insertion])
  return (
    <div
      ref={menu}
      className="canvas-menu float"
      role="menu"
      aria-label="添加到画布"
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault()
          e.currentTarget.parentElement?.querySelector<HTMLElement>('.stage')?.focus({ preventScroll: true })
          close()
          return
        }
        const buttons = [...e.currentTarget.querySelectorAll('button')]
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const n = buttons.length
        const at = (
          { ArrowDown: (i + 1) % n, ArrowUp: (i + n - 1) % n, Home: 0, End: n - 1 } as Record<string, number>
        )[e.key]
        if (typeof at === 'number') {
          e.preventDefault()
          buttons[at].focus()
        }
      }}
    >
      {commands.map(([id, name, Icon]) => (
        <button
          key={id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => {
            close()
            select(id, insertion.point)
          }}
        >
          <Icon size={18} />
          {name}
        </button>
      ))}
    </div>
  )
}
