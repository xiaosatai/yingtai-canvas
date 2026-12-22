// Playwright CLI. Only run on a disposable 17426 fixture, signed in as SiteBrandQA.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('Isolated test site only')
  const actor = await page.evaluate(async () => (await fetch('/api/me')).json())
  if (actor.name !== 'SiteBrandQA' || actor.role !== 'admin') throw Error('Sign in to the brand fixture first')
  const guest = await page.context().browser().newContext()
  const other = await guest.newPage()
  const result = [], errors = []
  for (const tab of [page, other]) {
    tab.setDefaultTimeout(7000)
    tab.on('pageerror', e => errors.push(e.message))
  }
  const check = (ok, label) => { if (!ok) throw Error(label); result.push(label) }
  const button = (name, container = page) => container.getByRole('button', {name,exact:true})
  const click = (name, container) => button(name, container).click()
  const dialog = page.getByRole('dialog', {name:'设置'})
  const name = dialog.getByRole('textbox', {name:'站点名称'})
  const logo = page.locator('.app-bar .brand img')
  const title = page.locator('.app-bar .brand strong')
  const shot = async id => {
    await page.mouse.move(10,10)
    await page.screenshot({path:`output/playwright/brand-${id}.png`,animations:'disabled'})
  }
  const open = async () => {
    await click('账号设置')
    await click('管理',dialog)
    await click('站点品牌',dialog)
    await name.waitFor()
  }
  const save = async () => {
    const response = page.waitForResponse(r=>r.url()===origin+'/api/admin/branding' && r.request().method()==='PUT')
    await click('保存品牌',dialog)
    if (!(await response).ok()) throw Error('Saving failed')
    await dialog.getByText(/站点品牌已保存/).waitFor()
  }
  const fits = (tab, selector) => tab.locator(selector).evaluate(e=>e.scrollWidth<=e.clientWidth+1)
  try {
    await page.setViewportSize({width:1440,height:930})
    await page.goto(origin)
    await other.goto(origin)
    await button('注册或登录',other).waitFor()
    await open()
    if((await name.inputValue())!=='映台画布'||await logo.count())throw Error('Expected a fresh brand fixture')
    await name.fill('  ')
    check(await button('保存品牌',dialog).isDisabled(),'empty name blocked')
    await name.fill('画'.repeat(25))
    check(await button('保存品牌',dialog).isDisabled(),'overlong name blocked')
    await name.fill('晴川设计')
    await dialog.locator('input[type=file]').evaluate(async input=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=256
      const pen=canvas.getContext('2d')
      pen.fillStyle='#154c47';pen.beginPath();pen.roundRect(0,0,256,256,52);pen.fill()
      pen.fillStyle='#ffd183';pen.beginPath();pen.arc(174,82,32,0,Math.PI*2);pen.fill()
      pen.lineCap='round';pen.strokeStyle='#edfff4';pen.lineWidth=18
      for(let y=122;y<=180;y+=58){pen.beginPath();pen.moveTo(40,y);pen.bezierCurveTo(98,y-63,141,y+65,216,y);pen.stroke()}
      const blob=await new Promise(resolve=>canvas.toBlob(resolve))
      const transfer=new DataTransfer();transfer.items.add(new File([blob],'sample.png',{type:'image/png'}))
      input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))
    })
    await dialog.locator('.ac-brand-bar img').evaluate(img=>img.decode())
    check(await title.textContent()==='映台画布' && await dialog.locator('.ac-brand-bar strong').textContent()==='晴川设计','draft isolated until save')
    await shot('preview')
    await save()
    await logo.evaluate(img=>img.decode())
    check((await page.title()).endsWith(' · 晴川设计')&&await title.textContent()==='晴川设计','admin header and browser title change immediately')
    await click('关闭设置')
    await shot('canvas')
    await other.bringToFront()
    await other.reload()
    await other.locator('.app-bar .brand img').evaluate(img=>img.decode())
    check(await other.locator('.app-bar .brand strong').textContent()==='晴川设计','new guest sees saved logo and name')
    await click('注册或登录',other)
    check(await button('管理',other).count()===0,'guest has no admin menu')
    await page.bringToFront()
    await page.reload()
    await open()
    check(await name.inputValue()==='晴川设计','admin reload persists')
    await click('使用默认图标',dialog)
    await click('撤销更改',dialog)
    await dialog.locator('.ac-brand-bar img').waitFor()
    await name.fill('晴川创作中心与视觉工作室'.repeat(2))
    await save()
    await click('关闭设置')
    check(await logo.isVisible(),'rename keeps uploaded logo')
    for(const width of [1440,1024,961,768,741,414,375]) {
      await page.setViewportSize({width,height:850})
      check(await fits(page,'.app-bar'),`top bar fits ${width}`)
    }
    await click('外观主题')
    await page.getByRole('menuitemradio',{name:/石墨黑/}).click()
    await open()
    await name.fill('晴川设计')
    await page.emulateMedia({reducedMotion:'reduce'})
    check(await fits(page,'.ac-main'),'narrow dark settings fit')
    await shot('mobile')
    await page.setViewportSize({width:1360,height:900})
    await shot('dark')
    await click('恢复默认',dialog)
    check(await name.inputValue()==='映台画布'&&await logo.isVisible(),'restore defaults requires save')
    await save()
    await click('操作审计',dialog)
    await dialog.getByText('更新站点品牌',{exact:true}).first().waitFor()
    await click('关闭设置')
    check(await title.textContent()==='映台画布'&&!await logo.count(),'default brand restored')
    await click('我的画板')
    await page.getByRole('heading',{name:'我的画板'}).waitFor()
    check(!errors.length,'no page errors '+errors.join(','))
    return result
  } finally { await guest.close() }
}
