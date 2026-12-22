import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import type { Express, Request, Response } from 'express'
import type {
  AdminAudit,
  AdminError,
  AdminJob,
  AdminPage,
  AdminUser,
  QueueState,
  SharedAccess,
  SharedCatalog,
  SharedSettings,
} from '../../shared/admin.ts'
import type { Channel, JobInput, Overview, User } from '../../shared/types.ts'
import { installAdmin } from '../src/admin.ts'
import { recordAdminError } from '../src/admin-policy.ts'
import { installChannels } from '../src/channels.ts'
import type { Core } from '../src/core.ts'
import { openStorage } from '../src/persistence.ts'
import { createQueue } from '../src/queue.ts'
import { installSessions } from '../src/session.ts'

const localOwner = { name: 'FixtureAdmin', password: 'offline-admin-password' }
const initialPassword = 'offline-initial-password'
const nextPassword = 'offline-replacement-password'
const code = 'offline-shared-access'
const nextCode = 'offline-shared-second'
const secret = 'offline-fake-key'

// Dispatch actual route handlers and middleware without opening any network socket.
// The JSON parser itself is not simulated; inject exactly the plain object it would produce.
function router() {
  type Handler = (req: Request, res: Response, next: () => void) => unknown
  const layers: { method: string; path: string; handlers: Handler[] }[] = []
  const methods = ['use', 'get', 'post', 'put', 'patch', 'delete']
  const app = Object.fromEntries(
    methods.map((method) => [
      method,
      (path: string, ...handlers: Handler[]) => {
        layers.push({
          method: method.toUpperCase(),
          path,
          handlers: handlers.filter((h) => h.name !== 'jsonParser'),
        })
      },
    ]),
  ) as unknown as Express

  function client(seed = '') {
    let cookie = seed
    async function call<T = unknown>(
      path: string,
      method = 'GET',
      body?: unknown,
      expected = 200,
      marker = true,
    ) {
      const url = new URL(`/api${path}`, 'http://offline.invalid')
      let status = 200
      let data: unknown
      let handled = false
      const req = {
        method,
        body,
        protocol: 'http',
        secure: false,
        ip: 'fixture',
        query: Object.fromEntries(url.searchParams),
        params: {} as Record<string, string>,
        get: (key: string) => ({ cookie, host: url.host, 'x-studio': marker ? '1' : undefined })[key],
      } as unknown as Request
      const res = {
        status(code: number) {
          status = code
          return this
        },
        set() {
          return this
        },
        json(value: unknown) {
          data = value
          handled = true
          return this
        },
        end() {
          handled = true
          return this
        },
        sendStatus(code: number) {
          status = code
          handled = true
          return this
        },
        cookie(name: string, token: string) {
          cookie = `${name}=${token}`
          return this
        },
        clearCookie() {
          cookie = ''
          return this
        },
      } as unknown as Response
      try {
        for (const layer of layers) {
          if (layer.method === 'USE') {
            if (url.pathname !== layer.path && !url.pathname.startsWith(`${layer.path}/`)) continue
          } else {
            if (method !== layer.method) continue
            const pattern = layer.path.replace(/:\w+/g, '([^/]+)')
            const match = new RegExp(`^${pattern}$`).exec(url.pathname)
            if (!match) continue
            req.params = Object.fromEntries(
              [...layer.path.matchAll(/:(\w+)/g)].map((m, index) => [
                m[1],
                decodeURIComponent(match[index + 1]),
              ]),
            )
          }
          for (const handler of layer.handlers) {
            await handler(req, res, () => {})
            if (handled) break
          }
          if (handled) break
        }
        if (!handled) status = 404
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error)) throw error
        status = Number(error.status)
        data = { error: error.message }
      }
      assert.equal(status, expected, `${method} ${path}: ${JSON.stringify(data)}`)
      return data as T
    }
    return { call, cookie: () => cookie }
  }
  return { app, client }
}

