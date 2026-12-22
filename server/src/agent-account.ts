import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { User } from '../../shared/types.ts'
import { MAX_CONCURRENCY } from '../../shared/admin.ts'
import { httpError, type Core } from './core.ts'
import type { BusinessCall, Invoke } from './business-api.ts'
import { preferencePatch } from './account-sync.ts'
import { project, prompt, saveRevision } from './library.ts'
import { recipe, batch, description } from './jobs.ts'
import { request as ocr } from './ocr.ts'
import { batch as models, channelTypeSchema, config } from './channels.ts'
import { settingsSchema, profileSchema } from './storage.ts'
import { transaction } from './persistence.ts'
import { uploadBitmap } from './media.ts'
import { registerImaging } from './agent-imaging.ts'

const uuid = z.uuid(),
  empty = z.strictObject({}),
  ident = z.strictObject({ id: uuid })
const confirm = z.literal(true).describe('须事先获得用户对本次操作的明确同意')
const confirmed = ident.extend({ confirmed: confirm })
const page = z.strictObject({
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).max(100000).optional(),
})
const password = z.string().min(8).max(128)
const switchSetting = z.strictObject({ enabled: z.boolean(), confirmed: confirm })
const imageRecipe = recipe.omit({ video: true, videoConfirmed: true }).extend({
  action: recipe.shape.action.exclude(['video']),
})
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const change = { ...write, destructiveHint: true }
const external = { ...change, openWorldHint: true }
const get = (path: string, query?: BusinessCall['query']): BusinessCall => ({ method: 'GET', path, query })
const post = (path: string, body?: unknown): BusinessCall => ({ method: 'POST', path, body })
const put = (path: string, body: unknown): BusinessCall => ({ method: 'PUT', path, body })
const patch = (path: string, body: unknown): BusinessCall => ({ method: 'PATCH', path, body })
const del = (path: string): BusinessCall => ({ method: 'DELETE', path })

