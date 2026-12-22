// Isolated sample project with the same two images, text “1” and three differently routed inputs.
async (page) => {
  if (new URL(page.url()).origin !== 'http://127.0.0.1:17426') throw Error('isolated site only')
  const results = [],
    errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(5000)
  const check = (ok, name) => {
    if (!ok) throw Error(name)
    results.push(name)
  }
  const el = (s) => page.locator(s),
    btn = (name) => page.getByRole('button', { name, exact: true }),
    click = (name) => btn(name).click()
  const press = (k) => page.keyboard.press(k),
    save = () => btn('已保存到网站').waitFor()
  const shot = (n) => page.screenshot({ path: 'output/playwright/' + n + '.png', animations: 'disabled' })
  await page.setViewportSize({ width: 1512, height: 968 })
  await btn('注册或登录').waitFor()
  const project = await page.evaluate(async () => {
    const item = (id, name, x, y, w, h, media) => ({ id, name, x, y, w, h, media })
    const items = [
      item('sea', '归帆', 0, 0, 414, 365, 'sample-ocean'),
      item('sun', '暮林', 25, 470, 344, 199, 'sample-sun'),
      { ...item('text', '1', 165, 815, 300, 65), text: '1' },
      item('hill', '远山', 735, -35, 346, 202, 'sample-hills'),
      { ...item('frame', '生成框 1', 752, 268, 345, 233), draft: true, inputs: ['sea', 'sun', 'text'] },
    ]
    const reply = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '山海之间 · 参考连线', scene: { items, links: true } }),
    })
    if (!reply.ok) throw Error(await reply.text())
    return reply.json()
  })
  await page.goto(page.url().split('#')[0] + '#' + project.id)
  await page.reload()
  await el('[data-item=frame]').waitFor()
  await click('外观主题')
  await page.getByRole('menuitemradio', { name: /午夜蓝/ }).click()
  const node = (id) => el(`[data-item="${id}"]`),
    wire = (id) => el(`[data-wire*='"${id}"'] path[data-type=input]`).first(),
    paths = el('.wire-route path[data-type=input]'),
    lineCount = () => paths.count()
  const pt = async (id, f = 0.5) =>
    wire(id).evaluate((p, f) => {
      const p0 = p.getPointAtLength(p.getTotalLength() * f).matrixTransform(p.getScreenCTM())
      return [p0.x, p0.y]
    }, f)
  const start = async (a, b) => {
    await page.mouse.move(...a)
    await page.mouse.down()
    await page.mouse.move(...b, { steps: 9 })
  }
  const around = async (id, f = 0.5) => {
    const [x, y] = await pt(id, f)
    await start([x - 40, y - 35], [x + 40, y + 35])
  }
  const stored = async () =>
    page.evaluate(async () => {
      const p = await (await fetch('/api/projects/' + location.hash.slice(1))).json()
      return [p.scene.items.length, p.scene.items.find((i) => i.id === 'frame').inputs.join(',')]
    })
  await around('text', 0.43)
  await el('.wire-count').waitFor()
  await shot('wire-marquee')
  await page.mouse.up()
  await el('.wire-toolbar').waitFor()
  await shot('wire-selected')
  check(
    (await el('.wire-selected').count()) === 1 && !(await el('.piece.picked').count()),
    'box selects the text curve, not its endpoints',
  )
  await press('Delete')
  await save()
  check((await stored()).join('|') === '5|sea,sun', 'Delete keeps all 5 items and the 2 other references')
  await press('Control+z')
  await save()
  check((await stored()).join('|') === '5|sea,sun,text', 'undo restores exact order')
  await press('Control+y')
  await save()
  await page.reload()
  await node('frame').waitFor()
  check((await lineCount()) === 2, 'redo persists after reload')
  await click('引用连线 (L)')
  await node('text').dragTo(node('frame'), { targetPosition: { x: 23, y: 28 } })
  await save()
  await press('Escape')
  check((await lineCount()) === 3, 'reconnect note')
  const [x1, y1] = await pt('sea'),
    [x2, y2] = await pt('sun')
  await start([Math.min(x1, x2) - 25, Math.min(y1, y2) - 24], [Math.max(x1, x2) + 25, Math.max(y1, y2) + 24])
  await page.mouse.up()
  check((await el('.wire-selected').count()) === 2, 'two curves in one marquee')
  await el('.wire-toolbar .solid').click()
  check((await lineCount()) === 1, 'toolbar disconnect')
  await press('Control+z')
  check((await lineCount()) === 3, 'one undo for two links')
  await page.mouse.click(...(await pt('sea')))
  await page.keyboard.down('Shift')
  await page.mouse.click(...(await pt('sun')))
  await page.keyboard.up('Shift')
  check((await el('.wire-selected').count()) === 2, 'Shift click multi-select')
  await press('Backspace')
  check((await lineCount()) === 1, 'Backspace disconnect')
  await press('Control+z')
  await click('缩小 (−)')
  await around('text', 0.36)
  await page.mouse.up()
  check((await el('.wire-selected').count()) === 1, 'zoom independent')
  await press('Escape')
  await page.mouse.move(...(await pt('text')))
  await el('.wire-cut:visible').first().waitFor()
  await el('.wire-cut:visible circle').first().click()
  check((await lineCount()) === 2, 'hover scissors')
  await press('Control+z')
  await page.keyboard.down('Alt')
  const rect = await node('frame').boundingBox()
  await start([rect.x - 70, rect.y - 18], [rect.x + rect.width + 5, rect.y + rect.height + 30])
  await page.mouse.up()
  await page.keyboard.up('Alt')
  check(
    (await el('.wire-selected').count()) === 3 && !(await el('.piece.picked').count()),
    'Alt over target selects only wires',
  )
  await press('Delete')
  check((await lineCount()) === 0, 'clear all three links')
  await node('sea').click()
  await node('sun').click({ modifiers: ['Shift'] })
  await node('sea')
    .locator('.source-port')
    .dragTo(node('frame'), { targetPosition: { x: 12, y: 32 } })
  await save()
  check((await stored()).join('|') === '5|sea,sun', 'batch drag preserves explicit selection order')
  await press('Escape')
  await page.mouse.click(...(await pt('sea')))
  await press('Escape')
  check(!(await el('.wire-toolbar').count()), 'Escape clears selection')
  const pos = await pt('sea')
  await page.keyboard.down('Space')
  await start(pos, [pos[0] + 30, pos[1] + 20])
  await page.mouse.up()
  await page.keyboard.up('Space')
  check(
    !(await el('.wire-selected').count()) && Math.abs((await pt('sea'))[0] - pos[0] - 30) < 2,
    'pan takes priority on a wire',
  )
  await save()
  check(!errors.length, 'page errors: ' + errors.join(','))
  return results
}
