import { randomUUID } from 'node:crypto'
import type { Express, Request } from 'express'
import { z } from 'zod'
import { MAX_CONCURRENCY } from '../../shared/admin.ts'
import type { AdminUser, SharedSettings } from '../../shared/admin.ts'
import { auditPage, recordAdminAudit, registrationEnabled, sharingPolicy } from './admin-policy.ts'
import type { installChannels } from './channels.ts'
import { httpError, type Core } from './core.ts'
import { transaction } from './persistence.ts'
import type { createQueue } from './queue.ts'
import { accountName, hashPassword, rateLimit } from './session.ts'
import { installBranding } from './branding.ts'

const enabled = z.strictObject({ enabled: z.boolean() })
const password = z.string().min(8).max(128)
const concurrency = z.int().min(1).max(MAX_CONCURRENCY)
const queueSettings = z.strictObject({
  concurrency,
  timeoutSeconds: z.int().min(30).max(360),
  paused: z.boolean(),
})
const createAccount = z.strictObject({ name: z.string().max(128), password })
const updateAccount = z.union([
  z.strictObject({ name: z.string().max(128) }),
  z.strictObject({ disabled: z.boolean() }),
])
const uuid = z.uuid()
const pageQuery = z.object({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.int().min(1).max(100))
    .optional(),
  offset: z
    .string()
    .regex(/^\d{1,6}$/)
    .transform(Number)
    .pipe(z.int().min(0).max(100_000))
    .optional(),
})
const userQuery = pageQuery.extend({ q: z.string().max(64).optional() })
const jobsQuery = pageQuery.extend({ modelType: z.enum(['image', 'video']).optional() })
const errorQuery = pageQuery.extend({
  source: z.enum(['generation', 'text', 'storage', 'server']).optional(),
  jobId: uuid.optional(),
})
// An unsaved channel draft is never persisted, so only the protocol, address and key
// are accepted; the key never leaves the request as a URL or response field.
const catalogDraft = z.strictObject({
  kind: z.enum(['openai', 'gemini']),
  url: z.string().trim().min(1).max(1024),
  secret: z
    .string()
    .trim()
    .max(2048)
    .regex(/^[!-~]+$/),
})

function validated<T>(schema: z.ZodType<T>, input: unknown, message = '请求参数无效'): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw httpError(400, message)
  return parsed.data
}

