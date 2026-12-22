import express, { type ErrorRequestHandler, type Express } from 'express'
import type { Core } from './core.ts'
import { installJobs } from './jobs.ts'
import { installLibrary } from './library.ts'
import { installMedia, mediaStorage } from './media.ts'
import { openStorage } from './persistence.ts'
import { installSessions } from './session.ts'
import { installStorage } from './storage.ts'
import { recordAdminError } from './admin-policy.ts'
import { installAdmin } from './admin.ts'
import { exchangeModelCatalog } from './transport.ts'
import { installMcp } from './mcp.ts'
import { installAccountSync } from './account-sync.ts'
import { createBusinessApi } from './business-api.ts'
import { createVideoRelay } from './video-relay.ts'

// Do not send parser exceptions (which can include passwords), SQLite errors or stacks.
const handleError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err?.status === 503 && err?.publicStorageError === true)
    return res.status(503).json({ error: '对象存储暂不可用，请稍后重试' })
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) return res.status(500).json({ error: '服务内部错误' })
  if (err.type || err instanceof URIError || err instanceof SyntaxError) {
    const error = status === 413 ? '请求内容过大' : '请求格式或编码不正确'
    return res.status(status).json({ error })
  }
  res.status(status).json({ error: err.message || '请求失败' })
}

export function createApp(dir: string): { app: Express; core: Core; close: () => void } {
  const app = express()
  app.disable('x-powered-by')
  app.disable('etag')
  // Opt in only behind a local proxy which replaces X-Forwarded-* headers.
  if (process.env.STUDIO_TRUST_PROXY === 'loopback') app.set('trust proxy', 'loopback')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    })
    next()
  })

  const storage = openStorage(dir)
  const { db } = storage
  let relay: ReturnType<typeof createVideoRelay> | undefined
  try {
    const media = mediaStorage(db, storage.key)
    const videoLinks = createVideoRelay(db, process.env.STUDIO_VIDEO_PUBLIC_ORIGIN)
    relay = videoLinks
    videoLinks.install(app)
    // Only this exact transport uses Bearer auth. Token management remains behind the web session.
    const transport = express.Router()
    app.use('/api/mcp', transport)
    const { routes, user, invoke } = createBusinessApi(installSessions(app, db))
    const core: Core = { ...storage, user, ...media }
    installMedia(app, core)
    app.use('/api/account/preferences', express.json({ limit: '4kb', inflate: false }))
    installAccountSync(routes, core)
    app.use('/api', express.json({ limit: '2mb', inflate: false }))
    installMcp(app, transport, core, invoke)
    installLibrary(routes, core)
    const jobs = installJobs(routes, core, undefined, videoLinks)
    installAdmin(routes, core, { ...jobs, sendCatalog: exchangeModelCatalog })
    installStorage(routes, core)
    videoLinks.admin(routes, user)
    app.use(routes)
    app.use((_req, res) => res.status(404).json({ error: '接口不存在' }))
    const report: ErrorRequestHandler = (err, _req, _res, next) => {
      if (!err?.status || err.status >= 500) recordAdminError(db, 'server', 'internal')
      next(err)
    }
    app.use(report)
    app.use(handleError)

    function close() {
      if (!db.isOpen) return
      jobs.stop()
      videoLinks.close()
      db.close()
    }
    return { app, core, close }
  } catch (error) {
    relay?.close()
    db.close()
    throw error
  }
}