function fixture(
  t: TestContext,
  worker?: Parameters<typeof createQueue>[1],
  sendCatalog?: Parameters<ReturnType<typeof installChannels>['sharedCatalog']>[3],
) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-admin-isolated-'))
  const storage = openStorage(dir)
  const { db } = storage
  const { app, client } = router()
  const old = process.env
  let user: Core['user']
  try {
    process.env = { STUDIO_ADMIN_NAME: localOwner.name, STUDIO_ADMIN_PASSWORD: localOwner.password }
    user = installSessions(app, db)
  } finally {
    process.env = old
  }
  const core: Core = {
    ...storage,
    user,
    read: () => assert.fail('不存在真实媒体请求'),
    store: () => assert.fail('不存在真实生成请求'),
  }
  const channels = installChannels(app, core)
  const queue = createQueue(db, worker ?? (async () => assert.fail('不存在实际生成请求')))
  t.after(() => {
    queue.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  installAdmin(app, core, { channels, queue, sendCatalog })
  return { db, client, queue, channels }
}

test('账户管理、注册开关、隔离和旧会话失效', async (t) => {
  const { db, client } = fixture(t)
  const manager = client(),
    ordinary = client(),
    secondLogin = client(),
    visitor = client()
  const admin = await manager.call<User>('/login', 'POST', localOwner)
  assert.deepEqual(await visitor.call('/registration'), { enabled: true })
  await visitor.call('/admin/users', 'GET', undefined, 401)
  await visitor.call('/me')
  await visitor.call('/admin/users', 'GET', undefined, 403)
  await manager.call('/admin/registration', 'PUT', { enabled: false }, 403, false)
  assert.deepEqual(await manager.call('/admin/registration', 'PUT', { enabled: false }), { enabled: false })
  assert.deepEqual(await visitor.call('/registration'), { enabled: false })
  await visitor.call('/register', 'POST', { name: '普通人', password: initialPassword }, 403)
  await manager.call(
    '/admin/users',
    'POST',
    { name: '不允许提权', password: initialPassword, role: 'admin' },
    400,
  )
  const account = await manager.call<AdminUser>(
    '/admin/users',
    'POST',
    { name: 'Member.一', password: initialPassword },
    201,
  )
  assert.equal(account.disabled, false)
  assert.equal(account.role, 'member')
  await manager.call('/admin/users', 'POST', { name: 'ｍｅｍｂｅｒ.一', password: initialPassword }, 409)
  const filtered = await manager.call<AdminPage<AdminUser>>('/admin/users?q=MEMBER')
  assert.deepEqual(filtered.items, [account])
  assert.doesNotMatch(JSON.stringify(filtered), /password|identity|offline/)
  await manager.call(`/admin/users/${admin.id}`, 'PATCH', { disabled: true }, 403)
  await manager.call(`/admin/users/${admin.id}/reset-password`, 'POST', { password: nextPassword }, 403)
  await ordinary.call('/login', 'POST', { name: account.name, password: initialPassword })
  await secondLogin.call('/login', 'POST', { name: account.name, password: initialPassword })
  await ordinary.call('/admin/queue', 'GET', undefined, 403)
  const renamed = await manager.call<AdminUser>(`/admin/users/${account.id}`, 'PATCH', { name: 'Member.二' })
  assert.equal((await ordinary.call<User>('/me')).name, renamed.name)
  await client().call('/login', 'POST', { name: account.name, password: initialPassword }, 401)
  await manager.call(`/admin/users/${account.id}/reset-password`, 'POST', { password: nextPassword }, 204)
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE owner=?').get(account.id)?.n, 0)
  await ordinary.call('/channels', 'GET', undefined, 401)
  await secondLogin.call('/channels', 'GET', undefined, 401)
  await ordinary.call('/login', 'POST', { name: renamed.name, password: initialPassword }, 401)
  await ordinary.call('/login', 'POST', { name: renamed.name, password: nextPassword })
  await manager.call(`/admin/users/${account.id}`, 'PATCH', { disabled: true })
  await ordinary.call('/channels', 'GET', undefined, 401)
  await ordinary.call('/login', 'POST', { name: renamed.name, password: nextPassword }, 401)
  await manager.call(`/admin/users/${account.id}`, 'PATCH', { disabled: false })
  await ordinary.call('/channels', 'GET', undefined, 401)
  await ordinary.call('/login', 'POST', { name: renamed.name, password: nextPassword })
  const audit = await manager.call<AdminPage<AdminAudit>>('/admin/audit-events')
  assert.deepEqual(
    audit.items.map((entry) => entry.action),
    [
      'user.restore',
      'user.disable',
      'user.reset-password',
      'user.rename',
      'user.create',
      'registration.update',
    ],
  )
  for (const forbidden of [nextPassword, initialPassword, localOwner.password])
    assert.ok(!JSON.stringify(audit).includes(forbidden))
})

test('共享开关、逐绑定停用、通行码生效、轮换和日志脱敏', async (t) => {
  const { client, channels } = fixture(t)
  const manager = client(),
    member = client(),
    guest = client()
  const admin = await manager.call<User>('/login', 'POST', localOwner)
  await member.call('/me')
  const user = await member.call<User>('/register', 'POST', { name: '分享用户', password: initialPassword })
  await guest.call('/me')
  // Configuration normalizes the address, but these tests never open a network socket.
  const config = {
    name: '离线模拟',
    kind: 'openai',
    model: 'offline-image',
    url: 'https://fixture-studio.com/v1',
    secret,
  }
  const own = await member.call<Channel>('/channels', 'POST', { ...config, shared: false }, 201)
  const shared = await manager.call<Channel>('/channels', 'POST', { ...config, shared: true }, 201)
  const list = async () => (await member.call<Channel[]>('/channels')).map((item) => item.id)
  assert.deepEqual(await list(), ['preview', own.id, shared.id])
  const policy = await manager.call<SharedSettings>('/admin/shared/passcode', 'PUT', { passcode: code })
  const { group, ...entry } = policy.channels[0]
  assert.match(group, /^[a-f\d]{24}$/)
  assert.deepEqual(
    { ...policy, channels: [entry] },
    {
      enabled: true,
      passcodeRequired: true,
      channels: [
        {
          id: shared.id,
          name: shared.name,
          model: shared.model,
          modelType: 'image',
          kind: shared.kind,
          enabled: true,
          ownerName: admin.name,
        },
      ],
    },
  )
  assert.deepEqual(await list(), ['preview', own.id])
  assert.throws(() => channels.forRender(user.id, shared.id), { status: 404 })
  await guest.call('/channel-access', 'POST', { passcode: code }, 403)
  await member.call('/channel-access', 'POST', { passcode: nextCode }, 403)
  assert.equal(
    (await member.call<SharedAccess>('/channel-access', 'POST', { passcode: code })).authorized,
    true,
  )
  assert.equal(channels.forRender(user.id, shared.id).channel.id, shared.id)
  await manager.call(`/admin/shared/channels/${shared.id}`, 'PATCH', { enabled: false })
  assert.throws(() => channels.forRender(admin.id, shared.id), { status: 404 })
  assert.deepEqual(await list(), ['preview', own.id])
  await manager.call(`/admin/shared/channels/${shared.id}`, 'PATCH', { enabled: true })
  await manager.call('/admin/shared', 'PUT', { enabled: false })
  assert.throws(() => channels.forRender(user.id, shared.id), { status: 404 })
  await manager.call('/admin/shared', 'PUT', { enabled: true })
  assert.deepEqual(await list(), ['preview', own.id, shared.id])
  await manager.call('/admin/shared/passcode', 'PUT', { passcode: nextCode })
  assert.deepEqual(await list(), ['preview', own.id])
  await member.call('/channel-access', 'POST', { passcode: code }, 403)
  await member.call('/channel-access', 'POST', { passcode: nextCode })
  await manager.call('/admin/shared/passcode', 'PUT', { passcode: null })
  assert.deepEqual(await list(), ['preview', own.id, shared.id])
  const events = (await manager.call<AdminPage<AdminAudit>>('/admin/audit-events')).items
  const grants = events.filter((entry) => entry.action === 'shared.grant')
  assert.deepEqual(
    grants.map((entry) => entry.success),
    [true, false, true, false],
  )
  for (const forbidden of [secret, code, nextCode]) assert.ok(!JSON.stringify(events).includes(forbidden))
})

test('队列暂停、取消、脱敏错误详情及旧接口并发设置', async (t) => {
  let runs = 0
  const { db, client, queue } = fixture(t, async () => {
    runs++
    return { media: [], error: 'upstream-raw-should-not-be-disclosed' }
  })
  const manager = client()
  const admin = await manager.call<User>('/login', 'POST', localOwner)
  const project = randomUUID()
  db.prepare('INSERT INTO projects(id,owner,title,scene,rev,updated) VALUES(?,?,?,?,?,?)').run(
    project,
    admin.id,
    '测试画板',
    '{"items":[]}',
    0,
    Date.now(),
  )
  const input: JobInput = {
    project,
    key: 'q1',
    sources: [],
    channel: 'preview',
    prompt: 'private-prompt',
    count: 1,
    refs: [],
    ratio: '1:1',
    tier: '1K',
    action: 'create',
    format: 'png',
  }
  await manager.call('/admin/queue', 'PUT', { paused: true, concurrency: 4, timeoutSeconds: 1 }, 400)
  for (const concurrency of [0, 1.5, 129, '128']) {
    await manager.call('/admin/queue', 'PUT', { paused: true, concurrency, timeoutSeconds: 30 }, 400)
    await manager.call('/admin', 'PUT', { concurrency }, 400)
  }
  assert.equal((await manager.call<QueueState>('/admin/queue')).concurrency, 2)
  const state = await manager.call<QueueState>('/admin/queue', 'PUT', {
    paused: true,
    concurrency: 128,
    timeoutSeconds: 30,
  })
  assert.equal(state.concurrency, 128)
  assert.equal(state.paused, true)
  assert.equal((await manager.call<Overview>('/admin', 'PUT', { concurrency: 128 })).concurrency, 128)
  assert.equal((await manager.call<Overview>('/admin', 'PUT', { concurrency: 2 })).concurrency, 2)
  assert.deepEqual(await manager.call<QueueState>('/admin/queue'), { ...state, concurrency: 2 })
  const cancelled = queue.enqueue(admin.id, input, '试绘', 1)
  const work = queue.enqueue(admin.id, { ...input, key: 'q2' }, '试绘', 1)
  await nextTurn()
  assert.equal(runs, 0)
  const active = await manager.call<AdminPage<AdminJob>>('/admin/queue/jobs')
  assert.equal(active.items.length, 2)
  assert.doesNotMatch(JSON.stringify(active), /private-prompt/)
  await manager.call(`/admin/queue/jobs/${cancelled.id}/cancel`, 'POST', undefined, 204)
  assert.equal(queue.get(admin.id, cancelled.id)?.status, 'cancelled')
  await manager.call('/admin/queue', 'PUT', { paused: false, concurrency: 2, timeoutSeconds: 30 })
  await nextTurn()
  assert.equal(runs, 1)
  assert.equal(queue.get(admin.id, work.id)?.status, 'failed')
  recordAdminError(db, 'server', 'internal')
  const generation = await manager.call<AdminPage<AdminError>>(
    `/admin/errors?source=generation&jobId=${work.id}`,
  )
  assert.equal(generation.items.length, 1)
  assert.equal(generation.items[0].jobId, work.id)
  assert.doesNotMatch(JSON.stringify(generation), /private-prompt|upstream-raw/)
  assert.doesNotMatch(JSON.stringify(await manager.call<Overview>('/admin')), /private-prompt|upstream-raw/)
  assert.deepEqual(
    await manager.call(`/admin/errors/${encodeURIComponent(generation.items[0].id)}`),
    generation.items[0],
  )
  assert.equal(
    (await manager.call<AdminPage<AdminError>>('/admin/errors?source=server')).items[0].message,
    '服务内部错误',
  )
  await manager.call('/admin/errors?limit=101', 'GET', undefined, 400)
})

test('禁用账户会终止已领取任务；调度超时只记录一次，不重试', async (t) => {
  let starts = 0
  let aborts = 0
  const { db, client, queue } = fixture(t, async (_owner, _input, _index, signal) => {
    starts++
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        'abort',
        () => {
          aborts++
          resolve()
        },
        { once: true },
      ),
    )
    return { media: [], error: 'simulation-aborted' }
  })
  const manager = client()
  const admin = await manager.call<User>('/login', 'POST', localOwner)
  const member = await manager.call<AdminUser>(
    '/admin/users',
    'POST',
    { name: 'DisableWorker', password: initialPassword },
    201,
  )
  const project = randomUUID()
  const adminProject = randomUUID()
  const insert = db.prepare('INSERT INTO projects(id,owner,title,scene,rev,updated) VALUES(?,?,?,?,?,?)')
  insert.run(project, member.id, '测试画板', '{"items":[]}', 0, Date.now())
  insert.run(adminProject, admin.id, '独立画板', '{"items":[]}', 0, Date.now())
  const input: JobInput = {
    project,
    key: 'account-stop',
    sources: [],
    channel: 'preview',
    prompt: '模拟',
    count: 1,
    refs: [],
    ratio: '1:1',
    tier: '1K',
    action: 'create',
    format: 'png',
  }
  const run = queue.enqueue(member.id, input, '试绘', 1)
  await nextTurn()
  assert.equal(queue.get(member.id, run.id)?.status, 'running')
  await manager.call(`/admin/users/${member.id}`, 'PATCH', { disabled: true })
  assert.equal(queue.get(member.id, run.id)?.status, 'cancelled')
  assert.equal(aborts, 1)
  // The public endpoint enforces 30 seconds; accelerate the isolated scheduler's clock budget.
  queue.setSettings({ paused: false, concurrency: 1, timeoutSeconds: 0 })
  const expired = queue.enqueue(admin.id, { ...input, project: adminProject, key: 'expired' }, '试绘', 1)
  const deadline = Date.now() + 1000
  while (queue.get(admin.id, expired.id)?.status !== 'failed' && Date.now() < deadline) await delay(5)
  const finished = queue.get(admin.id, expired.id)
  assert.equal(finished?.status, 'failed')
  assert.match(finished?.results[0].error ?? '', /超过等待上限/)
  assert.equal(starts, 2)
  assert.equal(aborts, 2)
})

