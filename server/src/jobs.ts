import type { Express } from 'express'
import { z } from 'zod'
import type { Channel, Job, JobInput, Media, User } from '../../shared/types.ts'
import { batchLimit } from '../../shared/image-options.ts'
import { needsVideoLinks, videoIssue, videoResolutions } from '../../shared/video.ts'
import { validateTarget } from './model-edit.ts'
import { installChannels, videoProfileSchema } from './channels.ts'
import { httpError, type Core } from './core.ts'
import { describe } from './describe.ts'
import { transaction } from './persistence.ts'
import { createQueue } from './queue.ts'
import { render, RenderError, validateRecipe } from './render.ts'
import { type exchange, publicUrl } from './transport.ts'
import type { createVideoRelay } from './video-relay.ts'
import { installOcr } from './ocr.ts'
import { recordAdminError } from './admin-policy.ts'
import { renderVideo } from './video-provider.ts'
import { videoToolsAvailable } from './video-media.ts'

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const recipe = z.strictObject({
  project: id,
  key: id,
  sources: z.array(id).max(64),
  channel: id,
  prompt: z.string().trim().max(8000),
  count: z.int().min(1).max(15),
  refs: z.array(id).max(16),
  ratio: z.string().min(1).max(16),
  tier: z.enum(['1K', '2K', '4K', '8K']),
  action: z.enum(['create', 'upscale', 'layers', 'svg', 'mask', 'outpaint', 'video']),
  video: z
    .strictObject({
      videoProfile: videoProfileSchema.optional(),
      linkCount: z.int().min(1).max(16).optional(),
      seconds: z.int(),
      resolution: z.enum(videoResolutions),
      mode: z.enum(['frames', 'reference', 'last']),
    })
    .optional(),
  videoConfirmed: z.literal(true).optional(),
  target: z
    .strictObject({
      width: z.int().min(1).max(16383),
      height: z.int().min(1).max(16383),
      anchor: z.int().min(0).max(8).optional(),
    })
    .optional(),
  format: z.enum(['png', 'jpeg', 'webp']),
  transparent: z.boolean().optional(),
  layers: z.array(z.string().trim().min(1).max(100)).max(5).optional(),
  mask: id.optional(),
  quality: z.enum(['low', 'medium', 'high', 'auto', 'xhigh', 'max']).optional(),
  autoScale: z.boolean().optional(),
  pixels: z.string().max(16).optional(),
  thinking: z.enum(['MINIMAL', 'MEDIUM', 'HIGH']).optional(),
  search: z.boolean().optional(),
  previous: id.optional(),
})
export const batch = z.strictObject({
  project: id,
  key: id,
  confirmed: z.literal(true),
  items: z
    .array(recipe.omit({ project: true, key: true }))
    .min(1)
    .max(16),
})
export const description = z.strictObject({
  channel: id,
  media: id,
  model: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][\w.-]{0,127}$/)
    .optional(),
})
const MiB = 1024 * 1024
const videoCost = 4

function validate(channel: Channel, input: JobInput, guest: boolean) {
  if (input.action === 'video') {
    if (input.videoConfirmed !== true) throw httpError(400, '生成视频可能产生费用，请先确认')
    const issue = videoIssue(channel, input)
    if (issue) throw httpError(400, issue)
    return false
  }
  if (channel.modelType === 'text') throw httpError(400, '文字模型不能用于绘图')
  const { count, tier, pixels } = input
  if (tier === '8K' && process.env.STUDIO_ALLOW_8K !== '1') throw httpError(400, '当前服务器未启用 8K 生成')
  validateRecipe(channel, input)

  const [width, height] = pixels && pixels !== 'auto' ? pixels.split('x').map(Number) : [0, 0]
  const large = tier === '4K' || Math.max(width, height) > 2048
  const limit = batchLimit(input, guest)
  if (count > limit) throw httpError(400, `当前账号与输出规格每次最多生成 ${limit} 张`)
  return large
}

type RefInfo = Pick<Media, 'width' | 'height' | 'mime'> & { bytes: number }

function checkReference(mime: string) {
  if (mime === 'image/svg+xml') throw httpError(400, '请将 SVG 转成位图后再作为参考图')
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime))
    throw httpError(400, '参考图仅支持 PNG、JPEG 和 WebP，不能使用视频')
}

