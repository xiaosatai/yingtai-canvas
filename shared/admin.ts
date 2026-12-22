import type { Channel, User } from './types.ts'

export type AdminUser = User & { disabled: boolean; created: number }
export type AdminPage<T> = { items: T[]; more: boolean }

export type SharedAccess = { enabled: boolean; passcodeRequired: boolean; authorized: boolean }
export type SharedChannel = Pick<Channel, 'id' | 'name' | 'kind' | 'model' | 'modelType' | 'videoProfile'> & {
  enabled: boolean
  ownerName: string
  group: string
  supportsNativeBanana?: boolean
}
export type SharedSettings = Omit<SharedAccess, 'authorized'> & { channels: SharedChannel[] }
export type SharedCatalog = { models: string[]; truncated: boolean }

export const MAX_CONCURRENCY = 128
export type QueueSettings = { concurrency: number; timeoutSeconds: number; paused: boolean }
export type QueueState = QueueSettings & {
  projects: number
  media: number
  jobs: number
  running: number
  waiting: number
  active: number
}

export type AdminJob = {
  id: string
  ownerName: string
  model: string
  modelType: 'image' | 'video'
  progress?: number
  status: 'running' | 'pending'
  created: number
  total: number
  finished: number
}

export type AuditAction =
  | 'user.create'
  | 'user.rename'
  | 'user.disable'
  | 'user.restore'
  | 'user.reset-password'
  | 'registration.update'
  | 'branding.update'
  | 'shared.update'
  | 'shared.passcode'
  | 'shared.grant'
  | 'channel.create'
  | 'channel.delete'
  | 'channel.update'
  | 'queue.update'
  | 'job.cancel'
  | `storage.${string}`

export type AdminAudit = {
  id: number
  created: number
  actorName: string
  action: AuditAction
  targetType: string
  targetId: string | null
  success: boolean
}

export type AdminError = {
  id: string
  created: number
  source: 'generation' | 'text' | 'storage' | 'server'
  message: string
  jobId: string | null
  index: number | null
}
