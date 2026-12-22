import { createHash, randomBytes, randomUUID } from 'node:crypto'
import express, { type Express, type Request, type Router } from 'express'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { AgentIssue, AgentKey, AgentChanges } from '../../shared/mcp.ts'
import { type Core, httpError } from './core.ts'
import { rateLimit } from './session.ts'
import { createBoardServer } from './mcp-tools.ts'
import { registerAccountTools } from './agent-account.ts'
import type { Invoke } from './business-api.ts'
import type { User } from '../../shared/types.ts'

const basic = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  access: z.enum(['read', 'edit']),
  days: z.union([z.literal(1), z.literal(7), z.literal(30)]),
})
const issue = z.union([
  basic,
  basic.extend({
    access: z.literal('full'),
    account: z.uuid(),
    role: z.enum(['member', 'admin']),
    confirmed: z.literal(true),
  }),
])
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
type Grant = { id: string; owner: string; project: string; access: AgentKey['access']; role?: User['role'] }

function checkOrigin(req: Request, origin?: URL) {
  const host = req.get('host')?.toLowerCase() ?? ''
  const site = req.get('sec-fetch-site')
  const source = req.get('origin')
  if (origin ? host !== origin.host : !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host))
    throw httpError(403, 'MCP 仅允许本机或已配置的站点域名')
  if (
    (source && source !== (origin?.origin ?? `${req.protocol}://${host}`)) ||
    (site && site !== 'same-origin' && site !== 'none')
  )
    throw httpError(403, '不允许跨站调用')
  if (req.originalUrl.includes('?')) throw httpError(400, '请通过 Authorization 请求头连接')
}

