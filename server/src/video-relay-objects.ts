import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { DatabaseSync } from 'node:sqlite'
import { recordAdminError } from './admin-policy.ts'
import { storageSystem } from './storage.ts'
import { RenderError } from './transport.ts'

const lifetime = 900_000
const retryDelay = 60_000
const cleanupBatch = 8
const maxObjects = 256

// A private object is not part of the gallery. Journal its random name *before* PUT, so a
// failed write response or process restart cannot orphan a blob or free its storage profile.
export function videoRelayObjects(db: DatabaseSync) {
  const store = storageSystem(db)
  const reserve = db.prepare(
    'INSERT INTO video_relay_objects(token,profileId,expires,retryAt) VALUES(?,?,?,?)',
  )
  const retire = db.prepare('UPDATE video_relay_objects SET expires=0,retryAt=? WHERE token=?')
  const forget = db.prepare('DELETE FROM video_relay_objects WHERE token=?')
  const due = db.prepare(
    'SELECT token,profileId FROM video_relay_objects WHERE retryAt<=? ORDER BY retryAt LIMIT ?',
  )
  const pending = db.prepare('SELECT count(*) AS n FROM video_relay_objects WHERE expires<=?')
  const count = db.prepare('SELECT count(*) AS n FROM video_relay_objects')
  const deleting = new Map<string, Promise<boolean>>()
  let closed = false

  function remove(profileId: string, token: string): Promise<boolean> {
    const active = deleting.get(token)
    if (active) return active
    if (closed || !db.isOpen) return Promise.resolve(false)
    const operation = Promise.resolve().then(async () => {
      try {
        if (closed || !db.isOpen) return false
        retire.run(Date.now() + retryDelay, token)
        await store.videoReferenceClient(profileId).client.remove(token)
        if (db.isOpen) forget.run(token)
        return true
      } catch {
        recordAdminError(db, 'storage', 'operation_failed')
        return false
      } finally {
        deleting.delete(token)
      }
    })
    deleting.set(token, operation)
    return operation
  }

  async function cleanup() {
    if (closed || !db.isOpen || deleting.size >= cleanupBatch) return
    const rows = due.all(Date.now(), cleanupBatch - deleting.size)
    await Promise.all(rows.map(({ token, profileId }) => remove(String(profileId), String(token))))
  }
  const sweep = () => void cleanup().catch(() => recordAdminError(db, 'storage', 'operation_failed'))
  const interval = setInterval(sweep, retryDelay).unref()
  const startup = setImmediate(sweep).unref()

  async function upload(profileId: string, images: Buffer[], signal: AbortSignal, validate?: () => void) {
    if (closed || signal.aborted) throw new RenderError('视频参考图转发已停止')
    if (!images.length || images.length > 16 || Number(count.get()!.n) + images.length > maxObjects)
      throw new RenderError('临时对象数量已达上限，请检查对象存储清理状态')
    const { client, revision } = store.videoReferenceClient(profileId)
    const tokens: string[] = []
    const urls: string[] = []
    let released: Promise<boolean> | undefined
    const release = () => {
      if (released) return released
      clearTimeout(timer)
      abort[Symbol.dispose]()
      // Limit deletion fan-out even for the largest multi-image batch.
      released = (async () => {
        let ok = true
        for (let i = 0; i < tokens.length; i += 4) {
          const deleted = await Promise.all(tokens.slice(i, i + 4).map((token) => remove(profileId, token)))
          if (deleted.includes(false)) ok = false
        }
        return ok
      })()
      return released
    }
    // During PUT/verification, defer deletion until the outstanding write settles. An abort
    // must not race an upload such that a successful DELETE is followed by a late PUT.
    let ready = false
    let cancelled = false
    const cancel = () => {
      cancelled = true
      if (ready) void release()
    }
    const timer = setTimeout(cancel, lifetime).unref()
    const abort = addAbortListener(signal, cancel)
    const check = () => {
      if (closed || cancelled || signal.aborted) throw new RenderError('视频参考图转发已停止')
      validate?.()
    }
    try {
      for (const image of images) {
        check()
        if (Number(count.get()!.n) >= maxObjects) throw new RenderError('临时对象数量已达上限')
        const token = randomBytes(32).toString('hex')
        const expires = Date.now() + lifetime
        reserve.run(token, profileId, expires, expires)
        tokens.push(token)
        await client.put(token, image)
        check()
        await client.verify(token, image)
        check()
        urls.push(client.signedUrl(token))
      }
      ready = true
      return { urls, release, revision }
    } catch (error) {
      await release()
      if (error instanceof RenderError) throw error
      throw new RenderError('未提交视频：临时图片上传或签名回读失败，请管理员检查私有存储权限和网络')
    }
  }

  return {
    upload,
    cleanup,
    pending: () => Number(pending.get(Date.now())!.n),
    close() {
      closed = true
      clearInterval(interval)
      clearImmediate(startup)
    },
  }
}
