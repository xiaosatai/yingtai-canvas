import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { Express } from 'express'
import type { Channel, User } from '../../shared/types.ts'
import { installChannels } from '../src/channels.ts'

const secret = 'batch-example-credential'
const config = {
  name: '工作室',
  kind: 'openai',
  url: 'https://api.openai.com/',
  shared: false,
  secret,
}
const models = ['gpt-image-2.5-sunburst', 'gpt-image-2', 'gemini-nano-banana-2.1', 'gpt-image-2.5-flare']
const nativeId = 'gemini-nano-banana-3'

// Capture the real handlers but keep identity, encrypted storage, and responses in memory.
function fixture(t: TestContext, legacy = false, db = new DatabaseSync(':memory:')) {
  t.after(() => {
    if (db.isOpen) db.close()
  })
  db.exec(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT,role TEXT);
    CREATE TABLE IF NOT EXISTS jobs(channel TEXT,status TEXT);
    INSERT OR IGNORE INTO users VALUES('guest','访客','guest'),('staff','管理员','admin'),
      ('alice','甲','member'),('bob','乙','member');`)
  type Handler = (req: unknown, res: unknown) => void
  const routes = new Map<string, Handler>()
  const capture = (method: string) => (path: string, handler: Handler) =>
    routes.set(`${method} ${path}`, handler)
  const app = {
    get: capture('GET'),
    post: capture('POST'),
    patch: capture('PATCH'),
    delete: capture('DELETE'),
  } as unknown as Express
  const key = Buffer.alloc(32, 1)
  if (legacy) {
    db.exec(`CREATE TABLE channels (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, url TEXT NOT NULL,
      shared INTEGER NOT NULL, sealed BLOB NOT NULL
    )`)
    const iv = Buffer.alloc(12, 2)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const url = 'https://api.openai.com'
    cipher.setAAD(Buffer.from(JSON.stringify(['alice', 'legacy', 'openai', 'legacy-model', url, false])))
    const box = Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()])
    db.prepare('INSERT INTO channels VALUES(?,?,?,?,?,?,?,?)').run(
      'legacy',
      'alice',
      '旧渠道',
      'openai',
      'legacy-model',
      url,
      0,
      box,
    )
  }
  const vault = installChannels(app, {
    db,
    dir: '',
    key,
    user: (req) => db.prepare('SELECT * FROM users WHERE id=?').get(String(req.params.owner)) as User,
    read: () => assert.fail('adding a model must not read media'),
    store: () => assert.fail('adding a model must not write media'),
  })
  function request<T>(route: string, owner: string, body?: unknown, id?: string) {
    let result: unknown,
      status = 200
    const response = {
      status(code: number) {
        status = code
        return this
      },
      sendStatus(code: number) {
        status = code
      },
      json(value: unknown) {
        assert.doesNotMatch(JSON.stringify(value), /batch-example-credential|"(?:secret|sealed|owner)":/)
        result = value
      },
    }
    routes.get(route)!({ params: { owner, id }, body }, response)
    assert.equal(status, route.startsWith('POST') ? 201 : route.startsWith('DELETE') ? 204 : 200)
    return result as T
  }
  const add = (fields: Record<string, unknown>, owner = 'alice') =>
    request<Channel[]>('POST /api/channels/batch', owner, { ...config, ...fields })
  const single = (model: string, owner = 'alice') =>
    request<Channel>('POST /api/channels', owner, { ...config, model })
  const list = (owner = 'alice') => request<Channel[]>('GET /api/channels', owner)
  const remove = (id: string, owner = 'alice') =>
    request<void>('DELETE /api/channels/:id', owner, undefined, id)
  const classify = (id: string, modelType: unknown, owner = 'alice') =>
    request<Channel>('PATCH /api/channels/:id', owner, { modelType }, id)
  return { add, single, list, remove, classify, vault, db }
}

test('同一套接入信息按选择顺序授权，保存独立的密钥和模型标识，兼容旧接口', (t) => {
  const { add, single, list, vault, db } = fixture(t)
  const previous = single('gpt-image-1')
  assert.equal(previous.model, 'gpt-image-1')
  assert.equal(previous.url, 'https://api.openai.com')
  const selected = [...models, 'studio-custom-v1']
  const saved = add({ models: selected })
  assert.deepEqual(
    saved.map((c) => c.model),
    selected,
  )
  assert.equal(new Set(saved.map((c) => c.id)).size, selected.length)
  const ciphertexts = new Set<string>()
  for (const binding of saved) {
    assert.equal(binding.name, config.name)
    assert.equal(binding.url, 'https://api.openai.com/v1')
    const sealed = db.prepare('SELECT sealed FROM channels WHERE id=?').get(binding.id)!.sealed as Uint8Array
    assert.ok(!Buffer.from(sealed).includes(secret))
    ciphertexts.add(Buffer.from(sealed).toString('hex'))
    assert.deepEqual(vault.forRender('alice', binding.id), { channel: binding, secret })
  }
  assert.equal(ciphertexts.size, selected.length)
  assert.deepEqual(list().slice(1), [previous, ...saved])
  for (const user of ['bob', 'guest', 'staff']) {
    assert.deepEqual(
      list(user).map((c) => c.id),
      ['preview'],
    )
    assert.throws(() => vault.forRender(user, saved[0].id), { status: user === 'guest' ? 403 : 404 })
  }
  db.prepare('UPDATE channels SET model=? WHERE id=?').run(saved[0].model, saved[1].id)
  assert.throws(() => vault.forRender('alice', saved[1].id))
  assert.deepEqual(vault.forRender('alice', saved[0].id), { channel: saved[0], secret })
})

test('只共享明确勾选的模型，原生接口识别裸地址，单独移除不影响同批模型', (t) => {
  const { add, remove, list, db } = fixture(t)
  const [a, b] = add(
    {
      models: [nativeId, 'custom-vision'],
      kind: 'gemini',
      url: 'https://generativelanguage.googleapis.com',
      shared: true,
    },
    'staff',
  )
  assert.equal(a.url, 'https://generativelanguage.googleapis.com/v1beta')
  assert.deepEqual(list('bob').slice(1), [a, b])
  assert.deepEqual(
    list('guest').map((c) => c.id),
    ['preview'],
  )
  assert.throws(() => remove(a.id, 'alice'), { status: 403 })
  db.prepare('INSERT INTO jobs VALUES(?,?)').run(a.id, 'pending')
  assert.throws(() => remove(a.id, 'staff'), { status: 409 })
  remove(b.id, 'staff')
  assert.deepEqual(list('bob').slice(1), [a])
  const [custom] = add({ models: ['other'], url: 'https://api.openai.com/relay/custom/' })
  assert.equal(custom.url, 'https://api.openai.com/relay/custom')
  assert.throws(() => remove(custom.id, 'staff'), { status: 404 })
})

test('拒绝越权、重复、协议不符和密钥出现在公开信息的批量接入', (t) => {
  const { add, list } = fixture(t)
  assert.throws(() => add({ models }, 'guest'), { status: 403 })
  assert.throws(() => add({ models, shared: true }), { status: 403 })
  for (const fields of [
    { models: [] },
    { models: undefined },
    { models: ['valid', ' bad/id'] },
    { models: ['x', ' x '] },
    { models: Array.from({ length: 17 }, (_, i) => `m${i}`) },
    { models: ['z'.repeat(129)] },
    { models: [...models, nativeId] },
    { kind: 'gemini' },
    { kind: 'preview' },
    { owner: 'staff' },
    { model: models[0] },
    { secret: '' },
    { url: 'https://127.0.0.1' },
    { url: 'https://api.openai.com/v1?key=x' },
    { url: `https://api.openai.com/${secret}` },
    { models: [...models, secret] },
    { name: secret },
  ])
    assert.throws(() => add({ models, ...fields }), { status: 400 })
  assert.equal(list().length, 1)
})

