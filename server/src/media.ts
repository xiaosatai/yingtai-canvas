import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import express, { type Express, type Response } from 'express'
import sharp from 'sharp'
import type { Media } from '../../shared/types.ts'
import { httpError, type Core } from './core.ts'
import type { ObjectTransport } from './object-store.ts'
import { transaction } from './persistence.ts'
import { storageSystem, type MediaOrigin, type MediaVariant } from './storage.ts'
import { looksLikeSvg, MAX_EDITABLE_SVG, SvgError, validateSvg } from './svg.ts'
import { maxVideoBytes, parseVideoRange, prepareVideo, videoMime, type VideoRange } from './video-media.ts'

const MiB = 1024 * 1024
const maxBytes = 32 * MiB
const maxPixels = 64 * 1024 * 1024
const formats = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' }
type Format = keyof typeof formats
const samples = new Set(['sample-ocean', 'sample-hills', 'sample-sun'])

export function isSample(id: string) {
  return samples.has(id)
}

/** Synchronous read of the three bundled, read-only WebP illustrations only. */
function readSample(id: string) {
  if (!isSample(id)) throw httpError(404, '图片不存在')
  const file = new URL(`../samples/${id}.webp`, import.meta.url)
  if (!existsSync(file)) throw httpError(404, '示例图片不存在')
  const data = readFileSync(file)
  let width: number, height: number
  switch (data.toString('ascii', 12, 16)) {
    case 'VP8X':
      width = data.readUIntLE(24, 3) + 1
      height = data.readUIntLE(27, 3) + 1
      break
    case 'VP8 ':
      width = data.readUInt16LE(26) & 0x3fff
      height = data.readUInt16LE(28) & 0x3fff
      break
    case 'VP8L': {
      const size = data.readUInt32LE(21)
      width = (size & 0x3fff) + 1
      height = ((size >>> 14) & 0x3fff) + 1
      break
    }
    default:
      throw new Error('无效的 WebP 示例图片')
  }
  const meta: Media = { id, width, height, name: `${id}.webp`, mime: formats.webp, created: 0 }
  return { meta, data }
}

function readMedia(db: DatabaseSync, uid: string, id: string, thumb: boolean) {
  if (isSample(id)) return readSample(id)
  const column = thumb ? 'thumb' : 'original'
  const row = db
    .prepare(
      `SELECT m.id,m.name,m.width,m.height,m.mime,m.created,m.bytes,c.${column} AS data
    FROM media m JOIN media_content c ON c.id=m.id WHERE m.id=? AND m.owner=?`,
    )
    .get(id, uid) as (Media & { data: Uint8Array; bytes: number }) | undefined
  if (!row) throw httpError(404, '图片不存在')
  const { bytes, data, ...meta } = row
  if (!thumb && meta.mime === videoMime)
    return { meta, data: storageSystem(db).readLocalVideo(id, { start: 0, end: bytes - 1 }) }
  if (thumb) meta.mime = formats.webp
  return { meta, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) }
}

function filename(input: string, format: Format | 'mp4') {
  const base = input
    .normalize('NFKC')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '')
    .replace(/\.[^.]*$/, '')
    .trim()
  let stem =
    Array.from(base)
      .slice(0, 100)
      .join('')
      .replace(/^[. ]+|[. ]+$/g, '') || (format === 'mp4' ? 'video' : 'image')
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)) stem = `_${stem}`
  const ext = format === 'jpeg' && !/\.jpeg$/i.test(input) ? 'jpg' : format
  return `${stem}.${ext}`
}

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function detect(data: Buffer, internal: boolean): Format {
  if (data.subarray(0, 8).equals(png)) return 'png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  // User uploads never reach an XML parser, even with a forged Content-Type.
  if (internal && looksLikeSvg(data)) {
    if (data.length > MAX_EDITABLE_SVG) throw httpError(413, 'SVG 超过 24 MiB')
    return 'svg'
  }
  throw httpError(415, '仅支持 PNG、JPEG、WebP 位图')
}

async function prepare(data: Buffer, format: Format) {
  try {
    const image = sharp(data, { limitInputPixels: maxPixels, failOn: 'error' })
    if (format === 'svg') image.timeout({ seconds: 15 })
    const meta = await image.metadata()
    if (meta.format !== format || (meta.pages ?? 1) !== 1) throw httpError(415, '不支持此图片格式或多帧图片')
    const { width, height } = meta.autoOrient
    // Keep the area cap even for wide 8:1 layouts at the 8K tier.
    if (width > 24576 || height > 24576 || width * height > maxPixels) throw httpError(413, '图片尺寸过大')
    const thumb = await image
      .autoOrient()
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer()
    return { width, height, thumb }
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err
    if (err instanceof Error && /pixel limit/i.test(err.message)) throw httpError(413, '图片像素超出上限')
    throw httpError(400, '无法解码图片，请检查文件是否损坏')
  }
}

