// playwright-cli -s=regionFinal run-code --filename=tools/verify-regions.js
// Creates an isolated visitor fixture; tests the UI with real browser pointer/keyboard input.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('Isolated test origin only')
  const passed = []
  const errors = []
  const posts = []
  const check = (condition, label) => {
    if (!condition) throw Error(`${label}; passed: ${passed.join(' | ')}`)
    passed.push(label)
  }
  page.on('pageerror', (e) => errors.push(e.message))
  const el = (sel) => page.locator(sel)
  const button = (name, within = page) => within.getByRole('button', { name, exact: true })
  const click = (name, within) => button(name, within).click()
  const press = (key) => page.keyboard.press(key)
  const saved = () => button('已保存到网站').waitFor()
  const node = (id) => el(`[data-item="${id}"]`)
  const region = el('.region-toolbar')
  const modal = page.getByRole('dialog', { name: '批量生成' })
  const openReview = (name, within) => click(name, within).then(() => modal.waitFor())
  const closeReview = () => click('关闭', modal).then(() => modal.waitFor({ state: 'hidden' }))
  const shots = async (name) => {
    await page.mouse.move(80, 80)
    await page.screenshot({ path: `output/playwright/region-${name}.png`, animations: 'disabled' })
  }
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const countInputWires = () => el('.wire-route path[data-type=input]').count()
  async function drag(from, to) {
    await page.mouse.move(...from)
    await page.mouse.down()
    await page.mouse.move(...to, { steps: 12 })
    await page.mouse.up()
  }

  page.setDefaultTimeout(7000)
  await page.setViewportSize({ width: 1512, height: 968 })
  await button('注册或登录').waitFor()
  const project = await page.evaluate(async () => {
    const draft = (id, name, y, prompt) => ({
      id,
      name,
      x: 555,
      y,
      w: 330,
      h: 190,
      draft: true,
      prompt,
      inputs: ['sea', 'brief'],
      drawing: {
        channel: 'preview', model: '试绘', kind: 'preview', count: 1,
        tier: id === 'amber' ? '1K' : '2K', ratio: '3:2', format: id === 'amber' ? 'png' : 'webp',
      },
    })
    const items = [
      { id: 'sea', name: '归帆 · 共用参考', x: 0, y: 35, w: 320, h: 285, media: 'sample-ocean' },
      { id: 'brief', name: '共用文字', x: 0, y: 365, w: 320, h: 130, text: '海边的落日 · 山海之间' },
      draft('amber', '暖色方案', 0, '金色海面，温暖夕阳'),
      draft('blue', '冷色方案', 305, '薄雾远山，清冷蓝调'),
    ]
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '区域验收 · 并行创作', scene: { items, links: true } }),
    })
    if (!res.ok) throw Error(await res.text())
    return res.json()
  })
  // Fail closed on any generation request that is not the exact local, preview-only batch for this fixture.
  await page.route('**/api/jobs**', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.continue()
    const body = req.postDataJSON()
    if (
      req.method() !== 'POST' ||
      req.url() !== `${origin}/api/jobs/batch` ||
      body?.project !== project.id ||
      body.confirmed !== true ||
      !Array.isArray(body.items) ||
      body.items.length !== 2 ||
      !body.items.every((item) => item.channel === 'preview' && item.action === 'create' && item.count === 1)
    ) {
      errors.push('Blocked a non-fixture or non-preview generation request')
      return route.abort('blockedbyclient')
    }
    posts.push(body)
    return route.continue()
  })
  const stored = () =>
    page.evaluate(async (id) => {
      const res = await fetch(`/api/projects/${id}`)
      if (!res.ok) throw Error(await res.text())
      return (await res.json()).scene.items
    }, project.id)
  const layout = (items) => items.filter((i) => i.draft).map((i) => [i.x, i.y])
  const assertDialog = async () =>
    (await modal.getByRole('checkbox', { name: '暖色方案' }).isChecked()) &&
    (await modal.getByRole('checkbox', { name: '冷色方案' }).isChecked()) &&
    (await modal.getByText('2 个生成框 · 共 2 张', { exact: true }).isVisible()) &&
    (await modal.getByText('本地试绘，不会调用收费模型。', { exact: true }).isVisible())

  await page.goto(`${origin}/#${project.id}`)
  await page.reload()
  await node('amber').waitFor()
  await node('blue').waitFor()
  await node('sea').locator('img').evaluate((img) => img.decode())
  await saved()
  check((await countInputWires()) === 4, 'two frames share the same image and text, with four input wires')
  const warm = await node('amber').boundingBox()
  const cool = await node('blue').boundingBox()
  await drag([warm.x + 6, warm.y - 22], [cool.x + cool.width + 12, cool.y + cool.height + 14])
  check((await el('.piece.picked').count()) === 2, 'real mouse marquee selects both generation frames')
  await openReview('批量生成 · 2', el('.action-strip'))
  check(await assertDialog(), 'bulk entry appears for two selected frames')
  await closeReview()
  await press('Control+g')
  await region.waitFor()
  await saved()
  const grouped = await stored()
  const groupId = grouped.find((i) => i.id === 'amber').region?.id
  check(!!groupId && grouped.filter((i) => i.region?.id === groupId).length === 2, 'Ctrl+G saves exactly two members')

  await click('区域设置', region)
  const title = page.getByRole('textbox', { name: '区域标题' })
  await title.click()
  await press('Control+a')
  await page.keyboard.insertText('山海色调 · 两版并行')
  await press('Enter')
  await page.getByRole('combobox', { name: '颜色' }).click()
  await press('End')
  await press('Enter')
  await press('Escape')
  await saved()
  check(
    (await stored()).filter((i) => i.region?.id === groupId).every((i) => i.region.name === '山海色调 · 两版并行' && i.region.tone === 'violet'),
    'title and violet color persist for both members',
  )

  const handle = region.locator('[data-region-handle]')
  const pos = await handle.boundingBox()
  await drag([pos.x + 18, pos.y + pos.height / 2], [pos.x + 83, pos.y + pos.height / 2 + 45])
  await saved()
  const afterMove = await stored()
  const before = layout(grouped)
  const after = layout(afterMove)
  const a = after[0].map((v, j) => v - before[0][j])
  const b = after[1].map((v, j) => v - before[1][j])
  check(a[0] > 0 && a[1] > 0 && a.every((v, j) => Math.abs(v - b[j]) < 1e-6), 'dragging the title moves both members by the same delta')
  check(equal(afterMove.filter((i) => !i.draft), grouped.filter((i) => !i.draft)), 'whole region drag does not move upstream inputs')
  await press('Control+z')
  await saved()
  check(equal(layout(await stored()), before), 'one undo restores both member positions')
  await press('Control+y')
  await saved()
  check(equal(layout(await stored()), after), 'one redo moves both member positions')

  await click('折叠区域', region)
  await node('amber').waitFor({ state: 'detached' })
  await saved()
  check(
    (await countInputWires()) === 4 &&
      (await stored()).filter((i) => i.draft).every((i) => i.region.collapsed && equal(i.inputs, ['sea', 'brief']) && !i.hidden),
    'folding hides members, preserves four visible wires and original ordered references',
  )
  await shots('folded')
  await click('展开区域', region)
  await node('blue').waitFor()
  await saved()
  check((await countInputWires()) === 4 && (await stored()).some((i) => i.id === 'blue' && !i.region.collapsed), 'expansion restores both members with the same input graph')

  await node('brief').click()
  await click('区域设置', region)
  await click('添加选中节点', region)
  await saved()
  check((await stored()).find((i) => i.id === 'brief')?.region?.id === groupId, 'member can be added from a node selection')
  await click('移出选中节点', region)
  await saved()
  check(!(await stored()).find((i) => i.id === 'brief')?.region, 'member can be removed without removing the node')
  await press('Escape')

  await node('sea').click()
  await openReview('批量生成 · 2', el('.action-strip'))
  check(await assertDialog(), 'selecting the common upstream image discovers both generation frames')
  await closeReview()
  await click('生成记录')
  await openReview('批量生成 · 全画板')
  check(await assertDialog(), 'all-frame review is available in generation history')
  await closeReview()
  await click('关闭侧栏')
  await handle.click()
  await shots('canvas')
  await openReview('批量生成', region)
  check(
    (await assertDialog()) &&
      (await modal.getByText('共用上游', { exact: false }).isVisible()) &&
      (await modal.getByText('共用文字', { exact: true }).isVisible()) &&
      posts.length === 0,
    'region confirmation shows both frames and shared sources, without enqueueing before confirmation',
  )
  await shots('confirmation')
  await click('批量试绘', modal)
  await modal.waitFor({ state: 'hidden' })
  await el('.job-photos img').nth(1).waitFor({ timeout: 40000 })
  await saved()
  check(
    posts.length === 1 &&
      equal(posts[0].items.map((i) => i.sources), [['amber', 'sea', 'brief'], ['blue', 'sea', 'brief']]) &&
      posts[0].items.every((i) => equal(i.refs, ['sample-ocean']) && i.prompt.includes('海边的落日')),
    'one preview-only confirmed batch preserves ordered sources, shared image, shared text and both prompts',
  )
  const generated = (await stored()).filter((i) => i.task)
  check(
    equal(posts[0].items.map(i=>[i.tier,i.format]), [['1K','png'],['2K','webp']]) &&
      generated.some(i=>i.parents[0]==='amber' && i.generation?.format==='png') &&
      generated.some(i=>i.parents[0]==='blue' && i.generation?.format==='webp'),
    'each frame submitted and stored its own resolution tier and output format',
  )
  check(
    generated.length === 2 &&
      generated.every((i) => i.media && i.parents.includes('sea') && i.parents.includes('brief')) &&
      new Set(generated.map((i) => i.parents[0])).size === 2 &&
      (await el('.job').getByText(/完成/).count()) === 2,
    'server creates two actual result images with provenance and two completed history rows',
  )
  await click('关闭侧栏')
  await press('Shift+Digit1')
  const outputs = el('.piece img').filter({ visible: true })
  await outputs.nth(2).waitFor()
  for (const img of await outputs.all()) await img.evaluate((i) => i.decode())
  await saved()
  await shots('results')

  await page.reload()
  await region.waitFor()
  await outputs.nth(2).waitFor()
  await click('生成记录')
  await el('.job-photos img').nth(1).waitFor()
  check(
    (await el('.job').count()) === 2 &&
      (await el('.job').getByText(/批量生成 · 暖色方案|批量生成 · 冷色方案/).count()) === 2 &&
      (await stored()).length === 6,
    'reload retains both results and attributed generation history without duplicate placement',
  )
  await click('关闭侧栏')
  await handle.click()
  await press('Control+Shift+g')
  await region.waitFor({ state: 'detached' })
  await saved()
  const dissolved = await stored()
  const stripRegion = (items) => items.map(({ region, ...item }) => item)
  check(
    dissolved.length === 6 && dissolved.every((i) => !i.region) &&
      equal(dissolved.filter((i) => i.task), generated) && (await countInputWires()) === 4,
    'Ctrl+Shift+G dissolves the region while retaining six nodes, results and input wires',
  )
  await press('Control+z')
  await region.waitFor()
  await saved()
  check(equal(stripRegion(await stored()), stripRegion(dissolved)), 'one undo restores region metadata without changing node contents')
  check(errors.length === 0, `no page errors or blocked generation: ${errors.join(' | ')}`)
  return { project: project.id, passed }
}