test('悟空香蕉 3 批量接入保存同一主机的原生生成根，自定义前缀不会被改写', (t) => {
  const { add, vault, list } = fixture(t)
  for (const [url, root] of [
    ['https://api.wukong.support/v1/', 'https://api.wukong.support/v1beta'],
    ['https://wukong.support', 'https://wukong.support/v1beta'],
    ['https://api.wukong.support/relay/v1/', 'https://api.wukong.support/relay/v1'],
    ['https://studio-relay.com/v1', 'https://studio-relay.com/v1'],
  ]) {
    const [binding] = add({ models: [nativeId], kind: 'gemini', url })
    assert.equal(binding.url, root)
    assert.equal(binding.kind, 'gemini')
    assert.equal(binding.shared, false)
    assert.deepEqual(vault.forRender('alice', binding.id), { channel: binding, secret })
  }
  assert.throws(() => add({ models: [nativeId], url: 'https://api.wukong.support/proxy/v1' }), {
    status: 400,
  })
  assert.equal(list().length, 5)
})

test('悟空混选和共享渠道补绑按型号确定路径，仍使用各自密钥绑定和启停状态', (t) => {
  const { add, vault, list } = fixture(t)
  const url = 'https://api.wukong.support/v1'
  const [native, gpt] = add({ models: [nativeId, 'gpt-image-2'], url })
  assert.equal(gpt.url, url)
  assert.equal(gpt.kind, 'openai')
  assert.equal(native.url, url + 'beta')
  assert.equal(native.kind, 'gemini')
  assert.deepEqual(vault.forRender('alice', native.id), { channel: native, secret })
  const actor: User = { id: 'staff', name: '管理员', role: 'admin' }
  const [shared] = add({ models: ['gpt-image-2'], url, shared: true }, actor.id)
  assert.equal(vault.sharedList()[0].supportsNativeBanana, true)
  const [binding] = vault.bindSharedModels(actor, shared.id, [nativeId])
  assert.throws(() => vault.bindSharedModels(actor, shared.id, [nativeId]), { status: 409 })
  assert.ok(!list('bob').some((c) => c.id === binding))
  vault.setSharedChannel(actor, binding, true)
  const { channel, secret: stored } = vault.forRender('bob', binding)
  assert.deepEqual(
    [channel.kind, channel.model, channel.url, stored],
    ['gemini', nativeId, url + 'beta', secret],
  )
})

