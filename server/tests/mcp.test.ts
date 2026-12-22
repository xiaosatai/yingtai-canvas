import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import sharp from 'sharp'
import { createApp } from '../src/app.ts'
import { testServer } from './local-http.ts'
import type { AgentIssue } from '../../shared/mcp.ts'
import type { Project } from '../../shared/types.ts'

function result(r: { structuredContent?: unknown } & Record<string, unknown>) {
  assert.ok(r.structuredContent && typeof r.structuredContent === 'object' && !r.isError)
  return r.structuredContent as Record<string, unknown>
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-mcp-'))
  async function start() {
    const old = process.env
    let instance
    try {
      process.env = {}
      instance = createApp(dir)
    } finally {
      process.env = old
    }
    const server = await testServer(instance.app)
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return {
      ...instance,
      url: `http://127.0.0.1:${address.port}/api`,
      stop: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        instance.close()
      },
    }
  }
  let current = await start()
  t.after(async () => {
    await current.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  async function browser(register = true) {
    let cookie = ''
    async function call(path: string, method = 'GET', body?: unknown, status = 200) {
      const resp = await fetch(current.url + path, {
        method,
        headers: { cookie, 'content-type': 'application/json', 'x-studio': '1' },
        body: JSON.stringify(body),
      })
      assert.equal(resp.status, status, method + ' ' + path)
      cookie = resp.headers.get('set-cookie')?.split(';')[0] ?? cookie
      if (status !== 204) return resp.json()
    }
    await call('/me')
    if (register)
      await call('/register', 'POST', { name: 'test-' + randomUUID().slice(0, 8), password: randomUUID() })
    return call
  }
  const web = await browser()
  const position = { x: 20, y: 30, w: 100, h: 100 }
  const project: Project = await web(
    '/projects',
    'POST',
    {
      title: '测试画板',
      scene: {
        items: [
          { id: 'source', name: '参考图', media: 'sample-sun', ...position },
          { id: 'locked', name: '锁定', locked: true, text: '保留', ...position },
          { id: 'hidden', name: '隐藏', hidden: true, media: 'sample-hills', ...position },
        ],
      },
    },
    201,
  )
  const path = '/projects/' + project.id
  const keys = path + '/mcp-keys'
  const issue = async (access = 'read'): Promise<AgentIssue> =>
    web(keys, 'POST', { name: '测试助手', access, days: 1 }, 201)
  async function connect(token: string) {
    const client = new Client({ name: 'studio-isolated-test', version: '1.0.0' })
    const http = new StreamableHTTPClientTransport(new URL(current.url + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    await client.connect(http, { timeout: 5000 })
    t.after(() => client.close())
    return client
  }
  const probe = async (token?: string, origin?: string) => {
    const res = await fetch(current.url + '/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
        ...(origin && { origin }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    await res.arrayBuffer()
    return res.status
  }
  return {
    web,
    browser,
    path,
    keys,
    issue,
    connect,
    probe,
    db: current.core.db,
    core: current.core,
    restart: async () => {
      await current.stop()
      current = await start()
    },
  }
}

test('MCP：真实 SDK 握手、单画板只读及图片预览，受限字段、密钥和其他账户隔离', async (t) => {
  const { web, browser, keys, issue, connect, probe, db } = await fixture(t)
  const guest = await browser(false)
  await guest(keys, 'GET', undefined, 403)
  const other = await browser()
  await other(keys, 'POST', { name: '另一个', access: 'edit', days: 1 }, 404)
  await web(keys, 'POST', { name: '申请', access: 'admin', days: 1 }, 400)
  const { key, token } = await issue()
  assert.ok(!JSON.stringify(await web(keys)).includes(token))
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM mcp_keys').all()).includes(token))
  await other(keys + '/' + key.id, 'DELETE', undefined, 404)
  assert.equal(await probe(), 401)
  assert.equal(await probe(token, 'https://foreign.invalid'), 403)
  await web('/mcp', 'POST', { jsonrpc: '2.0', method: 'tools/list', id: 1 }, 401)
  const client = await connect(token)
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map((v) => v.name).sort(), ['canvas_preview_image', 'canvas_read'])
  const snapshot = await client.callTool({ name: 'canvas_read', arguments: { limit: 1 } })
  assert.equal(result(snapshot).total, 2)
  assert.equal(result(snapshot).nextOffset, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /sample-sun|sample-hills|hidden|channel/)
  const image = await client.callTool({ name: 'canvas_preview_image', arguments: { itemId: 'source' } })
  const [item] = image.content as { type: string; data: string }[]
  assert.equal(item.type, 'image')
  assert.equal((await sharp(Buffer.from(item.data, 'base64')).metadata()).width, 512)
  for (const itemId of ['hidden', 'locked', 'sample-sun'])
    assert.equal(
      (await client.callTool({ name: 'canvas_preview_image', arguments: { itemId } })).isError,
      true,
    )
  const cannotWrite = client.callTool({
    name: 'canvas_add_note',
    arguments: { revision: 1, text: '不能写', x: 0, y: 0 },
  })
  assert.ok(
    await cannotWrite.then(
      (r) => r.isError,
      () => true,
    ),
  )
  assert.ok((await web(keys))[0].lastUsed > 0)
  await web(keys + '/' + key.id, 'DELETE', undefined, 204)
  assert.equal(await probe(token), 401)
})

test('MCP：读取图片期间撤销权限，不发布已读取的像素', async (t) => {
  const { core, issue, connect, web, keys } = await fixture(t)
  const { key, token } = await issue()
  const client = await connect(token)
  const load = core.load!
  core.load = async (...args) => {
    const result = await load(...args)
    await web(keys + '/' + key.id, 'DELETE', undefined, 204)
    return result
  }
  const response = await client.callTool({ name: 'canvas_preview_image', arguments: { itemId: 'source' } })
  assert.equal(response.isError, true)
  assert.doesNotMatch(JSON.stringify(response), /image\/png/)
})

test('MCP：真实 SDK 便签、移动、图片、带参考的生成框；原子回滚、版本冲突、刷新与重启', async (t) => {
  const { web, path, issue, connect, db, restart } = await fixture(t)
  const { token } = await issue('edit')
  const client = await connect(token)
  assert.equal((await client.listTools()).tools.length, 6)
  const add = {
    name: 'canvas_add_note',
    arguments: { revision: 1, text: '测试任务', x: 123, y: 45, tone: 'blue' },
  }
  const results = await Promise.all([client.callTool(add), client.callTool(add)])
  assert.equal(results.filter((r) => r.isError).length, 1)
  assert.ok(JSON.stringify(results.find((r) => r.isError)).includes('版本冲突'))
  const board: Project = await web(path)
  const note = board.scene.items.at(-1)!
  assert.equal(note.text, '测试任务')
  assert.equal(note.noteTone, 'blue')
  const move = { itemId: note.id, x: 200, y: 400 }
  const invalid = await client.callTool({
    name: 'canvas_move_items',
    arguments: { revision: 2, moves: [move, { ...move, itemId: 'locked' }] },
  })
  assert.equal(invalid.isError, true)
  assert.equal((await web(path)).scene.items.at(-1).x, 123)
  const moved = await client.callTool({
    name: 'canvas_move_items',
    arguments: { revision: 2, moves: [move] },
  })
  assert.equal(result(moved).revision, 3)
  const image = await sharp({ create: { width: 28, height: 20, channels: 3, background: '#104254' } })
    .png()
    .toBuffer()
  const args = {
    revision: 3,
    name: '小图',
    x: 300,
    y: 60,
    base64: image.toString('base64'),
    mime: 'image/png',
  }
  const wrong = await client.callTool({
    name: 'canvas_add_image',
    arguments: { ...args, mime: 'image/jpeg' },
  })
  assert.equal(wrong.isError, true)
  const saved = await client.callTool({ name: 'canvas_add_image', arguments: args })
  assert.equal(result(saved).revision, 4)
  const uploaded = (await web(path)).scene.items.at(-1)
  assert.equal(uploaded.w, 28)
  const draft = { revision: 4, x: 550, y: 22, prompt: '使用参考图' }
  for (const inputs of [['hidden'], ['missing'], ['source', 'source']]) {
    assert.equal(
      (await client.callTool({ name: 'canvas_add_draft', arguments: { ...draft, inputs } })).isError,
      true,
    )
  }
  const inputs = [uploaded.id, 'source', note.id]
  const frame = await client.callTool({ name: 'canvas_add_draft', arguments: { ...draft, inputs } })
  assert.equal(result(frame).revision, 5)
  assert.deepEqual(await web(path + '/mcp-updates'), { base: 1, revision: 5, watching: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get()?.n, 0)
  await web(path, 'PUT', board, 409)
  await restart()
  const again = await connect(token)
  const read = await again.callTool({ name: 'canvas_read', arguments: {} })
  assert.equal(result(read).revision, 5)
  const after: Project = await web(path)
  assert.deepEqual(after.scene.items.at(-1)?.inputs, inputs)
  assert.equal(after.scene.items.find((i) => i.id === note.id)?.x, 200)
  await web(path, 'PUT', after)
  assert.deepEqual(await web(path + '/mcp-updates'), { base: 6, revision: 6, watching: true })
})

test('MCP 全权：显式授权、跨画板同步、素材、渠道、偏好、幂等试绘、账号隔离与跨板撤销', async (t) => {
  const { web, path, keys, connect, db, browser, probe, restart } = await fixture(t)
  const me = await web('/me')
  const options = {
    name: '离线助手',
    account: me.id,
    access: 'full',
    days: 1,
    role: 'member',
    confirmed: true,
  }
  await web(keys, 'POST', { ...options, confirmed: false }, 400)
  await web(keys, 'POST', { ...options, role: 'admin' }, 409)
  await web(keys, 'POST', { ...options, account: randomUUID() }, 409)
  const { key, token } = await web(keys, 'POST', options, 201)
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM mcp_accounts').all()).includes(token))
  const client = await connect(token)
  const tools = (await client.listTools()).tools.map((v) => v.name)
  t.diagnostic(`普通账号 ${tools.length} 个工具`)
  assert.ok(!tools.some((name) => name.startsWith('admin_')))
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args })
  assert.equal((await call('admin_users')).isError, true)
  assert.equal(result(await call('account_info')).id, me.id)
  assert.equal(result(await call('project_read', { id: path.split('/').at(-1) })).title, '测试画板')
  const extra = result(await call('project_create', { title: '第二页', scene: { items: [] } }))
  const id = extra.id
  assert.equal((result(await call('project_list')).items as unknown[]).length, 2)
  assert.equal((await web(`/projects/${id}/mcp-keys`))[0].id, key.id)
  assert.equal(result(await call('preferences_update', { lastProject: id })).lastProject, id)
  assert.equal(result(await call('preferences_read')).lastProject, id)
  const p = result(await call('prompt_create', { title: '收藏', text: '绘制绿色纸船' }))
  assert.equal((await call('prompt_delete', { id: p.id })).isError, true)
  assert.equal(result(await call('prompt_delete', { id: p.id, confirmed: true })).ok, true)
  const other = await browser()
  const foreign = await other('/projects', 'POST', { title: '其他账号', scene: { items: [] } }, 201)
  assert.equal((await call('project_read', { id: foreign.id })).isError, true)
  assert.equal((await call('project_delete', { id: foreign.id, confirmed: true })).isError, true)
  const image = await sharp({ create: { width: 8, height: 10, channels: 4, background: '#00334466' } })
    .png()
    .toBuffer()
  const m = result(
    await call('media_upload', { name: '透明', mime: 'image/png', base64: image.toString('base64') }),
  )
  assert.equal(result(await call('media_read', { id: m.id })).base64, image.toString('base64'))
  const scene = { items: [{ id: 'a', name: '透明', x: 0, y: 0, w: 8, h: 10, media: m.id }] }
  const save = { id, title: '第二页编辑', rev: 1, scene, confirmed: true }
  assert.equal(result(await call('project_save', save)).rev, 2)
  assert.equal((await call('project_save', save)).isError, true)
  assert.deepEqual(await web(`/projects/${id}/mcp-updates`), { watching: true, base: 1, revision: 2 })
  const job = {
    project: id,
    key: randomUUID(),
    confirmed: true,
    channel: 'preview',
    action: 'create',
    count: 1,
    prompt: '绿色纸船',
    sources: [],
    refs: [],
    tier: '1K',
    ratio: '1:1',
    format: 'png',
  }
  assert.equal((await call('job_submit', { ...job, confirmed: false })).isError, true)
  const first = result(await call('job_submit', job))
  assert.equal(result(await call('job_submit', job)).id, first.id)
  assert.equal((result(await call('job_list', { project: id })).items as unknown[]).length, 1)
  assert.ok((await web(`/projects/${id}/mcp-updates`)).jobsVersion > 0)
  const secret = randomUUID()
  const channel = result(
    await call('channel_create', {
      name: '离线通道',
      kind: 'openai',
      model: 'gpt-image-2',
      url: 'https://api.wukong.support/v1',
      shared: false,
      secret,
      confirmed: true,
    }),
  )
  assert.ok(!JSON.stringify([channel, await call('channel_list')]).includes(secret))
  assert.equal(result(await call('channel_delete', { id: channel.id, confirmed: true })).ok, true)
  await web(path, 'DELETE', undefined, 204)
  assert.equal(result(await call('account_info')).projectId, null)
  assert.equal((await call('canvas_read')).isError, true)
  assert.equal(result(await call('project_read', { id })).id, id)
  await restart()
  assert.equal(await probe(token), 200)
  await web(`/projects/${id}/mcp-keys/${key.id}`, 'DELETE', undefined, 204)
  assert.equal(await probe(token), 401)
})

test('MCP 全权：角色变化、到期、改密与停用使授权失效；管理员复用控制台与审计', async (t) => {
  const { web, keys, connect, db, probe } = await fixture(t)
  const me = await web('/me')
  const issue = (role = 'member') =>
    web(
      keys,
      'POST',
      { name: '离线管理', account: me.id, access: 'full', days: 1, role, confirmed: true },
      201,
    )
  const expired = await issue()
  db.prepare('UPDATE mcp_accounts SET expires=0').run()
  assert.equal(await probe(expired.token), 401)
  const disabled = await issue()
  db.prepare('INSERT INTO disabled_users(owner) VALUES(?)').run(me.id)
  db.prepare('DELETE FROM disabled_users WHERE owner=?').run(me.id)
  assert.equal(await probe(disabled.token), 401)
  const changed = await issue()
  db.prepare('UPDATE users SET password=? WHERE id=?').run(randomUUID(), me.id)
  assert.equal(await probe(changed.token), 401)
  const before = await issue()
  db.prepare("UPDATE users SET role='admin' WHERE id=?").run(me.id)
  assert.equal(await probe(before.token), 401)
  const admin = await issue('admin'),
    c = await connect(admin.token)
  const tools = (await c.listTools()).tools
  t.diagnostic(`管理员 ${tools.length} 个工具`)
  assert.ok(tools.some((v) => v.name === 'admin_queue_update'))
  const call = (name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args })
  const policy = { concurrency: 128, timeoutSeconds: 120, paused: false, confirmed: true }
  assert.equal((await call('admin_queue_update', { ...policy, confirmed: false })).isError, true)
  result(await call('admin_queue_update', policy))
  assert.match(JSON.stringify(await web('/admin/queue')), /"concurrency":128/)
  for (const name of [
    'admin_audit',
    'admin_queue',
    'admin_storage',
    'admin_users',
    'admin_errors',
    'admin_shared',
    'admin_branding',
    'admin_cleanup_list',
  ])
    result(await call(name))
  assert.match(JSON.stringify(await call('admin_audit')), /queue.update/)
  db.prepare("INSERT INTO admin_runtime_errors(created,source,code) VALUES(?,'server','internal')").run(
    Date.now(),
  )
  const errors = result(await call('admin_errors', { source: 'server' })).items as { id: string }[]
  assert.equal(result(await call('admin_error', { id: errors[0].id })).message, '服务内部错误')
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(me.id)
  assert.equal(await probe(admin.token), 401)
})

test('MCP：撤销、过期、重置密码、禁用后恢复和删除画板均不会遗留访问权', async (t) => {
  const { issue, db, web, path, probe } = await fixture(t)
  const expired = await issue()
  db.prepare('UPDATE mcp_keys SET expires=0').run()
  assert.equal(await probe(expired.token), 401)
  const uid = (await web('/me')).id
  const disabled = await issue()
  db.prepare('INSERT INTO disabled_users(owner) VALUES(?)').run(uid)
  db.prepare('DELETE FROM disabled_users WHERE owner=?').run(uid)
  assert.equal(await probe(disabled.token), 401)
  const changed = await issue()
  db.prepare('UPDATE users SET password=? WHERE id=?').run(randomUUID(), uid)
  assert.equal(await probe(changed.token), 401)
  const deleted = await issue()
  await web(path, 'DELETE', undefined, 204)
  assert.equal(await probe(deleted.token), 401)
  assert.equal(db.prepare('SELECT count(*) n FROM mcp_keys').get()?.n, 0)
})