function sizeOfInputs(core: Core, owner: string, input: JobInput, channel: Channel) {
  const lookup = core.db.prepare('SELECT width,height,mime,bytes FROM media WHERE id=? AND owner=?')
  function info(id: string): RefInfo {
    if (id.startsWith('sample-')) {
      // Only core.read knows the fixed allowlist of bundled public samples.
      const { meta, data } = core.read(owner, id)
      checkReference(meta.mime)
      return { ...meta, bytes: data.length }
    }
    const row = lookup.get(id, owner) as RefInfo | undefined
    if (!row) throw httpError(404, '参考图不存在或无权使用')
    checkReference(row.mime)
    return row
  }

  const refs = input.refs.map(info)
  if (input.target) validateTarget(channel, input, refs[0])
  if (input.mask) {
    const mask = info(input.mask)
    if (mask.mime !== 'image/png' || mask.width !== refs[0]?.width || mask.height !== refs[0]?.height) {
      throw httpError(400, '遮罩必须是与参考图同尺寸的 PNG')
    }
    refs.push(mask)
  }
  const pixels = refs.reduce((n, r) => n + r.width * r.height, 0)
  const bytes = refs.reduce((n, r) => n + r.bytes, 0)
  if (pixels > 96_000_000 || bytes > 64 * MiB)
    throw httpError(413, '参考图和遮罩合计不能超过 9600 万像素或 64 MiB')
  // Leave room for base64 data URLs or multipart boundaries in the 32 MiB API request.
  if (input.action === 'video' && bytes > 23 * MiB) throw httpError(413, '视频输入图片合计不能超过 23 MiB')
  if (channel.kind === 'gemini' && bytes > 23 * MiB)
    throw httpError(413, 'Gemini 输入图片合计不能超过 23 MiB')
  if (channel.kind === 'openai' && bytes > 31 * MiB)
    throw httpError(413, 'OpenAI 输入图片合计不能超过 31 MiB')
  return { pixels, bytes }
}