test('管理员目录仅显式查询，使用已绑定的可信地址，手动选取默认停用', async (t) => {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const { client, channels } = fixture(t, undefined, async (url, signal, headers) => {
    assert.equal(signal.aborted, false)
    calls.push({ url, headers })
    return Buffer.from(
      JSON.stringify(
        url.includes('v1beta')
          ? {
              models: [
                { name: 'models/gemini-offline' },
                { name: 'models/gemini-offline' },
                { name: `${secret}-leak` },
              ],
              nextPageToken: 'offline-page-token',
            }
          : {
              data: [
                { id: 'new-openai' },
                { id: 'new-openai' },
                { id: 'invalid/model' },
                { id: `${secret}-leak` },
              ],
            },
      ),
    )
  })
  const manager = client(),
    member = client()
  const admin = await manager.call<User>('/login', 'POST', localOwner)
  await member.call('/me')
  const user = await member.call<User>('/register', 'POST', {
    name: '查询权限用户',
    password: initialPassword,
  })
  const config = { name: '已保存目录', model: 'saved-image', shared: true, secret }
  const openai = await manager.call<Channel>(
    '/channels',
    'POST',
    { ...config, url: 'https://fixture-studio.com/relay/v1', kind: 'openai' },
    201,
  )
  const gemini = await manager.call<Channel>(
    '/channels',
    'POST',
    { ...config, url: 'https://fixture-studio.com', kind: 'gemini' },
    201,
  )
  const openPath = `/admin/shared/channels/${openai.id}`
  assert.equal(calls.length, 0)
  await member.call(`${openPath}/catalog`, 'POST', undefined, 403)
  assert.equal(calls.length, 0)
  assert.deepEqual(await manager.call(`${openPath}/catalog`, 'POST'), {
    models: ['new-openai'],
    truncated: false,
  })
  assert.deepEqual(await manager.call(`/admin/shared/channels/${gemini.id}/catalog`, 'POST'), {
    models: ['gemini-offline'],
    truncated: true,
  })
  assert.deepEqual(calls, [
    { url: 'https://fixture-studio.com/relay/v1/models', headers: { authorization: `Bearer ${secret}` } },
    { url: 'https://fixture-studio.com/v1beta/models', headers: { 'x-goog-api-key': secret } },
  ])
  await manager.call(`${openPath}/models`, 'POST', { models: ['before-rollback', `${secret}-leak`] }, 400)
  const created = await manager.call<SharedSettings>(
    `${openPath}/models`,
    'POST',
    { models: [{ id: 'new-openai', modelType: 'text' }, 'custom-image'] },
    201,
  )
  assert.ok(!created.channels.some((item) => item.model === 'before-rollback'))
  assert.doesNotMatch(JSON.stringify(created), /offline-fake-key|fixture-studio\.com/)
  const newModel = created.channels.find((item) => item.model === 'new-openai')!
  assert.equal(newModel.enabled, false)
  assert.equal(newModel.modelType, 'text')
  assert.equal(created.channels.find((item) => item.model === 'custom-image')?.modelType, 'image')
  assert.equal(newModel.group, created.channels.find((item) => item.id === openai.id)?.group)
  assert.notEqual(newModel.group, created.channels.find((item) => item.id === gemini.id)?.group)
  assert.throws(() => channels.forVision(user.id, newModel.id), { status: 404 })
  await manager.call(`/admin/shared/channels/${newModel.id}`, 'PATCH', { enabled: true })
  assert.equal(channels.forVision(admin.id, newModel.id).secret, secret)
  assert.throws(() => channels.forRender(admin.id, newModel.id), { status: 400 })
  await manager.call(`${openPath}/models`, 'POST', { models: ['new-openai'] }, 409)
  await manager.call(`/admin/shared/channels/${newModel.id}`, 'DELETE', undefined, 204)
  assert.throws(() => channels.forRender(user.id, newModel.id), { status: 404 })
  assert.equal(calls.length, 2, 'saving model bindings never makes a network request')
})

