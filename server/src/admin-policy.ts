import type { DatabaseSync } from 'node:sqlite'
import type { AdminAudit, AdminError, AuditAction } from '../../shared/admin.ts'
import type { User } from '../../shared/types.ts'

export function initAdminPolicy(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_policy (
      id INTEGER PRIMARY KEY CHECK(id=1), registration INTEGER NOT NULL DEFAULT 1,
      sharing INTEGER NOT NULL DEFAULT 1, passcode_hash TEXT, access_version INTEGER NOT NULL DEFAULT 0,
      queue_paused INTEGER NOT NULL DEFAULT 0, queue_timeout INTEGER NOT NULL DEFAULT 360
    ) STRICT;
    INSERT OR IGNORE INTO studio_policy(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS disabled_users (
      owner TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shared_grants (
      owner TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, version INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS disabled_channels (id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY, created INTEGER NOT NULL, actor_name TEXT NOT NULL,
      action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT, success INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS admin_runtime_errors (
      id INTEGER PRIMARY KEY, created INTEGER NOT NULL, source TEXT NOT NULL, code TEXT NOT NULL
    ) STRICT;
  `)
}

export function registrationEnabled(db: DatabaseSync) {
  return db.prepare('SELECT registration FROM studio_policy WHERE id=1').get()!.registration === 1
}

export function accountEnabled(db: DatabaseSync, owner: string) {
  return !db.prepare('SELECT 1 FROM disabled_users WHERE owner=?').get(owner)
}

export function sharingPolicy(db: DatabaseSync) {
  const row = db.prepare('SELECT sharing,passcode_hash,access_version FROM studio_policy WHERE id=1').get()!
  return {
    enabled: row.sharing === 1,
    hash: row.passcode_hash as string | null,
    version: Number(row.access_version),
  }
}

export function sharedAccess(db: DatabaseSync, user: User) {
  const { enabled, hash, version } = sharingPolicy(db)
  const authorized =
    enabled &&
    user.role !== 'guest' &&
    (user.role === 'admin' ||
      !hash ||
      Boolean(db.prepare('SELECT 1 FROM shared_grants WHERE owner=? AND version=?').get(user.id, version)))
  return { enabled, passcodeRequired: Boolean(hash), authorized }
}

export function queuePolicy(db: DatabaseSync) {
  const row = db.prepare('SELECT queue_paused,queue_timeout FROM studio_policy WHERE id=1').get()!
  return { paused: row.queue_paused === 1, timeoutSeconds: Number(row.queue_timeout) }
}

export function recordAdminAudit(
  db: DatabaseSync,
  actor: User,
  action: AuditAction,
  targetType: string,
  targetId?: string,
  success = true,
) {
  db.prepare(
    'INSERT INTO admin_audit(created,actor_name,action,target_type,target_id,success) VALUES(?,?,?,?,?,?)',
  ).run(Date.now(), actor.name, action, targetType, targetId ?? null, Number(success))
  db.exec('DELETE FROM admin_audit WHERE id <= (SELECT max(id)-10000 FROM admin_audit)')
}

export function auditPage(db: DatabaseSync, limit: number, offset: number) {
  const rows = db
    .prepare(
      `SELECT id,created,actor_name AS actorName,action,target_type AS targetType,
    target_id AS targetId,success FROM admin_audit ORDER BY id DESC LIMIT ? OFFSET ?`,
    )
    .all(limit + 1, offset) as (Omit<AdminAudit, 'success'> & { success: number })[]
  return {
    items: rows.slice(0, limit).map((r) => ({ ...r, success: Boolean(r.success) })),
    more: rows.length > limit,
  }
}

const runtimeErrors = {
  server: { internal: '服务内部错误' },
  storage: { operation_failed: '存储操作失败，请检查配置和权限' },
  text: {
    description_failed: '反推提示词失败，请检查渠道和图像',
    ocr_failed: '文字识别失败，请检查渠道、视觉模型或原图',
  },
} as const

export function recordAdminError<S extends keyof typeof runtimeErrors>(
  db: DatabaseSync,
  source: S,
  code: keyof (typeof runtimeErrors)[S],
) {
  // This is telemetry for operators, never a reason to alter the original response.
  // In particular it cannot persist arbitrary text or raw exceptions.
  if (!Object.hasOwn(runtimeErrors, source) || !Object.hasOwn(runtimeErrors[source], code)) return
  try {
    db.prepare('INSERT INTO admin_runtime_errors(created,source,code) VALUES(?,?,?)').run(
      Date.now(),
      source,
      String(code),
    )
    db.exec('DELETE FROM admin_runtime_errors WHERE id <= (SELECT max(id)-10000 FROM admin_runtime_errors)')
  } catch {
    // An already-failing request may not have a writable database.
  }
}

export function runtimeErrorMessage(source: AdminError['source'], code: string): string {
  if (source === 'generation') {
    if (code === 'timeout') return '生成超过等待上限，未自动重试；请先核对用量'
    if (code === 'restart') return '服务重启，任务中断；请先核对用量'
    return '生成未完成，请检查渠道、参考图或存储空间'
  }
  const messages: Record<string, string> = runtimeErrors[source]
  return messages && Object.hasOwn(messages, code) ? messages[code] : '操作未完成'
}
