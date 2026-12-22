import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Express } from 'express'
import { z } from 'zod'
import type { SharedCatalog, SharedChannel } from '../../shared/admin.ts'
import { defaultChannelRoot, isWukongStandardRoot } from '../../shared/channel-routes.ts'
import { builtinModels, nb3 } from '../../shared/image-options.ts'
import type { Channel, ModelType, User } from '../../shared/types.ts'
import { isVideoModel, videoModels, videoProfileOf } from '../../shared/video.ts'
import {
  accountEnabled,
  initAdminPolicy,
  recordAdminAudit,
  sharedAccess,
  sharingPolicy,
} from './admin-policy.ts'
import { httpError, type Core } from './core.ts'
import { transaction } from './persistence.ts'
import { rateLimit, validPassword, verifyPassword } from './session.ts'
import { validateBaseUrl } from './transport.ts'

const preview: Channel = {
  id: 'preview',
  name: '本地试绘',
  kind: 'preview',
  model: '试绘',
  modelType: 'image',
  url: '',
  shared: true,
}

export const modelTypeSchema = z.enum(['image', 'text', 'video'])
export const videoProfileSchema = z.enum(videoModels)
export const channelTypeSchema = z.strictObject({
  modelType: modelTypeSchema,
  videoProfile: videoProfileSchema.optional(),
})
export const modelIdSchema = z
  .string()
  .trim()
  .refine((id) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) || isVideoModel(id))
export const isBuiltinImageModel = (model: string) => builtinModels.some(({ id }) => id === model)
export const config = z.strictObject({
  name: z.string().trim().min(1).max(64),
  kind: z.enum(['openai', 'gemini']),
  model: modelIdSchema,
  modelType: modelTypeSchema.optional(),
  videoProfile: videoProfileSchema.optional(),
  url: z.string().trim().min(1).max(1024),
  shared: z.boolean(),
  secret: z
    .string()
    .trim()
    .max(2048)
    .regex(/^[!-~]+$/),
})

const bindingModel = z.union([
  modelIdSchema.transform((id) => ({ id, modelType: undefined, videoProfile: undefined })),
  z.strictObject({ id: modelIdSchema, ...channelTypeSchema.partial({ modelType: true }).shape }),
])
export const batch = config.omit({ model: true, modelType: true, videoProfile: true }).extend({
  models: z.array(bindingModel).min(1).max(16),
  startDisabled: z.literal(true).optional(),
})
const maxBindings = 64
const catalogLimit = 512

type Row = Omit<Channel, 'shared' | 'modelType' | 'videoProfile'> & {
  shared: number
  owner: string
  modelType: Exclude<ModelType, 'video'> | null
  video: number
  videoProfile: string | null
}
export type CatalogExchange = (
  url: string,
  signal: AbortSignal,
  headers: Record<string, string>,
) => Promise<Buffer>
type CatalogKind = 'openai' | 'gemini'

// Resolve the destination before sealing: protocol and URL are authenticated fields.
function bindingRoute(kind: CatalogKind, url: string, model: string, modelType: ModelType) {
  if (modelType === 'video') {
    const endpoint = new URL(url)
    if (isWukongStandardRoot(endpoint) || (kind === 'openai' && /^\/+$/u.test(endpoint.pathname))) {
      endpoint.pathname = '/v1'
      return { kind: 'openai' as const, url: endpoint.href }
    }
    if (kind !== 'openai') throw httpError(400, '视频模型需要 OpenAI 兼容接口')
  }
  if (model === nb3 && isWukongStandardRoot(new URL(url))) {
    return { kind: 'gemini' as const, url: new URL('/v1beta', url).href }
  }
  const preset = builtinModels.find((m) => m.id === model)
  if (preset && preset.kind !== kind) throw httpError(400, '所选模型与渠道接口不匹配，请按协议分别添加')
  return { kind, url }
}

