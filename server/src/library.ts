import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { z } from 'zod'
import type { Project, Scene } from '../../shared/types.ts'
import { httpError, type Core } from './core.ts'
import { recipe } from './jobs.ts'
import { isSample } from './media.ts'
import { transaction } from './persistence.ts'
import { REGION_NAME_LIMIT, REGION_TONES } from '../../shared/regions.ts'
import { parseRetypeEdit } from '../../shared/retype.ts'
import { isVideoModel, videoRatios, videoResolutions, videoModelsAdded } from '../../shared/video.ts'
import { isBuiltinImageModel, modelIdSchema, videoProfileSchema } from './channels.ts'

const title = z.string().trim().min(1).max(120)
const id = z.string().min(1).max(128)
const coordinate = z.number().min(-1e8).max(1e8)
const size = z.number().positive().max(1e7)
export const drawing = recipe
  .pick({
    channel: true,
    count: true,
    tier: true,
    ratio: true,
    pixels: true,
    quality: true,
    format: true,
    thinking: true,
    transparent: true,
    search: true,
    autoScale: true,
  })
  .extend({ model: id, kind: z.enum(['preview', 'openai', 'gemini']) })
const item = z.object({
  id,
  name: z.string().max(256),
  x: coordinate,
  y: coordinate,
  w: size,
  h: size,
  media: id.optional(),
  clip: z.literal(true).optional(),
  text: z.string().max(32000).optional(),
  mentions: z
    .array(z.strictObject({ start: z.int().min(0).max(3999), end: z.int().min(1).max(4000), itemId: id }))
    .max(128)
    .optional(),
  noteTone: z.enum(['auto', 'yellow', 'blue', 'rose', 'green']).optional(),
  draft: z.boolean().optional(),
  video: z
    .strictObject({
      channel: z.string().max(128),
      model: modelIdSchema,
      videoProfile: videoProfileSchema.optional(),
      linkCount: z.int().min(1).max(16).optional(),
      ratio: z.enum(videoRatios),
      mode: z.enum(['frames', 'reference', 'last']),
      seconds: z.int().min(1).max(45),
      resolution: z.enum(videoResolutions),
    })
    // Drafts may survive a channel's deletion or reclassification. Check the saved
    // model/profile pair, not current access or a live channel; submission does that.
    .refine(({ model, videoProfile }) =>
      videoProfile === undefined
        ? isVideoModel(model)
        : !isBuiltinImageModel(model) && (!isVideoModel(model) || videoModelsAdded(model)),
    )
    .optional(),
  drawing: drawing.optional(),
  composition: z.string().max(8000).optional(),
  inputs: z.array(id).max(16).optional(),
  parents: z.array(id).max(256).optional(),
  mutedParents: z.array(id).max(256).optional(),
  hidden: z.boolean().optional(),
  locked: z.boolean().optional(),
  prompt: z.string().max(8000).optional(),
  model: z.string().max(256).optional(),
  task: id.optional(),
  group: id.optional(),
  region: z
    .strictObject({
      id,
      name: z.string().trim().min(1).max(REGION_NAME_LIMIT),
      tone: z.enum(REGION_TONES),
      collapsed: z.boolean().optional(),
    })
    .optional(),
  retype: z
    .unknown()
    .transform((v, ctx) => {
      const edit = parseRetypeEdit(v)
      if (edit) return edit
      ctx.addIssue({ code: 'custom', message: '无效的图片改字记录' })
      return z.NEVER
    })
    .optional(),
  generation: recipe
    .omit({ videoConfirmed: true })
    .partial({ project: true, key: true, sources: true })
    .optional(),
})
export const project = z.object({
  title,
  scene: z.object({
    items: z.array(item).max(3000),
    drawing: drawing.optional(),
    view: z.object({ x: coordinate, y: coordinate, k: size }).optional(),
    links: z.boolean().optional(),
    received: z.array(id).max(10000).optional(),
  }),
})
const update = project.extend({ rev: z.int().positive() })
export const prompt = z.object({ title, text: z.string().trim().min(1).max(16000) })

