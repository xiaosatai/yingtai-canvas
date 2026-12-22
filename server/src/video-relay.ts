import { createHash, randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import type { Express, Request } from 'express'
import sharp from 'sharp'
import { z } from 'zod'
import type { VideoRelayMode, VideoRelayView } from '../../shared/video-relay.ts'
import { recordAdminAudit } from './admin-policy.ts'
import { httpError, type Core } from './core.ts'
import { httpsObjectTransport, type ObjectTransport } from './object-store.ts'
import { transaction } from './persistence.ts'
import { storageSystem } from './storage.ts'
import { RenderError } from './transport.ts'
import { createVideoLinks, httpsOrigin, publicRelayIp, type VideoLease } from './video-links.ts'
import { videoRelayObjects } from './video-relay-objects.ts'

const revision = z.int().positive()
const update = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('manual'), revision }),
  z.strictObject({ mode: z.literal('inherit'), revision }),
  z.strictObject({ mode: z.literal('origin'), origin: z.string().trim().min(1).max(300), revision }),
  z.strictObject({ mode: z.literal('object'), profileId: z.uuid(), revision }),
])
type Saved = Pick<VideoRelayView, 'revision' | 'verifiedAt' | 'profileId'> & {
  mode: VideoRelayMode | 'inherit'
  origin: string | null
  environmentStamp: string | null
}
const stale = () => httpError(409, '视频参考图设置已变更，请刷新后重新确认')

function serverAddresses() {
  const ips = new Set<string>()
  for (const group of Object.values(networkInterfaces()))
    for (const nic of group ?? [])
      if (nic.family === 'IPv4' && !nic.internal && !nic.address.startsWith('169.254.')) ips.add(nic.address)
  return [...ips].map((address) => ({ address, public: publicRelayIp(address) }))
}

// A new challenge per check: a generic HTTP 200, cached file or unrelated website cannot pass.
const challenge = () =>
  sharp(randomBytes(16 * 16 * 3), { raw: { width: 16, height: 16, channels: 3 } })
    .jpeg()
    .toBuffer()

