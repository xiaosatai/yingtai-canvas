import type { Media, Project, Scene, Summary, User, Channel } from '../../shared/types.ts'
import type { ImageOptions } from '../../shared/video-relay.ts'
import type { AccountPreferences, AccountPreferencePatch } from '../../shared/account-sync.ts'
import { preferredProjectId } from './account-sync.ts'
import { uuid } from './uuid.ts'
export class RequestError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export function message(e: unknown) {
  return e instanceof Error ? e.message : '操作未完成，请重试'
}
export async function api<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const file = body instanceof Blob
  const res = await fetch('/api' + path, {
    method,
    headers: {
      'X-Studio': '1',
      ...(!file && body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: file ? body : JSON.stringify(body),
    cache: 'no-store',
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => null)
  if (!res.ok || data === null)
    throw new RequestError(res.status, data?.error || `暂时无法连接画板服务（${res.status}）`)
  return data as T
}
export const asset = (id: string, mode?: 'thumb' | 'download') =>
  '/api/media/' + encodeURIComponent(id) + (mode ? `?${mode}=1` : '')
export const upload = (file: Blob, name: string) =>
  api<Media>('/media', 'POST', file, { 'X-Name': encodeURIComponent(name), 'Content-Type': file.type })
export const create = (title: string, scene: Scene = { items: [] }) =>
  api<Project>('/projects', 'POST', { title, scene })
export const listProjects = () => api<Summary[]>('/projects')
export const getProject = (id: string) => api<Project>('/projects/' + encodeURIComponent(id))
export const putProject = ({ id, rev, title, scene }: Project) =>
  api<Project>('/projects/' + id, 'PUT', { rev, title, scene })
const preferencePath = '/account/preferences'
const accountHeader = (id: string) => ({ 'X-Studio-Account': id })
export const getAccountPreferences = (user: User) =>
  user.role === 'guest'
    ? Promise.resolve<AccountPreferences>({})
    : api<AccountPreferences>(preferencePath, 'GET', undefined, accountHeader(user.id))

const preferenceWrites = new Map<string, Promise<AccountPreferences>>()
export function saveAccountPreferences(user: User, patch: AccountPreferencePatch) {
  if (user.role === 'guest') return Promise.resolve<AccountPreferences>({})
  // Workspaces remount on project changes. Serialize requests across remounts, including after failures.
  const before = preferenceWrites.get(user.id)
  const next = (before ? before.catch(() => undefined) : Promise.resolve()).then(() =>
    api<AccountPreferences>(preferencePath, 'PATCH', patch, accountHeader(user.id)),
  )
  preferenceWrites.set(user.id, next)
  function remove() {
    if (preferenceWrites.get(user.id) === next) preferenceWrites.delete(user.id)
  }
  void next.then(remove, remove)
  return next
}
export const sampleMedia: Media[] = [
  ['ocean', '归帆'],
  ['hills', '远山'],
  ['sun', '暮林'],
].map(([key, name], i) => ({
  id: `sample-${key}`,
  name: name + '.webp',
  width: 1440,
  height: i === 0 ? 1280 : 840,
  mime: 'image/webp',
  created: 0,
}))
export function sampleScene(): Scene {
  return {
    items: sampleMedia.map(({ name, id }, i) => ({
      name: name.split('.')[0],
      id: uuid(),
      media: id,
      x: i ? 590 : 0,
      y: i === 2 ? 264 : 0,
      w: i ? 370 : 540,
      h: i ? 216 : 480,
    })),
  }
}
export async function boot() {
  const user = await api<User>('/me')
  const [projects, channels, limits, preferences] = await Promise.all([
    listProjects(),
    api<Channel[]>('/channels'),
    api<ImageOptions>('/image-options'),
    getAccountPreferences(user),
  ])
  const id = preferredProjectId(projects, location.hash.slice(1), preferences)
  const project = id ? await getProject(id) : await create('山海之间 · 示例画板', sampleScene())
  return { user, channels, limits, project, projects: projects.length ? projects : [project], preferences }
}