test('批次中途写入失败回滚，单条与批量接口共用账户限额，其他账户不受影响', (t) => {
  const { db, add, list, single } = fixture(t)
  db.exec(`CREATE TRIGGER broken BEFORE INSERT ON channels WHEN NEW.model='broken'
       BEGIN SELECT RAISE(ABORT,'intentional write failure'); END;`)
  assert.throws(() => add({ models: ['first', 'broken', 'last'] }), /intentional write failure/)
  assert.equal(list().length, 1)
  assert.equal(db.isTransaction, false)
  for (const batch of [0, 1, 2, 3])
    add({ models: Array.from({ length: batch === 3 ? 15 : 16 }, (_, i) => `m-${batch}-${i}`) })
  assert.throws(() => add({ models: ['one', 'too-many'] }), { status: 409 })
  single('last-entry')
  assert.equal(list().length, 65) // Includes preview
  assert.throws(() => single('beyond'), { status: 409 })
  assert.equal(add({ models }, 'bob').length, models.length)
})

test('旧库迁移为图片，修改分类时无需用户密钥且旧素材绑定 ID 不变', (t) => {
  const { list, classify, db, vault } = fixture(t, true)
  const binding = list()[1]
  assert.equal(binding.modelType, 'image')
  assert.equal(vault.forRender('alice', binding.id).secret, secret)
  assert.throws(() => vault.forVision('alice', binding.id), { status: 400 })
  assert.deepEqual(vault.forVision('alice', binding.id, 'former-vision'), {
    channel: binding,
    model: 'former-vision',
    secret,
  })
  assert.throws(() => classify(binding.id, 'vision'), { status: 400 })
  assert.throws(() => classify(binding.id, 'text', 'bob'), { status: 404 })
  assert.throws(() => classify('preview', 'text'), { status: 403 })
  db.prepare('INSERT INTO jobs VALUES(?,?)').run(binding.id, 'running')
  assert.throws(() => classify(binding.id, 'text'), { status: 409 })
  db.prepare('UPDATE jobs SET status=?').run('done')
  const text = classify(binding.id, 'text')
  assert.deepEqual(text, { ...binding, modelType: 'text' })
  assert.deepEqual(list()[1], text)
  assert.throws(() => vault.forRender('alice', binding.id), { status: 400 })
  assert.throws(() => vault.forVision('alice', binding.id, 'former-vision'), { status: 400 })
  assert.equal(vault.forVision('alice', binding.id).secret, secret)
  db.prepare("UPDATE channels SET modelType='image' WHERE id=?").run(binding.id)
  assert.throws(() => vault.forRender('alice', binding.id))
  db.prepare("UPDATE channels SET modelType='text' WHERE id=?").run(binding.id)
  assert.deepEqual(classify(binding.id, 'image'), binding)
  assert.equal(vault.forRender('alice', binding.id).secret, secret)
  assert.throws(() => vault.forVision('alice', binding.id, 'former-vision'), { status: 400 })
})

