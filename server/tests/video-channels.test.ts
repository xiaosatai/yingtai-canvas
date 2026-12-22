import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Express } from 'express'
import type { Channel, User } from '../../shared/types.ts'
import { videoModels } from '../../shared/video.ts'
import { registerAccountTools } from '../src/agent-account.ts'
import { createBusinessApi } from '../src/business-api.ts'
import { installChannels, readChannelCatalog } from '../src/channels.ts'
import type { Core } from '../src/core.ts'

const secret = 'isolated-channel-fixture-secret'
const credentials = { name: '录制测试', url: 'https://api.openai.com', kind: 'openai', shared: false, secret }
const alice = { id: 'alice', name: '甲', role: 'member' } as const
const admin = { id: 'staff', name: '管理员', role: 'admin' } as const
const full = 'seedance-2.0-720p-满参'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT);
    INSERT INTO users VALUES('guest','访客','guest'),('staff','管理员','admin'),
      ('alice','甲','member'),('bob','乙','member');
    CREATE TABLE jobs(channel TEXT,status TEXT);
    CREATE TABLE channels (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, url TEXT NOT NULL,
      shared INTEGER NOT NULL, sealed BLOB NOT NULL, modelType TEXT CHECK(modelType IN ('image','text'))
    );`)
  const key = Buffer.alloc(32, 3)
  const legacyUrl = 'https://api.wukong.support/v1beta'
  const iv = Buffer.alloc(12, 4)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(JSON.stringify(['alice', 'legacy', 'gemini', 'happywan', legacyUrl, false])))
  const old = Buffer.concat([iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()])
  db.prepare('INSERT INTO channels VALUES(?,?,?,?,?,?,?,?,?)').run(
    'legacy',
    'alice',
    '旧版',
    'gemini',
    'happywan',
    legacyUrl,
    0,
    old,
    null,
  )
  const routes = new Map<string, (req: unknown, res: unknown) => void>()
  const route = (method: string) => (url: string, fn: (req: unknown, res: unknown) => void) =>
    routes.set(`${method} ${url}`, fn)
  const app = { get: route('GET'), post: route('POST'), patch: route('PATCH'), delete: route('DELETE') }
  const core: Core = {
    db,
    key,
    dir: '',
    user: (req) => db.prepare('SELECT * FROM users WHERE id=?').get(String(req.params.owner)) as User,
    read: () => assert.fail('录入渠道不得读取素材'),
    store: () => assert.fail('录入渠道不得写入素材'),
  }
  const vault = installChannels(app as unknown as Express, core)
  function call<T>(path: string, owner: string, body?: unknown, id?: string): T {
    let output: T | undefined
    const res = {
      status: () => res,
      json(value: T) {
        assert.doesNotMatch(
          JSON.stringify(value),
          /isolated-channel-fixture-secret|"(?:secret|sealed|owner)":/,
        )
        output = value
      },
    }
    routes.get(path)!({ params: { owner, id }, body }, res)
    return output as T
  }
  const single = (fields: object, owner = 'alice') =>
    call<Channel>('POST /api/channels', owner, { ...credentials, ...fields })
  const batch = (fields: object, owner = 'alice') =>
    call<Channel[]>('POST /api/channels/batch', owner, { ...credentials, ...fields })
  const classify = (id: string, modelType: string, videoProfile?: string, owner = 'alice') =>
    call<Channel>('PATCH /api/channels/:id', owner, { modelType, videoProfile }, id)
  const list = (owner: string) => call<Channel[]>('GET /api/channels', owner)
  return { db, old, vault, single, batch, classify, list, core }
}

test('个人单项和混合批量按严格白名单分类，保留兼容 API 前缀', (t) => {
  const { single, batch, classify, list, vault } = fixture(t)
  const wan = single({ model: 'happywan' })
  assert.equal(wan.url, 'https://api.openai.com/v1')
  assert.deepEqual(vault.forVideo(alice.id, wan.id), { channel: wan, secret })
  const channels = batch({
    models: [...videoModels, 'gpt-image-old', { id: 'vision-model', modelType: 'text' }],
    url: 'https://api.openai.com/relay/v1/',
  })
  assert.deepEqual(
    channels.map((c) => c.modelType),
    [...videoModels.map(() => 'video'), 'image', 'text'],
  )
  for (const video of channels.slice(0, videoModels.length)) {
    assert.equal(video.url, 'https://api.openai.com/relay/v1')
    assert.equal(vault.forVideo(alice.id, video.id).secret, secret)
    assert.throws(() => vault.forRender(alice.id, video.id), { status: 400 })
    assert.throws(() => vault.forVision(alice.id, video.id), { status: 400 })
    assert.throws(() => vault.forVideo('bob', video.id), { status: 404 })
    assert.throws(() => vault.forVideo('guest', video.id), { status: 403 })
  }
  const before = list(alice.id)
  for (const model of ['seedance-unknown', 'HappyWan', 'image-model'])
    assert.throws(() => batch({ models: ['ordinary-model', { id: model, modelType: 'video' }] }), {
      status: 400,
    })
  for (const model of ['seedance-2.1-720p-满参', `${full}x`, '普通模型'])
    assert.throws(() => single({ model }), { status: 400 })
  assert.throws(() => single({ model: full, kind: 'gemini' }), { status: 400 })
  assert.throws(() => single({ model: full, modelType: 'text' }), { status: 400 })
  assert.throws(() => classify(wan.id, 'image'), { status: 400 })
  assert.throws(() => classify(channels.at(-1)!.id, 'video'), { status: 400 })
  assert.throws(() => vault.getVideo(alice, 'preview'), { status: 400 })
  assert.deepEqual(list(alice.id), before)
})

test('共享标准悟空绑定走同源 /v1，读取凭据前复核启停、授权和调用账户', (t) => {
  const { single, vault, db } = fixture(t)
  const existing = single(
    {
      model: 'gemini-nano-banana-3',
      kind: 'gemini',
      url: 'https://api.wukong.support/v1beta/',
      shared: true,
    },
    admin.id,
  )
  const [id] = vault.bindSharedModels(admin, existing.id, [full])
  assert.throws(() => vault.bindSharedModels(admin, existing.id, [full]), { status: 409 })
  assert.throws(() => vault.bindSharedModels(alice, existing.id, [full]), { status: 403 })
  assert.equal(vault.sharedList().find((c) => c.id === id)?.modelType, 'video')
  assert.throws(() => vault.getVideo(alice, id), { status: 404 })
  vault.setSharedChannel(admin, id, true)
  const { channel } = vault.forVideo(alice.id, id)
  assert.deepEqual(
    [channel.kind, channel.url, channel.model],
    ['openai', 'https://api.wukong.support/v1', full],
  )
  db.exec("UPDATE studio_policy SET passcode_hash='fixture-hash',access_version=1")
  assert.throws(() => vault.forVideo(alice.id, id), { status: 404 })
  db.exec("INSERT INTO shared_grants VALUES('alice',1)")
  assert.equal(vault.forVideo(alice.id, id).secret, secret)
  vault.setSharedChannel(admin, id, false)
  assert.throws(() => vault.forVideo(alice.id, id), { status: 404 })
  vault.setSharedChannel(admin, id, true)
  db.exec('UPDATE studio_policy SET access_version=2')
  assert.throws(() => vault.forVideo(alice.id, id), { status: 404 })
  db.exec("INSERT INTO disabled_users VALUES('alice')")
  assert.throws(() => vault.forVideo(alice.id, id), { status: 404, message: '账号不存在或已停用' })
})

test('旧版已绑定的视频 ID 不会被绘图或反推误用；升级原 ID 并重新封存', (t) => {
  const { db, old, vault, classify, list, single } = fixture(t)
  const id = 'legacy'
  assert.equal(list(alice.id)[1].modelType, 'image')
  assert.deepEqual(
    Buffer.from(db.prepare('SELECT sealed FROM channels WHERE id=?').get(id)!.sealed as Uint8Array),
    old,
  )
  assert.throws(() => vault.forVideo(alice.id, id), { status: 400 })
  assert.throws(() => vault.forRender(alice.id, id), { status: 400 })
  assert.throws(() => vault.forVision(alice.id, id, 'vision-as-text'), { status: 400 })
  const ordinary = single({ model: 'ordinary-model' })
  db.prepare('UPDATE channels SET modelType=NULL WHERE id=?').run(ordinary.id)
  assert.equal(vault.forVision(alice.id, ordinary.id, 'old-vision').secret, secret)
  assert.throws(() => vault.forVision(alice.id, ordinary.id, 'happywan'), { status: 400 })
  db.exec("INSERT INTO jobs VALUES('legacy','running')")
  assert.throws(() => classify(id, 'video'), { status: 409 })
  db.exec("UPDATE jobs SET status='done'")
  const upgraded = classify(id, 'video')
  assert.deepEqual(
    [upgraded.id, upgraded.kind, upgraded.url, upgraded.modelType],
    [id, 'openai', 'https://api.wukong.support/v1', 'video'],
  )
  assert.deepEqual(vault.forVideo(alice.id, id), { channel: upgraded, secret })
  const sealed = db.prepare('SELECT sealed,modelType,video FROM channels WHERE id=?').get(id)!
  assert.deepEqual([sealed.modelType, sealed.video], ['text', 1])
  assert.notDeepEqual(Buffer.from(sealed.sealed as Uint8Array), old)
  db.exec("UPDATE channels SET model='seedance-2.0-mini' WHERE id='legacy'")
  assert.throws(() => vault.forVideo(alice.id, id))
})

test('自定义视频要求显式分类和精确规格；改类校验权限、活跃任务及凭据关联字段', (t) => {
  const { db, single, batch, classify, list, vault } = fixture(t)
  const model = 'studio-video-v04'
  const valid = { model, modelType: 'video', videoProfile: 'happywan' }
  const [image, text, video] = batch({
    models: [
      model,
      { id: 'fixture-text', modelType: 'text' },
      { id: `${model}-preview`, modelType: 'video', videoProfile: 'happywan' },
    ],
  })
  assert.equal(image.modelType, 'image')
  assert.equal(text.modelType, 'text')
  assert.equal(video.modelType, 'video')
  assert.equal(video.videoProfile, 'happywan')
  assert.equal(vault.forVideo(alice.id, video.id).secret, secret)
  assert.throws(() => vault.forRender(alice.id, video.id), { status: 400 })
  assert.throws(() => vault.forVision(alice.id, video.id), { status: 400 })
  assert.throws(() => vault.forVideo('bob', video.id), { status: 404 })

  const before = list(alice.id)
  for (const bad of [
    { modelType: undefined },
    { modelType: 'image' },
    { modelType: 'text' },
    { videoProfile: undefined },
    { videoProfile: 'HappyWan' },
    { videoProfile: 'happywan ' },
    { videoProfile: model },
    { model: 'gpt-image-2' },
    { model: 'gemini-nano-banana-3' },
    { model: 'happywan' },
    { model: 'vendor/invalid' },
    { kind: 'gemini' },
  ])
    assert.throws(() => single({ ...valid, ...bad }), { status: 400 })
  assert.throws(() => batch({ models: ['rollback-image', { id: 'invalid-profile', modelType: 'video' }] }), {
    status: 400,
  })
  assert.deepEqual(list(alice.id), before)

  const { id } = single(valid)
  assert.throws(() => classify(id, 'video'), { status: 400 })
  assert.throws(() => classify(id, 'video', full, 'bob'), { status: 404 })
  db.prepare('INSERT INTO jobs VALUES(?,?)').run(id, 'running')
  assert.equal(classify(id, 'video', 'happywan').videoProfile, 'happywan')
  assert.throws(() => classify(id, 'video', full), { status: 409 })
  assert.throws(() => classify(id, 'text'), { status: 409 })
  db.exec("UPDATE jobs SET status='done'")
  const changed = classify(id, 'video', full)
  assert.deepEqual(vault.forVideo(alice.id, id), { channel: changed, secret })
  db.prepare('UPDATE channels SET videoProfile=? WHERE id=?').run('happywan', id)
  assert.throws(() => vault.forVideo(alice.id, id))
  db.prepare('UPDATE channels SET videoProfile=? WHERE id=?').run(full, id)
  assert.equal(Object.hasOwn(classify(id, 'image'), 'videoProfile'), false)
  assert.equal(db.prepare('SELECT videoProfile FROM channels WHERE id=?').get(id)?.videoProfile, null)
  assert.equal(vault.forRender(alice.id, id).secret, secret)
})

test('管理员批量共享初始停用和补绑用单独规格，不继承来源；加入失败全数撤销', (t) => {
  const { db, batch, classify, list, vault } = fixture(t)
  const models = [{ id: 'fixture-shared-video', modelType: 'video', videoProfile: 'happywan' }]
  for (const [owner, shared] of [
    [alice.id, true],
    [alice.id, false],
    [admin.id, false],
  ] as const)
    assert.throws(() => batch({ models, shared, startDisabled: true }, owner), { status: 403 })
  assert.throws(
    () =>
      batch(
        {
          models: [...models, { id: 'broken-fixture', modelType: 'video' }],
          shared: true,
          startDisabled: true,
        },
        admin.id,
      ),
    { status: 400 },
  )
  assert.equal(db.prepare('SELECT count(*) AS n FROM disabled_channels').get()?.n, 0)
  assert.deepEqual(vault.sharedList(), [])
  const [source, mixedImage] = batch(
    { models: [...models, 'shared-image'], shared: true, startDisabled: true },
    admin.id,
  )
  assert.deepEqual(
    vault.sharedList().map(({ model, enabled, videoProfile }) => [model, enabled, videoProfile]),
    [
      [source.model, false, 'happywan'],
      [mixedImage.model, false, undefined],
    ],
  )
  assert.equal(list(admin.id).length, 1)
  assert.throws(() => classify(source.id, 'video', full), { status: 403 })
  assert.throws(
    () => vault.bindSharedModels(admin, source.id, [{ id: 'without-profile', modelType: 'video' }]),
    { status: 400 },
  )
  const [updated, picture, builtin] = vault.bindSharedModels(admin, source.id, [
    { id: 'second-shared-video', modelType: 'video', videoProfile: full },
    'another-image',
    full,
  ])
  const lookup = (id: string) => vault.sharedList().find((c) => c.id === id)!
  assert.equal(lookup(updated).videoProfile, full)
  assert.equal(Object.hasOwn(lookup(picture), 'videoProfile'), false)
  assert.equal(Object.hasOwn(lookup(builtin), 'videoProfile'), false)
  assert.equal(lookup(updated).enabled, false)
  assert.equal(lookup(picture).modelType, 'image')
  assert.equal(lookup(builtin).modelType, 'video')
  assert.equal(classify(source.id, 'video', full, admin.id).videoProfile, full)
  assert.equal(lookup(source.id).enabled, false)
  assert.throws(() => vault.getVideo(alice, source.id), { status: 404 })
  vault.setSharedChannel(admin, source.id, true)
  assert.equal(vault.forVideo(alice.id, source.id).channel.videoProfile, full)
  const [normal] = batch({ models: ['enabled-by-default'], shared: true }, admin.id)
  assert.equal(lookup(normal.id).enabled, true)
})

test('注入的目录传输只保留精确满参 ID，长列表优先保留上游已列出的视频型号', async () => {
  const data = [
    ...Array.from({ length: 700 }, (_, i) => ({ id: `a-${i}` })),
    { id: full },
    { id: `${full}X` },
  ]
  const signal = new AbortController().signal
  const result = await readChannelCatalog(
    'gemini',
    'https://wukong.support/v1beta',
    secret,
    signal,
    async (url, actualSignal, headers) => {
      assert.equal(url, 'https://wukong.support/v1/models')
      assert.equal(actualSignal, signal)
      assert.deepEqual(headers, { authorization: `Bearer ${secret}` })
      return Buffer.from(JSON.stringify({ data, models: [{ name: 'models/seedance-2.5-720p-满参' }] }))
    },
  )
  assert.equal(result.models.length, 512)
  assert.equal(result.truncated, true)
  assert.ok(result.models.includes(full))
  assert.ok(result.models.includes('seedance-2.5-720p-满参'))
  assert.ok(!result.models.includes('happywan'))
  assert.ok(!result.models.includes(`${full}X`))
})

test('MCP 通过原业务处理器添加初始停用共享视频并更换兼容规格', async (t) => {
  const { core } = fixture(t)
  const api = createBusinessApi(() => assert.fail('MCP 必须使用授权账号'))
  const vault = installChannels(api.routes, { ...core, user: api.user })
  const client = new Client({ name: 'isolated-client', version: '1' })
  const server = new McpServer({ name: 'isolated-server', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  registerAccountTools(
    server,
    core,
    { owner: admin.id, project: '', role: 'admin' },
    () => true,
    api.invoke,
    '127.0.0.1',
  )
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const model = 'sdk-video-compatible'
  const created = await client.callTool({
    name: 'channel_batch',
    arguments: {
      ...credentials,
      shared: true,
      startDisabled: true,
      models: [{ id: model, modelType: 'video', videoProfile: 'happywan' }],
      confirmed: true,
    },
  })
  assert.ok(!created.isError, JSON.stringify(created))
  const [{ id }] = vault.sharedList()
  assert.equal(vault.sharedList()[0].enabled, false)
  assert.equal(vault.sharedList()[0].videoProfile, 'happywan')
  const invalid = await client.callTool({
    name: 'channel_type',
    arguments: { id, modelType: 'video', confirmed: true },
  })
  assert.equal(invalid.isError, true)
  const changed = await client.callTool({
    name: 'channel_type',
    arguments: { id, modelType: 'video', videoProfile: full, confirmed: true },
  })
  assert.ok(!changed.isError, JSON.stringify(changed))
  assert.equal(vault.sharedList()[0].videoProfile, full)
  assert.doesNotMatch(JSON.stringify(changed), /isolated-channel-fixture-secret/)
})