export function createVideoRelay(
  db: DatabaseSync,
  environment?: string,
  readPublic: ObjectTransport = httpsObjectTransport,
) {
  const env = environment ? httpsOrigin(environment) : ''
  const stamp = env ? createHash('sha256').update(env).digest('hex') : null
  storageSystem(db)
  const memory = createVideoLinks(undefined, true)
  const objects = videoRelayObjects(db)
  const saved = db.prepare('SELECT * FROM video_relay WHERE id=1')
  const profiles = db.prepare('SELECT id,name,verifiedAt FROM storage_profiles ORDER BY rowid')
  const profileVersion = db.prepare(
    'SELECT revision FROM storage_profiles WHERE id=? AND verifiedAt IS NOT NULL',
  )
  // A changed deployment setting invalidates confirmations made for the previous destination.
  db.prepare(
    `UPDATE video_relay SET environmentStamp=?,verifiedAt=NULL,revision=revision+1
    WHERE mode='inherit' AND environmentStamp IS NOT ?`,
  ).run(stamp, stamp)
  let checking = false
  let closed = false

  function current() {
    const row = saved.get() as Saved
    const inherited = row.mode === 'inherit'
    const mode: VideoRelayMode = row.mode === 'inherit' ? (env ? 'origin' : 'manual') : row.mode
    return {
      mode,
      revision: row.revision,
      origin: inherited ? env : (row.origin ?? ''),
      profileId: row.profileId,
      verifiedAt: row.verifiedAt,
      inherited: inherited && !!env,
    }
  }

  function view(): VideoRelayView {
    return {
      ...current(),
      hasEnvironment: !!env,
      addresses: serverAddresses(),
      profiles: profiles
        .all()
        .map(({ id, name, verifiedAt }) => ({ id: String(id), name: String(name), verified: !!verifiedAt })),
      pendingCleanup: objects.pending(),
    }
  }

  async function checkOrigin(origin: string, signal: AbortSignal) {
    const image = await challenge()
    const lease = memory.publish([image], signal, origin)
    try {
      const url = new URL(lease.urls[0])
      const result = await readPublic({
        url,
        method: 'GET',
        headers: { host: url.host },
        maxBytes: image.length,
      })
      if (result.status !== 200 || !result.data.equals(image)) throw new Error()
    } catch {
      throw new RenderError('未能回读临时测试图，请检查公网 HTTPS 证书、443 端口、回环访问和图片路径反向代理')
    } finally {
      lease.release()
    }
  }

  async function checkBucket(profileId: string, signal: AbortSignal, check?: () => void) {
    const sample = await challenge()
    check?.()
    const lease = await objects.upload(profileId, [sample], signal)
    if (!(await lease.release()))
      throw new RenderError('临时测试图删除失败，操作已停止。请检查对象存储删除权限。')
    return lease.revision
  }

  function admin(routes: Express, user: Core['user']) {
    const path = '/api/admin/video-relay'
    const authorize = (req: Request) => {
      const actor = user(req)
      if (actor.role !== 'admin') throw httpError(403, '只有管理员可以设置视频参考图转发')
      return actor
    }
    routes.get(path, (req, res) => {
      authorize(req)
      res.json(view())
    })
    routes.put(path, async (req, res) => {
      const actor = authorize(req)
      const parsed = update.safeParse(req.body)
      if (!parsed.success) throw httpError(400, '请检查视频参考图转发方式、地址和配置')
      const input = parsed.data
      if (input.revision !== current().revision) throw stale()
      if (checking) throw httpError(429, '正在验证视频参考图设置，请稍后再试')
      if (input.mode === 'inherit' && !env) throw httpError(400, '服务器未指定默认 HTTPS 入口')
      const origin =
        input.mode === 'origin' ? httpsOrigin(input.origin) : input.mode === 'inherit' ? env : null
      const profileId = input.mode === 'object' ? input.profileId : null
      let testedRevision: number | undefined
      checking = true
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        if (origin) await checkOrigin(origin, controller.signal)
        if (profileId) testedRevision = await checkBucket(profileId, controller.signal)
        if (closed || controller.signal.aborted) return
        if (authorize(req).id !== actor.id) throw httpError(403, '管理员身份已改变')
        transaction(db, () => {
          if (
            input.revision !== current().revision ||
            (profileId && profileVersion.get(profileId)?.revision !== testedRevision)
          )
            throw stale()
          db.prepare(
            `UPDATE video_relay SET mode=?,origin=?,profileId=?,revision=revision+1,verifiedAt=?,environmentStamp=? WHERE id=1`,
          ).run(
            input.mode,
            input.mode === 'origin' ? origin : null,
            profileId,
            input.mode === 'manual' ? null : Date.now(),
            input.mode === 'inherit' ? stamp : null,
          )
          recordAdminAudit(db, actor, 'storage.video-relay', 'storage', input.mode)
        })
        res.json(view())
      } finally {
        res.off('close', abort)
        checking = false
      }
    })
  }

  function options() {
    const { mode, revision } = current()
    return mode === 'manual' ? undefined : { mode, revision }
  }

  // Never redirect a queued or still-being-prepared reference to a newly selected destination.
  async function publish(images: Buffer[], signal: AbortSignal, revision?: number): Promise<VideoLease> {
    const selected = current()
    function check() {
      if (closed || signal.aborted || !revision || revision !== current().revision)
        throw new RenderError('视频参考图转发设置已变更，未提交。请重新确认。')
    }
    check()
    if (selected.mode === 'origin') {
      await checkOrigin(selected.origin, signal)
      check()
      return memory.publish(images, signal, selected.origin)
    }
    if (selected.mode === 'object' && selected.profileId) {
      // Fail closed if a bucket became public or lost cleanup permissions after setup.
      const tested = await checkBucket(selected.profileId, signal, check)
      check()
      if (profileVersion.get(selected.profileId)?.revision !== tested)
        throw new RenderError('存储配置已更新，未提交。请重新确认。')
      const lease = await objects.upload(selected.profileId, images, signal, check)
      try {
        check()
        return { urls: lease.urls, release: () => void lease.release() }
      } catch (e) {
        void lease.release()
        throw e
      }
    }
    throw new RenderError('参考图自动转发已关闭，未提交。请重新确认。')
  }

  return {
    install: memory.install,
    admin,
    options,
    publish,
    close() {
      closed = true
      objects.close()
      memory.close()
    },
  }
}
