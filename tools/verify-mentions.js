// Playwright CLI run-code --filename tools/verify-mentions.js — isolated port 17426, fresh guest only.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('先打开 17426 的隔离预览')
  const checks = [],
    errors = [],
    posted = []
  const check = (ok, label) => {
    if (!ok) throw Error(label)
    checks.push(label)
  }
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const click = (name, root) => button(name, root).click()
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const selector = (id) => page.locator(`[data-item="${id}"]`)
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.locator('.composer').waitFor()
  await page.setViewportSize({ width: 1440, height: 920 })

  const seeded = await page.evaluate(async () => {
    const request = async (path, body) => {
      const res = await fetch(
        '/api' + path,
        body
          ? {
              method: 'POST',
              headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
          : undefined,
      )
      if (!res.ok) throw Error(`隔离板夹具接口 ${path}: ${res.status}`)
      return await res.json()
    }
    const [user, boards, channels] = await Promise.all([
      request('/me'),
      request('/projects'),
      request('/channels'),
    ])
    if (
      user.role !== 'guest' ||
      boards.length !== 1 ||
      boards[0].title !== '山海之间 · 示例画板' ||
      channels.some((c) => c.kind !== 'preview')
    ) {
      throw Error('需要 17426 上未改动的示例板和全新访客浏览器会话')
    }
    const example = await request('/projects/' + boards[0].id)
    const [sampleA, sampleB] = example.scene.items
    if (sampleA.media !== 'sample-ocean' || sampleB.media !== 'sample-hills')
      throw Error('示例板原图不符合预期')
    const a = { ...sampleA, id: crypto.randomUUID(), x: 0, y: 0, w: 220, h: 190 }
    const b = { ...sampleB, id: crypto.randomUUID(), x: 0, y: 250, w: 220, h: 130 }
    const note = {
      id: crypto.randomUUID(),
      name: '验证文字',
      text: '验证文字',
      x: 300,
      y: 70,
      w: 220,
      h: 145,
    }
    const first = {
      id: crypto.randomUUID(),
      name: '生成框甲',
      draft: true,
      inputs: [note.id, a.id, b.id],
      prompt: '普通框描述',
      x: 630,
      y: 0,
      w: 290,
      h: 185,
    }
    const second = {
      ...first,
      id: crypto.randomUUID(),
      name: '生成框乙',
      inputs: [b.id, note.id, a.id],
      prompt: '批量框描述',
      y: 270,
    }
    const doc = await request('/projects', {
      title: '文字 @ 引用 · 隔离验收',
      scene: { items: [a, b, note, first, second] },
    })
    return { id: doc.id, a, b, note, first, second }
  })
  const { id, a, b, note, first, second } = seeded
  const jobsRoute = (url) => url.origin === origin && ['/api/jobs', '/api/jobs/batch'].includes(url.pathname)
  await page.route(jobsRoute, async (route) => {
    const req = route.request()
    if (req.method() !== 'POST') return await route.continue()
    const body = req.postDataJSON()
    const items = body.items ?? [body]
    if (body.project !== id || items.some((i) => i.channel !== 'preview' || i.action !== 'create')) {
      errors.push('已拦截非隔离试绘任务')
      return await route.abort()
    }
    posted.push(body)
    await route.continue()
  })
  const go = async (done = 0) => {
    if (!done) await page.goto(`${origin}/#${id}`)
    else {
      // Server completion precedes the client poll and scene save.
      await page.waitForFunction(async ({ id, done }) => {
        const {scene} = await (await fetch('/api/projects/'+id)).json()
        return new Set(scene.items.filter(i=>i.task).map(i=>i.task)).size === done
      }, { id, done }, {polling:250})
      await button('已保存到网站').waitFor()
      await page.reload()
    }
    await selector(note.id).waitFor()
  }
  const waitScene = async (nodeId, prop, expected) => {
    await page.waitForFunction(
      async ({ id, nodeId, prop, expected }) => {
        const r = await fetch('/api/projects/' + id)
        if (!r.ok) return false
        const { scene } = await r.json()
        return JSON.stringify(scene.items.find((i) => i.id === nodeId)?.[prop]) === JSON.stringify(expected)
      },
      { id, nodeId, prop, expected },
      { polling: 250 },
    )
  }
  const waitJobs = async (count) => {
    await page.waitForFunction(
      async ({ id, count }) => {
        const r = await fetch('/api/jobs?project=' + id)
        if (!r.ok) return false
        const jobs = await r.json()
        return (
          jobs.length === count &&
          jobs.every((j) => j.status === 'done' && j.results.some((r) => r.media.length))
        )
      },
      { id, count },
      { polling: 300, timeout: 35000 },
    )
  }
  const choose = async (dialog, frame, image) => {
    const group = dialog.getByRole('group', { name: frame.name, exact: true })
    await group.getByText(image.name, { exact: true }).click()
  }
  const batch = async () => {
    await click('生成记录')
    await click('批量生成 · 全画板')
    return page.getByRole('dialog', { name: '批量生成' })
  }

  await go()
  await selector(note.id).dblclick()
  const editor = page.getByRole('dialog', { name: '编辑文字' })
  const input = editor.getByRole('textbox', { name: '文字内容' })
  await input.fill('以@')
  const choices = editor.getByRole('group', { name: '选择同框图片' })
  await choices.waitFor()
  await page.screenshot({path:'output/playwright/seven-mention.png',animations:'disabled'})
  check((await choices.locator('img').count()) === 4, '双击文字后 @ 菜单按两个生成框显示各自两幅缩略图')
  await choose(editor, first, b)
  await input.press('End')
  await page.keyboard.insertText('配')
  await click('引用图片', editor)
  await choose(editor, first, a)
  await click('确定', editor)
  await waitScene(note.id, 'mentions', [
    { start: 1, end: 4, itemId: b.id },
    { start: 6, end: 9, itemId: a.id },
  ])
  check(
    (await selector(note.id).getByRole('img', { name: '以@图2 配@图1' }).count()) === 1,
    '便签显示可读图号，持久化保存真实图节点 ID',
  )

  await selector(first.id).locator('.draft-card strong').click()
  const ordinary = page.waitForResponse(
    (r) =>
      jobsRoute(new URL(r.url())) &&
      new URL(r.url()).pathname === '/api/jobs' &&
      r.request().method() === 'POST',
  )
  await click('拼版', page.locator('.draw-actions'))
  check(
    (await ordinary).ok() &&
      same(posted[0].refs, [a.media, b.media]) &&
      posted[0].prompt === '以图2 配图1\n普通框描述',
    '普通试绘请求图号与实际参考图对应',
  )
  await waitJobs(1)

  await click('前移图2', page.locator('.ref-tray'))
  await waitScene(first.id, 'inputs', [note.id, b.id, a.id])
  await go(1)
  const review = await batch()
  await review.locator('.batch-entry').first().waitFor()
  check(
    (await review.getByRole('checkbox', { name: first.name }).isChecked()) &&
      (await review.getByRole('checkbox', { name: second.name }).isChecked()),
    '刷新后两个有效生成框均可批量提交',
  )
  const response = page.waitForResponse(
    (r) =>
      jobsRoute(new URL(r.url())) &&
      new URL(r.url()).pathname === '/api/jobs/batch' &&
      r.request().method() === 'POST',
  )
  await click('批量试绘', review)
  check((await response).ok(), '批量本地试绘提交成功')
  const byFrame = new Map(posted[1].items.map((row) => [row.sources[0], row]))
  check(
    same(
      [...byFrame.values()].map((row) => row.refs),
      [
        [b.media, a.media],
        [b.media, a.media],
      ],
    ) &&
      byFrame.get(first.id).prompt === '以图1 配图2\n普通框描述' &&
      byFrame.get(second.id).prompt === '以图1 配图2\n批量框描述',
    '跨框批量与调换连线后仍引用同一图节点',
  )
  await waitJobs(3)
  await go(3)
  await selector(first.id).locator('.draft-card strong').click()
  await click(`移除参考：${b.name}`, page.locator('.ref-tray'))
  await waitScene(first.id, 'inputs', [note.id, a.id])
  await click('试绘', page.locator('.draw-actions'))
  await page
    .locator('.toast')
    .filter({ hasText: /未接入本生成框或已隐藏/ })
    .waitFor()
  check(posted.length === 2, '断线后普通生成给出具体修复说明且不发送任务')
  const needsRepair = await batch()
  await needsRepair.getByText(/未接入本生成框或已隐藏/).waitFor()
  check(
    (await needsRepair.getByRole('checkbox', { name: first.name }).isDisabled()) &&
      (await needsRepair.getByRole('checkbox', { name: second.name }).isEnabled()) &&
      posted.length === 2,
    '断开引用只禁用不完整的生成框，不会偷换为还在线的图片或发出任务',
  )
  check(!errors.length, `浏览器无异常 ${errors.join('; ')}`)
  return checks
}
