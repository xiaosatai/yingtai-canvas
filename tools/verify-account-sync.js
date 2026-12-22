// Playwright CLI run-code --filename. Run only against a freshly isolated local database on 17426/17427.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('Isolated local site on 17426 required')
  const checks = []
  const errors = []
  const check = (ok, label) => {
    if (!ok) throw Error(label)
    checks.push(label)
  }
  const button = (p, name) => p.getByRole('button', { name, exact: true })
  const click = (p, name) => button(p, name).click()
  const ready = (p) => p.locator('.model-choice').waitFor()
  const read = (p, path) => p.evaluate(async (path) => {
    const res = await fetch('/api' + path)
    if (!res.ok) throw Error('Expected success from local fixture: ' + res.status)
    return res.json()
  }, path)
  const signedIn = (p) => button(p, '账号设置').waitFor()
  const auth = async (p, name, password, registering) => {
    await click(p, '注册或登录')
    const form = p.locator('.st-dialog form:visible').filter({ has: p.locator('#st-password') })
    if (!registering) await form.getByRole('button', { name: '已有账户？登录', exact: true }).click()
    await form.locator('input[name=name]').fill(name)
    await form.locator('input[name=password]').fill(password)
    await form.getByRole('button', { name: registering ? '注册并保留画板' : '登录', exact: true }).click()
    await signedIn(p)
    await ready(p)
  }
  const theme = async (p, name, id) => {
    await click(p, '外观主题')
    await p.getByRole('menuitemradio', { name }).click()
    await p.waitForFunction((id) => document.documentElement.dataset.theme === id, id)
  }
  const id = (p) => p.locator('main[data-project]').getAttribute('data-project')
  const create = async (p, name) => {
    await p.locator('.app-bar').getByRole('button', { name: '新建画板', exact: true }).click()
    const dialog = p.getByRole('dialog', { name: '新建画板' })
    await dialog.getByLabel('画板名称').fill(name)
    await dialog.getByRole('button', { name: '创建', exact: true }).click()
    await p.locator('.title-btn strong').filter({ hasText: name }).waitFor()
    return id(p)
  }
  const pref = (p, owner, values) => p.waitForFunction(async ({ owner, values }) => {
    const res = await fetch('/api/account/preferences', { headers: { 'X-Studio-Account': owner } })
    if (!res.ok) return false
    const got = await res.json()
    return Object.entries(values).every(([key, value]) => key === 'count' ? got.drawing?.count === value : got[key] === value)
  }, { owner, values }, { polling: 200 })
  const observe = (p) => {
    p.setDefaultTimeout(9000)
    p.on('pageerror', (e) => errors.push(e.message))
  }

  observe(page)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto(origin)
  await ready(page)
  const actor = await read(page, '/me')
  check(actor.role === 'guest' && (await read(page, '/registration')).enabled, '新访客及隔离自助注册可用')
  const browser = page.context().browser()
  if (!browser) throw Error('需要可新开隔离浏览器上下文的 Edge 会话')
  const seed = await page.evaluate(() => crypto.randomUUID().replaceAll('-', '').slice(0, 12))
  const name = 'SyncQA_' + seed
  const password = 'sync-fixture-' + seed
  const titleA = '同步验收 A ' + seed
  const titleB = '同步验收 B ' + seed
  await auth(page, name, password, true)
  const owner = await read(page, '/me')
  check(owner.id === actor.id && owner.role === 'member', '注册保留访客已有工作区')

  const a = await create(page, titleA)
  await theme(page, /^午夜蓝/, 'midnight')
  await click(page, '增加张数')
  await click(page, '生成参数')
  await click(page, '设为画板与新建画板的默认参数')
  await pref(page, owner.id, { theme: 'midnight', count: 2, lastProject: a })
  const png64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#5853d8'
    ctx.fillRect(0, 0, 64, 64)
    return canvas.toDataURL().split(',')[1]
  })
  const upload = page.waitForResponse((r) => r.url() === origin + '/api/media' && r.request().method() === 'POST')
  await page.locator('input[aria-label="选择图片文件"]').setInputFiles({
    name: 'sync-fixture.png', mimeType: 'image/png', buffer: Buffer.from(png64, 'base64'),
  })
  const uploaded = await upload
  check(uploaded.ok(), '会话 A 上传合成 PNG')
  const media = await uploaded.json()
  await page.waitForFunction(async ({ a, media }) => {
    const res = await fetch('/api/projects/' + a)
    return res.ok && (await res.json()).scene.items.some((item) => item.media === media)
  }, { a, media: media.id }, { polling: 200 })

  const b = await create(page, titleB)
  await pref(page, owner.id, { lastProject: b })
  await click(page, '切换画板')
  await page.locator('.list-item button').filter({ hasText: titleA }).click()
  await page.locator('.title-btn strong').filter({ hasText: titleA }).waitFor()
  await pref(page, owner.id, { lastProject: a })
  check((await read(page, '/projects'))[0]?.id === b, '最后打开画板与最近修改画板不同')

  const device = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  try {
    const next = await device.newPage()
    observe(next)
    await next.goto(origin)
    await ready(next)
    check((await read(next, '/me')).id !== owner.id, '会话 B 不共享 cookie 或浏览器存储')
    check(!(await read(next, '/projects')).some((p) => p.id === a), '访客无法列出会员画板')
    const guestMedia = await next.evaluate(async (asset) => (await fetch('/api/media/' + asset)).status, media.id)
    check(guestMedia === 404, '未登录无法下载会员图片')
    await auth(next, name, password, false)
    await next.waitForFunction((id) => location.hash === '#' + id, a)
    check(await id(next) === a, '新会话网页登录后恢复最后画板')
    await next.waitForFunction(() => document.documentElement.dataset.theme === 'midnight')
    checks.push('新会话恢复已保存主题')
    const project = await read(next, '/projects/' + a)
    check(project.scene.items.some((item) => item.media === media.id), '画板中保留之前上传的图片')
    const contents = await next.evaluate(async (asset) => {
      const res = await fetch('/api/media/' + asset)
      const bytes = await res.arrayBuffer()
      return res.ok ? btoa(String.fromCharCode(...new Uint8Array(bytes))) : ''
    }, media.id)
    check(contents === png64, '新设备可下载一致的 PNG 原件')
    await create(next, '同步验收 C ' + seed)
    const count = button(next, '设置生成张数')
    await count.waitFor()
    check((await count.textContent()).trim() === '2 张', '新设备的新画板加载账号绘图默认值')
    await click(next, '账号设置')
    await click(next, '退出登录')
    await button(next, '注册或登录').waitFor()
    await ready(next)
    check(!(await read(next, '/projects')).some((p) => p.id === a || p.id === b), '退出后与账号项目隔离')
    check(await next.evaluate(() => document.documentElement.dataset.theme !== 'midnight'), '退出后不向访客泄漏账号主题')
  } finally {
    await device.close()
  }
  check(!errors.length, '无页面异常：' + errors.join('; '))
  return checks
}
