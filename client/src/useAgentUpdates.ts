import { useEffect, useRef } from 'react'
import type { AgentChanges } from '../../shared/mcp.ts'
import type { Media } from '../../shared/types.ts'
import { api, getProject } from './api.ts'
import type { Board } from './board.ts'
import { noteHeight } from './note-layout.ts'

export function useAgentUpdates(
  board: Board,
  enabled: boolean,
  paused: boolean,
  notify: (text: string) => void,
  remember: (list: Media[]) => void,
  refreshJobs: () => void,
) {
  const handlers = useRef({ notify, remember, refreshJobs })
  handlers.current = { notify, remember, refreshJobs }
  const jobsVersion = useRef(0)
  useEffect(() => {
    if (!enabled || paused) return
    const project = board.get().doc.id
    let disposed = false,
      loading = false,
      watching = false,
      dragging = false
    let timer: ReturnType<typeof setTimeout>
    function idle() {
      return (
        !disposed &&
        !document.hidden &&
        !dragging &&
        board.get().status === 'saved' &&
        !document.querySelector('dialog[open]')
      )
    }
    async function check() {
      if (disposed || loading) return
      clearTimeout(timer)
      loading = true
      try {
        if (!idle()) return
        const {
          revision,
          base,
          watching: active,
          jobsVersion: submitted,
        } = await api<AgentChanges>(`/projects/${project}/mcp-updates`)
        watching = active
        const current = board.get().doc.rev
        if (!idle()) return
        if (submitted && submitted !== jobsVersion.current && revision === current) {
          jobsVersion.current = submitted
          handlers.current.refreshJobs()
        }
        if (current < base || revision <= current) return
        const next = await getProject(project)
        if (!idle() || next.rev !== revision) return
        const existing = new Set(board.items.map((i) => i.media))
        const refresh = next.scene.items.some((i) => i.media && !existing.has(i.media))
        next.scene.items = next.scene.items.map((i) =>
          i.media || i.draft ? i : { ...i, h: noteHeight(i.text ?? '', i.w) },
        )
        if (board.receiveAgent(next, base)) {
          handlers.current.notify('已同步 Agent 的修改 · Shift + 1 全览 · Ctrl + Z 撤销')
          if (refresh) {
            const media = await api<Media[]>('/media')
            if (!disposed) handlers.current.remember(media)
          }
        }
      } catch {
        // A failed background read must not interfere with autosave. Retry with the idle interval.
        watching = false
      } finally {
        loading = false
        if (!disposed) timer = setTimeout(check, watching ? 2500 : 30000)
      }
    }
    const down = () => {
        dragging = true
      },
      up = () => {
        dragging = false
      }
    const wake = () => {
      up()
      void check()
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    window.addEventListener('focus', wake)
    document.addEventListener('visibilitychange', wake)
    void check()
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
      window.removeEventListener('focus', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [board, enabled, paused])
}
