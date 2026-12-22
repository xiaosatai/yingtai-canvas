import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { createApp } from '../../server/src/app.ts'
import { lanAccess } from '../../client/lan-access.ts'

export function needsAdmin(dir) {
  const file = join(dir, 'studio.sqlite')
  if (!existsSync(file)) return true
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return !db.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").get()
  } finally {
    db.close()
  }
}

// Both portable builds reserve loopback before starting a job queue or touching the database.
export async function serve({ dir, www, port = 17425, setup, nic }) {
  const local = '127.0.0.1'
  const web = express()
  web.disable('x-powered-by')
  const servers = []
  let ready = false
  let studio
  const stop = async () => {
    ready = false
    await Promise.all(servers.map((s) => new Promise((done) => s.close(done))))
    studio?.close()
  }
  const listen = async (ip, allow) => {
    const server = createServer((req, res) => {
      if (!ready) return res.writeHead(503).end()
      if (!allow(req.socket.remoteAddress, req.headers.host)) return res.writeHead(403).end()
      for (const name of Object.keys(req.headers))
        if (name === 'forwarded' || name.startsWith('x-forwarded-')) delete req.headers[name]
      web(req, res)
    })
    server.listen({ host: ip, port, exclusive: true })
    await once(server, 'listening')
    servers.push(server)
    port = server.address().port
    return `http://${ip}:${port}/`
  }
  try {
    const url = await listen(local, (peer, host) => peer === local && host === `${local}:${port}`)
    if (!existsSync(join(www, 'index.html'))) throw Error('没有找到网页，请完整解压部署包。')
    const first = needsAdmin(dir)
    if (first) {
      const { name, password } = await setup()
      process.env.STUDIO_ADMIN_NAME = name
      process.env.STUDIO_ADMIN_PASSWORD = password
    } else {
      delete process.env.STUDIO_ADMIN_NAME
      delete process.env.STUDIO_ADMIN_PASSWORD
    }
    try {
      studio = createApp(dir)
    } finally {
      delete process.env.STUDIO_ADMIN_NAME
      delete process.env.STUDIO_ADMIN_PASSWORD
    }
    if (first) studio.core.db.exec('UPDATE studio_policy SET registration=0 WHERE id=1')
    web.use((req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) return studio.app(req, res)
      res.set({
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      })
      next()
    })
    web.use(express.static(www, { dotfiles: 'ignore', redirect: false, cacheControl: false }))
    web.use((_req, res) => res.sendStatus(404))
    web.use((_err, _req, res, _next) => res.sendStatus(400))
    let lan
    if (nic) {
      const allow = lanAccess(nic.address, nic.prefix, port)
      if (!allow) throw Error('网卡不是受支持的私有子网。')
      lan = await listen(nic.address, allow)
    }
    ready = true
    return { url, lan, stop, first }
  } catch (error) {
    await stop()
    throw error
  }
}
