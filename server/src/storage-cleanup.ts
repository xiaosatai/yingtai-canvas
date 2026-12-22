import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { cleanupConfirmation, type CleanupPreview, type CleanupRun } from '../../shared/storage.ts'
import { httpError } from './core.ts'
import { transaction } from './persistence.ts'

type Candidate = { id: string; owner: string }
type Remove = (owner: string, id: string) => Promise<boolean>
const batchSize = 50
const previewLifetime = 5 * 60_000

function hasJobs(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get())
}

export function mediaIsReferenced(db: DatabaseSync, owner: string, id: string) {
  const project = db
    .prepare(
      `SELECT 1 FROM projects p, json_each(p.scene,'$.items') i
    WHERE p.owner=? AND (json_extract(i.value,'$.media')=? OR json_extract(i.value,'$.generation.mask')=?
    OR json_extract(i.value,'$.retype.source')=? OR EXISTS (
      SELECT 1 FROM json_each(i.value,'$.generation.refs') WHERE value=?
    )) LIMIT 1`,
    )
    .get(owner, id, id, id, id)
  if (project) return true
  if (!hasJobs(db)) return false
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM jobs j WHERE j.owner=? AND j.status IN ('pending','running')
    AND (json_extract(j.input,'$.mask')=? OR EXISTS (SELECT 1 FROM json_each(j.input,'$.refs') WHERE value=?)
    OR EXISTS (SELECT 1 FROM json_each(j.results) r, json_each(r.value,'$.media') m
      WHERE json_extract(m.value,'$.id')=?)) LIMIT 1`,
      )
      .get(owner, id, id, id),
  )
}

export function initStorageCleanup(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS storage_cleanup (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, cutoff INTEGER NOT NULL,
    expires INTEGER NOT NULL, candidates TEXT NOT NULL, count INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('preview','running','done','interrupted')),
    deleted INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS storage_cleanup_recent ON storage_cleanup(status,created);`)
}

