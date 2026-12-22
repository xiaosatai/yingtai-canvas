// Browser-only fixture for grouping, compositing and export. No credentials or provider calls.
async (page) => {
  if (new URL(page.url()).origin !== 'http://127.0.0.1:17426') throw Error('Use the isolated test server')
  const checks = [],
    errors = [],
    posted = []
  const assert = (ok, label) => {
    if (!ok) throw Error(label)
    checks.push(label)
  }
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6000)
  const el = (s) => page.locator(s),
    btn = (name, host = page) => host.getByRole('button', { name, exact: true })
  const click = (name, host) => btn(name, host).click(),
    press = (k) => page.keyboard.press(k)
  const saved = () => btn('已保存到网站').waitFor(),
    shot = async (n) => {
      await page.mouse.move(95, 80)
      await page.screenshot({ path: `output/playwright/${n}.png`, animations: 'disabled' })
    }
  const stack = el('.layer-stack'),
    dialog = page.getByRole('dialog', { name: '图片分层' }),
    panel = el('.action-strip')
  await page.setViewportSize({ width: 1480, height: 960 })
  await btn('注册或登录').waitFor()
  const source = el('.piece:has(img[alt="归帆"])')
  const stored = () =>
    page.evaluate(async () => {
      const p = await (await fetch('/api/projects/' + location.hash.slice(1))).json()
      return p.scene.items.map((i) => [i.name, i.group, i.task])
    })
  await source.click()
  await click('图片分层', panel)
  await dialog.waitFor()
  assert(
    (await btn('连接香蕉 3', dialog).isVisible()) && !(await btn('确认分层', dialog).count()),
    'visible on preview; not a fake split',
  )
  await click('指定图层')
  await click('添加前景')
  await page.getByRole('textbox', { name: '前景 4' }).fill('海面倒影')
  await click('前景 4 向前移')
  assert(
    (await page.getByRole('textbox', { name: '前景 3' }).inputValue()) === '海面倒影',
    'manual layer reordering',
  )
  await click('添加前景')
  assert(await btn('添加前景').isDisabled(), 'limit 5 foregrounds')
  await click('删除前景 5')
  await shot('layers-form')
  await click('连接香蕉 3', dialog)
  await el('.st-dialog').waitFor()
  await press('Escape')
  await press('Escape')
  await click('更多工具')
  await click('图片分层', el('.ia-tools'))
  await dialog.waitFor()
  await press('Escape')
  await click('关闭侧栏')
  const media = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 2048
    canvas.height = 1820
    const ctx = canvas.getContext('2d')
    const image = new Image()
    image.src = document.querySelector('.piece img[alt="归帆"]').src.split('?')[0]
    await image.decode()
    const out = []
    for (const kind of ['背景', '圆形图案', '标题']) {
      ctx.clearRect(0, 0, 2048, 1820)
      if (kind === '背景') ctx.drawImage(image, 0, 0, 2048, 1820)
      if (kind === '圆形图案') {
        ctx.fillStyle = '#ffda7e'
        ctx.beginPath()
        ctx.arc(356, 347, 195, 0, Math.PI * 2)
        ctx.fill()
      }
      if (kind === '标题') {
        ctx.font = 'bold 150px sans-serif'
        ctx.fillStyle = 'white'
        ctx.fillText('远航', 202, 1490)
      }
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'))
      const response = await fetch('/api/media', {
        method: 'POST',
        body: blob,
        headers: {
          'X-Studio': '1',
          'X-Name': encodeURIComponent(kind + '.png'),
          'Content-Type': 'image/png',
        },
      })
      if (!response.ok) throw Error('testing fixture upload failed')
      out.push(await response.json())
    }
    return out
  })
  const fake = {
    id: 'local-layer-test',
    model: 'gemini-nano-banana-3',
    kind: 'gemini',
    name: '离线验证 · 模拟返回',
    url: 'https://example.invalid/v1beta',
    shared: false,
  }
  const task = []
  await page.route('**/api/channels', async (route) => {
    const res = await route.fetch()
    return route.fulfill({ json: [...(await res.json()), fake] })
  })
  await page.route('**/api/jobs**', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: task })
    const body = req.postDataJSON()
    posted.push(body)
    const j = {
      id: 'fixture-' + posted.length,
      input: body,
      model: fake.model,
      status: 'done',
      created: Date.now(),
      updated: Date.now(),
      results: [{ index: 0, media }],
    }
    task.unshift(j)
    return route.fulfill({ status: 202, json: j })
  })
  await saved()
  await page.reload()
  await source.click()
  await click('图片分层', panel)
  await click('指定图层')
  await click('删除前景 3')
  await page.getByRole('textbox', { name: '前景 1' }).fill('圆形图案')
  await page.getByRole('textbox', { name: '前景 2' }).fill('标题')
  assert(!posted.length, 'no job until confirmation')
  await click('确认分层')
  await stack.waitFor()
  await saved()
  const input = posted[0]
  assert(
    posted.length === 1 &&
      input.action === 'layers' &&
      input.channel === fake.id &&
      input.refs.join() === 'sample-ocean' &&
      input.ratio === 'auto' &&
      input.tier === '2K' &&
      input.format === 'png' &&
      input.count === 1 &&
      input.layers.join() === '圆形图案,标题',
    'single source, channel, task, names and flags',
  )
  assert(
    (await el('.layer-stack li').count()) === 3 && (await el('.piece').count()) === 6,
    'source retained; three layers',
  )
  assert(
    await el('.stack-pick')
      .allTextContents()
      .then((a) => a.join() === '标题,圆形图案,背景'),
    'top-down layer list',
  )
  await el('.toast').waitFor({ state: 'hidden' })
  await shot('layers-offline-stack')
  await click('隐藏「圆形图案」')
  await click('独显「标题」')
  await click('恢复独显前的可见图层')
  assert(await btn('显示「圆形图案」').isVisible(), 'restore original visibility')
  await click('显示「圆形图案」')
  await click('锁定「背景」')
  assert(await btn('展开平铺').isDisabled(), 'lock protects stack layout')
  await click('解锁「背景」')
  await click('改名', stack)
  await page.getByRole('textbox', { name: '图层名称' }).fill('远航')
  await click('确认改名')
  await click('下移', stack)
  assert((await el('.stack-pick').allTextContents()).join() === '圆形图案,远航,背景', 'rename and rearrange')
  await press('Control+z')
  await stack.waitFor()
  assert(
    (await el('.stack-pick').allTextContents()).join() === '远航,圆形图案,背景',
    'undo while keeping the stack open',
  )
  await press('Control+y')
  await click('上移', stack)
  await click('展开平铺')
  await btn('原位叠放').waitFor()
  await shot('layers-offline-spread')
  await click('原位叠放')
  await saved()
  const download = async (name, file) => {
    const result = page.waitForEvent('download')
    await click(name, stack)
    await (await result).saveAs('output/playwright/' + file)
  }
  await download('合成 PNG', 'layer-composite.png')
  await download('原图 ZIP', 'layer-originals.zip')
  await saved()
  await page.reload()
  await el('.piece img[alt="远航"]').waitFor()
  await el('.piece:has(img[alt="远航"])').click()
  await panel.getByRole('button', { name: /管理图层/ }).click()
  await stack.waitFor()
  const after = await stored()
  assert(
    (await el('.layer-stack li').count()) === 3 &&
      after.length === 6 &&
      after
        .filter((i) => i[2] === 'fixture-1')
        .map((i) => i[0])
        .join() === '背景,圆形图案,远航',
    'persisted group with no duplicate generation',
  )
  await click('关闭侧栏')
  await press('Shift+1')
  await source.click()
  await click('图片分层', panel)
  await click('指定图层')
  assert(
    (await page.getByRole('textbox', { name: '前景 1' }).inputValue()) === '圆形图案',
    'reuse last named layers on this board',
  )
  await click('自动识别')
  await click('确认分层')
  await stack.waitFor()
  await saved()
  assert(posted.length === 2 && posted[1].layers.length === 0, 'auto without explicit layers')
  assert(!errors.length, 'page errors: ' + errors.join(','))
  return checks
}