test('未保存渠道目录：仅管理员、默认路径补全、密钥不进 URL 且不落库', async (t) => {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const { db, client } = fixture(t, undefined, async (url, signal, headers) => {
    assert.equal(signal.aborted, false)
    calls.push({ url, headers })
    return Buffer.from(
      JSON.stringify(
        url.includes('v1beta')
          ? { models: [{ name: 'models/gemini-draft' }, { name: 'models/gemini-draft' }] }
          : { data: [{ id: 'draft-openai' }, { id: 'draft-openai' }, { id: `${secret}-leak` }] },
      ),
    )
  })
  const anonymous = client(),
    member = client(),
    manager = client()
  const draft = { kind: 'openai', url: 'https://fixture-studio.com', secret }
  await anonymous.call('/admin/channels/catalog', 'POST', draft, 401)
  assert.equal(calls.length, 0)
  await member.call('/me')
  await member.call('/register', 'POST', { name: '目录普通用户', password: initialPassword })
  await member.call('/admin/channels/catalog', 'POST', draft, 403)
  assert.equal(calls.length, 0)
  await manager.call<User>('/login', 'POST', localOwner)
  const results = [
    await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', draft),
    await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', {
      ...draft,
      kind: 'gemini',
    }),
    await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', {
      ...draft,
      url: 'https://fixture-studio.com/relay/custom/',
    }),
  ]
  assert.deepEqual(results, [
    { models: ['draft-openai'], truncated: false },
    { models: ['gemini-draft'], truncated: false },
    { models: ['draft-openai'], truncated: false },
  ])
  assert.deepEqual(calls, [
    { url: 'https://fixture-studio.com/v1/models', headers: { authorization: `Bearer ${secret}` } },
    { url: 'https://fixture-studio.com/v1beta/models', headers: { 'x-goog-api-key': secret } },
    {
      url: 'https://fixture-studio.com/relay/custom/models',
      headers: { authorization: `Bearer ${secret}` },
    },
  ])
  assert.doesNotMatch(JSON.stringify(results), new RegExp(secret))
  for (const call of calls) assert.ok(!call.url.includes(secret))
  assert.equal(db.prepare('SELECT count(*) AS n FROM channels').get()?.n, 0)
  assert.deepEqual((await manager.call<AdminPage<AdminAudit>>('/admin/audit-events')).items, [])
})