function encodeScene(db: DatabaseSync, uid: string, scene: Scene) {
  const items = new Set<string>()
  const media = new Set<string>()
  const clips = new Set<string>()
  const regions = new Map<string, string>()
  for (const item of scene.items) {
    if (items.has(item.id)) throw httpError(400, '画布中有重复的元素标识')
    items.add(item.id)
    if (item.video && (!item.draft || item.drawing)) throw httpError(400, '视频参数只能用于独立视频生成框')
    if (item.clip) {
      if (
        !item.media ||
        isSample(item.media) ||
        item.draft ||
        item.text ||
        item.drawing ||
        item.retype ||
        item.inputs?.length ||
        item.group
      )
        throw httpError(400, '无效的视频元素')
      clips.add(item.media)
    }
    if (item.media) media.add(item.media)
    if (item.mentions) {
      const text = item.text
      if (text === undefined || item.media || item.draft) throw httpError(400, '只有文字可包含图片提及')
      let cursor = 0
      for (const { start, end } of item.mentions) {
        if (
          start < cursor ||
          end <= start ||
          end > text.length ||
          !/^@图[1-9]\d*$/.test(text.slice(start, end))
        ) {
          throw httpError(400, '文字中的图片提及位置无效')
        }
        cursor = end
      }
      // Deleted or disconnected sources can be restored/undone. Generation resolves them separately.
    }
    if (item.retype) {
      if (!item.media || item.draft) throw httpError(400, '只有位图能包含改字记录')
      media.add(item.retype.source)
    }
    if (item.region) {
      const { id, name, tone, collapsed } = item.region
      const spec = JSON.stringify([name, tone, !!collapsed])
      if (regions.has(id) && regions.get(id) !== spec) throw httpError(400, '同一区域的分组信息不一致')
      regions.set(id, spec)
    }
    if (item.generation?.mask) media.add(item.generation.mask)
    for (const ref of item.generation?.refs ?? []) media.add(ref)
  }
  // Provenance is informational. Explicit links must reference real, distinct canvas items.
  const nodes = new Map(scene.items.map((i) => [i.id, i]))
  const dependants = new Map<string, string[]>()
  const degrees = new Map<string, number>()
  for (const node of scene.items) {
    if (node.draft && (node.text || node.media)) throw httpError(400, '生成框不能同时包含媒体或便签')
    const inputs = node.inputs ?? []
    if (inputs.length + Number(!node.draft) > 16) throw httpError(400, '最多使用 16 个输入元素')
    if (
      new Set(inputs).size !== inputs.length ||
      inputs.some((key) => !nodes.has(key) || nodes.get(key)?.draft || nodes.get(key)?.clip)
    )
      throw httpError(400, '存在无效或重复的输入参考')
    degrees.set(node.id, inputs.length)
    for (const key of inputs) {
      const list = dependants.get(key) ?? []
      list.push(node.id)
      dependants.set(key, list)
    }
  }
  const roots = scene.items.filter((n) => !n.inputs?.length).map((n) => n.id)
  for (const id of roots)
    for (const child of dependants.get(id) ?? []) {
      const remaining = degrees.get(child)! - 1
      degrees.set(child, remaining)
      if (!remaining) roots.push(child)
    }
  if (roots.length !== nodes.size) throw httpError(400, '参考连线不能形成循环')
  const ids = [...media].filter((id) => !isSample(id))
  if (ids.length) {
    const owned = db
      .prepare(
        `SELECT id,mime FROM media WHERE owner=? AND id IN
      (SELECT value FROM json_each(?))`,
      )
      .all(uid, JSON.stringify(ids))
    if (owned.length !== ids.length) throw httpError(400, '画布包含不存在或无权使用的图片')
    const videos = new Set(owned.filter((r) => r.mime === 'video/mp4').map((r) => String(r.id)))
    if (clips.size || videos.size)
      for (const item of scene.items) {
        if (
          (!!item.media && videos.has(item.media) !== !!item.clip) ||
          (item.retype && videos.has(item.retype.source)) ||
          (item.generation?.mask && videos.has(item.generation.mask)) ||
          item.generation?.refs.some((id) => videos.has(id))
        )
          throw httpError(400, '请将视频作为独立成片放入画布，不能作为图片使用')
      }
  }
  return JSON.stringify(scene)
}