export function registerAccountTools(
  server: McpServer,
  core: Core,
  grant: { owner: string; project: string; role?: User['role'] },
  valid: () => boolean,
  invoke: Invoke,
  ip: string,
) {
  const { db } = core,
    { owner } = grant
  function actor(): User {
    if (!valid()) throw httpError(403, '授权已失效')
    const u = db.prepare('SELECT id,name,role FROM users WHERE id=?').get(owner) as User | undefined
    if (!u || u.role === 'guest' || u.role !== grant.role) throw httpError(403, '账号权限已变化')
    return u
  }
  function tool<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    annotations: typeof read,
    run: (input: z.output<S>) => unknown,
  ) {
    const handler = async (input: z.output<S>): Promise<CallToolResult> => {
      try {
        actor()
        const data = await run(input)
        actor()
        const record = Array.isArray(data) ? { items: data } : (data as Record<string, unknown>)
        return { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record }
      } catch (err) {
        const safe =
          err instanceof Error &&
          'status' in err &&
          typeof err.status === 'number' &&
          err.status >= 400 &&
          err.status < 500
        return {
          isError: true,
          content: [{ type: 'text', text: safe ? err.message : '操作失败，请检查设置或稍后重试。' }],
        }
      }
    }
    server.registerTool(name, { description, inputSchema: schema as z.ZodObject, annotations }, (input) =>
      handler(input as z.output<S>),
    )
  }
  function route<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    annotations: typeof read,
    build: (input: z.output<S>) => BusinessCall,
  ) {
    tool(name, description, schema, annotations, (input) => invoke(actor, ip, build(input)))
  }
  tool('account_info', '确认当前登录账号、权限和 canvas_* 默认画板。', empty, read, () => ({
    ...actor(),
    projectId: grant.project || null,
  }))
  route('preferences_read', '读取主题、上次画板和绘图偏好。', empty, read, () => get('/account/preferences'))
  route('preferences_update', '按字段更新账号偏好；传 null 重置。', preferencePatch, change, (v) =>
    patch('/account/preferences', v),
  )
  route('project_list', '所有本人画板的 ID、标题、版本和修改时间。', empty, read, () => get('/projects'))
  route(
    'project_read',
    '读取完整画板，含隐藏、分组、连线、生成参数和历史接收标志。保留原始数据后再编辑。',
    ident,
    read,
    ({ id }) => get('/projects/' + id),
  )
  route(
    'project_create',
    '创建或复制画板。空白用 scene:{items:[]}。复制时清空 received。',
    project.strict(),
    write,
    (v) => post('/projects', v),
  )
  tool(
    'project_save',
    '按最近读取的 rev 整板替换，支持标题、节点增删改、排序、连线、图层、区域、视图和参数。传完整 scene，保留未修改字段。冲突请重读；提交生成请用 job_submit。',
    project.strict().extend({ id: uuid, rev: z.int().positive(), confirmed: confirm }),
    change,
    (input) => {
      if (Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024 - 1024)
        throw httpError(413, '画板内容已达保存上限')
      return transaction(db, () => {
        const saved = saveRevision(db, owner, input.id, input)
        db.prepare(
          `INSERT INTO mcp_updates(project,base,revision) VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET base=CASE WHEN revision=excluded.base THEN base ELSE excluded.base END, revision=excluded.revision`,
        ).run(input.id, input.rev, saved.rev)
        return { id: saved.id, rev: saved.rev, updated: saved.updated }
      })
    },
  )
  route('project_delete', '永久删除本人画板及其任务记录。', confirmed, change, ({ id }) =>
    del('/projects/' + id),
  )
  route('prompt_list', '读取个人提示词库。', empty, read, () => get('/prompts'))
  route('prompt_create', '收藏一条提示词。', prompt.strict(), write, (v) => post('/prompts', v))
  route('prompt_delete', '删除收藏。', confirmed, change, ({ id }) => del('/prompts/' + id))
  tool('media_list', '分页列出本人素材。', page, read, ({ limit = 50, offset = 0 }) => {
    const rows = db
      .prepare(
        'SELECT id,name,width,height,mime,created FROM media WHERE owner=? ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?',
      )
      .all(owner, limit + 1, offset)
    return { items: rows.slice(0, limit), more: rows.length > limit }
  })
  tool(
    'media_read',
    '读取本人原图或缩略图，返回 Base64；大图按 nextOffset 字节继续读取后拼接解码后的字节。',
    z.strictObject({
      id: z.string().max(128),
      thumb: z.boolean().default(false),
      offset: z.int().nonnegative().default(0),
      length: z
        .int()
        .min(1)
        .max(3 * 1024 * 1024)
        .default(768 * 1024),
    }),
    read,
    async ({ id, thumb, offset, length }) => {
      if (
        !thumb &&
        db.prepare("SELECT 1 FROM media WHERE id=? AND owner=? AND mime='video/mp4'").get(id, owner)
      )
        throw httpError(400, '视频仅支持读取封面，请到画板下载原片')
      const { meta, data } = await core.load!(owner, id, thumb ? 'thumb' : 'original')
      if (offset >= data.length) throw httpError(400, '偏移量超出图片大小')
      const part = data.subarray(offset, offset + length)
      return {
        meta,
        bytes: data.length,
        offset,
        nextOffset: offset + part.length < data.length ? offset + part.length : null,
        base64: part.toString('base64'),
      }
    },
  )
  tool(
    'media_upload',
    '导入 PNG、JPEG、WebP 到素材库，原始 Base64，解码后最多 4 MiB。',
    z.strictObject({
      name: z.string().min(1).max(128),
      mime: z.enum(['image/png', 'image/webp', 'image/jpeg']),
      base64: z.string().max(5592408),
    }),
    write,
    async ({ name, mime, base64 }) => {
      const bytes = Buffer.from(base64, 'base64')
      if (bytes.length > 4 * 1024 * 1024 || bytes.toString('base64') !== base64)
        throw httpError(400, '图片编码错误或超过 4 MiB')
      const m = await uploadBitmap(db, owner, bytes, name, mime)
      if (!valid()) {
        await core.discard?.(owner, m.id)
        throw httpError(403, '授权已失效')
      }
      return m
    },
  )
  registerImaging(server, core, owner, valid)
  route(
    'channel_list',
    '列出可用图片、文字和视频模型的渠道 ID，不返回密钥。preview 为本地试绘；生成视频仅限画板。',
    empty,
    read,
    () => get('/channels'),
  )
  route('channel_access', '查看共享渠道开放与解锁状态。', empty, read, () => get('/channel-access'))
  route(
    'channel_unlock',
    '使用账号持有人提供的共享通行码解锁。',
    z.strictObject({ passcode: password }),
    write,
    (v) => post('/channel-access', v),
  )
  route(
    'channel_create',
    '添加个人渠道或管理员共享渠道，secret 只写；自定义视频模型必须指定 modelType:video 及 videoProfile 兼容规格。',
    config.extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/channels', v),
  )
  route(
    'channel_batch',
    '一次绑定多个模型，secret 只写。管理员添加共享渠道时可用 startDisabled:true 设为初始停用。',
    models.extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/channels/batch', v),
  )
  route(
    'channel_type',
    '更改模型分类；自定义视频模型必须同时指定兼容规格 videoProfile。',
    confirmed.extend(channelTypeSchema.shape),
    change,
    ({ id, confirmed: _, ...v }) => patch('/channels/' + id, v),
  )
  route('channel_delete', '删除个人渠道。', confirmed, change, ({ id }) => del('/channels/' + id))
  route('image_options', '查询服务器生成规格开关。', empty, read, () => get('/image-options'))
  route(
    'image_describe',
    '使用文字模型反推提示词，可能产生费用，禁止自动重试。',
    description.extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/describe', v),
  )
  route('image_ocr', '使用文字模型识别图中文字，可能产生费用。', ocr, external, (v) => post('/ocr', v))
  async function submit(project: string, call: BusinessCall) {
    const result = await invoke(actor, ip, call)
    db.prepare(
      `INSERT INTO mcp_jobs(project,version) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET version=max(version+1,excluded.version)`,
    ).run(project, Date.now())
    return result
  }
  tool(
    'job_submit',
    '提交生图、参考编辑、放大、蒙版、拆层或 SVG，可能付费。outpaint 场景扩边与 upscale 模型超分用一张原图、PNG、auto 比例、target:{width,height}。扩边另传 target.anchor（九宫格 0–8，居中 4），超分 prompt 留空。key 为本次幂等标识；sources 是画板节点 ID，refs 是素材 ID。网页自动接收，勿重复插图。',
    imageRecipe.extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => submit(v.project, post('/jobs', v)),
  )
  tool(
    'job_batch',
    '批量提交不同生成框，可能付费。一次最多 16 个，须确认总张数和费用；同批重试复用 key。',
    batch.extend({
      items: z
        .array(imageRecipe.omit({ project: true, key: true }))
        .min(1)
        .max(16),
    }),
    external,
    (v) => submit(v.project, post('/jobs/batch', v)),
  )
  route('job_list', '读取该画板近期任务、参数和成图记录。', z.strictObject({ project: uuid }), read, (v) =>
    get('/jobs', v),
  )
  route('job_read', '检查任务状态、错误和成图素材。', ident, read, ({ id }) => get('/jobs/' + id))
  route('job_cancel', '取消本人任务；已发出的上游请求仍可能收费。', confirmed, change, ({ id }) =>
    post(`/jobs/${id}/cancel`),
  )
  if (actor().role !== 'admin') return
  route('admin_overview', '站点运行概览。', empty, read, () => get('/admin'))
  route('admin_users', '分页搜索正式账户。', page.extend({ q: z.string().max(64).optional() }), read, (v) =>
    get('/admin/users', v),
  )
  route(
    'admin_user_create',
    '新建普通账户，初始密码只写。',
    z.strictObject({ name: z.string(), password, confirmed: confirm }),
    change,
    ({ confirmed: _, ...v }) => post('/admin/users', v),
  )
  route(
    'admin_user_update',
    '重命名或停用、恢复普通账户；每次一项。',
    confirmed.extend({ name: z.string().optional(), disabled: z.boolean().optional() }),
    change,
    ({ id, confirmed: _, ...v }) => patch('/admin/users/' + id, v),
  )
  route(
    'admin_password_reset',
    '重置普通账户密码并使原会话和 Agent 连接失效。',
    confirmed.extend({ password }),
    change,
    ({ id, password }) => post(`/admin/users/${id}/reset-password`, { password }),
  )
  route('admin_registration', '读取注册开关。', empty, read, () => get('/admin/registration'))
  route('admin_registration_update', '设置自助注册。', switchSetting, change, ({ enabled }) =>
    put('/admin/registration', { enabled }),
  )
  route('admin_branding', '读取站点名称、Logo 状态与版本。', empty, read, () => get('/admin/branding'))
  route(
    'admin_branding_update',
    '更新站点名称与 Logo（图片 data URL，省略保留，null 清除）。',
    z.strictObject({
      name: z.string(),
      revision: z.int().nonnegative(),
      logo: z.string().nullable().optional(),
      confirmed: confirm,
    }),
    change,
    ({ confirmed: _, ...v }) => put('/admin/branding', v),
  )
  route('admin_shared', '查看共享设置和模型列表。', empty, read, () => get('/admin/shared'))
  route('admin_shared_update', '切换共享渠道总开关。', switchSetting, change, ({ enabled }) =>
    put('/admin/shared', { enabled }),
  )
  route(
    'admin_shared_passcode',
    '更新共享通行码，null 移除。',
    z.strictObject({ passcode: password.nullable(), confirmed: confirm }),
    change,
    ({ passcode }) => put('/admin/shared/passcode', { passcode }),
  )
  route(
    'admin_shared_channel',
    '启停共享渠道。',
    switchSetting.extend({ id: uuid }),
    change,
    ({ enabled, id }) => patch('/admin/shared/channels/' + id, { enabled }),
  )
  route('admin_shared_delete', '移除共享模型。', confirmed, change, ({ id }) =>
    del('/admin/shared/channels/' + id),
  )
  route('admin_catalog', '从已保存的共享渠道获取上游模型目录。', confirmed, external, ({ id }) =>
    post(`/admin/shared/channels/${id}/catalog`),
  )
  route(
    'admin_catalog_preview',
    '使用新渠道草稿获取上游目录，不保存。',
    config.pick({ kind: true, url: true, secret: true }).extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/admin/channels/catalog', v),
  )
  route(
    'admin_models_bind',
    '在已有共享渠道绑定新模型（初始停用）。自定义视频模型必须同时指定 modelType:video 和 videoProfile。',
    confirmed.extend({ models: models.shape.models }),
    change,
    ({ id, models }) => post(`/admin/shared/channels/${id}/models`, { models }),
  )
  route('admin_queue', '查看全站调度策略与运行数。', empty, read, () => get('/admin/queue'))
  route(
    'admin_queue_update',
    '设置全站并发、超时与暂停。',
    z.strictObject({
      concurrency: z.int().min(1).max(MAX_CONCURRENCY),
      timeoutSeconds: z.int().min(30).max(360),
      paused: z.boolean(),
      confirmed: confirm,
    }),
    change,
    ({ confirmed: _, ...v }) => put('/admin/queue', v),
  )
  route(
    'admin_jobs',
    '分页查看未完成任务，可按图片或视频筛选。',
    page.extend({ modelType: z.enum(['image', 'video']).optional() }),
    read,
    (v) => get('/admin/queue/jobs', v),
  )
  route('admin_cancel', '取消指定站点任务。', confirmed, change, ({ id }) =>
    post(`/admin/queue/jobs/${id}/cancel`),
  )
  route('admin_audit', '读取管理审计记录。', page, read, (v) => get('/admin/audit-events', v))
  route(
    'admin_errors',
    '查阅脱敏错误列表。',
    page.extend({
      source: z.enum(['generation', 'text', 'storage', 'server']).optional(),
      jobId: uuid.optional(),
    }),
    read,
    (v) => get('/admin/errors', v),
  )
  route(
    'admin_error',
    '查阅脱敏错误详情。',
    z.strictObject({ id: z.string().regex(/^(?:event:\d{1,18}|job:[\da-f-]{36}:\d{1,2})$/i) }),
    read,
    ({ id }) => get('/admin/errors/' + id),
  )
  route('admin_storage', '查看存储模式、用量、非敏感配置与版本。', empty, read, () => get('/admin/storage'))
  route(
    'admin_storage_update',
    '切换全站存储模式及活动配置。',
    settingsSchema.extend({ confirmed: confirm }),
    change,
    ({ confirmed: _, ...v }) => put('/admin/storage', v),
  )
  route(
    'admin_profile_create',
    '添加对象存储配置。凭据只写。',
    profileSchema.extend({ confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/admin/storage/profiles', v),
  )
  route(
    'admin_profile_update',
    '编辑对象存储配置，须提供当前 revision。',
    profileSchema.extend({ id: uuid, confirmed: confirm }),
    external,
    ({ confirmed: _, id, ...v }) => put('/admin/storage/profiles/' + id, v),
  )
  route('admin_profile_test', '测试已保存的对象存储连接。', confirmed, external, ({ id }) =>
    post(`/admin/storage/profiles/${id}/test`),
  )
  route('admin_profile_delete', '移除未被引用的存储配置。', confirmed, change, ({ id }) =>
    del('/admin/storage/profiles/' + id),
  )
  route(
    'admin_cleanup_preview',
    '预览待清理内容，不删除。',
    z.strictObject({ days: z.union([z.literal(7), z.literal(30)]) }),
    write,
    (v) => post('/admin/storage/cleanup/preview', v),
  )
  route(
    'admin_cleanup_start',
    '核对预览并获得用户确认后清理未引用素材，不可逆。',
    z.strictObject({ previewId: uuid, confirmation: z.string(), confirmed: confirm }),
    external,
    ({ confirmed: _, ...v }) => post('/admin/storage/cleanup', v),
  )
  route('admin_cleanup_list', '读取清理历史。', empty, read, () => get('/admin/storage/cleanup'))
  route('admin_cleanup_read', '读取清理进度。', ident, read, ({ id }) => get('/admin/storage/cleanup/' + id))
}