test('未保存渠道目录：严格入参、密钥入址被拒且不触发上游', async (t) => {
  const tooLong = `key-${'z'.repeat(2048)}`
  const invalid: unknown[] = [
    undefined,
    null,
    [],
    'text',
    {},
    { kind: 'openai', url: 'https://fixture-studio.com' },
    { kind: 'preview', url: 'https://fixture-studio.com', secret },
    { kind: 'openai', url: 'https://fixture-studio.com', secret, shared: true },
    { kind: 'openai', url: '', secret },
    { kind: 'openai', url: 'http://fixture-studio.com', secret },
    { kind: 'openai', url: 'https://127.0.0.1', secret },
    { kind: 'openai', url: 'https://fixture-studio.com/v1?token=1', secret },
    { kind: 'openai', url: `https://fixture-studio.com/${secret}`, secret },
    { kind: 'openai', url: 'https://fixture-studio.com', secret: '' },
    { kind: 'openai', url: 'https://fixture-studio.com', secret: 'has space' },
    { kind: 'openai', url: 'https://fixture-studio.com', secret: '中文密钥' },
    { kind: 'openai', url: 'https://fixture-studio.com', secret: tooLong },
  ]
  for (const body of invalid) {
    let upstream = 0
    const { client } = fixture(t, undefined, async () => {
      upstream++
      return Buffer.from('{}')
    })
    const manager = client()
    await manager.call<User>('/login', 'POST', localOwner)
    const data = await manager.call<{ error: string }>('/admin/channels/catalog', 'POST', body, 400)
    assert.equal(upstream, 0, JSON.stringify(body))
    assert.doesNotMatch(data.error, new RegExp(secret))
  }
})

