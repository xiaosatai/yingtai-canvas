import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { statfsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { z } from 'zod'
import {
  storageModes,
  storageProviders,
  type ObjectConfig,
  type ProfileInput,
  type StorageProfile,
  type StorageSettings,
  type StorageView,
} from '../../shared/storage.ts'
import { initAdminPolicy, recordAdminAudit, recordAdminError } from './admin-policy.ts'
import { httpError, type Core } from './core.ts'
import {
  httpsObjectTransport,
  objectClient,
  objectKey,
  ObjectOperationError,
  validateObjectConfig,
  type ObjectCredentials,
  type ObjectTarget,
  type ObjectTransport,
} from './object-store.ts'
import { transaction } from './persistence.ts'
import { initStorageCleanup, makeStorageCleanup, mediaIsReferenced } from './storage-cleanup.ts'
import { videoBlockBytes, type VideoRange } from './video-media.ts'
import { videoObject } from './video-object.ts'

export type MediaOrigin = 'upload' | 'generated' | 'derived'
export type MediaVariant = 'original' | 'thumb'
const objectUnavailable = () =>
  Object.assign(httpError(503, '对象存储暂不可用，请检查存储配置或稍后重试'), { publicStorageError: true })
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const thresholdBytes = 512 * 1024 * 1024
const maxProfiles = 20
const idParam = z.uuid()
const revision = z.int().positive()
export const profileSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  provider: z.enum(storageProviders),
  endpoint: z.string().trim().min(1).max(300),
  region: z.string().trim().min(1).max(63),
  bucket: z.string().trim().min(3).max(63),
  prefix: z.string().trim().max(120),
  virtualHosted: z.boolean(),
  accessKey: z
    .string()
    .trim()
    .max(256)
    .regex(/^[A-Za-z0-9_.-]*$/)
    .optional(),
  secretKey: z
    .string()
    .trim()
    .max(512)
    .regex(/^[\x21-\x7e]*$/)
    .optional(),
  sessionToken: z
    .string()
    .trim()
    .max(8192)
    .regex(/^[\x21-\x7e]*$/)
    .optional(),
  clearSessionToken: z.boolean().optional(),
  revision: revision.optional(),
})
export const settingsSchema = z.strictObject({
  mode: z.enum(storageModes),
  activeProfileId: idParam.nullable(),
  revision,
})
const previewSchema = z.strictObject({ days: z.union([z.literal(7), z.literal(30)]) })
const confirmSchema = z.strictObject({ previewId: idParam, confirmation: z.string().max(32) })

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value)
  if (!result.success) throw httpError(400, message)
  return result.data
}

type ProfileRow = {
  id: string
  name: string
  config: string
  credentials: Uint8Array
  verifiedAt: number | null
  revision: number
}
type Location = {
  id: string
  owner: string
  profile: string | null
  state: 'pending' | 'ready' | 'retired'
  created: number
  originalDigest: string | null
  thumbDigest: string | null
  thumbBytes: number | null
}

function initStorageTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, credentials BLOB NOT NULL,
      verifiedAt INTEGER, revision INTEGER NOT NULL, hasSessionToken INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS storage_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('local','hybrid','object','dual')),
      activeProfileId TEXT REFERENCES storage_profiles(id) ON DELETE RESTRICT, revision INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO storage_settings(id,mode,revision) VALUES(1,'local',1);
    CREATE TABLE IF NOT EXISTS video_relay (
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('inherit','manual','origin','object')),
      origin TEXT, profileId TEXT REFERENCES storage_profiles(id) ON DELETE RESTRICT,
      revision INTEGER NOT NULL, verifiedAt INTEGER, environmentStamp TEXT
    ) STRICT;
    INSERT OR IGNORE INTO video_relay(id,mode,revision) VALUES(1,'inherit',1);
    -- Only opaque object names, never access URLs. Survives cancellation, restarts and failed deletes.
    CREATE TABLE IF NOT EXISTS video_relay_objects (
      token TEXT PRIMARY KEY, profileId TEXT NOT NULL REFERENCES storage_profiles(id) ON DELETE RESTRICT,
      expires INTEGER NOT NULL, retryAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS video_relay_expiry ON video_relay_objects(retryAt);
    -- Object journals outlive metadata and expired accounts so the object keys are never lost.
    CREATE TABLE IF NOT EXISTS storage_media (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, profile TEXT REFERENCES storage_profiles(id) ON DELETE RESTRICT,
      created INTEGER NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('upload','generated','derived')),
      state TEXT NOT NULL CHECK(state IN ('pending','ready','retired')),
      originalDigest TEXT, thumbDigest TEXT, thumbBytes INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS storage_media_profile ON storage_media(profile,state);
    CREATE INDEX IF NOT EXISTS storage_media_age ON storage_media(origin,created);
    CREATE TABLE IF NOT EXISTS video_media_blocks (
      id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      block INTEGER NOT NULL, digest TEXT, data BLOB,
      PRIMARY KEY (id,block), CHECK (digest IS NOT NULL OR data IS NOT NULL)
    ) STRICT, WITHOUT ROWID;
  `)
  // Only cloud journals need to outlive their metadata. Also handles expired guest accounts.
  db.exec(`CREATE TRIGGER IF NOT EXISTS storage_remove_local AFTER DELETE ON media BEGIN
      DELETE FROM storage_media WHERE id=OLD.id AND profile IS NULL;
      UPDATE storage_media SET state='retired',created=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE id=OLD.id AND profile IS NOT NULL;
    END;`)
  initStorageCleanup(db)
}

const systems = new WeakMap<
  DatabaseSync,
  { system: ReturnType<typeof createStorageSystem>; transport: ObjectTransport }
>()
export function storageSystem(db: DatabaseSync, key?: Buffer, transport?: ObjectTransport) {
  const existing = systems.get(db)
  if (existing) {
    if (transport && transport !== existing.transport)
      throw new Error('Storage transport must be injected before initialization')
    if (key) existing.system.configureKey(key)
    return existing.system
  }
  const send = transport ?? httpsObjectTransport
  const system = createStorageSystem(db, send)
  if (key) system.configureKey(key)
  systems.set(db, { system, transport: send })
  return system
}

function createStorageSystem(db: DatabaseSync, transport: ObjectTransport) {
  initStorageTables(db)
  let encryption: Buffer | undefined
  let directory: string | undefined
  let reservedLocal = 0
  let probing = false
  let remoteReaders = 0
  let remoteReadBytes = 0
  const deleting = new Set<string>()

  function configureKey(key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid storage encryption key length')
    const derived = createHmac('sha256', key).update('studio-web/object-store/credentials/v1').digest()
    if (encryption && !encryption.equals(derived))
      throw new Error('Storage encryption key differs for this database')
    encryption = derived
  }

  function seal(id: string, credentials: ObjectCredentials) {
    if (!encryption) throw objectUnavailable()
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encryption, nonce)
    cipher.setAAD(Buffer.from(id))
    const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), data])
  }

  function target(row: ProfileRow): ObjectTarget {
    try {
      if (!encryption) throw objectUnavailable()
      const blob = Buffer.from(row.credentials)
      const cipher = createDecipheriv('aes-256-gcm', encryption, blob.subarray(0, 12))
      cipher.setAAD(Buffer.from(row.id))
      cipher.setAuthTag(blob.subarray(12, 28))
      const data = Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString('utf8')
      return { ...JSON.parse(row.config), ...JSON.parse(data) }
    } catch {
      throw objectUnavailable()
    }
  }

  const find = db.prepare(
    'SELECT id,name,config,credentials,verifiedAt,revision FROM storage_profiles WHERE id=?',
  )
  const profile = (id: string) => find.get(id) as ProfileRow | undefined
  const settings = () =>
    db
      .prepare('SELECT mode,activeProfileId,revision FROM storage_settings WHERE id=1')
      .get() as StorageSettings
  const locationRow = db.prepare('SELECT * FROM storage_media WHERE id=? AND owner=?')
  const location = (id: string, owner: string) => locationRow.get(id, owner) as Location | undefined
  const removeJournal = db.prepare('DELETE FROM storage_media WHERE id=? AND owner=?')
  const insertBlock = db.prepare('INSERT INTO video_media_blocks(id,block,digest,data) VALUES(?,?,?,?)')
  const localBlocks = db.prepare(
    'SELECT block,data FROM video_media_blocks WHERE id=? AND block BETWEEN ? AND ? ORDER BY block',
  )
  const blockDigests = db.prepare(
    'SELECT block,digest FROM video_media_blocks WHERE id=? AND block BETWEEN ? AND ? ORDER BY block',
  )
  const references = (id: string) =>
    Number(db.prepare('SELECT count(*) n FROM storage_media WHERE profile=?').get(id)!.n)

  function videoReferenceClient(id: string) {
    const row = profile(id)
    if (!row?.verifiedAt) throw httpError(409, '请先选择已验证的私有对象存储配置')
    return { client: videoObject(target(row), transport), revision: row.revision }
  }

  function checkRelayUse(id: string) {
    if (db.prepare('SELECT 1 FROM video_relay WHERE profileId=?').get(id))
      throw httpError(409, '视频参考图转发正在使用此配置，请先切换转发方式')
    if (db.prepare('SELECT 1 FROM video_relay_objects WHERE profileId=? LIMIT 1').get(id))
      throw httpError(409, '此配置仍有临时视频参考图，请等待任务和清理完成')
  }

  function available() {
    try {
      const path = directory ?? db.location()
      if (!path) return null
      const disk = statfsSync(path)
      return disk.bsize * disk.bavail
    } catch {
      return null
    }
  }

  function listProfiles(): StorageProfile[] {
    return db
      .prepare(
        `SELECT p.id,p.name,p.config,p.revision,p.hasSessionToken,p.verifiedAt,
      (SELECT count(*) FROM storage_media l JOIN media m ON m.id=l.id WHERE l.profile=p.id) AS mediaCount,
      (SELECT count(*) FROM storage_media l LEFT JOIN media m ON m.id=l.id WHERE l.profile=p.id AND m.id IS NULL) AS retainedCount
      FROM storage_profiles p ORDER BY p.rowid`,
      )
      .all()
      .map(({ config, hasSessionToken, ...row }) => ({
        ...JSON.parse(String(config)),
        ...row,
        hasSessionToken: Boolean(hasSessionToken),
      }))
  }

  function view(): StorageView {
    const media = db
      .prepare(
        `SELECT CASE WHEN c.id IS NULL THEN 'object' WHEN l.profile IS NOT NULL THEN 'dual' ELSE 'local' END backend,
      count(*) count, coalesce(sum(m.bytes),0) bytes FROM media m
      LEFT JOIN storage_media l ON l.id=m.id LEFT JOIN media_content c ON c.id=m.id GROUP BY backend`,
      )
      .all() as StorageView['media']
    return { ...settings(), profiles: listProfiles(), media, availableBytes: available(), thresholdBytes }
  }

  function updateSettings(input: StorageSettings, audit: () => void) {
    return transaction(db, () => {
      if (input.revision !== settings().revision) throw httpError(409, '存储模式已更新，请刷新后重试')
      if (input.mode !== 'local' && !input.activeProfileId)
        throw httpError(400, '请先选择通过探测的对象存储配置')
      if (input.activeProfileId) {
        const row = profile(input.activeProfileId)
        if (!row?.verifiedAt) throw httpError(409, '配置不存在或尚未通过探测')
        target(row)
      }
      db.prepare('UPDATE storage_settings SET mode=?,activeProfileId=?,revision=revision+1 WHERE id=1').run(
        input.mode,
        input.activeProfileId,
      )
      audit()
      return view()
    })
  }

  async function probe(target: ObjectTarget) {
    if (probing) throw httpError(429, '正在验证其他存储配置，请稍后重试')
    probing = true
    try {
      return await objectClient(target, transport).probe()
    } catch (e) {
      recordAdminError(db, 'storage', 'operation_failed')
      throw httpError(422, e instanceof ObjectOperationError ? e.detail : '存储探测失败，请检查配置')
    } finally {
      probing = false
    }
  }

  async function saveProfile(input: ProfileInput, id: string | undefined, audit: (id: string) => void) {
    const old = id ? profile(id) : undefined
    if (id && !old) throw httpError(404, '存储配置不存在')
    if (old && input.revision !== old.revision) throw httpError(409, '此配置已更新，请刷新后重试')
    if (!old && listProfiles().length >= maxProfiles)
      throw httpError(409, `最多保存 ${maxProfiles} 个对象存储配置`)
    const { provider, endpoint, region, bucket, prefix, virtualHosted, name } = input
    const configuration = validateObjectConfig({ provider, endpoint, region, bucket, prefix, virtualHosted })
    if (old) {
      const saved = JSON.parse(old.config) as ObjectConfig
      // Do not reuse any part of stored credentials or STS tokens at a new origin.
      if (
        saved.provider !== configuration.provider ||
        saved.endpoint !== configuration.endpoint ||
        saved.bucket !== configuration.bucket ||
        saved.virtualHosted !== configuration.virtualHosted
      )
        throw httpError(409, '更换服务商、端点、寻址或 Bucket 请新建配置，并单独填写访问密钥')
    }
    const credentials = old ? target(old) : undefined
    const accessKey = input.accessKey || credentials?.accessKey
    const secretKey = input.secretKey || credentials?.secretKey
    if (!accessKey || !secretKey) throw httpError(400, '请填写访问密钥 ID 和访问密钥 Secret')
    if (input.clearSessionToken && input.sessionToken) throw httpError(400, '清除与替换临时令牌只能选择一项')
    const sessionToken = input.clearSessionToken ? undefined : input.sessionToken || credentials?.sessionToken
    const config = JSON.stringify(configuration)
    const checkLocation = () => {
      if (old && config !== old.config) checkRelayUse(old.id)
      if (old && references(old.id) && config !== old.config)
        throw httpError(409, '此配置仍有在用图片或残留对象；更换端点、地域、桶或前缀请新建配置')
    }
    checkLocation()
    const probeResult = await probe({ ...configuration, accessKey, secretKey, sessionToken })
    return transaction(db, () => {
      if (old && profile(old.id)?.revision !== old.revision)
        throw httpError(409, '此配置已更新，请刷新后重试')
      if (!old && listProfiles().length >= maxProfiles)
        throw httpError(409, `最多保存 ${maxProfiles} 个对象存储配置`)
      checkLocation()
      const savedId = old?.id ?? randomUUID()
      const encrypted = seal(savedId, { accessKey, secretKey, sessionToken })
      db.prepare(
        `INSERT INTO storage_profiles(id,name,config,credentials,verifiedAt,revision,hasSessionToken)
        VALUES(?,?,?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,config=excluded.config,
        credentials=excluded.credentials,verifiedAt=excluded.verifiedAt,revision=storage_profiles.revision+1,hasSessionToken=excluded.hasSessionToken`,
      ).run(savedId, name, config, encrypted, Date.now(), Number(Boolean(sessionToken)))
      audit(savedId)
      return { profile: listProfiles().find((item) => item.id === savedId)!, probe: probeResult }
    })
  }

  async function testProfile(id: string, audit: () => void) {
    const old = profile(id)
    if (!old) throw httpError(404, '存储配置不存在')
    const result = await probe(target(old))
    transaction(db, () => {
      if (
        !db
          .prepare('UPDATE storage_profiles SET verifiedAt=? WHERE id=? AND revision=?')
          .run(Date.now(), id, old.revision).changes
      )
        throw httpError(409, '此配置已更新，请刷新后重试')
      audit()
    })
    return result
  }

  function deleteProfile(id: string, audit: () => void) {
    return transaction(db, () => {
      if (settings().activeProfileId === id) throw httpError(409, '请先停用此配置')
      checkRelayUse(id)
      if (references(id)) throw httpError(409, '此配置仍有在用图片或残留对象，不能删除')
      if (!db.prepare('DELETE FROM storage_profiles WHERE id=?').run(id).changes)
        throw httpError(404, '存储配置不存在')
      audit()
    })
  }

  function begin(
    id: string,
    owner: string,
    origin: MediaOrigin,
    data: Buffer,
    thumb: Buffer,
    created: number,
  ) {
    const needed = data.length + thumb.length
    const { local, remote } = transaction(db, () => {
      const state = settings()
      const free = state.mode === 'hybrid' ? available() : null
      const cloud =
        state.mode === 'object' ||
        state.mode === 'dual' ||
        (state.mode === 'hybrid' && (free === null || free - reservedLocal - needed < thresholdBytes))
      const local = !cloud || state.mode === 'dual'
      if (!cloud) return { local, remote: undefined }
      const row = state.activeProfileId ? profile(state.activeProfileId) : undefined
      if (!row?.verifiedAt) throw objectUnavailable()
      const remote = target(row)
      db.prepare(
        `INSERT INTO storage_media(id,owner,profile,created,origin,state,originalDigest,thumbDigest,thumbBytes)
        VALUES(?,?,?,?,?,'pending',?,?,?)`,
      ).run(id, owner, row.id, created, origin, digest(data), digest(thumb), thumb.length)
      return { local, remote }
    })
    if (local) reservedLocal += needed
    return {
      local,
      remote,
      release: () => {
        if (local) reservedLocal -= needed
      },
    }
  }

  function finish(id: string, owner: string, origin: MediaOrigin, created: number, cloud: boolean) {
    if (cloud) {
      if (
        !db
          .prepare("UPDATE storage_media SET state='ready' WHERE id=? AND owner=? AND state='pending'")
          .run(id, owner).changes
      )
        throw objectUnavailable()
    } else {
      db.prepare("INSERT INTO storage_media(id,owner,created,origin,state) VALUES(?,?,?,?,'ready')").run(
        id,
        owner,
        created,
        origin,
      )
    }
  }

  async function transfer(id: string, remote: ObjectTarget, mime: string, data: Buffer, thumb: Buffer) {
    try {
      const client = objectClient(remote, transport)
      await client.put(objectKey(remote, id, 'original'), data, mime)
      await client.put(objectKey(remote, id, 'thumb'), thumb, 'image/webp')
    } catch {
      recordAdminError(db, 'storage', 'operation_failed')
      throw objectUnavailable()
    }
  }

  /** Store small local blobs for direct byte-range reads, checksums for remote-only ranges. */
  function saveVideoBlocks(id: string, data: Buffer, local: boolean, cloud: boolean) {
    for (let offset = 0; offset < data.length; offset += videoBlockBytes) {
      const part = data.subarray(offset, offset + videoBlockBytes)
      insertBlock.run(id, offset / videoBlockBytes, cloud ? digest(part) : null, local ? part : null)
    }
  }

  function readLocalVideo(id: string, { start, end }: VideoRange) {
    const first = Math.floor(start / videoBlockBytes)
    const last = Math.floor(end / videoBlockBytes)
    const result = Buffer.allocUnsafe(end - start + 1)
    let filled = 0
    for (const { block, data } of localBlocks.iterate(id, first, last)) {
      if (!(data instanceof Uint8Array)) break
      const offset = Number(block) * videoBlockBytes
      const left = Math.max(start, offset)
      const right = Math.min(end + 1, offset + data.byteLength)
      if (left !== start + filled || right <= left) break
      result.set(data.subarray(left - offset, right - offset), filled)
      filled += right - left
    }
    if (filled !== result.length) throw httpError(404, '视频不存在')
    return result
  }

  async function fetchMedia(
    id: string,
    owner: string,
    variant: MediaVariant,
    originalBytes: number,
    range?: VideoRange,
  ) {
    const placed = location(id, owner)
    if (!placed?.profile || placed.state !== 'ready') throw httpError(404, '图片不存在')
    const first = range ? Math.floor(range.start / videoBlockBytes) : 0
    const last = range ? Math.floor(range.end / videoBlockBytes) : 0
    const start = first * videoBlockBytes
    const end = Math.min(originalBytes, (last + 1) * videoBlockBytes) - 1
    const partial = range && (start !== 0 || end !== originalBytes - 1)
    const bytes = partial ? end - start + 1 : variant === 'thumb' ? placed.thumbBytes : originalBytes
    // Do not let a gallery refresh hold unbounded outbound sockets or buffers.
    if (!bytes || remoteReaders >= 48 || remoteReadBytes + bytes > 256 * 1024 * 1024)
      throw objectUnavailable()
    remoteReaders++
    remoteReadBytes += bytes
    try {
      const row = profile(placed.profile)
      if (!row) throw objectUnavailable()
      const remote = target(row)
      const client = objectClient(remote, transport)
      const key = objectKey(remote, id, variant)
      if (partial) {
        const expected = blockDigests.all(id, first, last)
        if (expected.length !== last - first + 1) throw objectUnavailable()
        const data = await client.getRange(key, start, end, originalBytes)
        for (let i = 0; i < expected.length; i++) {
          if (
            expected[i].block !== first + i ||
            digest(data.subarray(i * videoBlockBytes, (i + 1) * videoBlockBytes)) !== expected[i].digest
          )
            throw objectUnavailable()
        }
        return data.subarray(range.start - start, range.end - start + 1)
      }
      const data = await client.get(key, bytes)
      if (
        data.length !== bytes ||
        digest(data) !== (variant === 'thumb' ? placed.thumbDigest : placed.originalDigest)
      )
        throw objectUnavailable()
      return range ? data.subarray(range.start, range.end + 1) : data
    } catch {
      recordAdminError(db, 'storage', 'operation_failed')
      throw objectUnavailable()
    } finally {
      remoteReaders--
      remoteReadBytes -= bytes
    }
  }

  async function purge(placed: Location, remote?: ObjectTarget) {
    if (!placed.profile) return
    if (!remote) {
      const row = profile(placed.profile)
      if (!row) throw objectUnavailable()
      remote = target(row)
    }
    try {
      const client = objectClient(remote, transport)
      const results = await Promise.allSettled(
        (['original', 'thumb'] as const).map((variant) =>
          client.remove(objectKey(remote, placed.id, variant)),
        ),
      )
      if (results.some(({ status }) => status === 'rejected')) throw objectUnavailable()
      if (db.isOpen) removeJournal.run(placed.id, placed.owner)
    } catch {
      recordAdminError(db, 'storage', 'operation_failed')
      throw objectUnavailable()
    }
  }

  async function abandon(id: string, owner: string, remote: ObjectTarget) {
    if (!db.isOpen) return
    const placed = location(id, owner)
    if (placed?.state !== 'pending') return
    deleting.add(id)
    try {
      db.prepare("UPDATE storage_media SET state='retired' WHERE id=? AND owner=?").run(id, owner)
      await purge(placed, remote)
    } catch {
      // Keep the retired journal for a later confirmed cleanup. Do not hide the write error.
    } finally {
      deleting.delete(id)
    }
  }

  async function discard(owner: string, id: string, cleanup = false) {
    if (!db.isOpen || deleting.has(id)) return false
    deleting.add(id)
    try {
      // Check references and unlink atomically, even next to a concurrent project save.
      const reserved = transaction(db, () => {
        const placed = location(id, owner)
        const row = db.prepare('SELECT 1 FROM media WHERE id=? AND owner=?').get(id, owner)
        if (!row && (!cleanup || !placed?.profile)) return
        if (!row && placed?.state === 'pending' && Date.now() - placed.created <= 86400_000) return
        if (row && mediaIsReferenced(db, owner, id)) return
        // Resolve/decrypt before deleting metadata. A missing key must never unlink the media.
        let remote: ObjectTarget | undefined
        if (placed?.profile) {
          const current = profile(placed.profile)
          if (!current) throw objectUnavailable()
          remote = target(current)
        }
        if (row) db.prepare('DELETE FROM media WHERE id=? AND owner=?').run(id, owner)
        else db.prepare("UPDATE storage_media SET state='retired' WHERE id=? AND owner=?").run(id, owner)
        return { placed, remote }
      })
      if (!reserved) return false
      if (reserved.placed?.profile) await purge(reserved.placed, reserved.remote)
      return true
    } finally {
      deleting.delete(id)
    }
  }

  return {
    configureKey,
    setDirectory: (dir: string) => {
      directory = dir
    },
    view,
    videoReferenceClient,
    updateSettings,
    saveProfile,
    testProfile,
    deleteProfile,
    begin,
    finish,
    transfer,
    saveVideoBlocks,
    readLocalVideo,
    fetchMedia,
    abandon,
    discard,
  }
}

export function installStorage(app: Express, { db, key, dir, user }: Core) {
  const store = storageSystem(db, key)
  store.setDirectory(dir)
  initAdminPolicy(db)
  const cleanup = makeStorageCleanup(db, (owner, id) => store.discard(owner, id, true))
  const base = '/api/admin/storage'
  app.use(base, (req, _res, next) => {
    if (user(req).role !== 'admin') throw httpError(403, '只有管理员可以管理对象存储')
    next()
  })
  const getId = (value: unknown) => parse(idParam, value, '存储标识无效')
  app.get(base, (_req, res) => res.json(store.view()))
  app.put(base, (req, res) => {
    const actor = user(req)
    const input = parse(settingsSchema, req.body, '请选择存储模式和对象存储配置')
    res.json(
      store.updateSettings(input, () =>
        recordAdminAudit(db, actor, 'storage.mode', 'storage', input.activeProfileId ?? undefined),
      ),
    )
  })
  app.post(`${base}/profiles`, async (req, res) => {
    const actor = user(req)
    const input = parse(profileSchema, req.body, '请检查配置名称、端点、Bucket、地域及访问密钥格式')
    res
      .status(201)
      .json(
        await store.saveProfile(input, undefined, (id) =>
          recordAdminAudit(db, actor, 'storage.create', 'storage', id),
        ),
      )
  })
  app.put(`${base}/profiles/:id`, async (req, res) => {
    const actor = user(req)
    const input = parse(profileSchema, req.body, '请检查配置名称、端点、Bucket、地域及访问密钥格式')
    res.json(
      await store.saveProfile(input, getId(req.params.id), (id) =>
        recordAdminAudit(db, actor, 'storage.update', 'storage', id),
      ),
    )
  })
  app.post(`${base}/profiles/:id/test`, async (req, res) => {
    const actor = user(req),
      id = getId(req.params.id)
    res.json(await store.testProfile(id, () => recordAdminAudit(db, actor, 'storage.probe', 'storage', id)))
  })
  app.delete(`${base}/profiles/:id`, (req, res) => {
    const actor = user(req),
      id = getId(req.params.id)
    store.deleteProfile(id, () => recordAdminAudit(db, actor, 'storage.delete', 'storage', id))
    res.status(204).end()
  })
  app.post(`${base}/cleanup/preview`, (req, res) => {
    const { days } = parse(previewSchema, req.body, '清理时间只能为 7 天或 30 天')
    res.json(cleanup.preview(user(req).id, days))
  })
  app.post(`${base}/cleanup`, (req, res) => {
    const actor = user(req)
    const { previewId, confirmation } = parse(confirmSchema, req.body, '请先预览清理并输入确认文字')
    const run = cleanup.start(actor.id, previewId, confirmation, () =>
      recordAdminAudit(db, actor, 'storage.cleanup', 'storage', previewId),
    )
    res.status(202).json(run)
  })
  app.get(`${base}/cleanup`, (_req, res) => res.json({ runs: cleanup.view() }))
  app.get(`${base}/cleanup/:id`, (req, res) => {
    const run = cleanup.view(getId(req.params.id))
    if (!run) throw httpError(404, '清理记录不存在')
    res.json(run)
  })
}
