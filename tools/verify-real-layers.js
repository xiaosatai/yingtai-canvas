// Replay the two validated layers already returned for the synthetic poster. No external calls.
async (page) => {
  if (new URL(page.url()).origin !== 'http://127.0.0.1:17426') throw Error('isolated site only')
  const checks = []
  const btn = (name, at = page) => at.getByRole('button', { name, exact: true }),
    click = (name, at) => btn(name, at).click()
  const input = page.locator('.stage-wrap input[type=file]').first()
  page.setDefaultTimeout(8000)
  const record = async () =>
    page.evaluate(async () => await (await fetch('/api/projects/' + location.hash.slice(1))).json())
  const p = await page.evaluate(
    async () =>
      await (
        await fetch('/api/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio': '1' },
          body: JSON.stringify({ title: '日出 · 原生分层', scene: { links: true, items: [] } }),
        })
      ).json(),
  )
  await page.goto('http://127.0.0.1:17426/#' + p.id)
  await page.reload()
  await page.locator('.empty-board').waitFor()
  await input.setInputFiles(
    ['poster.png', 'plate-compatibility-0-0.png', 'plate-compatibility-0-1.png'].map(
      (s) => 'output/playwright/design-live/' + s,
    ),
  )
  await page.locator('.piece').nth(2).waitFor()
  await btn('已保存到网站').waitFor()
  const doc = await record()
  const [src, bg, fg] = doc.scene.items
  src.name = '原图'
  src.x = 0
  src.y = 0
  for (const item of [bg, fg]) {
    item.name = item === bg ? '背景板' : '绿色山峰'
    item.group = 'check-plate'
    item.parents = [src.id]
    item.x = 556
    item.y = 0
    item.task = 'qa-received'
    item.model = 'gemini-nano-banana-3'
    item.generation = {
      action: 'layers',
      refs: [src.media],
      layers: ['绿色山峰'],
      prompt: '',
      count: 1,
      channel: 'qa-offline',
      tier: '2K',
      format: 'png',
      ratio: 'auto',
    }
  }
  delete doc.scene.view
  await page.evaluate(async ({ id, scene, rev, title }) => {
    const r = await fetch('/api/projects/' + id, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-studio': '1' },
      body: JSON.stringify({ scene, rev, title }),
    })
    if (!r.ok) throw Error('test stack save failed')
  }, doc)
  await page.reload()
  await page.locator(`[data-item="${fg.id}"]`).click()
  await page
    .locator('.action-strip')
    .getByRole('button', { name: /管理图层/ })
    .click()
  const panel = page.getByRole('region', { name: '分层结果' })
  await panel.waitFor()
  await page.keyboard.press('Shift+1')
  await page.mouse.move(106, 137)
  const shot = async (suffix) => {
    await page.locator('.toast').waitFor({ state: 'hidden' })
    await page.evaluate(async () => Promise.all(Array.from(document.images).map((i) => i.decode())))
    await page.screenshot({ path: `output/playwright/design-real-${suffix}.png`, animations: 'disabled' })
  }
  await shot('layers')
  await click('展开平铺', panel)
  await btn('原位叠放').waitFor()
  await shot('spread')
  for (const [name, ext] of [
    ['分层 PSD', 'psd'],
    ['合成 PNG', 'png'],
    ['原图 ZIP', 'zip'],
  ]) {
    const download = page.waitForEvent('download')
    await click(name, panel)
    await (await download).saveAs(`output/playwright/sunrise-layers.${ext}`)
    checks.push('saved ' + ext)
  }
  await click('原位叠放', panel)
  await btn('已保存到网站').waitFor()
  return checks
}