function quota(db: DatabaseSync, uid: string, bytes: number, video = false) {
  const account = db.prepare('SELECT role FROM users WHERE id=?').get(uid)
  if (!account) throw httpError(401, '用户不存在')
  const guest = account.role === 'guest'
  const usage = db.prepare('SELECT count(*) n,coalesce(sum(bytes),0) size FROM media WHERE owner=?').get(uid)!
  if (Number(usage.n) >= (guest ? 160 : 4000) || Number(usage.size) + bytes > (guest ? 128 : 4096) * MiB) {
    throw httpError(
      413,
      `${guest ? '访客' : ''}${video ? '媒体' : '图片'}空间已满${guest ? '，请注册后继续' : ''}`,
    )
  }
}

/** An absent declared type is reserved for in-process tools, never HTTP. */
async function save(
  db: DatabaseSync,
  uid: string,
  data: Buffer,
  name: string,
  origin: MediaOrigin,
  declared?: string,
): Promise<Media> {
  if (!data.length) throw httpError(400, '图片不能为空')
  if (data.length > maxBytes) throw httpError(413, '单张图片不能超过 32 MiB')
  const format = detect(data, declared === undefined)
  const mime = formats[format]
  if (declared !== undefined && mime !== declared) throw httpError(415, '文件内容与图片类型不符')
  let previewSource = data
  if (format === 'svg') {
    try {
      previewSource = await validateSvg(data, true)
    } catch (error) {
      throw httpError(400, error instanceof SvgError ? error.message : '无法校验 SVG')
    }
  }
  const { width, height, thumb } = await prepare(previewSource, format)
  return savePrepared(db, uid, data, filename(name, format), origin, mime, { width, height, thumb })
}

async function savePrepared(
  db: DatabaseSync,
  uid: string,
  data: Buffer,
  name: string,
  origin: MediaOrigin,
  mime: string,
  { width, height, thumb }: { width: number; height: number; thumb: Buffer },
): Promise<Media> {
  const video = mime === videoMime
  const meta = { id: randomUUID(), name, width, height, mime, created: Date.now() }
  quota(db, uid, data.length, video)
  const storage = storageSystem(db)
  const { local, remote, release } = storage.begin(meta.id, uid, origin, data, thumb, meta.created)
  try {
    if (remote) await storage.transfer(meta.id, remote, mime, data, thumb)
    return transaction(db, () => {
      if (remote) quota(db, uid, data.length, video)
      db.prepare(
        'INSERT INTO media(id,owner,name,width,height,mime,created,bytes) VALUES(?,?,?,?,?,?,?,?)',
      ).run(meta.id, uid, meta.name, width, height, mime, meta.created, data.length)
      if (local)
        db.prepare('INSERT INTO media_content(id,thumb,original) VALUES(?,?,?)').run(
          meta.id,
          thumb,
          video ? Buffer.alloc(0) : data,
        )
      if (video) storage.saveVideoBlocks(meta.id, data, local, Boolean(remote))
      storage.finish(meta.id, uid, origin, meta.created, Boolean(remote))
      return meta
    })
  } catch (e) {
    if (remote) await storage.abandon(meta.id, uid, remote)
    throw e
  } finally {
    release()
  }
}

type MediaLocation = Media & { bytes: number; profile: string | null; local: string | null }

export function mediaStorage(db: DatabaseSync, key?: Buffer, transport?: ObjectTransport) {
  const storage = storageSystem(db, key, transport)
  const lookup = db.prepare(`SELECT m.id,m.name,m.width,m.height,m.mime,m.created,m.bytes,
    l.profile,c.id AS local FROM media m LEFT JOIN storage_media l ON l.id=m.id
    LEFT JOIN media_content c ON c.id=m.id WHERE m.id=? AND m.owner=?`)
  const locate = (uid: string, id: string) => lookup.get(id, uid) as MediaLocation | undefined
  return {
    store: (uid: string, data: Buffer, name: string, origin: Exclude<MediaOrigin, 'upload'> = 'derived') =>
      save(db, uid, data, name, origin),
    async storeVideo(uid: string, data: Buffer, name: string) {
      if (data.length > maxVideoBytes) throw httpError(413, '单个视频不能超过 128 MiB')
      quota(db, uid, data.length, true)
      const prepared = await prepareVideo(data)
      return savePrepared(db, uid, data, filename(name, 'mp4'), 'generated', videoMime, prepared)
    },
    read: (uid: string, id: string) => readMedia(db, uid, id, false),
    locateVideo(uid: string, id: string) {
      const row = locate(uid, id)
      return row?.mime === videoMime ? row : undefined
    },
    async loadVideo(uid: string, row: MediaLocation, range?: VideoRange) {
      if (row.profile) {
        try {
          return await storage.fetchMedia(row.id, uid, 'original', row.bytes, range)
        } catch (error) {
          if (!row.local) throw error
        }
      }
      return storage.readLocalVideo(row.id, range ?? { start: 0, end: row.bytes - 1 })
    },
    async load(uid: string, id: string, variant: MediaVariant = 'original') {
      if (isSample(id)) return readSample(id)
      const row = locate(uid, id)
      if (!row) throw httpError(404, '图片不存在')
      const thumb = variant === 'thumb'
      const { profile, local, bytes, ...meta } = row
      if (!profile) return readMedia(db, uid, id, thumb)
      try {
        const data = await storage.fetchMedia(id, uid, variant, bytes)
        if (thumb) meta.mime = formats.webp
        return { meta, data }
      } catch (e) {
        if (local) return readMedia(db, uid, id, thumb)
        throw e
      }
    },
    async discard(uid: string, id: string) {
      await storage.discard(uid, id)
    },
  }
}

