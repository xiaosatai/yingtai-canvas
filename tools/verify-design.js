// Uses only the local fixture image and saved OCR response. Never submits to a live model.
async (page) => {
  if (new URL(page.url()).origin !== 'http://127.0.0.1:17426') throw Error('isolated demo port only')
  const checks = [],
    errors = [],
    ocr = [],
    conn = {
      id: 'offline-ocr',
      kind: 'openai',
      name: '识字验收',
      model: 'gpt-image-2',
      url: 'https://example.invalid/v1',
      shared: false,
    }
  const check = (ok, name) => {
    if (!ok) throw Error(name)
    checks.push(name)
  }
  page.setDefaultTimeout(7000)
  page.on('pageerror', (e) => errors.push(e.message))
  const el = (s) => page.locator(s),
    button = (name, within = page) => within.getByRole('button', { name, exact: true }),
    click = (name, within) => button(name, within).click()
  const save = () => button('已保存到网站').waitFor()
  const shot = async (name) => {
    await page.mouse.move(60, 45)
    await page.screenshot({ path: 'output/playwright/design-' + name + '.png', animations: 'disabled' })
  }
  const view = () =>
    page.evaluate(async () => {
      const doc = await (await fetch('/api/projects/' + location.hash.slice(1))).json()
      return doc.scene.items
    })
  const download = async (name, path, within) => {
    const downloaded = page.waitForEvent('download')
    await click(name, within)
    await (await downloaded).saveAs('output/playwright/' + path)
  }
  const home = 'http://127.0.0.1:17426/'
  await page.goto(home)
  await button('注册或登录').waitFor()
  await page.setViewportSize({ width: 1500, height: 980 })
  const doc = await page.evaluate(async () => {
    const r = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '日出 · 字体与色彩', scene: { items: [], links: true } }),
    })
    if (!r.ok) throw Error('project creation failed')
    return r.json()
  })
  await page.route('**/api/channels', (r) =>
    r.fulfill({
      json: [{ id: 'preview', kind: 'preview', name: '试绘', model: '试绘', url: '', shared: true }, conn],
    }),
  )
  await page.route('**/api/ocr', (r) => {
    ocr.push(r.request().postDataJSON())
    return r.fulfill({ path: 'output/playwright/design-live/ocr.json', contentType: 'application/json' })
  })
  await page.route('**/api/jobs', (r) => {
    errors.push('unexpected POST')
    return r.abort()
  })
  await page.goto(home + '#' + doc.id)
  await page.reload()
  await el('.empty-board').waitFor()
  await el('.stage-wrap input[type=file]').first().setInputFiles('output/playwright/design-live/poster.png')
  await el('.piece').first().waitFor()
  await save()
  const original = (await view())[0],
    piece = (id) => el(`[data-item="${id}"]`)
  const bar = el('.action-strip')
  await piece(original.id).click()
  await click('图片改字', bar)
  await el('.retype-frame canvas').waitFor()
  await click('识别文字')
  check(!ocr.length, 'no OCR until explicit approval')
  await click('确认发送并识别')
  await el('.retype-box').first().waitFor()
  check(
    (await el('.retype-box').count()) === 2 &&
      ocr[0].source === original.media &&
      ocr[0].confirmed &&
      ocr[0].model === 'gpt-6-sol',
    'actual OCR reply populates both editable regions',
  )
  await el('.retype-list button').first().click()
  const text = el('.retype-side textarea')
  await text.fill('日出时分')
  await el('.retype-properties select').first().selectOption('serif')
  await el('.retype-properties input[type=color]').fill('#205f80')
  const size = el('.retype-properties input[type=number]').first()
  await size.fill('94')
  await size.press('Tab')
  await click('撤销', el('.retype-header-actions'))
  await click('重做', el('.retype-header-actions'))
  await shot('retype')
  await click('预览', el('.retype-views'))
  await shot('text-preview')
  await click('另存 PNG 新节点')
  await el('.retype-frame').waitFor({ state: 'hidden' })
  await save()
  const after = await view(),
    copy = after.find((i) => i.retype)
  check(
    copy.retype.texts[0].size === 94 && copy.retype.texts[1].box.y < 0.85,
    'font size saved and second baseline aligned',
  )
  check(
    after.length === 2 &&
      copy.retype.source === original.media &&
      copy.retype.texts[0].text === '日出时分' &&
      copy.retype.texts[0].font === 'serif' &&
      copy.retype.texts[0].color === '#205f80' &&
      copy.media !== original.media,
    'original preserved and edit recipe stored',
  )
  await page.reload()
  await piece(copy.id).click()
  await click('图片改字', bar)
  await el('.retype-frame').waitFor()
  check((await text.inputValue()) === '日出时分', 'editable again on reload')
  await click('手动框选')
  const frame = await el('.retype-frame').boundingBox()
  await page.mouse.move(frame.x + 0.65 * frame.width, frame.y + 0.7 * frame.height)
  await page.mouse.down()
  await page.mouse.move(frame.x + 0.9 * frame.width, frame.y + 0.82 * frame.height, { steps: 8 })
  await page.mouse.up()
  check((await el('.retype-box').count()) === 3, 'manual region works')
  await click('撤销', el('.retype-header-actions'))
  await click('关闭图片改字')
  if (await el('.retype-notice').isVisible()) await click('放弃修改')
  await piece(original.id).click()
  await click('点选编辑', bar)
  const pick = el('canvas.lab-mask')
  await pick.waitFor()
  check((await pick.getAttribute('data-tool')) === 'pick', 'point tool active by default')
  await pick.click()
  await click('清空', el('.lab-history'))
  await click('撤销', el('.lab-history'))
  await shot('mask')
  await click('局部调色')
  const control = page.getByRole('slider', { name: '饱和度', exact: true })
  await control.press('Home')
  await el('.lab-mask-tone').waitFor()
  await shot('local-tone')
  await click('保存为新图')
  await el('canvas.lab-mask').waitFor({ state: 'hidden' })
  await save()
  const all = await view()
  check(all.length === 3, 'point selection result is a new image')
  const sample = await page.evaluate(
    async (ids) =>
      Promise.all(
        ids.map(async (id) => {
          const img = new Image()
          img.src = '/api/media/' + id
          await img.decode()
          const c = document.createElement('canvas')
          c.width = c.height = 1024
          const ctx = c.getContext('2d', { willReadFrequently: true })
          ctx.drawImage(img, 0, 0)
          return [
            [510, 510],
            [311, 754],
            [0, 0],
          ].map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data).join(','))
        }),
      ),
    [original.media, all.at(-1).media],
  )
  check(
    sample[0][0] !== sample[1][0] && sample[0][1] === sample[1][1] && sample[0][2] === sample[1][2],
    'only the selected sun changed',
  )
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+1')
  await click('导出')
  await download('导出分层 PSD', 'design-canvas.psd')
  await click('关闭侧栏')
  await save()
  await piece(original.id).click()
  await piece(copy.id).click({ modifiers: ['Shift'] })
  await click('叠放', bar)
  const stack = el('.layer-stack')
  await stack.waitFor()
  await stack.locator('li').last().locator('.tool').first().click()
  await shot('psd')
  await download('分层 PSD', 'design-stack.psd', stack)
  await save()
  check((await stack.locator('li').count()) === 2, 'independent PSD with hidden layer')
  check(!errors.length, 'page errors: ' + errors.join(','))
  return checks
}
