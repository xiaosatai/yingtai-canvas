import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve, needsAdmin } from '../deploy/portable/site.mjs'

const headers = { 'content-type': 'application/json', 'x-studio': '1' }
const name = '测试管理员'
const password = randomUUID()
const setup = () => ({ name, password })
const login = async (url) => {
  const res = await fetch(url + 'api/login', { method: 'POST', headers, body: JSON.stringify(setup()) })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).role, 'admin')
  return res.headers.get('set-cookie').split(';')[0]
}

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), '映台 Mac 空格-'))
  const www = join(temp, 'www')
  mkdirSync(www)
  writeFileSync(join(www, 'index.html'), '<title>映台</title>')
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  return { www, port: 0, dir: join(temp, '数据'), setup }
}

test('Mac / Linux 独立入口：静态目录隔离、管理员首次初始化、登录和重启保留图片与策略', async (t) => {
  const options = fixture(t)
  assert.equal(needsAdmin(options.dir), true)
  const { url, stop, first } = await serve(options)
  let id
  try {
    assert.equal(first, true)
    assert.equal(process.env.STUDIO_ADMIN_PASSWORD, undefined)
    assert.match(await (await fetch(url)).text(), /映台/)
    assert.equal((await (await fetch(url + 'api/branding')).json()).name, '映台画布')
    for (const path of ['server/src/app.ts', 'runtime/bin/node', 'channel.key', 'data/studio.sqlite'])
      assert.equal((await fetch(url + path)).status, 404)
    assert.equal((await fetch(url + 'api/admin/video-relay')).status, 401)
    assert.equal((await (await fetch(url + 'api/registration')).json()).enabled, false)
    const cookie = await login(url)
    const auth = { headers: { cookie } }
    assert.equal((await fetch(url + 'api/admin/video-relay', auth)).status, 200)
    const data = readFileSync(new URL('../server/samples/sample-sun.webp', import.meta.url))
    const upload = await fetch(url + 'api/media', {
      method: 'POST',
      headers: { 'content-type': 'image/webp', 'x-studio': '1', cookie },
      body: data,
    })
    assert.equal(upload.status, 201)
    id = (await upload.json()).id
    assert.ok(id)
    await assert.rejects(serve({ ...options, port: Number(new URL(url).port) }), { code: 'EADDRINUSE' })
  } finally {
    await stop()
  }
  assert.equal(needsAdmin(options.dir), false)
  const next = await serve({ ...options, setup: () => assert.fail('不能重复创建管理员') })
  try {
    assert.equal(next.first, false)
    const cookie = await login(next.url)
    assert.equal((await fetch(next.url + 'api/media/' + id, { headers: { cookie } })).status, 200)
  } finally {
    await next.stop()
  }
})

test('Mac 启动：取消初始化不生成数据库，不能从公网地址共享', async (t) => {
  const options = fixture(t)
  await assert.rejects(serve({ ...options, setup: () => Promise.reject(Error('取消')) }), /取消/)
  assert.equal(needsAdmin(options.dir), true)
  await assert.rejects(serve({ ...options, nic: { address: '203.0.113.5', prefix: 24 } }), /私有子网/)
})