function bindingType(model: string, requested?: ModelType, videoProfile?: string): ModelType {
  if (isVideoModel(model)) {
    if (requested && requested !== 'video') throw httpError(400, '此型号只能绑定为视频模型')
    if (videoProfile !== undefined) throw httpError(400, '内置视频模型不能指定其他兼容规格')
    return 'video'
  }
  if (requested === 'video') {
    if (isBuiltinImageModel(model)) throw httpError(400, '内置图片型号不能绑定为视频模型')
    if (!videoProfile || !isVideoModel(videoProfile))
      throw httpError(400, '请为自定义视频模型选择现有的视频兼容规格')
  } else if (videoProfile !== undefined) {
    throw httpError(400, '只有自定义视频模型可以指定兼容规格')
  }
  return requested ?? 'image'
}

function expose({ id, name, kind, model, modelType, video, videoProfile, url, shared }: Row): Channel {
  return {
    id,
    name,
    kind,
    model,
    modelType: video === 1 ? 'video' : (modelType ?? 'image'),
    ...(videoProfile !== null && { videoProfile }),
    url,
    shared: Boolean(shared),
  }
}

// Bind each credential to its owner, visibility and destination, not just its row id.
function associatedData(owner: string, channel: Channel) {
  const { id, kind, model, url, shared } = channel
  const fields = [owner, id, kind, model, url, shared]
  // Image and text retain their authenticated formats. A video credential has its own
  // class marker so neither older servers nor a changed classification can decrypt it.
  if (channel.modelType === 'text' || channel.modelType === 'video') fields.push(channel.modelType)
  if (channel.videoProfile !== undefined) fields.push(channel.videoProfile)
  return Buffer.from(JSON.stringify(fields))
}

function seal(key: Buffer, aad: Buffer, secret: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  return Buffer.concat([iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()])
}

function unseal(key: Buffer, aad: Buffer, box: Uint8Array) {
  const cipher = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12))
  cipher.setAAD(aad)
  cipher.setAuthTag(box.subarray(-16))
  return Buffer.concat([cipher.update(box.subarray(12, -16)), cipher.final()]).toString('utf8')
}

// The catalog probe is the only GET that carries a channel credential. Saved shared channels
// and unsaved administrator drafts share this path, so URL validation, size limits and error
// sanitising cannot drift between them. A bare host gets the standard API root; a relay with
// its own prefix stays as entered. Wukong deliberately uses its documented OpenAI directory
// even for Gemini generation: this is a single planned request, never a credential retry.
function catalogEndpoint(kind: CatalogKind, raw: string) {
  const endpoint = validateBaseUrl(raw)
  if (isWukongStandardRoot(endpoint)) {
    endpoint.pathname = '/v1/models'
    return { endpoint, auth: 'openai' } as const
  }
  const prefix = endpoint.pathname.replace(/\/+$/, '') || defaultChannelRoot(kind)
  endpoint.pathname = `${prefix}/models`
  return { endpoint, auth: kind }
}

function catalogHeaders(kind: CatalogKind, secret: string): Record<string, string> {
  return kind === 'gemini' ? { 'x-goog-api-key': secret } : { authorization: `Bearer ${secret}` }
}

function catalogResult(raw: Buffer, secret: string): SharedCatalog {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw httpError(422, '该渠道未返回有效的模型目录，请核对 API 根地址')
  }
  const directory = z
    .object({
      data: z.unknown().optional(),
      models: z.unknown().optional(),
      nextPageToken: z.unknown().optional(),
    })
    .safeParse(parsed)
  if (!directory.success) throw httpError(422, '该渠道未提供兼容的模型目录，可手动指定模型 ID')
  const { data, models, nextPageToken } = directory.data
  if (!Array.isArray(data) && !Array.isArray(models))
    throw httpError(422, '该渠道未提供兼容的模型目录，可手动指定模型 ID')
  const found = new Set<string>()
  // Directory response shape is independent of the protocol used to fetch or render.
  for (const [entries, field] of [
    [data, 'id'],
    [models, 'name'],
  ] as const) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !(field in entry)) continue
      const value = entry[field]
      // Never echo the credential back, even when an upstream directory lists it.
      if (typeof value !== 'string' || value.includes(secret)) continue
      const model = config.shape.model.safeParse(field === 'name' ? value.replace(/^models\//, '') : value)
      if (model.success) found.add(model.data)
    }
  }
  // Large directories may otherwise cut known models off before client-side search.
  const presets = [...builtinModels.map(({ id }) => id), ...videoModels].filter((id) => found.has(id))
  const sorted = Array.from(found).sort()
  return {
    models:
      found.size > catalogLimit
        ? [...new Set([...presets, ...sorted])].slice(0, catalogLimit).sort()
        : sorted,
    truncated: found.size > catalogLimit || (typeof nextPageToken === 'string' && Boolean(nextPageToken)),
  }
}

