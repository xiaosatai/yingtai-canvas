import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import express, { type Request, type Response } from 'express'
import { httpError, type Core } from './core.ts'
import type { User } from '../../shared/types.ts'

export type BusinessCall = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  body?: unknown
  query?: Record<string, string | number | undefined>
}
export type Invoke = (actor: () => User, ip: string, call: BusinessCall) => Promise<unknown>

// A single installation of the business handlers owns the queue, transaction
// boundaries, validators, rate limits and role checks for both transports.
// No listening socket or HTTP loopback. MCP supplies a typed operation, never
// a caller-provided route, header, cookie, access token or user identity.
export function createBusinessApi(session: Core['user']) {
  const routes = express()
  routes.disable('x-powered-by')
  routes.disable('etag')
  const delegated = new WeakMap<IncomingMessage, () => User>()
  const user = (req: Request) => delegated.get(req)?.() ?? session(req)
  const invoke: Invoke = (actor, ip, { method, path, body, query }) =>
    new Promise((resolve, reject) => {
      const signedIn = actor()
      if (!/^\/(?:[\w-]+\/)*[\w:-]+$/.test(path)) throw httpError(400, '操作标识无效')
      const limit = path === '/account/preferences' ? 4096 : 2 * 1024 * 1024
      if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > limit)
        throw httpError(413, '请求内容过大')
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, String(v))
      const socket = new Socket()
      const req = Object.assign(new IncomingMessage(socket), {
        method,
        url: `/api${path}${params.size ? '?' + params : ''}`,
        body,
      })
      if (path === '/account/preferences') req.headers['x-studio-account'] = signedIn.id
      Object.defineProperty(req, 'ip', { value: ip })
      delegated.set(req, actor)
      const res = new ServerResponse(req)
      const finish = (error?: unknown, value?: unknown) => {
        res.emit('close')
        socket.destroy()
        if (error) reject(error)
        else resolve(value)
      }
      // Only business JSON and 204 responses can be returned. Ignore HTTP headers.
      Object.assign(res, {
        json: (data: unknown) => finish(undefined, data),
        end: () => finish(undefined, { ok: true }),
      })
      routes(req as Request, res as Response, (err?: unknown) => finish(err ?? httpError(404, '操作不存在')))
    })
  return { routes, user, invoke }
}
