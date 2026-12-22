import type { Express, Request } from 'express'
import sharp from 'sharp'
import { z } from 'zod'
import { defaultBranding, maxLogoBytes, nameProblem, type Branding } from '../../shared/branding.ts'
import { recordAdminAudit } from './admin-policy.ts'
import { httpError, type Core } from './core.ts'
import { transaction } from './persistence.ts'

const change = z.strictObject({
  revision: z.int().nonnegative(),
  name: z.string().max(128),
  // Omitted: keep current bytes. null: restore the built-in icon.
  logo: z.string().nullable().optional(),
})

async function normalizeLogo(value: string) {
  const invalid = () => httpError(400, '请上传有效的静态 PNG、JPEG 或 WebP 图片，最多 1600 万像素')
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value)
  if (!match) throw invalid()
  const data = Buffer.from(match[2], 'base64')
  if (data.length > maxLogoBytes) throw httpError(413, 'Logo 文件不能超过 1 MB')
  if (data.toString('base64') !== match[2]) throw invalid()
  const signature =
    match[1] === 'png'
      ? data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : match[1] === 'jpeg'
        ? data.subarray(0, 3).toString('hex') === 'ffd8ff'
        : data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
  if (!signature) throw invalid()
  try {
    const image = sharp(data, { limitInputPixels: 16_000_000, failOn: 'error' })
    const info = await image.metadata()
    if (info.format !== match[1] || (info.pages ?? 1) !== 1) throw invalid()
    const png = await image
      .autoOrient()
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
    if (info.hasAlpha && (await sharp(png).stats()).channels.at(-1)?.max === 0) throw invalid()
    return png
  } catch {
    throw invalid()
  }
}

function view(db: Core['db']): Branding {
  const row = db
    .prepare('SELECT name, revision, logo IS NOT NULL AS custom FROM studio_branding WHERE id=1')
    .get()!
  return {
    name: String(row.name),
    revision: Number(row.revision),
    logo: row.custom ? `/api/branding/logo?v=${row.revision}` : null,
  }
}

// Public site identity is deliberately separate from private artwork, ownership and cleanup.
export function installBrandDisplay(app: Express, db: Core['db']) {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_branding (
    id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL, logo BLOB, revision INTEGER NOT NULL
  ) STRICT`)
  db.prepare('INSERT OR IGNORE INTO studio_branding(id,name,revision) VALUES(1,?,0)').run(
    defaultBranding.name,
  )
  app.get('/api/branding', (_req, res) => res.json(view(db)))
  app.get('/api/branding/logo', (_req, res) => {
    const data = db.prepare('SELECT logo FROM studio_branding WHERE id=1').get()?.logo
    if (!(data instanceof Uint8Array)) throw httpError(404, '尚未设置站点 Logo')
    res.type('image/png').send(Buffer.from(data))
  })
}

export function installBranding(
  app: Express,
  { db }: Core,
  admin: (req: Request) => ReturnType<Core['user']>,
) {
  app.get('/api/admin/branding', (_req, res) => res.json(view(db)))
  app.put('/api/admin/branding', async (req, res) => {
    const parsed = change.safeParse(req.body)
    if (!parsed.success) throw httpError(400, '请检查站点名称、Logo 和配置版本')
    const { name, logo, revision } = parsed.data
    const problem = nameProblem(name)
    if (problem) throw httpError(400, problem)
    const normalized = typeof logo === 'string' ? await normalizeLogo(logo) : logo
    const updated = transaction(db, () => {
      const actor = admin(req)
      const brand = view(db)
      if (brand.revision !== revision) throw httpError(409, '站点品牌已被其他管理员更新，请刷新设置后再修改')
      if (name.trim() === brand.name && (normalized === undefined || (normalized === null && !brand.logo)))
        return brand
      db.prepare(
        `UPDATE studio_branding SET name=?, logo=CASE WHEN ? THEN ? ELSE logo END,
        revision=revision+1 WHERE id=1`,
      ).run(name.trim(), Number(normalized !== undefined), normalized ?? null)
      recordAdminAudit(db, actor, 'branding.update', 'branding')
      return view(db)
    })
    res.json(updated)
  })
}