/** Read a model directory from a credential and address alone; nothing is written or saved.
 * Only the injected transport may open the upstream connection; all failures are sanitized. */
export async function readChannelCatalog(
  kind: CatalogKind,
  rawUrl: string,
  secret: string,
  signal: AbortSignal,
  send: CatalogExchange,
): Promise<SharedCatalog> {
  // The credential must never travel in the URL, including an accidental paste into the path.
  if (rawUrl.includes(secret)) throw httpError(400, '请勿将密钥填入通道地址')
  const { endpoint, auth } = catalogEndpoint(kind, rawUrl)
  if (endpoint.href.includes(secret)) throw httpError(400, '请勿将密钥填入通道地址')
  let raw: Buffer
  try {
    raw = await send(endpoint.href, signal, catalogHeaders(auth, secret))
  } catch {
    throw httpError(422, '无法获取模型目录，请检查渠道地址、密钥或接口权限；也可手动填写模型 ID')
  }
  if (raw.length > 1024 * 1024) throw httpError(422, '模型目录过大，未导入任何模型')
  return catalogResult(raw, secret)
}

export function installChannels(app: Express, core: Core) {
  const { db } = core
  initAdminPolicy(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, url TEXT NOT NULL,
      shared INTEGER NOT NULL, sealed BLOB NOT NULL,
      modelType TEXT CHECK(modelType IN ('image','text'))
    );
    CREATE INDEX IF NOT EXISTS channels_owner ON channels(owner);
  `)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('channels') WHERE name='modelType'").get()) {
    db.exec("ALTER TABLE channels ADD COLUMN modelType TEXT CHECK(modelType IN ('image','text'))")
  }
  // Keep the deployed image/text CHECK and all existing encrypted rows intact. In the old
  // column, video stores text so a rolled-back server won't show it as an image binding.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('channels') WHERE name='video'").get()) {
    db.exec('ALTER TABLE channels ADD COLUMN video INTEGER NOT NULL DEFAULT 0 CHECK(video IN (0,1))')
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('channels') WHERE name='videoProfile'").get()) {
    db.exec('ALTER TABLE channels ADD COLUMN videoProfile TEXT CHECK(videoProfile IS NULL OR video=1)')
  }
  const visible = `SELECT id,owner,name,kind,model,modelType,video,videoProfile,url,shared FROM channels WHERE
    ((owner=? AND shared=0) OR (shared=1 AND ?=1 AND id NOT IN (SELECT id FROM disabled_channels)))`
  const list = db.prepare(`${visible} ORDER BY rowid`)
  const find = db.prepare(`${visible} AND id=?`)
  const count = db.prepare('SELECT count(*) AS total FROM channels WHERE owner=?')
  const insert = db.prepare(
    `INSERT INTO channels(id,owner,name,kind,model,url,shared,sealed,modelType,video,videoProfile)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const disable = db.prepare('INSERT INTO disabled_channels(id) VALUES(?)')
  const throttle = rateLimit()

  function insertBinding(owner: string, channel: Channel, secret: string) {
    const { id, name, kind, model, url, shared, modelType, videoProfile } = channel
    insert.run(
      id,
      owner,
      name,
      kind,
      model,
      url,
      Number(shared),
      seal(core.key, associatedData(owner, channel), secret),
      modelType === 'video' ? 'text' : (modelType ?? 'image'),
      Number(modelType === 'video'),
      videoProfile ?? null,
    )
  }

  function save(user: User, input: z.infer<typeof batch>, completeRoot = false) {
    const { secret, models, name, kind, shared, startDisabled } = input
    if (shared && user.role !== 'admin') throw httpError(403, '只有管理员可以配置共享通道')
    if (startDisabled && (!shared || user.role !== 'admin'))
      throw httpError(403, '只有管理员添加共享通道时可设为初始停用')
    if (new Set(models.map((m) => m.id)).size !== models.length)
      throw httpError(400, '同一批不能重复选择相同的模型 ID')
    const endpoint = validateBaseUrl(input.url)
    // Only standard Wukong paths or a bare host have a known protocol root.
    if (completeRoot && (isWukongStandardRoot(endpoint) || /^\/+$/u.test(endpoint.pathname)))
      endpoint.pathname = defaultChannelRoot(kind)
    const url = endpoint.href.replace(/\/+$/, '')
    if ([input.url, url, name, ...models.map((m) => m.id)].some((field) => field.includes(secret))) {
      throw httpError(400, '请勿将密钥填入通道公开信息')
    }
    // One independent binding per model: jobs and deletions still target a single immutable id.
    // Keep both the quota check and all encrypted inserts inside one synchronous transaction.
    return transaction(db, () => {
      if (Number(count.get(user.id)!.total) + models.length > maxBindings) {
        throw httpError(409, `每个账户最多保存 ${maxBindings} 个模型绑定，请先移除不再使用的模型`)
      }
      return models.map(({ id: model, modelType: requested, videoProfile }): Channel => {
        const modelType = bindingType(model, requested, videoProfile)
        const route = bindingRoute(kind, url, model, modelType)
        if (route.url.includes(secret) || videoProfile?.includes(secret))
          throw httpError(400, '请勿将密钥填入通道公开信息')
        const channel = {
          id: randomUUID(),
          name,
          ...route,
          model,
          modelType,
          shared,
          ...(videoProfile && { videoProfile }),
        }
        insertBinding(user.id, channel, secret)
        if (startDisabled) disable.run(channel.id)
        if (shared) recordAdminAudit(db, user, 'channel.create', 'channel', channel.id)
        return channel
      })
    })
  }

  function visibleBinding(user: User, id: string) {
    if (user.role === 'guest') throw httpError(403, '访客只能使用本地试绘')
    const row = find.get(user.id, Number(sharedAccess(db, user).authorized), id) as Row | undefined
    if (!row) throw httpError(404, '通道不存在或无权使用')
    return row
  }

  function get(user: User, id: string): Channel {
    return id === preview.id ? preview : expose(visibleBinding(user, id))
  }

  function activeOwner(owner: string): User {
    const user = db.prepare('SELECT id,name,role FROM users WHERE id=?').get(owner) as User | undefined
    if (!user || !accountEnabled(db, owner)) throw httpError(404, '账号不存在或已停用')
    return user
  }

  function credential(channel: Channel) {
    if (channel.kind === 'preview') return ''
    const row = db.prepare('SELECT owner,sealed FROM channels WHERE id=?').get(channel.id) as {
      owner: string
      sealed: Uint8Array
    }
    return unseal(core.key, associatedData(row.owner, channel), row.sealed)
  }

  // Only a running render should open a credential. Never pass the DB row to an HTTP handler.
  function forRender(owner: string, id: string) {
    const channel = get(activeOwner(owner), id)
    if (channel.modelType === 'video' || isVideoModel(channel.model))
      throw httpError(400, '视频模型不能用于绘图')
    if (channel.modelType === 'text') throw httpError(400, '文字模型不能用于绘图')
    return { channel, secret: credential(channel) }
  }

  function getVideo(user: User, id: string) {
    const channel = get(user, id)
    if (channel.kind !== 'openai' || channel.modelType !== 'video' || !videoProfileOf(channel))
      throw httpError(400, '请选择已配置的视频模型')
    return channel
  }

  function forVideo(owner: string, id: string) {
    const channel = getVideo(activeOwner(owner), id)
    return { channel, secret: credential(channel) }
  }

  function getVision(user: User, id: string, requested?: string) {
    if (id === preview.id) throw httpError(400, '本地试绘不支持图像理解')
    const row = visibleBinding(user, id)
    const channel = expose(row)
    if (
      channel.modelType === 'video' ||
      isVideoModel(channel.model) ||
      (requested && isVideoModel(requested))
    )
      throw httpError(400, '视频模型不能用于反推或识字')
    if (row.modelType === 'text') {
      if (requested !== undefined && requested !== channel.model)
        throw httpError(400, '请使用绑定的文字模型，不能临时替换模型 ID')
      return { channel, model: channel.model }
    }
    // A stale client may still send the explicit model under the former protocol. Only
    // bindings made before this migration (NULL on disk) can use that path.
    if (row.modelType === null && requested) return { channel, model: requested }
    throw httpError(400, '请选择已配置的文字模型')
  }

  function forVision(owner: string, id: string, requested?: string) {
    const { channel, model } = getVision(activeOwner(owner), id, requested)
    return { channel, model, secret: credential(channel) }
  }

  app.get('/api/channels', (req, res) => {
    const user = core.user(req)
    const rows =
      user.role === 'guest' ? [] : (list.all(user.id, Number(sharedAccess(db, user).authorized)) as Row[])
    res.json([preview, ...rows.map(expose)])
  })

  app.get('/api/channel-access', (req, res) => res.json(sharedAccess(db, core.user(req))))
  app.post('/api/channel-access', async (req, res) => {
    throttle(req, res, 'channel-unlock', 10)
    const user = core.user(req)
    if (user.role !== 'member') throw httpError(403, '请使用普通账户登录后解锁')
    const policy = sharingPolicy(db)
    if (!policy.enabled || !policy.hash) throw httpError(409, '当前没有需要解锁的共享渠道')
    const input = z.strictObject({ passcode: z.string().min(8).max(128) }).safeParse(req.body)
    if (!input.success) throw httpError(400, '请检查通行码（8–128 个字符）')
    const verified = await verifyPassword(validPassword(input.data.passcode), policy.hash)
    const access = transaction(db, () => {
      const actor = core.user(req)
      const fresh = sharingPolicy(db)
      if (!fresh.enabled || fresh.version !== policy.version || fresh.hash !== policy.hash) {
        throw httpError(409, '共享设置已更改，请重新输入当前通行码')
      }
      if (!verified) {
        recordAdminAudit(db, actor, 'shared.grant', 'shared', undefined, false)
        return undefined
      }
      db.prepare(
        `INSERT INTO shared_grants(owner,version) VALUES(?,?)
        ON CONFLICT(owner) DO UPDATE SET version=excluded.version`,
      ).run(actor.id, policy.version)
      recordAdminAudit(db, actor, 'shared.grant', 'shared')
      return sharedAccess(db, actor)
    })
    if (!access) throw httpError(403, '通行码不正确')
    res.json(access)
  })

  app.post('/api/channels', (req, res) => {
    const user = core.user(req)
    if (user.role === 'guest') throw httpError(403, '登录后才能配置通道')
    const parsed = config.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请检查通道名称、类型、模型 ID、API 地址和密钥')
    const { model, modelType, videoProfile, ...fields } = parsed.data
    res.status(201).json(save(user, { ...fields, models: [{ id: model, modelType, videoProfile }] })[0])
  })

  app.post('/api/channels/batch', (req, res) => {
    const user = core.user(req)
    if (user.role === 'guest') throw httpError(403, '登录后才能配置通道')
    const parsed = batch.safeParse(req.body)
    if (!parsed.success)
      throw httpError(400, '请检查渠道名称、接口、地址和密钥，并选择 1 至 16 个有效模型 ID')
    res.status(201).json(save(user, parsed.data, true))
  })

  function sharedList(): SharedChannel[] {
    const rows = db
      .prepare(
        `SELECT c.id,c.name,c.kind,c.model,CASE WHEN c.video=1 THEN 'video' ELSE coalesce(c.modelType,'image') END AS modelType,c.videoProfile,c.owner,c.url,u.name AS ownerName,
      d.id IS NULL AS enabled FROM channels c JOIN users u ON c.owner=u.id
      LEFT JOIN disabled_channels d ON d.id=c.id WHERE c.shared=1 ORDER BY c.name,c.model,c.id`,
      )
      .all() as (Omit<SharedChannel, 'enabled' | 'group' | 'supportsNativeBanana' | 'videoProfile'> & {
      enabled: number
      owner: string
      url: string
      videoProfile: string | null
    })[]
    return rows.map(({ owner, url, enabled, videoProfile, ...view }) => ({
      ...view,
      enabled: enabled === 1,
      ...(videoProfile !== null && { videoProfile }),
      ...(isWukongStandardRoot(new URL(url)) && { supportsNativeBanana: true }),
      group: createHmac('sha256', core.key)
        .update(JSON.stringify([owner, view.name, view.kind, url]))
        .digest('hex')
        .slice(0, 24),
    }))
  }

  function setSharedChannel(actor: User, id: string, enabled: boolean) {
    if (actor.role !== 'admin') throw httpError(403, '只有管理员可以管理共享渠道')
    transaction(db, () => {
      if (!db.prepare('SELECT 1 FROM channels WHERE id=? AND shared=1').get(id)) {
        throw httpError(404, '共享渠道不存在')
      }
      const changed = enabled
        ? db.prepare('DELETE FROM disabled_channels WHERE id=?').run(id)
        : db.prepare('INSERT OR IGNORE INTO disabled_channels(id) VALUES(?)').run(id)
      if (changed.changes) recordAdminAudit(db, actor, 'channel.update', 'channel', id)
    })
  }

  function catalogSource(id: string) {
    const row = db.prepare('SELECT * FROM channels WHERE id=? AND shared=1').get(id) as
      (Row & { sealed: Uint8Array }) | undefined
    if (!row) throw httpError(404, '共享渠道不存在')
    const channel = expose(row)
    return { row, channel, secret: unseal(core.key, associatedData(row.owner, channel), row.sealed) }
  }

  async function sharedCatalog(
    actor: User,
    id: string,
    signal: AbortSignal,
    send: CatalogExchange,
  ): Promise<SharedCatalog> {
    if (actor.role !== 'admin') throw httpError(403, '只有管理员可以获取模型目录')
    const { channel, secret } = catalogSource(id)
    if (channel.kind === 'preview') throw httpError(400, '本地试绘不支持模型目录')
    return readChannelCatalog(channel.kind, channel.url, secret, signal, send)
  }

  function bindSharedModels(actor: User, id: string, modelIds: unknown) {
    if (actor.role !== 'admin') throw httpError(403, '只有管理员可以绑定共享模型')
    const parsed = batch.shape.models.safeParse(modelIds)
    if (!parsed.success || new Set(parsed.data.map((m) => m.id)).size !== parsed.data.length) {
      throw httpError(400, '请选择 1–16 个不重复的有效模型 ID')
    }
    return transaction(db, () => {
      const { row, channel, secret } = catalogSource(id)
      if (channel.kind === 'preview') throw httpError(400, '本地试绘不支持模型绑定')
      const alreadyBound = db.prepare(
        'SELECT 1 FROM channels WHERE shared=1 AND owner=? AND name=? AND url=? AND kind=? AND model=?',
      )
      if (Number(count.get(row.owner)!.total) + parsed.data.length > maxBindings)
        throw httpError(409, `每个账户最多保存 ${maxBindings} 个模型绑定`)
      const created: string[] = []
      for (const { id: model, modelType: requested, videoProfile } of parsed.data) {
        const modelType = bindingType(model, requested, videoProfile)
        if (model.includes(secret) || videoProfile?.includes(secret))
          throw httpError(400, '请勿将密钥填入通道公开信息')
        const route = bindingRoute(channel.kind, channel.url, model, modelType)
        if (route.url.includes(secret)) throw httpError(400, '请勿将密钥填入渠道地址')
        if (alreadyBound.get(row.owner, channel.name, route.url, route.kind, model))
          throw httpError(409, '其中有模型已绑定，请取消重复选择')
        const binding = {
          name: channel.name,
          shared: true,
          ...route,
          id: randomUUID(),
          model,
          modelType,
          ...(videoProfile && { videoProfile }),
        }
        insertBinding(row.owner, binding, secret)
        disable.run(binding.id)
        recordAdminAudit(db, actor, 'channel.create', 'channel', binding.id)
        created.push(binding.id)
      }
      return created
    })
  }

  function remove(user: User, id: string, onlyShared = false) {
    if (id === preview.id) throw httpError(403, '不能删除内置试绘通道')
    transaction(db, () => {
      const row = db.prepare('SELECT owner,shared FROM channels WHERE id=?').get(id)
      if (!row || (onlyShared && row.shared !== 1) || (row.shared !== 1 && row.owner !== user.id)) {
        throw httpError(404, '渠道不存在或无权删除')
      }
      if (row.shared === 1 && user.role !== 'admin') throw httpError(403, '只有管理员可以删除共享通道')
      if (db.prepare("SELECT 1 FROM jobs WHERE channel=? AND status IN ('pending','running')").get(id)) {
        throw httpError(409, '该通道还有未结束的任务，请先取消或等待完成')
      }
      db.prepare('DELETE FROM disabled_channels WHERE id=?').run(id)
      db.prepare('DELETE FROM channels WHERE id=?').run(id)
      if (row.shared === 1) recordAdminAudit(db, user, 'channel.delete', 'channel', id)
    })
  }

  app.patch('/api/channels/:id', (req, res) => {
    const actor = core.user(req)
    const input = channelTypeSchema.safeParse(req.body)
    if (!input.success) throw httpError(400, '请选择图片、文字或指定的视频模型')
    const { id } = req.params
    if (actor.role === 'guest' || id === preview.id) throw httpError(403, '不能更改此模型的分类')
    const channel = transaction(db, () => {
      const row = db.prepare('SELECT * FROM channels WHERE id=?').get(id) as
        (Row & { sealed: Uint8Array }) | undefined
      if (!row || (!row.shared && row.owner !== actor.id)) throw httpError(404, '渠道不存在或无权编辑')
      if (row.shared && actor.role !== 'admin') throw httpError(403, '只有管理员可以更改共享模型分类')
      const previous = expose(row)
      const { videoProfile } = input.data
      const modelType = bindingType(row.model, input.data.modelType, videoProfile)
      if ((row.video === 1 ? 'video' : row.modelType) === modelType && previous.videoProfile === videoProfile)
        return previous
      if (db.prepare("SELECT 1 FROM jobs WHERE channel=? AND status IN ('pending','running')").get(id)) {
        throw httpError(409, '该通道还有未结束的任务，请先取消或等待完成')
      }
      const { videoProfile: _previousProfile, ...fields } = previous
      const next = {
        ...fields,
        ...(modelType === 'video' && row.kind !== 'preview'
          ? bindingRoute(row.kind, row.url, row.model, modelType)
          : {}),
        modelType,
        ...(videoProfile && { videoProfile }),
      }
      const secret = unseal(core.key, associatedData(row.owner, previous), row.sealed)
      if (next.url.includes(secret) || videoProfile?.includes(secret))
        throw httpError(400, '请勿将密钥填入通道公开信息')
      const box = seal(core.key, associatedData(row.owner, next), secret)
      db.prepare(
        'UPDATE channels SET kind=?,url=?,modelType=?,video=?,videoProfile=?,sealed=? WHERE id=?',
      ).run(
        next.kind,
        next.url,
        modelType === 'video' ? 'text' : modelType,
        Number(modelType === 'video'),
        videoProfile ?? null,
        box,
        id,
      )
      if (row.shared) recordAdminAudit(db, actor, 'channel.update', 'channel', id)
      return next
    })
    res.json(channel)
  })

  app.delete('/api/channels/:id', (req, res) => {
    const user = core.user(req)
    remove(user, req.params.id)
    res.sendStatus(204)
  })

  return {
    get,
    getVideo,
    forVideo,
    forRender,
    getVision,
    forVision,
    sharedList,
    setSharedChannel,
    remove,
    sharedCatalog,
    draftCatalog: readChannelCatalog,
    bindSharedModels,
  }
}
