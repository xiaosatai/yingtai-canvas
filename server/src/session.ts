import { createHash, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import express, { type Express, type Request, type Response } from 'express'
import type { User } from '../../shared/types.ts'
import { accountEnabled, initAdminPolicy, registrationEnabled } from './admin-policy.ts'
import { httpError, type Core } from './core.ts'
import { transaction } from './persistence.ts'
import { installBrandDisplay } from './branding.ts'

const lifetime = 30 * 86400_000
const cookie = 'studio_session'
const kdf = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

export function accountName(input: unknown) {
  const name = typeof input === 'string' ? input.normalize('NFKC').trim() : ''
  if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(name)) {
    throw httpError(400, '账号需为 2–32 个字母、汉字、数字、下划线、点或短横线')
  }
  return { name, identity: name.toLowerCase() }
}

export function validPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw httpError(400, '密码长度需为 8–128 个字符')
  }
  return password
}

function credentials(input: { name?: unknown; password?: unknown } | undefined) {
  return { ...accountName(input?.name), password: validPassword(input?.password) }
}

let hashing = 0
async function derive(password: string, salt: string) {
  if (hashing >= 4) throw httpError(429, '密码验证繁忙，请稍后再试')
  hashing++
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, kdf, (err, result) => (err ? reject(err) : resolve(result)))
    })
  } finally {
    hashing--
  }
}

export async function hashPassword(value: unknown) {
  const password = validPassword(value)
  const salt = randomBytes(16).toString('hex')
  const hash = await derive(password, salt)
  return `${salt}:${hash.toString('hex')}`
}

export async function verifyPassword(password: string, saved?: string | null) {
  const [salt, expected] = saved?.split(':') ?? [randomBytes(16).toString('hex'), '']
  const actual = await derive(password, salt)
  const bytes = Buffer.from(expected ?? '', 'hex')
  return bytes.length === actual.length && timingSafeEqual(actual, bytes)
}

function bootstrapAdmin(db: DatabaseSync) {
  const { STUDIO_ADMIN_NAME: name, STUDIO_ADMIN_PASSWORD: password } = process.env
  if (!name && !password) return
  if (!name || !password) throw new Error('请成对设置 STUDIO_ADMIN_NAME 和 STUDIO_ADMIN_PASSWORD')
  const account = credentials({ name, password })
  const existing = db.prepare('SELECT role FROM users WHERE identity=?').get(account.identity)
  // Bootstrap is not a password reset or a promotion mechanism.
  if (existing?.role === 'admin') return
  if (existing) throw new Error('管理员账号已被普通用户占用，请改用其他名称')
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 32, kdf).toString('hex')
  db.prepare(`INSERT INTO users(id,name,role,identity,password,created) VALUES(?,?,'admin',?,?,?)`).run(
    randomUUID(),
    account.name,
    account.identity,
    `${salt}:${hash}`,
    Date.now(),
  )
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function beginSession(db: DatabaseSync, owner: string, previous?: string) {
  const token = randomBytes(32).toString('base64url')
  if (previous) db.prepare('DELETE FROM sessions WHERE digest=?').run(previous)
  db.prepare('INSERT INTO sessions(digest,owner,expires) VALUES(?,?,?)').run(
    digest(token),
    owner,
    Date.now() + lifetime,
  )
  return token
}

/** Fixed windows are per app, with no timers or unbounded per-account keys. */
export function rateLimit() {
  const counters = new Map<string, number>()
  let reset = 0
  return (req: Request, res: Response, group: string, limit: number) => {
    const now = Date.now()
    if (now >= reset) {
      counters.clear()
      reset = now + 60_000
    }
    const key = `${group}:${req.ip}`
    const count = counters.get(key) ?? 0
    if (count >= limit || (count === 0 && counters.size >= 50_000)) {
      res.set('Retry-After', String(Math.ceil((reset - now) / 1000)))
      throw httpError(429, '请求过于频繁，请稍后再试')
    }
    counters.set(key, count + 1)
  }
}