test('混合分类批量保存、检查重复 ID；共享补绑按项保存且只有管理员能改停用项', (t) => {
  const { add, list, classify, vault } = fixture(t)
  const actor: User = { id: 'staff', name: '管理员', role: 'admin' }
  const [image, text] = add(
    { shared: true, models: ['gpt-image-2', { id: 'vision-a', modelType: 'text' }] },
    actor.id,
  )
  assert.deepEqual(
    list('bob').map((c) => c.modelType),
    ['image', 'image', 'text'],
  )
  assert.equal(vault.forVision('bob', text.id).secret, secret)
  assert.throws(() => classify(text.id, 'image', 'bob'), { status: 403 })
  assert.throws(() => add({ models: ['same', { id: 'same', modelType: 'text' }] }), { status: 400 })
  assert.throws(() => add({ models: [{ id: 'extra', modelType: 'vision' }] }), { status: 400 })
  const [newText, newImage] = vault.bindSharedModels(actor, image.id, [
    { id: 'vision-b', modelType: 'text' },
    'other-image',
  ])
  assert.deepEqual(
    vault
      .sharedList()
      .filter((c) => [newText, newImage].includes(c.id))
      .map((c) => [c.modelType, c.enabled]),
    [
      ['image', false],
      ['text', false],
    ],
  )
  assert.equal(classify(newText, 'image', actor.id).modelType, 'image')
  assert.equal(vault.sharedList().find((c) => c.id === newText)?.enabled, false)
  assert.throws(() => vault.forRender('bob', newText), { status: 404 })
  vault.setSharedChannel(actor, newText, true)
  assert.equal(vault.forRender('bob', newText).secret, secret)
})

test('旧表迁移后可写入，两次启动共用相同密钥且保留分类、旧兼容和共享停用状态', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-model-types-'))
  const path = join(dir, 'models.sqlite')
  const first = fixture(t, true, new DatabaseSync(path))
  const actor: User = { id: 'staff', name: '管理员', role: 'admin' }
  const [legacy] = first.list().slice(1)
  const [text] = first.add({ models: [{ id: 'vision-private', modelType: 'text' }] })
  const shared = first.add({ models: ['shared-image'], shared: true }, actor.id)[0]
  const [disabled] = first.vault.bindSharedModels(actor, shared.id, [
    { id: 'vision-shared', modelType: 'text' },
  ])
  first.db.close()
  const second = fixture(t, false, new DatabaseSync(path))
  try {
    assert.equal(second.vault.forVision('alice', legacy.id, 'previous-vision').secret, secret)
    assert.equal(second.vault.forVision('alice', text.id).model, 'vision-private')
    assert.throws(() => second.vault.forVision('bob', text.id), { status: 404 })
    assert.equal(second.vault.forRender('bob', shared.id).secret, secret)
    assert.throws(() => second.vault.forVision('bob', shared.id, 'previous-vision'), { status: 400 })
    assert.throws(() => second.vault.forVision('bob', disabled), { status: 404 })
    assert.equal(second.vault.sharedList().find((row) => row.id === disabled)?.modelType, 'text')
    second.vault.setSharedChannel(actor, disabled, true)
    assert.equal(second.vault.forVision('bob', disabled).secret, secret)
  } finally {
    second.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