export function installAdmin(
  app: Express,
  core: Core,
  {
    channels,
    queue,
    sendCatalog,
  }: {
    channels: ReturnType<typeof installChannels>
    queue: ReturnType<typeof createQueue>
    sendCatalog?: Parameters<ReturnType<typeof installChannels>['sharedCatalog']>[3]
  },
) {
  const { db } = core
  const throttle = rateLimit()

  function admin(req: Request) {
    const user = core.user(req)
    if (user.role !== 'admin') throw httpError(403, '只有管理员可以访问管理控制台')
    return user
  }
  app.use('/api/admin', (req, _res, next) => {
    admin(req)
    next()
  })
  installBranding(app, core, admin)

  const selectAccounts = `SELECT u.id,u.name,u.role,u.created,d.owner IS NOT NULL AS disabled
    FROM users u LEFT JOIN disabled_users d ON u.id=d.owner WHERE u.role<>'guest'`
  type AccountRow = Omit<AdminUser, 'disabled'> & { disabled: number }
  const viewAccount = (row: AccountRow): AdminUser => ({ ...row, disabled: row.disabled === 1 })
  function account(id: string) {
    const row = db.prepare(`${selectAccounts} AND u.id=?`).get(id) as AccountRow | undefined
    if (!row) throw httpError(404, '账户不存在')
    return viewAccount(row)
  }
  function manageable(id: string) {
    const user = account(id)
    // Deployment administrators are deliberately outside the delegated account-management surface.
    if (user.role === 'admin') throw httpError(403, '部署管理员账户不能在控制台修改')
    return user
  }
  function sessionReset(id: string) {
    db.prepare('DELETE FROM sessions WHERE owner=?').run(id)
    db.prepare('DELETE FROM shared_grants WHERE owner=?').run(id)
  }

  app.get('/api/admin/users', (req, res) => {
    const { q = '', limit = 25, offset = 0 } = validated(userQuery, req.query)
    const term = q.normalize('NFKC').trim().toLowerCase()
    const rows = db
      .prepare(
        `${selectAccounts} AND (instr(u.identity,?)>0 OR ?='')
      ORDER BY u.created DESC,u.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(term, term, limit + 1, offset) as AccountRow[]
    res.json({ items: rows.slice(0, limit).map(viewAccount), more: rows.length > limit })
  })

  app.post('/api/admin/users', async (req, res) => {
    const input = validated(createAccount, req.body, '请检查账户名称和初始密码（8–128 个字符）')
    const { name, identity } = accountName(input.name)
    const hash = await hashPassword(input.password)
    const created = transaction(db, () => {
      const actor = admin(req)
      const id = randomUUID()
      const result = db
        .prepare(
          `INSERT INTO users(id,name,role,identity,password,created)
        VALUES(?,?,'member',?,?,?) ON CONFLICT(identity) DO NOTHING`,
        )
        .run(id, name, identity, hash, Date.now())
      if (!result.changes) throw httpError(409, '账号已被使用')
      recordAdminAudit(db, actor, 'user.create', 'user', id)
      return account(id)
    })
    res.status(201).json(created)
  })

  app.patch('/api/admin/users/:id', (req, res) => {
    const actor = admin(req)
    const id = validated(uuid, req.params.id, '账户不存在')
    const input = validated(updateAccount, req.body)
    const changed = transaction(db, () => {
      const user = manageable(id)
      if ('name' in input) {
        const { name, identity } = accountName(input.name)
        if (user.name !== name) {
          const updated = db
            .prepare('UPDATE OR IGNORE users SET name=?,identity=? WHERE id=?')
            .run(name, identity, id)
          if (!updated.changes) throw httpError(409, '账号已被使用')
          recordAdminAudit(db, actor, 'user.rename', 'user', id)
        }
      } else if (input.disabled !== user.disabled) {
        if (input.disabled) {
          db.prepare('INSERT INTO disabled_users(owner) VALUES(?)').run(id)
          sessionReset(id)
          db.prepare(
            `UPDATE jobs SET status='cancelled',updated=? WHERE owner=?
            AND status IN ('pending','running')`,
          ).run(Date.now(), id)
        } else {
          db.prepare('DELETE FROM disabled_users WHERE owner=?').run(id)
        }
        recordAdminAudit(db, actor, input.disabled ? 'user.disable' : 'user.restore', 'user', id)
      }
      return account(id)
    })
    if (changed.disabled) queue.abortDisabled(id)
    res.json(changed)
  })

  app.post('/api/admin/users/:id/reset-password', async (req, res) => {
    const id = validated(uuid, req.params.id, '账户不存在')
    const input = validated(z.strictObject({ password }), req.body, '新密码长度需为 8–128 个字符')
    manageable(id)
    const hash = await hashPassword(input.password)
    transaction(db, () => {
      const actor = admin(req)
      manageable(id)
      db.prepare('UPDATE users SET password=? WHERE id=?').run(hash, id)
      sessionReset(id)
      recordAdminAudit(db, actor, 'user.reset-password', 'user', id)
    })
    res.status(204).end()
  })

  app.get('/api/admin/registration', (_req, res) => res.json({ enabled: registrationEnabled(db) }))
  app.put('/api/admin/registration', (req, res) => {
    const actor = admin(req)
    const input = validated(enabled, req.body)
    transaction(db, () => {
      if (input.enabled === registrationEnabled(db)) return
      db.prepare('UPDATE studio_policy SET registration=? WHERE id=1').run(Number(input.enabled))
      recordAdminAudit(db, actor, 'registration.update', 'registration', input.enabled ? 'open' : 'closed')
    })
    res.json(input)
  })

  function sharedSettings(): SharedSettings {
    const policy = sharingPolicy(db)
    return {
      enabled: policy.enabled,
      passcodeRequired: Boolean(policy.hash),
      channels: channels.sharedList(),
    }
  }
  app.get('/api/admin/shared', (_req, res) => res.json(sharedSettings()))
  app.put('/api/admin/shared', (req, res) => {
    const actor = admin(req)
    const input = validated(enabled, req.body)
    transaction(db, () => {
      if (input.enabled === sharingPolicy(db).enabled) return
      db.prepare('UPDATE studio_policy SET sharing=? WHERE id=1').run(Number(input.enabled))
      recordAdminAudit(db, actor, 'shared.update', 'shared', input.enabled ? 'open' : 'closed')
    })
    res.json(sharedSettings())
  })
  app.put('/api/admin/shared/passcode', async (req, res) => {
    const input = validated(
      z.strictObject({ passcode: password.nullable() }),
      req.body,
      '通行码长度需为 8–128 个字符',
    )
    const hash = input.passcode === null ? null : await hashPassword(input.passcode)
    transaction(db, () => {
      const actor = admin(req)
      db.prepare('UPDATE studio_policy SET passcode_hash=?,access_version=access_version+1 WHERE id=1').run(
        hash,
      )
      db.exec('DELETE FROM shared_grants')
      recordAdminAudit(db, actor, 'shared.passcode', 'shared', hash ? 'required' : 'removed')
    })
    res.json(sharedSettings())
  })
  app.patch('/api/admin/shared/channels/:id', (req, res) => {
    const input = validated(enabled, req.body)
    channels.setSharedChannel(admin(req), validated(uuid, req.params.id), input.enabled)
    res.json(sharedSettings())
  })
  app.delete('/api/admin/shared/channels/:id', (req, res) => {
    channels.remove(admin(req), validated(uuid, req.params.id), true)
    res.status(204).end()
  })
  app.post('/api/admin/shared/channels/:id/catalog', async (req, res) => {
    const actor = admin(req)
    throttle(req, res, 'admin-catalog', 5)
    if (!sendCatalog) throw httpError(404, '当前服务未启用模型目录，请手动填写模型 ID')
    const id = validated(uuid, req.params.id)
    const directory = await channels.sharedCatalog(actor, id, AbortSignal.timeout(12_000), sendCatalog)
    admin(req)
    res.json(directory)
  })
  // Probe the model directory of a channel that has not been saved. Nothing is written:
  // the credential only travels as an allow-listed header through the shared transport.
  app.post('/api/admin/channels/catalog', async (req, res) => {
    admin(req)
    throttle(req, res, 'admin-draft-catalog', 5)
    if (!sendCatalog) throw httpError(404, '当前服务未启用模型目录，请手动填写模型 ID')
    const input = validated(catalogDraft, req.body, '请检查接口类型、API 地址和密钥')
    const directory = await channels.draftCatalog(
      input.kind,
      input.url,
      input.secret,
      AbortSignal.timeout(12_000),
      sendCatalog,
    )
    admin(req)
    res.json(directory)
  })
  app.post('/api/admin/shared/channels/:id/models', (req, res) => {
    const input = validated(z.strictObject({ models: z.unknown() }), req.body)
    channels.bindSharedModels(admin(req), validated(uuid, req.params.id), input.models)
    res.status(201).json(sharedSettings())
  })

  // Backwards-compatible management overview and concurrency-only write.
  app.get('/api/admin', (_req, res) => res.json(queue.overview()))
  app.put('/api/admin', (req, res) => {
    const actor = admin(req)
    const input = validated(
      z.strictObject({ concurrency }),
      req.body,
      `并发数必须为 1 至 ${MAX_CONCURRENCY} 的整数`,
    )
    transaction(db, () => {
      queue.setConcurrency(input.concurrency)
      recordAdminAudit(db, actor, 'queue.update', 'queue')
    })
    res.json(queue.overview())
  })
  app.get('/api/admin/queue', (_req, res) => res.json(queue.state()))
  app.put('/api/admin/queue', (req, res) => {
    const actor = admin(req)
    const input = validated(
      queueSettings,
      req.body,
      `并发数须为 1–${MAX_CONCURRENCY} 的整数，超时须为 30–360 秒`,
    )
    transaction(db, () => {
      queue.setSettings(input)
      recordAdminAudit(db, actor, 'queue.update', 'queue')
    })
    res.json(queue.state())
  })
  app.get('/api/admin/queue/jobs', (req, res) => {
    const { limit = 20, offset = 0, modelType } = validated(jobsQuery, req.query)
    res.json(queue.jobsPage(limit, offset, modelType))
  })
  app.post('/api/admin/queue/jobs/:id/cancel', (req, res) => {
    const actor = admin(req)
    const id = validated(uuid, req.params.id)
    transaction(db, () => {
      const job = db.prepare('SELECT owner,status FROM jobs WHERE id=?').get(id)
      if (!job) throw httpError(404, '任务不存在')
      if (job.status !== 'pending' && job.status !== 'running')
        throw httpError(409, '任务已经结束，请刷新列表')
      queue.cancel(String(job.owner), id)
      recordAdminAudit(db, actor, 'job.cancel', 'job', id)
    })
    res.status(204).end()
  })
  app.get('/api/admin/audit-events', (req, res) => {
    const { limit = 25, offset = 0 } = validated(pageQuery, req.query)
    res.json(auditPage(db, limit, offset))
  })
  app.get('/api/admin/errors', (req, res) => {
    const { limit = 25, offset = 0, source, jobId } = validated(errorQuery, req.query)
    res.json(queue.errorPage(limit, offset, source ?? null, jobId ?? null))
  })
  app.get('/api/admin/errors/:id', (req, res) => {
    if (!/^(?:event:\d{1,18}|job:[\da-f-]{36}:\d{1,2})$/i.test(req.params.id))
      throw httpError(404, '错误记录不存在')
    const error = queue.errorDetail(req.params.id)
    if (!error) throw httpError(404, '错误记录不存在')
    res.json(error)
  })
}