export function installSessions(app: Express, db: DatabaseSync): Core['user'] {
  const configured = process.env.STUDIO_ORIGIN ? new URL(process.env.STUDIO_ORIGIN) : undefined
  if (
    configured &&
    (!['https:', 'http:'].includes(configured.protocol) || configured.href !== `${configured.origin}/`)
  ) {
    throw new Error('STUDIO_ORIGIN 必须是仅包含协议、域名和可选端口的 HTTP(S) 地址')
  }
  const origin = configured?.origin
  const secure = process.env.STUDIO_COOKIE_SECURE === '1' || origin?.startsWith('https://')
  const cookieOptions = (req: Request) => ({
    httpOnly: true,
    path: '/api',
    sameSite: 'lax' as const,
    secure: secure || req.secure,
  })
  const setCookie = (req: Request, res: Response, token: string) => {
    res.cookie(cookie, token, { ...cookieOptions(req), maxAge: lifetime })
  }
  const current = new WeakMap<Request, { user: User; digest: string }>()
  function user(req: Request): User {
    const session = current.get(req)
    const account = session && (lookup.get(session.digest, Date.now()) as User | undefined)
    if (!account) throw httpError(401, '会话已过期，请刷新页面')
    return account
  }
  const throttle = rateLimit()
  const json = express.json({ limit: '4kb', inflate: false })

  initAdminPolicy(db)
  bootstrapAdmin(db)
  let nextCleanup = 0
  function expireGuests() {
    const now = Date.now()
    if (now < nextCleanup) return
    transaction(db, () => {
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
      db.prepare(
        `DELETE FROM users WHERE role='guest' AND created<=?
        AND NOT EXISTS(SELECT 1 FROM sessions WHERE owner=users.id)`,
      ).run(now - lifetime)
    })
    nextCleanup = now + 86400_000
  }
  expireGuests()

  const lookup = db.prepare(`SELECT u.id,u.name,u.role FROM sessions s JOIN users u ON u.id=s.owner
    WHERE s.digest=? AND s.expires>? AND NOT EXISTS(SELECT 1 FROM disabled_users d WHERE d.owner=u.id)`)
  app.use('/api', (req, res, next) => {
    const suppliedOrigin = req.get('origin')
    const site = req.get('sec-fetch-site')
    if (
      (suppliedOrigin && suppliedOrigin !== (origin ?? `${req.protocol}://${req.get('host')}`)) ||
      (site && site !== 'same-origin' && site !== 'none')
    ) {
      throw httpError(403, '只接受同源请求')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.get('x-studio') !== '1') throw httpError(403, '缺少写入请求标识')
      throttle(req, res, 'write', 300)
    }
    const token = req.get('cookie')?.match(/(?:^|;\s*)studio_session=([\w-]{43})(?:;|$)/)?.[1]
    if (token) {
      const hash = digest(token)
      const account = lookup.get(hash, Date.now()) as User | undefined
      if (account) current.set(req, { user: account, digest: hash })
    }
    next()
  })

  app.get('/api/me', (req, res) => {
    const session = current.get(req)
    if (session) return res.json(session.user)
    throttle(req, res, 'guest', 20)
    expireGuests()
    const guest: User = { id: randomUUID(), name: '访客', role: 'guest' }
    const token = transaction(db, () => {
      db.prepare('INSERT INTO users(id,name,role,created) VALUES(?,?,?,?)').run(
        guest.id,
        guest.name,
        guest.role,
        Date.now(),
      )
      return beginSession(db, guest.id)
    })
    setCookie(req, res, token)
    res.json(guest)
  })

  app.get('/api/registration', (_req, res) => res.json({ enabled: registrationEnabled(db) }))

  app.post('/api/login', json, async (req, res) => {
    throttle(req, res, 'login', 15)
    const { identity, password } = credentials(req.body)
    const account = db.prepare('SELECT id,name,role,password FROM users WHERE identity=?').get(identity) as
      (User & { password: string }) | undefined
    // Still run the KDF when the account does not exist.
    const verified = await verifyPassword(password, account?.password)
    if (!account || !verified) {
      throw httpError(401, '账号或密码不正确')
    }
    const token = transaction(db, () => {
      // A password reset, rename or disabling may have won the race with the KDF.
      const fresh = db.prepare('SELECT id,password FROM users WHERE identity=?').get(identity)
      if (
        fresh?.id !== account.id ||
        fresh.password !== account.password ||
        !accountEnabled(db, account.id)
      ) {
        throw httpError(401, '账号或密码不正确')
      }
      return beginSession(db, account.id, current.get(req)?.digest)
    })
    setCookie(req, res, token)
    res.json({ id: account.id, name: account.name, role: account.role })
  })

  // Branding may be requested concurrently with /me, before the first guest cookie exists.
  installBrandDisplay(app, db)
  // Only /me creates a guest. In particular, missing media cookies never create users.
  app.use('/api', (req, _res, next) => {
    user(req)
    next()
  })
  app.post('/api/media', (req, res, next) => {
    throttle(req, res, 'upload', user(req).role === 'guest' ? 30 : 90)
    next()
  })
  app.post('/api/register', json, async (req, res) => {
    throttle(req, res, 'register', 8)
    const guest = user(req)
    if (guest.role !== 'guest') throw httpError(409, '请先退出当前账号')
    if (!registrationEnabled(db)) throw httpError(403, '暂不开放自助注册，请联系管理员创建账户')
    const { name, identity, password } = credentials(req.body)
    const hash = await hashPassword(password)
    const token = transaction(db, () => {
      if (!registrationEnabled(db)) throw httpError(403, '暂不开放自助注册，请联系管理员创建账户')
      // Recheck after the async KDF: a concurrent login/logout may have revoked the guest.
      const previous = current.get(req)!.digest
      if (!lookup.get(previous, Date.now())) throw httpError(401, '会话已失效')
      const updated = db
        .prepare(
          `UPDATE OR IGNORE users SET name=?,identity=?,password=?,role='member'
        WHERE id=? AND role='guest'`,
        )
        .run(name, identity, hash, guest.id)
      if (!updated.changes) throw httpError(409, '账号已被使用')
      db.prepare('DELETE FROM sessions WHERE owner=?').run(guest.id)
      return beginSession(db, guest.id)
    })
    setCookie(req, res, token)
    res.json({ id: guest.id, name, role: 'member' })
  })
  app.post('/api/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE digest=?').run(current.get(req)!.digest)
    res.clearCookie(cookie, cookieOptions(req)).status(204).end()
  })
  return user
}
