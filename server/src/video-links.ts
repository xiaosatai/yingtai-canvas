import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isIPv4 } from 'node:net'
import type { Express, RequestHandler } from 'express'
import { publicStorageAddress } from './object-store.ts'
import { isPublicAddress, publicUrl, RenderError } from './transport.ts'

const PATH = '/api/video-reference/'
const ROUTE = /^\/api\/video-reference\/([a-f0-9]{64})\.jpg$/
const TTL_MS = 15 * 60_000
const MiB = 1024 * 1024
const MAX_IMAGE_BYTES = 2 * MiB
const MAX_TASK_IMAGES = 16
const MAX_ACTIVE_BYTES = 64 * MiB
const MAX_ACTIVE_LINKS = 256
const MAX_READS = 32
const MAX_DOWNLOADS = 64
const DOWNLOAD_TIMEOUT_MS = 30_000

type Lease = { expires: number; tokens: Set<string>; release: () => void }
type Entry = { image: Buffer; remaining: number; readers: number; removed: boolean; lease: Lease }

export const publicRelayIp = (address: string) =>
  isIPv4(address) && publicStorageAddress(address) && isPublicAddress(address)

export function httpsOrigin(raw: string) {
  // Check the literal form as well: URL parsing would normalize dot paths into '/'.
  const host = /^https:\/\/([a-z\d.-]+)(?::443)?\/?$/i.exec(raw)?.[1]
  if (!host || /\s/.test(raw)) throw new RenderError('视频参考图入口必须是公网 HTTPS 根地址')
  // An explicitly configured relay is the only place a literal public IPv4 is allowed.
  if (publicRelayIp(host)) return `https://${host}`
  return publicUrl(raw).origin
}

export type VideoLease = { urls: string[]; release(): void }
export type PublishVideo = (images: Buffer[], signal: AbortSignal) => VideoLease | Promise<VideoLease>

export function validateRelayUrl(raw: string) {
  const url = URL.parse(raw)
  if (
    url &&
    publicRelayIp(url.hostname) &&
    ROUTE.test(url.pathname) &&
    raw === `https://${url.hostname}${url.pathname}`
  )
    return
  publicUrl(raw)
}

function isBoundedJpeg(image: Buffer) {
  return (
    Buffer.isBuffer(image) &&
    image.length >= 5 &&
    image.length <= MAX_IMAGE_BYTES &&
    image[0] === 0xff &&
    image[1] === 0xd8 &&
    image[2] === 0xff &&
    image[image.length - 2] === 0xff &&
    image[image.length - 1] === 0xd9
  )
}

export function createVideoLinks(origin?: string, dynamic = false) {
  const root = origin === undefined || origin === '' ? undefined : httpsOrigin(origin)
  const entries = new Map<string, Entry>()
  const leases = new Set<Lease>()
  let activeBytes = 0
  let downloads = 0
  let closed = false

  function remove(token: string) {
    const entry = entries.get(token)
    if (!entry) return
    entries.delete(token)
    entry.removed = true
    if (!entry.readers) activeBytes -= entry.image.length
    entry.lease.tokens.delete(token)
  }

  const serve: RequestHandler = (req, res, next) => {
    if (dynamic && !entries.size) return next()
    res.set({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    // No aliases, queries, user headers, or content negotiation. The token is the only input.
    const token = ROUTE.exec(req.url)?.[1]
    const entry = token && entries.get(token)
    if (!entry || !token) {
      res.status(404).end()
      return
    }
    if (performance.now() >= entry.lease.expires) {
      entry.lease.release()
      res.status(404).end()
      return
    }
    const head = req.method === 'HEAD'
    if (!head) {
      if (downloads >= MAX_DOWNLOADS) {
        res.status(503).end()
        return
      }
      downloads++
      entry.readers++
      // Hold the byte budget until the last outgoing write no longer retains the buffer.
      const deadline = setTimeout(() => res.destroy(), DOWNLOAD_TIMEOUT_MS).unref()
      const finish = () => {
        clearTimeout(deadline)
        res.off('finish', finish)
        res.off('close', finish)
        downloads--
        if (--entry.readers === 0 && entry.removed) activeBytes -= entry.image.length
      }
      res.once('finish', finish)
      res.once('close', finish)
    }
    if (--entry.remaining === 0) {
      remove(token)
      if (!entry.lease.tokens.size) entry.lease.release()
    }
    res.status(200).set({ 'Content-Type': 'image/jpeg', 'Content-Length': String(entry.image.length) })
    res.end(head ? undefined : entry.image)
  }

  return {
    get enabled() {
      return root !== undefined && !closed
    },
    install(app: Express): void {
      if ((dynamic || root !== undefined) && !closed) app.route(ROUTE).head(serve).get(serve)
    },
    publish(images: Buffer[], signal: AbortSignal, origin?: string): VideoLease {
      const destination = dynamic && origin ? httpsOrigin(origin) : root
      if (!destination || closed) throw new RenderError('未启用视频参考图临时链接')
      if (signal.aborted) throw new RenderError('视频任务已停止，无法创建参考图链接')
      if (!images.length || images.length > MAX_TASK_IMAGES)
        throw new RenderError('视频参考图须为 1 至 16 张')
      let size = 0
      for (const image of images) {
        // The video renderer supplies already re-encoded JPEGs; this is a size/type guard.
        if (!isBoundedJpeg(image)) throw new RenderError('临时视频参考图须为不超过 2 MiB 的 JPEG')
        size += image.length
      }
      if (entries.size + images.length > MAX_ACTIVE_LINKS || activeBytes + size > MAX_ACTIVE_BYTES)
        throw new RenderError('视频参考图临时链接容量已满，请稍后再试')

      const pending = new Map<string, Buffer>()
      for (const image of images) {
        let token: string
        do token = randomBytes(32).toString('hex')
        while (entries.has(token) || pending.has(token))
        pending.set(token, Buffer.from(image))
      }
      const tokens = new Set(pending.keys())
      const lease: Lease = {
        expires: performance.now() + TTL_MS,
        tokens,
        release() {
          if (!leases.delete(lease)) return
          clearTimeout(timer)
          abort[Symbol.dispose]()
          for (const token of tokens) remove(token)
        },
      }
      const timer = setTimeout(lease.release, TTL_MS).unref()
      const abort = addAbortListener(signal, lease.release)
      leases.add(lease)
      for (const [token, image] of pending)
        entries.set(token, { image, remaining: MAX_READS, lease, readers: 0, removed: false })
      activeBytes += size
      return { urls: [...tokens].map((token) => `${destination}${PATH}${token}.jpg`), release: lease.release }
    },
    close(): void {
      closed = true
      for (const lease of leases) lease.release()
    },
  }
}