// Untrusted Agent uploads must follow the browser bitmap path, never the internal SVG path.
export function uploadBitmap(db: DatabaseSync, owner: string, data: Buffer, name: string, mime: string) {
  if (![formats.png, formats.jpeg, formats.webp].includes(mime)) throw httpError(415, '仅支持位图')
  return save(db, owner, data, name, 'upload', mime)
}

function reserveVideoResponses() {
  let active = 0
  let bytesInFlight = 0
  return (res: Response, bytes: number) => {
    if (active >= 24 || bytesInFlight + bytes > 256 * MiB) throw httpError(429, '视频读取繁忙，请稍后重试')
    active++
    bytesInFlight += bytes
    let released = false
    const release = () => {
      if (released) return
      released = true
      res.off('close', release)
      res.off('finish', release)
      active--
      bytesInFlight -= bytes
    }
    return {
      release,
      afterSend() {
        res.once('close', release)
        res.once('finish', release)
      },
    }
  }
}

export function installMedia(app: Express, core: Core) {
  const { db, user, key } = core
  const media = mediaStorage(db, key)
  const load = core.load ?? media.load
  const reserve = reserveVideoResponses()
  const list = db.prepare(`SELECT id,name,width,height,mime,created FROM media
    WHERE owner=? ORDER BY created DESC,rowid DESC`)
  app.get('/api/media', (req, res) => res.json(list.all(user(req).id)))
  app.get('/api/media/:id', async (req, res) => {
    const thumb = req.query.thumb === '1'
    const uid = user(req).id
    const video = !thumb && media.locateVideo(uid, req.params.id)
    if (video) {
      const tag = `"${video.id}"`
      const ifRange = req.get('if-range')
      const rangeHeader = req.method === 'GET' && (!ifRange || ifRange === tag) ? req.get('range') : undefined
      const range = rangeHeader ? parseVideoRange(rangeHeader, video.bytes) : undefined
      res.set('Accept-Ranges', 'bytes')
      if (range === null) {
        res.set('Content-Range', `bytes */${video.bytes}`).status(416).end()
        return
      }
      const length = range ? range.end - range.start + 1 : video.bytes
      const reservation = req.method === 'HEAD' ? undefined : reserve(res, length)
      let sent = false
      try {
        const data = reservation ? await media.loadVideo(uid, video, range) : undefined
        if (res.destroyed) return
        if (req.query.download === '1') res.attachment(video.name)
        res.type(videoMime).set('ETag', tag)
        if (range) res.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${video.bytes}`)
        reservation?.afterSend()
        res.set('Content-Length', String(length)).end(data)
        sent = true
      } finally {
        if (!sent) reservation?.release()
      }
      return
    }
    const { meta, data } = await load(uid, req.params.id, thumb ? 'thumb' : 'original')
    if (req.query.download === '1') res.attachment(thumb ? filename(meta.name, 'webp') : meta.name)
    if (meta.mime === formats.svg) {
      res.set(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      )
    }
    res.type(meta.mime).send(data)
  })

  let uploads = 0
  const raw = express.raw({
    type: [formats.png, formats.jpeg, formats.webp],
    limit: maxBytes,
    inflate: false,
  })
  app.post(
    '/api/media',
    (_req, res, next) => {
      if (uploads >= 4) throw httpError(429, '同时上传的图片过多，请稍后重试')
      uploads++
      res.once('close', () => {
        uploads--
      })
      next()
    },
    raw,
    async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw httpError(415, '请发送 PNG、JPEG 或 WebP 文件原始字节')
      const declared = req.get('content-type')!.split(';')[0].trim().toLowerCase()
      let name: string
      try {
        name = decodeURIComponent(req.get('x-name') ?? 'image')
      } catch {
        throw httpError(400, '文件名编码无效')
      }
      res.status(201).json(await uploadBitmap(db, user(req).id, req.body, name, declared))
    },
  )
}