export function installMcp(app: Express, transport: Router, core: Core, invoke: Invoke) {
  const { db } = core
  const origin = process.env.STUDIO_ORIGIN ? new URL(process.env.STUDIO_ORIGIN) : undefined
  const throttle = rateLimit()
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_keys (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      digest TEXT UNIQUE NOT NULL, name TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','edit')),
      created INTEGER NOT NULL, expires INTEGER NOT NULL, last_used INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mcp_project ON mcp_keys(owner, project, expires);
    CREATE TABLE IF NOT EXISTS mcp_accounts (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project TEXT REFERENCES projects(id) ON DELETE SET NULL, role TEXT NOT NULL CHECK(role IN ('member','admin')),
      digest TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, last_used INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mcp_account_expiry ON mcp_accounts(owner,expires);
    CREATE TRIGGER IF NOT EXISTS agent_account_disable AFTER INSERT ON disabled_users
      BEGIN DELETE FROM mcp_accounts WHERE owner=NEW.owner; END;
    CREATE TRIGGER IF NOT EXISTS agent_account_reset AFTER UPDATE OF password,role ON users
      WHEN OLD.password IS NOT NEW.password OR OLD.role IS NOT NEW.role
      BEGIN DELETE FROM mcp_accounts WHERE owner=NEW.id; END;
    CREATE TABLE IF NOT EXISTS mcp_jobs (
      project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mcp_updates (
      project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, base INTEGER NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS mcp_on_disable AFTER INSERT ON disabled_users
      BEGIN DELETE FROM mcp_keys WHERE owner=NEW.owner; END;
    CREATE TRIGGER IF NOT EXISTS mcp_on_password AFTER UPDATE OF password ON users
      WHEN OLD.password IS NOT NEW.password BEGIN DELETE FROM mcp_keys WHERE owner=NEW.id; END;
  `)

  const owns = db.prepare('SELECT rev FROM projects WHERE owner=? AND id=?')
  function scope(req: Request) {
    const user = core.user(req)
    if (user.role === 'guest') throw httpError(403, '请登录后管理 Agent 连接')
    const project = String(req.params.project)
    const row = owns.get(user.id, project)
    if (!row) throw httpError(404, '画板不存在')
    return { owner: user.id, project, rev: Number(row.rev) }
  }
  const base = '/api/projects/:project/mcp-keys'
  const list = db.prepare(`SELECT id,name,access,created,expires,last_used AS lastUsed FROM mcp_keys
    WHERE owner=? AND project=? AND expires>? ORDER BY created DESC`)
  const accounts = db.prepare(
    `SELECT id,name,'full' AS access,role='admin' AS admin,created,expires,last_used AS lastUsed FROM mcp_accounts WHERE owner=? AND expires>? ORDER BY created DESC`,
  )
  app.get(base, (req, res) => {
    const { owner, project } = scope(req)
    const now = Date.now()
    res.json([
      ...accounts.all(owner, now).map((r) => ({ ...r, admin: !!r.admin })),
      ...list.all(owner, project, now),
    ])
  })
  app.post(base, (req, res) => {
    const { owner, project } = scope(req)
    throttle(req, res, 'issue-agent', 12)
    const parsed = issue.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请检查连接名称、访问权限和有效期')
    const { name, access, days } = parsed.data
    const created = Date.now()
    db.prepare('DELETE FROM mcp_keys WHERE owner=? AND expires<=?').run(owner, created)
    db.prepare('DELETE FROM mcp_accounts WHERE owner=? AND expires<=?').run(owner, created)
    if (parsed.data.access === 'full') {
      if (parsed.data.account !== owner || parsed.data.role !== core.user(req).role)
        throw httpError(409, '账号或权限已变化，请重新确认授权')
      if (accounts.all(owner, created).length >= 10) throw httpError(409, '每个账号最多保留 10 个全权连接')
    } else if (list.all(owner, project, created).length >= 10)
      throw httpError(409, '每个画板最多保留 10 个连接，请先撤销不再使用的连接')
    const key: AgentKey = {
      id: randomUUID(),
      name,
      access,
      created,
      expires: created + days * 86400000,
      lastUsed: null,
    }
    const token = 'yt_mcp_' + randomBytes(32).toString('base64url')
    if (parsed.data.access === 'full') {
      key.admin = parsed.data.role === 'admin'
      db.prepare(
        `INSERT INTO mcp_accounts(id,owner,project,digest,name,role,created,expires) VALUES(?,?,?,?,?,?,?,?)`,
      ).run(key.id, owner, project, digest(token), name, parsed.data.role, created, key.expires)
    } else
      db.prepare(
        `INSERT INTO mcp_keys(id,owner,project,digest,name,access,created,expires) VALUES(?,?,?,?,?,?,?,?)`,
      ).run(key.id, owner, project, digest(token), name, access, created, key.expires)
    res.status(201).json({ key, token } satisfies AgentIssue)
  })
  app.delete(`${base}/:id`, (req, res) => {
    const { owner, project } = scope(req)
    const removed = db
      .prepare('DELETE FROM mcp_keys WHERE id=? AND owner=? AND project=?')
      .run(req.params.id, owner, project)
    if (
      !removed.changes &&
      !db.prepare('DELETE FROM mcp_accounts WHERE id=? AND owner=?').run(req.params.id, owner).changes
    )
      throw httpError(404, '连接不存在或已撤销')
    res.sendStatus(204)
  })
  const updates = db.prepare('SELECT base,revision FROM mcp_updates WHERE project=?')
  const editable = db.prepare(
    `SELECT 1 FROM mcp_keys WHERE owner=? AND project=? AND expires>? AND access='edit'`,
  )
  app.get('/api/projects/:project/mcp-updates', (req, res) => {
    const { owner, project, rev } = scope(req)
    const update = updates.get(project)
    const jobs = db.prepare('SELECT version FROM mcp_jobs WHERE project=?').get(project)
    res.json({
      watching: !!editable.get(owner, project, Date.now()) || !!accounts.get(owner, Date.now()),
      ...(jobs && { jobsVersion: Number(jobs.version) }),
      revision: rev,
      base: update?.revision === rev ? Number(update.base) : rev,
    } satisfies AgentChanges)
  })

  const resolveKey = db.prepare(`SELECT k.id,k.owner,k.project,k.access FROM mcp_keys k
    JOIN users u ON u.id=k.owner AND u.role IN ('member','admin')
    JOIN projects p ON p.id=k.project AND p.owner=k.owner
    WHERE k.digest=? AND k.expires>? AND NOT EXISTS (SELECT 1 FROM disabled_users WHERE owner=k.owner)`)
  const touch = db.prepare(
    'UPDATE mcp_keys SET last_used=? WHERE id=? AND (last_used IS NULL OR last_used<?)',
  )
  const resolveAccount =
    db.prepare(`SELECT k.id,k.owner,coalesce(k.project,'') AS project,'full' AS access,k.role FROM mcp_accounts k
    JOIN users u ON u.id=k.owner AND u.role=k.role WHERE k.digest=? AND k.expires>? AND NOT EXISTS(SELECT 1 FROM disabled_users WHERE owner=k.owner)`)
  const touchAccount = db.prepare(
    'UPDATE mcp_accounts SET last_used=? WHERE id=? AND (last_used IS NULL OR last_used<?)',
  )
  const authorized = new WeakMap<Request, { grant: Grant; valid: () => boolean }>()
  // A separate router before web sessions: neither cookies nor X-Studio grant tool access.
  transport.all('/', (req, res, next) => {
    checkOrigin(req, origin)
    if (req.method !== 'POST') return void res.set('Allow', 'POST').sendStatus(405)
    throttle(req, res, 'mcp', 240)
    const token = /^Bearer (yt_mcp_[\w-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
    const hash = token && digest(token)
    const grant = hash
      ? ((resolveKey.get(hash, Date.now()) ?? resolveAccount.get(hash, Date.now())) as Grant | undefined)
      : undefined
    if (!grant || !hash) {
      res.set('WWW-Authenticate', 'Bearer realm="studio-mcp"')
      throw httpError(401, '连接令牌无效、过期或已撤销')
    }
    const lookup = grant.access === 'full' ? resolveAccount : resolveKey
    authorized.set(req, { grant, valid: () => db.isOpen && lookup.get(hash, Date.now())?.id === grant.id })
    next()
  })
  let running = 0
  transport.post('/', express.json({ limit: '6mb', inflate: false }), async (req, res) => {
    const { grant, valid } = authorized.get(req)!
    if (!valid()) throw httpError(401, '连接已失效')
    if (!req.is('application/json')) throw httpError(415, 'MCP 需要 JSON 请求')
    if (Array.isArray(req.body)) throw httpError(400, '每次请发送一条 MCP 消息')
    if (running >= 8) throw httpError(429, 'Agent 请求过多，请稍后重试')
    const server = createBoardServer(core, grant, valid)
    const http = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    running++
    try {
      const now = Date.now()
      if (grant.access === 'full') registerAccountTools(server, core, grant, valid, invoke, req.ip ?? 'local')
      const last = grant.access === 'full' ? touchAccount : touch
      last.run(now, grant.id, now - 10000)
      await server.connect(http)
      await http.handleRequest(req, res, req.body)
    } finally {
      running--
      await server.close()
    }
  })
}
