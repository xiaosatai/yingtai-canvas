// Run after manually signing into the isolated fixture with an administrator account:
// npx.cmd --yes --package @playwright/cli playwright-cli -s=opsFinal run-code --filename tools/verify-ops.js
async function verifyOps(page) {
  const target = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== target) throw Error('Only the isolated 17426 fixture is allowed')
  page.setDefaultTimeout(8000)
  await page.setViewportSize({ width: 1360, height: 900 })
  const results = []
  const errors = []
  const pageError = (error) => errors.push(error.name)
  page.on('pageerror', pageError)
  const assert = (condition, description) => {
    if (!condition) throw Error(description)
  }
  const outcome = (description) => results.push(description)
  const button = (name, place = page) => place.getByRole('button', { name, exact: true })
  const heading = (name, place = page) => place.getByRole('heading', { name, exact: true })
  const wait = (locator) => locator.waitFor({ state: 'visible' })
  const dialog = page.getByRole('dialog', { name: '设置' })
  const sub = (name) => button(name, dialog.getByRole('navigation', { name: '管理控制台分区' }))
  const screen = (name) =>
    page.screenshot({ path: `output/playwright/ops-${name}.png`, animations: 'disabled' })
  const endpoint = (path, method = 'GET', body, credentials = 'same-origin', current = page) =>
    current.evaluate(
      async ({ path, method, body, credentials }) => {
        const response = await fetch('/api' + path, {
          method,
          credentials,
          headers: { 'Content-Type': 'application/json', 'X-Studio': '1' },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: 'no-store',
        })
        return { status: response.status, json: await response.json().catch(() => null) }
      },
      { path, method, body, credentials },
    )
  const read = async (path) => {
    const response = await endpoint(path)
    assert(response.status === 200, `Unexpected GET ${path}: ${response.status}`)
    return response.json
  }
  const control = async (kind, action) => {
    const path = `/admin/${kind}`
    const baseline = await read(path)
    const value =
      kind === 'queue'
        ? {
            concurrency: baseline.concurrency,
            timeoutSeconds: baseline.timeoutSeconds,
            paused: baseline.paused,
          }
        : { enabled: baseline.enabled }
    try {
      await action(value)
    } finally {
      const current = await read(path)
      if (Object.entries(value).some(([key, old]) => old !== current[key])) {
        const restored = await endpoint(path, 'PUT', value)
        assert(restored.status === 200, `${kind} restoration failed`)
      }
      const restored = await read(path)
      assert(
        Object.entries(value).every(([key, old]) => old === restored[key]),
        `${kind} restoration verification failed`,
      )
    }
  }

  const denied = [
    '/admin/branding',
    '/admin/users',
    '/admin/registration',
    '/admin/shared',
    '/admin/queue',
    '/admin/storage',
    '/admin/errors',
    '/admin/audit-events',
  ]
  let other
  try {
    assert(
      (await read('/me')).role === 'admin',
      'An isolated administrator must sign in before running this file',
    )
    for (const path of denied)
      assert((await endpoint(path, 'GET', undefined, 'omit')).status === 401, `Anonymous allowed ${path}`)

    if (await dialog.isVisible()) await button('关闭设置', dialog).click()
    await button('账号设置').click()
    await button('管理', dialog).click()
    await wait(heading('账户与注册', dialog))
    await wait(dialog.getByText('自助注册', { exact: false }).first())
    await screen('management')
    await sub('站点品牌').click()
    await wait(heading('站点品牌', dialog))
    await wait(dialog.getByRole('textbox', { name: '站点名称' }))
    await sub('账户与注册').click()
    await wait(heading('账户与注册', dialog))

    const tag = `OpsQA-${Date.now()}`
    const password = await page.evaluate(() => crypto.randomUUID())
    await button('新建账户', dialog).click()
    await dialog.getByLabel('账户名称', { exact: true }).fill(tag)
    await dialog.getByLabel('初始密码', { exact: true }).fill(password)
    await button('创建账户', dialog).click()
    const row = dialog.getByRole('listitem').filter({ hasText: tag })
    await wait(row.getByText('已启用', { exact: true }))
    const createdAccount = (await read(`/admin/users?q=${tag}`)).items.find((record) => record.name === tag)
    assert(createdAccount?.id, 'New fixture account is missing from API search')

    other = await page.context().browser().newContext()
    other.setDefaultTimeout(8000)
    const member = await other.newPage()
    await member.goto(target + '/')
    await button('注册或登录', member).click()
    const memberDialog = member.getByRole('dialog', { name: '设置' })
    if ((await endpoint('/registration', 'GET', undefined, 'same-origin', member)).json.enabled) {
      const registrationState = button('已有账户？登录', memberDialog).or(button('注册新账户', memberDialog))
      await wait(registrationState)
      if (await button('已有账户？登录', memberDialog).isVisible())
        await button('已有账户？登录', memberDialog).click()
    }
    await wait(heading('登录已有账户', memberDialog))
    await memberDialog.getByLabel('账号', { exact: true }).fill(tag)
    await memberDialog.getByLabel('密码', { exact: true }).fill(password)
    await button('登录', memberDialog).click()
    await wait(button('账号设置', member))
    await button('账号设置', member).click()
    assert((await button('管理', memberDialog).count()) === 0, 'A member can see the admin nav')
    for (const path of denied)
      assert(
        (await endpoint(path, 'GET', undefined, 'same-origin', member)).status === 403,
        `Member allowed ${path}`,
      )
    outcome('Anonymous 401; signed-in member 403 and no admin menu')

    try {
      await button('禁用', row).click()
      await button('确认禁用', row).click()
      await wait(row.getByText('已禁用', { exact: true }))
      assert(
        (await endpoint('/projects', 'GET', undefined, 'same-origin', member)).status === 401,
        'Disabled member retained access',
      )
    } finally {
      const account = (await read(`/admin/users?q=${tag}`)).items.find((record) => record.name === tag)
      if (account?.disabled) {
        if (await button('恢复', row).isVisible()) {
          await button('恢复', row).click()
          await button('确认恢复', row).click()
          await wait(row.getByText('已启用', { exact: true }))
        } else {
          assert(
            (await endpoint(`/admin/users/${account.id}`, 'PATCH', { disabled: false })).status === 200,
            'Fixture account restoration failed',
          )
        }
      }
    }
    outcome('Temporary account created, disabled with session revocation, and restored')

    await control('registration', async ({ enabled }) => {
      await button(enabled ? '关闭注册' : '开放注册', dialog).click()
      await wait(button(enabled ? '开放注册' : '关闭注册', dialog))
      assert((await read('/registration')).enabled === !enabled, 'Registration setting did not change')
    })
    outcome('Registration switch persisted then restored')

    await sub('共享渠道').click()
    await wait(heading('共享渠道', dialog))
    await control('shared', async ({ enabled }) => {
      await button(enabled ? '关闭共享' : '开启共享', dialog).click()
      await button(enabled ? '确认关闭' : '确认开启', dialog).click()
      await wait(button(enabled ? '开启共享' : '关闭共享', dialog))
      assert((await read('/admin/shared')).enabled === !enabled, 'Sharing switch did not change')
    })
    outcome('Global sharing switch persisted then restored; no upstream catalog or render called')

    await sub('任务队列').click()
    await wait(heading('任务队列', dialog))
    await control('queue', async ({ paused }) => {
      await dialog.getByRole('checkbox', { name: '暂停领取新任务' }).setChecked(!paused)
      await button('保存队列设置', dialog).click()
      await wait(dialog.getByText('队列设置已保存。', { exact: true }))
      assert((await read('/admin/queue')).paused === !paused, 'Queue switch did not change')
    })
    outcome('Queue pause switch persisted then immediately restored')

    await sub('对象存储').click()
    const storage = dialog.getByRole('region', { name: '对象存储管理' })
    await wait(heading('对象存储', storage))
    await wait(button('应用写入模式', storage))
    assert(await button('应用写入模式', storage).isDisabled(), 'Unchanged storage mode can be submitted')
    await screen('storage')
    await button('新增配置', storage).click()
    await wait(heading('新增对象存储配置', storage))
    assert(
      (await storage.locator('input[type=password]').count()) >= 1,
      'Storage secret fields are not masked',
    )
    await storage
      .getByRole('form', { name: '新增对象存储配置' })
      .evaluate((element) => element.scrollIntoView({ block: 'start' }))
    await screen('storage-editor')
    await button('取消', storage).click()
    await button('预览清理', storage).click()
    const previewSummary = storage.getByText(/这批可清理 \d+ 条/)
    await wait(previewSummary)
    await storage
      .getByRole('region', { name: '清理过期生成图片' })
      .evaluate((element) => element.scrollIntoView({ block: 'end' }))
    await screen('storage-preview')
    const deleteInput = storage.getByLabel(/删除不可撤销/)
    const deleteButton = button('永久删除本批', storage)
    if (await deleteInput.count()) {
      assert(await deleteButton.isDisabled(), 'Cleanup confirmation can be bypassed')
    } else {
      assert((await deleteButton.count()) === 0, 'Cleanup is available for empty preview')
    }
    outcome('Storage settings, masked editor and real cleanup preview checked; no save, probe or delete')

    // Only these harmless mocked reads run here; block every storage mutation at the browser boundary.
    const storageFixture = await read('/admin/storage')
    const routes = '**/api/admin/storage**'
    const stubStorage = async (route) => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (path === '/api/admin/storage' && req.method() === 'GET') {
        return route.fulfill({
          json: {
            ...storageFixture,
            profiles: [
              {
                id: 'unused-fixture-profile',
                name: '模拟连接 · 不访问云端',
                revision: 1,
                provider: 'oss',
                endpoint: 'https://storage-fixture.invalid',
                region: 'cn-hangzhou',
                bucket: 'isolated-fixture',
                prefix: 'test/',
                virtualHosted: true,
                hasSessionToken: true,
                verifiedAt: null,
                mediaCount: 0,
                retainedCount: 0,
              },
            ],
          },
        })
      }
      if (path === '/api/admin/storage/cleanup/preview' && req.method() === 'POST') {
        return route.fulfill({
          json: {
            id: 'unused-fixture-preview',
            count: 1,
            bytes: 1024,
            localCount: 1,
            objectCount: 0,
            retainedCount: 0,
            protectedCount: 0,
            cutoff: Date.now() - 86400_000,
            expires: Date.now() + 60000,
            more: false,
          },
        })
      }
      if (req.method() !== 'GET') return route.abort()
      return route.continue()
    }
    await page.route(routes, stubStorage)
    try {
      await button('刷新', storage).click()
      await wait(storage.getByRole('strong').filter({ hasText: '模拟连接 · 不访问云端' }))
      await button('编辑', storage).click()
      await wait(heading('编辑对象存储配置', storage))
      const masked = await storage
        .locator('input[type=password]')
        .evaluateAll((fields) => fields.map((field) => field.value))
      assert(masked.length >= 2 && masked.every((value) => value === ''), 'Editing exposes a stored secret')
      await button('取消', storage).click()
      await button('预览清理', storage).click()
      await wait(deleteInput)
      assert(await deleteButton.isDisabled(), 'Simulated nonempty cleanup allows empty confirmation')
      await deleteInput.fill('错误确认')
      assert(await deleteButton.isDisabled(), 'Simulated nonempty cleanup allows wrong confirmation')
      await deleteInput.fill('确认清理')
      assert(await deleteButton.isEnabled(), 'Simulated nonempty cleanup never accepts the exact phrase')
      await button('取消', storage).click()
      outcome(
        'Mock-only storage profile edit and nonempty typed confirmation checked; submit blocked and never clicked',
      )
    } finally {
      await page.unroute(routes, stubStorage)
    }

    await sub('错误日志').click()
    await wait(heading('错误日志', dialog))
    await wait(dialog.getByRole('combobox', { name: '错误来源' }))
    await sub('操作审计').click()
    await wait(heading('操作审计', dialog))
    await wait(
      dialog
        .getByRole('listitem')
        .filter({ hasText: createdAccount.id })
        .getByText('恢复账户', { exact: true }),
    )
    await page.setViewportSize({ width: 414, height: 850 })
    await sub('对象存储').click()
    await wait(heading('对象存储', storage))
    await wait(button('应用写入模式', storage))
    const geometry = await dialog.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const main = element.querySelector('.ac-main')
      return {
        inViewport:
          box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight,
        noContentOverflow: main && main.scrollWidth <= main.clientWidth + 1,
      }
    })
    assert(
      geometry.inViewport && geometry.noContentOverflow,
      'Narrow admin dialog has page or content overflow',
    )
    await screen('storage-narrow')
    await sub('操作审计').click()
    await wait(heading('操作审计', dialog))
    assert(errors.length === 0, `Page errors: ${errors.length}`)
    outcome(
      'All seven admin sections loaded, audit emitted, narrow dialog fit viewport, no uncaught page exceptions',
    )
    return results
  } finally {
    await page.setViewportSize({ width: 1360, height: 900 })
    page.off('pageerror', pageError)
    await other?.close()
  }
}
