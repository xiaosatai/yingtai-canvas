export const storageModes = ['local', 'hybrid', 'object', 'dual'] as const
export type StorageMode = (typeof storageModes)[number]
export const storageProviders = ['oss', 's3', 'rains3', 'obs'] as const
export type StorageProvider = (typeof storageProviders)[number]
export type ObjectConfig = {
  provider: StorageProvider
  endpoint: string
  region: string
  bucket: string
  prefix: string
  virtualHosted: boolean
}
export type ProfileInput = ObjectConfig & {
  name: string
  revision?: number
  accessKey?: string
  secretKey?: string
  sessionToken?: string
  clearSessionToken?: boolean
}
export type StorageProfile = ObjectConfig & {
  id: string
  name: string
  revision: number
  hasSessionToken: boolean
  verifiedAt: number | null
  mediaCount: number
  retainedCount: number
}
export type StorageSettings = { mode: StorageMode; activeProfileId: string | null; revision: number }
export type StorageView = StorageSettings & {
  profiles: StorageProfile[]
  media: { backend: 'local' | 'object' | 'dual'; count: number; bytes: number }[]
  availableBytes: number | null
  thresholdBytes: number
}
export type ProbeResult = { uploadMs: number; downloadMs: number }
export const cleanupConfirmation = '确认清理'
export type CleanupPreview = {
  id: string
  count: number
  bytes: number
  localCount: number
  objectCount: number
  retainedCount: number
  protectedCount: number
  cutoff: number
  expires: number
  more: boolean
}
export type CleanupRun = {
  id: string
  status: 'running' | 'done' | 'interrupted'
  created: number
  count: number
  deleted: number
  failed: number
  skipped: number
}