export function makeStorageCleanup(db: DatabaseSync, remove: Remove) {
  // The application has one storage controller per database. Do not replay a partially completed confirmation.
  db.prepare("UPDATE storage_cleanup SET status='interrupted' WHERE status='running'").run()
  function preview(owner: string, days: 7 | 30): CleanupPreview {
    const now = Date.now()
    const cutoff = now - days * 86400_000
    const expires = now + previewLifetime
    const legacy = hasJobs(db)
      ? `OR (l.id IS NULL AND EXISTS (SELECT 1 FROM jobs j, json_each(j.results) r,
          json_each(r.value,'$.media') result
          WHERE j.owner=m.owner AND json_extract(result.value,'$.id')=m.id))`
      : ''
    const eligible = db
      .prepare(
        `SELECT m.id AS id,m.owner AS owner,m.bytes AS bytes,m.created AS created,
        CASE WHEN l.profile IS NULL THEN 'local' WHEN c.id IS NULL THEN 'object' ELSE 'dual' END backend
      FROM media m LEFT JOIN storage_media l ON l.id=m.id LEFT JOIN media_content c ON c.id=m.id
      WHERE m.created<? AND (l.origin='generated' ${legacy})
      UNION ALL
      SELECT l.id,l.owner,0 AS bytes,l.created,'retained' AS backend FROM storage_media l
      LEFT JOIN media m ON m.id=l.id WHERE m.id IS NULL AND l.profile IS NOT NULL
      AND (l.state='retired' OR (l.state='ready' AND l.created<?) OR (l.state='pending' AND l.created<?))
       ORDER BY 4,1`,
      )
      .iterate(cutoff, cutoff, now - 86400_000)
    let bytes = 0,
      localCount = 0,
      objectCount = 0,
      retainedCount = 0,
      protectedCount = 0,
      more = false
    const candidates: Candidate[] = []
    for (const row of eligible) {
      const id = String(row.id),
        uid = String(row.owner)
      if (row.backend !== 'retained' && mediaIsReferenced(db, uid, id)) {
        protectedCount++
        continue
      }
      if (candidates.length >= batchSize) {
        more = true
        break
      }
      candidates.push({ id, owner: uid })
      bytes += Number(row.bytes)
      if (row.backend === 'local' || row.backend === 'dual') localCount++
      if (row.backend === 'object' || row.backend === 'dual') objectCount++
      if (row.backend === 'retained') retainedCount++
    }
    db.prepare("DELETE FROM storage_cleanup WHERE status='preview' AND (expires<=? OR owner=?)").run(
      now,
      owner,
    )
    const id = randomUUID()
    db.prepare(
      `INSERT INTO storage_cleanup(id,owner,created,cutoff,expires,candidates,count,status)
      VALUES(?,?,?,?,?,?,?,'preview')`,
    ).run(id, owner, now, cutoff, expires, JSON.stringify(candidates), candidates.length)
    return {
      id,
      count: candidates.length,
      bytes,
      localCount,
      objectCount,
      retainedCount,
      protectedCount,
      cutoff,
      expires,
      more,
    }
  }

  function view(id?: string) {
    const base = `SELECT id,status,created,count,deleted,failed,skipped FROM storage_cleanup WHERE status!='preview'`
    if (id) return db.prepare(`${base} AND id=?`).get(id) as CleanupRun | undefined
    return db.prepare(`${base} ORDER BY created DESC LIMIT 10`).all() as CleanupRun[]
  }

  function start(owner: string, id: string, confirmation: string, audit: () => void) {
    if (confirmation !== cleanupConfirmation) throw httpError(400, `请输入「${cleanupConfirmation}」`)
    const candidates = transaction(db, () => {
      if (db.prepare("SELECT 1 FROM storage_cleanup WHERE status='running'").get()) {
        throw httpError(409, '已有清理正在进行，请稍后查看结果')
      }
      const row = db
        .prepare(
          "SELECT candidates,count FROM storage_cleanup WHERE id=? AND owner=? AND status='preview' AND expires>?",
        )
        .get(id, owner, Date.now())
      if (!row) throw httpError(409, '清理预览无效或已过期，请重新预览')
      if (!row.count) throw httpError(400, '没有可清理的图片、视频或残留对象')
      db.prepare("UPDATE storage_cleanup SET status='running' WHERE id=?").run(id)
      audit()
      return JSON.parse(String(row.candidates)) as Candidate[]
    })
    const result = view(id) as CleanupRun
    void execute(id, candidates)
    return result
  }

  async function execute(id: string, candidates: Candidate[]) {
    try {
      const report = db.prepare(
        'UPDATE storage_cleanup SET deleted=deleted+?,failed=failed+?,skipped=skipped+? WHERE id=?',
      )
      for (const { owner, id: media } of candidates) {
        if (!db.isOpen) return
        let outcome: 'deleted' | 'failed' | 'skipped'
        try {
          outcome = (await remove(owner, media)) ? 'deleted' : 'skipped'
        } catch {
          outcome = 'failed'
        }
        if (!db.isOpen) return
        report.run(
          Number(outcome === 'deleted'),
          Number(outcome === 'failed'),
          Number(outcome === 'skipped'),
          id,
        )
      }
      db.prepare("UPDATE storage_cleanup SET status='done',candidates='[]' WHERE id=?").run(id)
      db.prepare(
        `DELETE FROM storage_cleanup WHERE status IN ('done','interrupted') AND id NOT IN (
        SELECT id FROM storage_cleanup WHERE status IN ('done','interrupted') ORDER BY created DESC LIMIT 100
      )`,
      ).run()
    } catch {
      if (db.isOpen) db.prepare("UPDATE storage_cleanup SET status='interrupted' WHERE id=?").run(id)
    }
  }

  return { preview, start, view }
}
