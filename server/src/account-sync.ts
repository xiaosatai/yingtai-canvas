import express, { type Express, type Request } from 'express'
import { z } from 'zod'
import { themes, type AccountPreferences, type Theme } from '../../shared/account-sync.ts'
import type { Drawing } from '../../shared/types.ts'
import { httpError, type Core } from './core.ts'
import { drawing } from './library.ts'
import { transaction } from './persistence.ts'

export const preferencePatch = z
  .strictObject({
    lastProject: z.uuid().nullable().optional(),
    theme: z.enum(themes).nullable().optional(),
    drawing: drawing.strict().nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)

export function installAccountSync(app: Express, { db, user }: Core) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_preferences (
    owner TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    last_project TEXT REFERENCES projects(id) ON DELETE SET NULL,
    theme TEXT, drawing TEXT
  ) STRICT`)
  const get = db.prepare('SELECT last_project,theme,drawing FROM account_preferences WHERE owner=?')
  const own = db.prepare('SELECT 1 FROM projects WHERE id=? AND owner=?')
  const write = db.prepare(`INSERT INTO account_preferences(owner,last_project,theme,drawing)
    VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
    last_project=excluded.last_project,theme=excluded.theme,drawing=excluded.drawing`)
  const body = express.json({ limit: '4kb', inflate: false })
  const path = '/api/account/preferences'

  function owner(req: Request) {
    const signedIn = user(req)
    if (signedIn.role === 'guest') throw httpError(403, '请登录正式账号后同步偏好')
    // If a different tab changed the shared cookie, reject requests from the old workspace.
    if (req.get('x-studio-account') !== signedIn.id) throw httpError(409, '登录账号已变更，请刷新页面')
    return signedIn.id
  }
  function preferences(id: string): AccountPreferences {
    const row = get.get(id)
    return {
      ...(row?.last_project ? { lastProject: String(row.last_project) } : {}),
      ...(row?.theme ? { theme: row.theme as Theme } : {}),
      ...(row?.drawing ? { drawing: JSON.parse(String(row.drawing)) as Drawing } : {}),
    }
  }

  app.get(path, (req, res) => res.json(preferences(owner(req))))
  app.patch(path, body, (req, res) => {
    const id = owner(req)
    const parsed = preferencePatch.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请检查画板与偏好设置')
    const changes = parsed.data
    res.json(
      transaction(db, () => {
        if (changes.lastProject && !own.get(changes.lastProject, id)) throw httpError(404, '项目不存在')
        const next = { ...preferences(id), ...changes }
        write.run(
          id,
          next.lastProject ?? null,
          next.theme ?? null,
          next.drawing ? JSON.stringify(next.drawing) : null,
        )
        return preferences(id)
      }),
    )
  })
}