test('未保存渠道目录：去重、剔除密钥、分页标记与 512 条上限', async (t) => {
  const { client } = fixture(t, undefined, async (url) => {
    if (url.endsWith('/v1beta/models'))
      return Buffer.from(
        JSON.stringify({
          models: [
            { name: 'models/gemini-draft' },
            { name: 'models/gemini-draft' },
            { name: `models/${secret}` },
          ],
        }),
      )
    if (url.endsWith('/paged/models'))
      return Buffer.from(
        JSON.stringify({
          data: Array.from({ length: 513 }, (_, index) => ({ id: `model-${index}` })),
        }),
      )
    return Buffer.from(
      JSON.stringify({
        data: [
          { id: 'zulu' },
          { id: 'zulu' },
          { id: 'alpha' },
          { id: 'invalid/id' },
          { id: `${secret}-leak` },
          { id: 42 },
          null,
          'text',
          { id: 'm'.repeat(129) },
        ],
        nextPageToken: 'offline-next-page',
      }),
    )
  })
  const manager = client()
  await manager.call<User>('/login', 'POST', localOwner)
  const draft = { kind: 'openai', url: 'https://fixture-studio.com', secret }
  const openai = await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', draft)
  assert.deepEqual(openai, { models: ['alpha', 'zulu'], truncated: true })
  const gemini = await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', {
    ...draft,
    kind: 'gemini',
  })
  assert.deepEqual(gemini, { models: ['gemini-draft'], truncated: false })
  const capped = await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', {
    ...draft,
    url: 'https://fixture-studio.com/paged',
  })
  assert.equal(capped.models.length, 512)
  assert.equal(capped.truncated, true)
  assert.doesNotMatch(JSON.stringify([openai, gemini, capped]), new RegExp(secret))
})

