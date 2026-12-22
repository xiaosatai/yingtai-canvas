import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Never await inside a transaction: one synchronous connection serves all requests. */
export function transaction<T>(db: DatabaseSync, change: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = change()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function openStorage(directory: string) {
  const dir = resolve(directory)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'studio.sqlite')
  const keyFile = join(dir, 'channel.key')
  if (!existsSync(keyFile)) {
    // Regenerating the key beside an existing DB would strand encrypted channels.
    if (existsSync(file)) throw new Error('缺少 channel.key，请从同一份数据备份恢复密钥')
    writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 })
  }
  const key = readFileSync(keyFile)
  if (key.length !== 32) throw new Error('channel.key 长度无效')

  const db = new DatabaseSync(file)
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('guest','member','admin')),
        identity TEXT UNIQUE, password TEXT, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        digest TEXT PRIMARY KEY,
        owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
      CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(owner);

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL, scene TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS projects_recent ON projects(owner, updated DESC);
      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS prompts_recent ON prompts(owner, created DESC);

      CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        mime TEXT NOT NULL, created INTEGER NOT NULL, bytes INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS media_recent ON media(owner, created DESC);
      -- Keep BLOBs out of metadata scans. Insert all bytes and metadata atomically.
      CREATE TABLE IF NOT EXISTS media_content (
        id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
        thumb BLOB NOT NULL, original BLOB NOT NULL
      ) STRICT;
    `)
    return { dir, db, key }
  } catch (error) {
    db.close()
    throw error
  }
}
