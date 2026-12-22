import type { DatabaseSync } from 'node:sqlite'
import type { Request } from 'express'
import type { Media, User } from '../../shared/types.ts'

/** Shared by the HTTP routes and the background job runner. */
export type Core = {
  db: DatabaseSync
  dir: string
  key: Buffer
  user(req: Request): User
  store(uid: string, data: Buffer, name: string, origin?: 'generated' | 'derived'): Promise<Media>
  storeVideo?(uid: string, data: Buffer, name: string): Promise<Media>
  read(uid: string, id: string): { meta: Media; data: Buffer }
  load?(uid: string, id: string, variant?: 'original' | 'thumb'): Promise<{ meta: Media; data: Buffer }>
  discard?(uid: string, id: string): Promise<void>
}

/** Only use messages which may be returned to the browser. */
export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}