export function installJobs(
  app: Express,
  core: Core,
  send?: typeof exchange,
  videoLinks?: ReturnType<typeof createVideoRelay>,
) {
  const { db } = core
  // Signed URLs are bearer capabilities, not project or job data. Keep them for one
  // dispatch only. On restart a queued manual job must fail closed, never substitute images.
  const linkInputs = new Map<string, { urls: string[]; timer: ReturnType<typeof setTimeout> }>()
  function takeLinks(jobId: string) {
    const entry = linkInputs.get(jobId)
    if (!entry) return
    clearTimeout(entry.timer)
    linkInputs.delete(jobId)
    return entry.urls
  }
  const channels = installChannels(app, core)
  const load = (owner: string, id: string) => core.load?.(owner, id) ?? core.read(owner, id)
  installOcr(app, core, channels, send, () => recordAdminError(db, 'text', 'ocr_failed'))
  const queue = createQueue(db, async (owner, input, index, signal, video) => {
    const media: Media[] = []
    let atomicStart: number | undefined
    const isVideo = input.action === 'video'
    function checkProject() {
      signal.throwIfAborted()
      if (!db.prepare('SELECT 1 FROM projects WHERE id=? AND owner=?').get(input.project, owner)) {
        throw new RenderError('项目已删除')
      }
    }
    try {
      // Pending jobs can survive a restart. Recheck access and current model policy before I/O.
      const { channel, secret } = isVideo
        ? channels.forVideo(owner, input.channel)
        : channels.forRender(owner, input.channel)
      if (!video.taskId)
        validate(channel, input, db.prepare('SELECT role FROM users WHERE id=?').get(owner)?.role === 'guest')
      const urls = takeLinks(video.jobId)
      if (isVideo && !video.taskId && input.video?.linkCount && !urls)
        throw new RenderError('参考图直链已失效，未提交。请重新确认并填写链接。')
      if (
        isVideo &&
        !video.taskId &&
        !urls &&
        input.refs.length &&
        needsVideoLinks(channel) &&
        (!video.relayRevision || video.relayRevision !== videoLinks?.options()?.revision)
      )
        throw new RenderError('视频参考图转发设置已变更，未提交。请重新确认。')
      const refs = []
      // A resumed task only queries the upstream ID: no reference assets are sent again.
      if (!isVideo || !video.taskId) {
        if (isVideo) sizeOfInputs(core, owner, input, channel)
        for (const ref of urls ? [] : input.refs) {
          signal.throwIfAborted()
          const source = await load(owner, ref)
          checkReference(source.meta.mime)
          refs.push(source)
        }
      }
      if (isVideo) {
        if (!core.storeVideo) throw new RenderError('视频存储暂不可用')
        if (!video.taskId && !(await videoToolsAvailable()))
          throw new RenderError('视频未提交：请在服务器安装 FFmpeg 和 FFprobe 后重试')
        checkProject()
        const data = await renderVideo(
          {
            channel,
            secret,
            input,
            refs,
            signal,
            ...video,
            urls,
            publish: videoLinks
              ? (images, signal) => videoLinks.publish(images, signal, video.relayRevision)
              : undefined,
          },
          send,
        )
        checkProject()
        atomicStart = Number(db.prepare('SELECT coalesce(max(rowid),0) AS last FROM media').get()!.last)
        media.push(await core.storeVideo(owner, data, '生成视频.mp4'))
        checkProject()
        return { media }
      }
      const mask = input.mask ? await load(owner, input.mask) : undefined
      const files = await render({ channel, secret, input, index, refs, mask, signal }, send)
      // render enforces per-operation cardinality. SVG may include an additional PNG preview.
      if (!files.length) throw new RenderError('模型未返回图片，请先检查用量')
      checkProject()
      // Never reclaim a pre-existing asset, even if storage later adds deduplication.
      if (input.action === 'layers')
        atomicStart = Number(db.prepare('SELECT coalesce(max(rowid),0) AS last FROM media').get()!.last)
      for (const file of files) {
        media.push(await core.store(owner, file.data, file.name, 'generated'))
        checkProject()
      }
      const warning = files.find((file) => file.warning)?.warning
      return warning ? { media, warning } : { media }
    } catch (error) {
      // On failure or cancellation discard only brand-new assets from an indivisible
      // layer stack or video. Existing assets and committed image results are unaffected.
      if (atomicStart !== undefined && media.length && db.isOpen) {
        const last = atomicStart
        if (core.discard) {
          const fresh = db.prepare('SELECT 1 FROM media WHERE id=? AND owner=? AND rowid>?')
          for (const asset of media)
            if (fresh.get(asset.id, owner, last)) {
              try {
                await core.discard(owner, asset.id)
              } catch {
                /* Storage keeps its recovery record on failure. */
              }
            }
        } else
          transaction(db, () => {
            const discard = db.prepare('DELETE FROM media WHERE id=? AND owner=? AND rowid>?')
            for (const asset of media) discard.run(asset.id, owner, last)
          })
        media.length = 0
      }
      if (error instanceof RenderError) return { media, error: error.message }
      if (error instanceof Error && 'status' in error && error.status === 413) {
        return { media, error: '文件过大或媒体存储空间不足，请检查配额' }
      }
      if (error instanceof Error && 'status' in error) {
        if (error.status === 415) return { media, error: '媒体无法解码或格式不受支持，请检查返回的文件' }
        if (error.status === 503) return { media, error: '素材存储暂不可用，请检查存储服务并先核对用量' }
        if (error.status === 403) return { media, error: '当前账号已无权使用该渠道或素材，请检查授权' }
        if (error.status === 404) return { media, error: '找不到任务所需的渠道或参考图，请重新选择' }
      }
      return {
        media,
        error: isVideo
          ? '视频生成或保存失败，未自动重试；请先核对上游用量'
          : '生成或保存失败，请检查通道、参考图和存储空间',
      }
    }
  })
  db.exec(`CREATE TABLE IF NOT EXISTS job_batches (
    owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    batch TEXT NOT NULL, total INTEGER NOT NULL, PRIMARY KEY(owner,batch)) STRICT`)

  function projectFor(owner: string, project: unknown) {
    const parsed = id.safeParse(project)
    if (!parsed.success) throw httpError(400, '请指定项目')
    if (!db.prepare('SELECT 1 FROM projects WHERE owner=? AND id=?').get(owner, parsed.data)) {
      throw httpError(404, '项目不存在或无权访问')
    }
    return parsed.data
  }

  // One explicit request, not a persisted job: never replay a potentially billed description.
  const describing = new Map<string, AbortController>()
  app.post('/api/describe', async (req, res) => {
    const user = core.user(req)
    const owner = user.id
    const parsed = description.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请选择支持图像理解的文字模型和一张图片')
    if (describing.has(owner) || describing.size >= 4) throw httpError(429, '正在反推提示词，请稍后再提交')
    channels.getVision(user, parsed.data.channel, parsed.data.model)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    describing.set(owner, controller)
    res.once('close', cancel)
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
      const source = await load(owner, parsed.data.media)
      if (source.meta.mime.startsWith('video/')) throw httpError(400, '反推提示词只能使用图片，不能发送视频')
      const config = channels.forVision(owner, parsed.data.channel, parsed.data.model)
      const prompt = await describe({ ...config, source, signal }, send)
      res.json({ prompt })
    } catch (error) {
      recordAdminError(db, 'text', 'description_failed')
      throw error
    } finally {
      res.off('close', cancel)
      describing.delete(owner)
    }
  })

  app.get('/api/image-options', (req, res) => {
    core.user(req)
    const videoRelay = videoLinks?.options()
    res.json({
      allow8k: process.env.STUDIO_ALLOW_8K === '1',
      ...(videoRelay && { videoLinks: true, videoRelay }),
    })
  })

  function submit(
    user: User,
    input: JobInput,
    urls?: string[],
    relayRevision?: number,
  ): { job: Job; fresh: boolean } {
    const old = queue.replay(user.id, input.key)
    if (old) {
      if (JSON.stringify(old.input) !== JSON.stringify(input))
        throw httpError(409, '该任务标识已经用于其他生成参数')
      return { job: old, fresh: false }
    }
    const isVideo = input.action === 'video'
    const channel = isVideo ? channels.getVideo(user, input.channel) : channels.get(user, input.channel)
    const large = validate(channel, input, user.role === 'guest')
    const manual = isVideo && !!input.video?.linkCount
    const automatic = isVideo && !manual && input.refs.length > 0 && needsVideoLinks(channel)
    if (relayRevision !== undefined && !automatic) throw httpError(400, '当前任务不需要自动转发参考图')
    if (manual) {
      if (!urls || urls.length !== input.video?.linkCount)
        throw httpError(400, '此渠道要求每张参考图提供公网 HTTPS 直链。未提交，请核对图片顺序。')
      for (const url of urls) publicUrl(url)
    } else if (urls) throw httpError(400, '当前模型或站点不需要外部参考图直链，请刷新后核对配置')
    else if (automatic) {
      const relay = videoLinks?.options()
      if (!relay && !relayRevision)
        throw httpError(400, '该渠道只接受公网 HTTPS 参考图，未提交。请刷新并填写直链。')
      if (!relay || relay.revision !== relayRevision)
        throw httpError(409, '视频参考图设置已更新，未提交。请返回修改后重新确认。')
    }
    if (isVideo && !core.storeVideo) throw httpError(409, '视频存储暂不可用')
    const { pixels, bytes } = sizeOfInputs(core, user.id, input, channel)
    if (input.previous) {
      // A lineage link only. No opaque upstream conversation IDs or implicit media transfer.
      const previous = queue.get(user.id, input.previous)
      if (
        previous?.input.project !== input.project ||
        previous.status !== 'done' ||
        !previous.results.some((r) => r.media.some((m) => input.refs.includes(m.id)))
      ) {
        throw httpError(400, '请显式引用本项目上一任务的结果图片')
      }
    }
    const usage = db
      .prepare(
        `WITH queued AS (
          SELECT owner, (total-json_array_length(results)) *
            (CASE WHEN json_extract(input,'$.action')='video' THEN ${videoCost} ELSE 1 END) AS units
          FROM jobs WHERE status IN ('pending','running')
        ) SELECT sum(units) AS total, sum(units) FILTER (WHERE owner=?) AS own FROM queued`,
      )
      .get(user.id)!
    if (
      Number(usage.own) + (isVideo ? videoCost : input.count) > (user.role === 'guest' ? 8 : 32) ||
      Number(usage.total) + (isVideo ? videoCost : input.count) > 256
    ) {
      throw httpError(429, '排队任务过多，请稍后再提交')
    }
    // Only lightweight remote generations should fan out to the full site limit.
    // Local rendering, masks and input-heavy edits also consume local CPU or RAM.
    const cost = isVideo
      ? videoCost
      : input.tier === '8K' ||
          pixels > 64_000_000 ||
          (input.target && input.target.width * input.target.height > 16_777_216)
        ? 8
        : large ||
            input.target ||
            input.action === 'layers' ||
            input.action === 'svg' ||
            pixels > 24_000_000 ||
            bytes > 16 * MiB
          ? 4
          : channel.kind === 'preview' || input.action === 'mask' || pixels > 8_000_000 || bytes > 4 * MiB
            ? 2
            : 1
    const job = queue.enqueue(user.id, input, channel.model, cost, relayRevision)
    if (urls)
      linkInputs.set(job.id, { urls, timer: setTimeout(() => takeLinks(job.id), 15 * 60_000).unref() })
    return { job, fresh: true }
  }
  const oneJob = recipe.extend({
    videoRelayRevision: z.int().positive().optional(),
    videoReferenceUrls: z.array(z.string().trim().min(1).max(8192)).min(1).max(16).optional(),
  })
  app.post('/api/jobs', (req, res) => {
    const user = core.user(req)
    const parsed = oneJob.safeParse(req.body)
    if (!parsed.success && req.body?.action === 'video')
      throw httpError(400, '请检查视频参数并确认可能产生的费用')
    if (!parsed.success)
      throw httpError(400, '请检查生成参数：最多 15 张成图、16 张参考图、5 个前景和 8000 字提示词')
    const { videoReferenceUrls, videoRelayRevision, ...input } = parsed.data
    if (input.key.startsWith('group:')) throw httpError(400, '请使用独立任务标识')
    projectFor(user.id, input.project)
    const { job, fresh } = submit(user, input, videoReferenceUrls, videoRelayRevision)
    res.status(fresh ? 202 : 200).json(job)
  })

  // enqueue only schedules work on the next turn. Validate and insert the whole
  // selection inside one synchronous transaction, before any billable request.
  app.post('/api/jobs/batch', (req, res) => {
    const user = core.user(req),
      parsed = batch.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请确认 1–16 个生成框并检查参数')
    const { project, key, items } = parsed.data
    if (items.some((i) => i.action === 'video' || i.video !== undefined || i.videoConfirmed !== undefined))
      throw httpError(400, '视频生成必须单独提交，不能使用批量任务')
    if (
      key.length > 90 ||
      items.some((i) => i.action !== 'create' || !i.sources.length || i.previous) ||
      new Set(items.map((i) => i.sources[0])).size !== items.length
    )
      throw httpError(400, '批量任务只能包含不同的生成框')
    projectFor(user.id, project)
    const old = db
      .prepare('SELECT project,total FROM job_batches WHERE owner=? AND batch=?')
      .get(user.id, key)
    if (old && (old.project !== project || old.total !== items.length))
      throw httpError(409, '批次标识与原始任务不一致')
    const jobs = transaction(db, () => {
      if (!old)
        db.prepare('INSERT INTO job_batches(owner,project,batch,total) VALUES(?,?,?,?)').run(
          user.id,
          project,
          key,
          items.length,
        )
      return items.map((row, i) => {
        const result = submit(user, recipe.parse({ ...row, key: `group:${key}:${i}`, project }))
        if (result.fresh === !!old) throw httpError(409, '批次状态有变化，请在生成记录中核对')
        return result.job
      })
    })
    res.status(old ? 200 : 202).json(jobs)
  })

  app.get('/api/jobs', (req, res) => {
    const owner = core.user(req).id
    res.json(queue.list(owner, projectFor(owner, req.query.project)))
  })

  app.get('/api/jobs/:id', (req, res) => {
    const job = queue.get(core.user(req).id, req.params.id)
    if (!job) throw httpError(404, '任务不存在或无权访问')
    res.json(job)
  })

  app.post('/api/jobs/:id/cancel', (req, res) => {
    const job = queue.cancel(core.user(req).id, req.params.id)
    if (!job) throw httpError(404, '任务不存在或无权访问')
    takeLinks(job.id)
    res.json(job)
  })

  function stop() {
    queue.stop()
    for (const id of linkInputs.keys()) takeLinks(id)
    for (const controller of describing.values()) controller.abort()
  }
  return { stop, channels, queue }
}
