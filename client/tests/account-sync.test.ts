import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boot, saveAccountPreferences } from '../src/api.ts'
import { preferredProjectId } from '../src/account-sync.ts'

test('a valid canvas link wins, otherwise restore the account last opened canvas or newest valid canvas', () => {
  const projects = [{ id: 'new' }, { id: 'saved' }, { id: 'linked' }]
  assert.equal(preferredProjectId(projects, 'linked', { lastProject: 'saved' }), 'linked')
  assert.equal(preferredProjectId(projects, 'foreign', { lastProject: 'saved' }), 'saved')
  assert.equal(preferredProjectId(projects, '', { lastProject: 'deleted' }), 'new')
  assert.equal(preferredProjectId([], 'foreign', { lastProject: 'deleted' }), undefined)
})

test('boot binds preferences to the signed-in user and skips the endpoint for guests', async (t) => {
  const originals = {
    fetch: globalThis.fetch,
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
  }
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#' } })
  t.after(() => {
    globalThis.fetch = originals.fetch
    if (originals.location) Object.defineProperty(globalThis, 'location', originals.location)
    else Reflect.deleteProperty(globalThis, 'location')
  })
  const user = { id: 'same-account', name: 'Sync', role: 'member' as 'member' | 'guest' }
  const ids = [{ id: 'newest' }, { id: 'last-opened' }]
  const calls: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push(url)
    const out = (value: unknown) => Response.json(value)
    switch (url) {
      case '/api/me':
        return out(user)
      case '/api/projects':
        return out(ids)
      case '/api/channels':
        return out([])
      case '/api/image-options':
        return out({ allow8k: false })
      case '/api/account/preferences':
        assert.equal(new Headers(init?.headers).get('x-studio-account'), user.id)
        return out({ lastProject: 'last-opened', theme: 'blue' })
      case '/api/projects/newest':
        return out(ids[0])
      case '/api/projects/last-opened':
        return out(ids[1])
      default:
        throw Error(`unexpected ${url}`)
    }
  }) as typeof fetch
  const restored = await boot()
  assert.equal(restored.project.id, 'last-opened')
  assert.equal(restored.preferences.theme, 'blue')
  user.role = 'guest'
  calls.length = 0
  assert.equal((await boot()).project.id, 'newest')
  assert.deepEqual(await saveAccountPreferences(user, { theme: 'midnight' }), {})
  assert.ok(!calls.includes('/api/account/preferences'))
})

test('same-account writes stay ordered after a failed request', async (t) => {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const user = { id: 'writing-account', name: 'Sync', role: 'member' as const }
  let respond!: (res: Response) => void
  const firstRequest = new Promise<Response>((resolve) => {
    respond = resolve
  })
  const calls: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    assert.equal(url, '/api/account/preferences')
    assert.equal(init?.method, 'PATCH')
    assert.equal(new Headers(init?.headers).get('x-studio-account'), user.id)
    calls.push(String(init?.body))
    return calls.length === 1 ? firstRequest : Response.json(JSON.parse(calls.at(-1)!))
  }) as typeof fetch

  const first = saveAccountPreferences(user, { theme: 'blue' })
  const second = saveAccountPreferences(user, { theme: 'midnight' })
  const failed = assert.rejects(first, { status: 403 })
  await Promise.resolve()
  assert.deepEqual(calls, ['{"theme":"blue"}'])
  respond(Response.json({ error: '测试错误' }, { status: 403 }))
  await failed
  assert.deepEqual(await second, { theme: 'midnight' })
  assert.deepEqual(calls, ['{"theme":"blue"}', '{"theme":"midnight"}'])
})
