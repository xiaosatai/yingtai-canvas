import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { createApp } from '../src/app.ts'
import { testServer } from './local-http.ts'
import { defaultBranding, maxLogoBytes, type Branding } from '../../shared/branding.ts'

const settings = '/api/admin/branding'
const dataUrl = (data: Buffer, mime = 'png') => `data:image/${mime};base64,${data.toString('base64')}`
const sample = (background = '#16574799') =>
  sharp({ create: { width: 512, height: 256, channels: 4, background } })

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-branding-'))
  const admin = { name: 'BrandingQA', password: randomUUID() }
  const start = async () => {
    const old = process.env
    let instance
    try {
      process.env = { STUDIO_ADMIN_NAME: admin.name, STUDIO_ADMIN_PASSWORD: admin.password }
      instance = createApp(dir)
    } finally {
      process.env = old
    }
    const server = await testServer(instance.app)
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return {
      url: `http://127.0.0.1:${address.port}`,
      stop: async () => {
        await new Promise<void>((r) => server.close(() => r()))
        instance.close()
      },
    }
  }
  let instance = await start()
  t.after(async () => {
    await instance.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const session = () => {
    let cookie = ''
    return async (path: string, method = 'GET', body?: object, status = 200) => {
      const res = await fetch(instance.url + path, {
        method,
        headers: { cookie, 'X-Studio': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      assert.equal(res.status, status, `${method} ${path}`)
      return res
    }
  }
  const manager = session()
  await manager('/api/login', 'POST', admin)
  return {
    session,
    manager,
    restart: async () => {
      await instance.stop()
      instance = await start()
    },
  }
}

test('全站品牌：仅管理员可写，访客可读，图标与名称独立，重启后保持，恢复默认有审计', async (t) => {
  const { manager, session, restart } = await fixture(t)
  const guest = session()
  const read = async (): Promise<Branding> => (await guest('/api/branding')).json()
  assert.deepEqual(await read(), defaultBranding)
  await guest(settings, 'GET', undefined, 401)
  await guest(settings, 'PUT', { name: '测试', revision: 0 }, 401)
  await guest('/api/me')
  await guest(settings, 'PUT', { name: '测试', revision: 0 }, 403)
  await guest('/api/register', 'POST', { name: 'BrandReader', password: randomUUID() })
  await guest(settings, 'GET', undefined, 403)
  await guest(settings, 'PUT', { name: '测试', revision: 0 }, 403)
  const logo = dataUrl(await sample().withMetadata().png().toBuffer())
  const written: Branding = await (
    await manager(settings, 'PUT', { revision: 0, name: '  云景设计  ', logo })
  ).json()
  assert.deepEqual(written, { revision: 1, name: '云景设计', logo: '/api/branding/logo?v=1' })
  assert.deepEqual(await read(), written)
  const result = await guest(written.logo!)
  assert.equal(result.headers.get('content-type'), 'image/png')
  const png = Buffer.from(await result.arrayBuffer())
  const info = await sharp(png).metadata()
  assert.deepEqual([info.width, info.height, info.hasAlpha, info.exif], [256, 128, true, undefined])
  assert.deepEqual(await (await manager('/api/media')).json(), [])
  await manager(settings, 'PUT', { revision: 0, name: '旧配置', logo: null }, 409)
  assert.deepEqual(await read(), written)
  await manager(settings, 'PUT', { revision: 1, name: '更名' })
  await restart()
  const saved = await read()
  assert.equal(saved.name, '更名')
  assert.deepEqual(Buffer.from(await (await guest(saved.logo!)).arrayBuffer()), png)
  await manager(settings, 'PUT', { revision: 2, name: '更名', logo: null })
  assert.deepEqual(await read(), { revision: 3, name: '更名', logo: null })
  await guest('/api/branding/logo', 'GET', undefined, 404)
  await manager(settings, 'PUT', { revision: 3, name: defaultBranding.name, logo: null })
  assert.deepEqual(await read(), { ...defaultBranding, revision: 4 })
  const log = await (await manager('/api/admin/audit-events')).json()
  assert.equal(log.items.filter((x: { action: string }) => x.action === 'branding.update').length, 4)
  assert.ok(!JSON.stringify(log).includes('base64'))
})

test('全站品牌：拒绝无效名称、过大、伪装、空白图且不部分保存；JPEG、WebP 可替换', async (t) => {
  const { manager } = await fixture(t)
  const request = (data: object, status = 400) =>
    manager(settings, 'PUT', { name: '应不生效', revision: 0, ...data }, status)
  for (const name of ['   ', '画'.repeat(25), 'a\nb', '\u200b']) await request({ name })
  for (const logo of [
    'https://example.invalid/logo',
    'data:image/svg+xml;base64,PHN2Zz4=',
    dataUrl(Buffer.from('not png')),
    dataUrl(await sample('#11223300').png().toBuffer()),
    dataUrl(await sample().jpeg().toBuffer()),
  ])
    await request({ logo })
  await request({ logo: dataUrl(Buffer.alloc(maxLogoBytes + 1)) }, 413)
  await request({ revision: -1 })
  assert.deepEqual(await (await manager(settings)).json(), defaultBranding)
  for (const [revision, format] of (['jpeg', 'webp'] as const).entries()) {
    const logo = dataUrl(await sample().toFormat(format).toBuffer(), format)
    const brand: Branding = await (await manager(settings, 'PUT', { revision, name: '设计组', logo })).json()
    assert.equal(brand.revision, revision + 1)
    assert.equal((await manager(brand.logo!)).headers.get('content-type'), 'image/png')
  }
})
