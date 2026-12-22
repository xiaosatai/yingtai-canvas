import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import type { Item, Job, JobInput, Media } from '../../shared/types.ts'
import type { Board, GenerationFrame, GenerationLayout } from './board.ts'
import { active } from './creator.tsx'
import { uuid } from './uuid.ts'

export function useTasks(
  board: Board,
  done: (job: Job, items: Item[]) => void,
  onError: (e: unknown) => void,
  addMedia: (items: Media[]) => void,
  layout: () => GenerationLayout,
  reveal: (frames: GenerationFrame[]) => void,
) {
  const [jobs, list] = useState<Job[]>([]),
    [busy, setBusy] = useState(false),
    [request, refresh] = useState(0)
  const project = board.get().doc.id,
    submitted = useRef(new Set<string>()),
    posting = useRef(false),
    revision = useRef(0)
  const handlers = useRef({ done, onError, addMedia, layout, reveal })
  handlers.current = { done, onError, addMedia, layout, reveal }
  const nonce = useRef({ fingerprint: '', key: '' })
  useEffect(() => {
    let disposed = false,
      timer: ReturnType<typeof setTimeout>,
      failures = 0
    async function read() {
      if (posting.current) return // the POST's finally block will request a fresh snapshot
      const version = revision.current
      try {
        const data = await api<Job[]>('/jobs?project=' + project)
        if (disposed || version !== revision.current) return
        list(data)
        failures = 0
        const ordered = [...data].reverse()
        board.trackGeneration(ordered, handlers.current.layout())
        for (const job of ordered) {
          if (active(job)) {
            submitted.current.add(job.id)
            continue
          }
          const items = board.receive(job)
          if (items.length) handlers.current.addMedia(job.results.flatMap((x) => x.media))
          if (submitted.current.delete(job.id) || items.length) handlers.current.done(job, items)
        }
        if (data.some(active)) timer = setTimeout(read, 1300)
      } catch (err) {
        if (disposed || version !== revision.current) return
        if (!failures++) handlers.current.onError(err)
        timer = setTimeout(read, Math.min(30000, 2500 * failures))
      }
    }
    void read()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [project, request, board])
  async function post(
    input: Omit<JobInput, 'project' | 'key'>,
    videoReferenceUrls?: string[],
    videoRelayRevision?: number,
  ) {
    if (posting.current) throw Error('正在提交，请稍候')
    posting.current = true
    revision.current++
    setBusy(true)
    let key: string | undefined
    try {
      const fingerprint = JSON.stringify(input)
      if (nonce.current.fingerprint !== fingerprint) nonce.current = { fingerprint, key: uuid() }
      key = nonce.current.key
      const body = { ...input, project, key }
      handlers.current.reveal(board.reserveGeneration([body], handlers.current.layout()))
      const job = await api<Job>('/jobs', 'POST', { ...body, videoReferenceUrls, videoRelayRevision })
      nonce.current = { fingerprint: '', key: '' }
      submitted.current.add(job.id)
      board.trackGeneration([job], handlers.current.layout())
      list((prev) => [job, ...prev.filter((j) => j.id !== job.id)])
    } catch (error) {
      if (key) board.clearGeneration([key])
      throw error
    } finally {
      posting.current = false
      setBusy(false)
      refresh((n) => n + 1)
    }
  }
  const batchNonce = useRef({ fingerprint: '', key: '' })
  async function postBatch(items: Omit<JobInput, 'project' | 'key'>[]) {
    if (posting.current) throw Error('正在提交，请稍候')
    posting.current = true
    revision.current++
    setBusy(true)
    let keys: string[] = []
    try {
      const fingerprint = JSON.stringify(items)
      if (batchNonce.current.fingerprint !== fingerprint) batchNonce.current = { fingerprint, key: uuid() }
      const key = batchNonce.current.key
      const inputs = items.map((input, i) => ({ ...input, project, key: `group:${key}:${i}` }))
      keys = inputs.map((input) => input.key)
      handlers.current.reveal(board.reserveGeneration(inputs, handlers.current.layout()))
      const results = await api<Job[]>('/jobs/batch', 'POST', {
        confirmed: true,
        project,
        key,
        items,
      })
      batchNonce.current = { fingerprint: '', key: '' }
      const ids = new Set(results.map((j) => j.id))
      ids.forEach((id) => submitted.current.add(id))
      board.trackGeneration(results, handlers.current.layout())
      list((prev) => [...results, ...prev.filter((j) => !ids.has(j.id))])
      return results
    } catch (error) {
      board.clearGeneration(keys)
      throw error
    } finally {
      posting.current = false
      setBusy(false)
      refresh((n) => n + 1)
    }
  }
  return {
    jobs,
    busy,
    post,
    postBatch,
    refresh: () => refresh((n) => n + 1),
    pending: jobs.filter(active).length,
  }
}