test('未保存渠道目录：上游异常统一脱敏为 422 且只请求一次', async (t) => {
  const calls: string[] = []
  const { client } = fixture(t, undefined, async (url) => {
    calls.push(url)
    if (url.endsWith('/broken/models')) throw new Error(`upstream-broke ${secret}`)
    if (url.endsWith('/html/models')) return Buffer.from('<html>not-json</html>')
    if (url.endsWith('/huge/models')) return Buffer.alloc(1024 * 1024 + 1)
    return Buffer.from(JSON.stringify({ object: 'list' }))
  })
  const manager = client()
  await manager.call<User>('/login', 'POST', localOwner)
  for (const path of ['broken', 'html', 'huge', 'incompatible']) {
    const data = await manager.call<{ error: string }>(
      '/admin/channels/catalog',
      'POST',
      { kind: 'openai', url: `https://fixture-studio.com/${path}`, secret },
      422,
    )
    assert.ok(data.error.length > 0)
    assert.doesNotMatch(data.error, /upstream-broke|not-json|offline-fake-key|<html>|fixture-studio\.com/)
  }
  assert.deepEqual(calls, [
    'https://fixture-studio.com/broken/models',
    'https://fixture-studio.com/html/models',
    'https://fixture-studio.com/huge/models',
    'https://fixture-studio.com/incompatible/models',
  ])
})

test('未保存渠道目录：每地址每分钟限 5 次，普通用户不消耗配额', async (t) => {
  const { client } = fixture(t, undefined, async () =>
    Buffer.from(JSON.stringify({ data: [{ id: 'draft-model' }] })),
  )
  const manager = client(),
    member = client()
  await member.call('/me')
  await member.call('/register', 'POST', { name: '目录限速用户', password: initialPassword })
  await manager.call<User>('/login', 'POST', localOwner)
  const draft = { kind: 'openai', url: 'https://fixture-studio.com', secret }
  for (let index = 0; index < 5; index++)
    assert.deepEqual(await manager.call<SharedCatalog>('/admin/channels/catalog', 'POST', draft), {
      models: ['draft-model'],
      truncated: false,
    })
  await member.call('/admin/channels/catalog', 'POST', draft, 403)
  const limited = await manager.call<{ error: string }>('/admin/channels/catalog', 'POST', draft, 429)
  assert.match(limited.error, /频繁/)
})