// The browser and MCP share the very same ownership, scene and revision checks.
// Caller owns the synchronous transaction, including any change-feed metadata.
export function saveRevision(db: DatabaseSync, uid: string, id: string, input: unknown): Project {
  const parsed = update.safeParse(input)
  if (!parsed.success) throw httpError(400, '请检查版本号、项目标题和画布内容')
  const { title, scene, rev } = parsed.data
  const updated = Date.now()
  const saved = db
    .prepare(
      `UPDATE projects SET title=?,scene=?,updated=?,rev=rev+1
    WHERE id=? AND owner=? AND rev=?`,
    )
    .run(title, encodeScene(db, uid, scene), updated, id, uid, rev)
  if (!saved.changes) {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=? AND owner=?').get(id, uid)) {
      throw httpError(404, '项目不存在')
    }
    throw httpError(409, '项目已在其他窗口更新，请刷新后再保存')
  }
  return { id, title, scene, rev: rev + 1, updated }
}

export function installLibrary(app: Express, { db, user }: Core) {
  const summaries = db.prepare(`SELECT id,title,rev,updated FROM projects
    WHERE owner=? ORDER BY updated DESC,rowid DESC`)
  const find = db.prepare('SELECT id,title,rev,updated,scene FROM projects WHERE id=? AND owner=?')

  app.get('/api/projects', (req, res) => res.json(summaries.all(user(req).id)))
  app.get('/api/projects/:id', (req, res) => {
    const row = find.get(req.params.id, user(req).id)
    if (!row) throw httpError(404, '项目不存在')
    res.json({ ...row, scene: JSON.parse(String(row.scene)) })
  })
  app.post('/api/projects', (req, res) => {
    const owner = user(req)
    const parsed = project.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请检查项目标题和画布内容')
    const data: Project = { ...parsed.data, id: randomUUID(), rev: 1, updated: Date.now() }
    transaction(db, () => {
      const count = db.prepare('SELECT count(*) n FROM projects WHERE owner=?').get(owner.id)!
      if (Number(count.n) >= (owner.role === 'guest' ? 20 : 1000)) throw httpError(413, '项目数量已达上限')
      const scene = encodeScene(db, owner.id, data.scene)
      db.prepare('INSERT INTO projects(id,owner,title,scene,rev,updated) VALUES(?,?,?,?,?,?)').run(
        data.id,
        owner.id,
        data.title,
        scene,
        data.rev,
        data.updated,
      )
    })
    res.status(201).json(data)
  })
  app.put('/api/projects/:id', (req, res) => {
    const uid = user(req).id
    const id = req.params.id
    res.json(transaction(db, () => saveRevision(db, uid, id, req.body)))
  })
  app.delete('/api/projects/:id', (req, res) => {
    const result = db.prepare('DELETE FROM projects WHERE id=? AND owner=?').run(req.params.id, user(req).id)
    if (!result.changes) throw httpError(404, '项目不存在')
    res.status(204).end()
  })

  const prompts = db.prepare(
    `SELECT id,title,text FROM prompts WHERE owner=? ORDER BY created DESC,rowid DESC`,
  )
  app.get('/api/prompts', (req, res) => res.json(prompts.all(user(req).id)))
  app.post('/api/prompts', (req, res) => {
    const owner = user(req)
    const parsed = prompt.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '提示词标题需为 1–120 字，内容需为 1–16000 字')
    const data = { id: randomUUID(), ...parsed.data }
    transaction(db, () => {
      const count = db.prepare('SELECT count(*) n FROM prompts WHERE owner=?').get(owner.id)!
      if (Number(count.n) >= (owner.role === 'guest' ? 50 : 1000)) throw httpError(413, '提示词数量已达上限')
      db.prepare('INSERT INTO prompts(id,owner,title,text,created) VALUES(?,?,?,?,?)').run(
        data.id,
        owner.id,
        data.title,
        data.text,
        Date.now(),
      )
    })
    res.status(201).json(data)
  })
  app.delete('/api/prompts/:id', (req, res) => {
    const result = db.prepare('DELETE FROM prompts WHERE id=? AND owner=?').run(req.params.id, user(req).id)
    if (!result.changes) throw httpError(404, '提示词不存在')
    res.status(204).end()
  })
}
