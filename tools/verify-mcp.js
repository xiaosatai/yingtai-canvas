// Playwright CLI only. Disposable local fixture; use no real provider or personal account.
async (page) => {
  const origin='http://127.0.0.1:17426'
  if (new URL(page.url()).origin!==origin) throw Error('isolated fixture only')
  const button = name => page.getByRole('button',{name,exact:true})
  const click = name => button(name).click()
  const shot = async name => {
    await page.mouse.move(12,12)
    await page.screenshot({path:`output/playwright/${name}.png`,animations:'disabled'})
  }
  page.setDefaultTimeout(7500)
  const checks=[], errors=[]
  const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)}
  page.on('pageerror',()=>errors.push('page error'))
  const login=await page.evaluate(async()=>{
    const actor=await (await fetch('/api/me')).json()
    return actor.name==='CatalogFixtureQA' && actor.role==='admin'
  })
  check(login,'isolated administrator')
  await page.goto(origin)
  await page.setViewportSize({width:1440,height:960})
  await button('账号设置').waitFor()
  const dialog=page.locator('.st-dialog')
  const fits=async()=>dialog.evaluate(d=>[d,d.querySelector('.st-nav'),...d.querySelectorAll('.st-content:not([hidden])')].every(e=>e.scrollWidth<=e.clientWidth+1))
  const route=origin+'/api/admin/channels/catalog'
  let calls=0, release, entered
  const pending=new Promise(r=>release=r), started=new Promise(r=>entered=r)
  const fake=await page.evaluate(()=>crypto.randomUUID())
  const upstream=async r=>{
    const body=r.request().postDataJSON()
    if(!body.secret||!body.url||!body.kind||Object.keys(body).length!==3||r.request().method()!=='POST')return r.abort()
    calls++
    if(calls===1){entered();await pending}
    if(calls===2)return r.fulfill({status:422,json:{error:'private provider test error'}})
    const models=calls===3?[]:body.kind==='gemini'?['gemini-nano-banana-3','gemini-custom']:['gpt-image-2','gpt-image-2.5-flare','gemini-nano-banana-3','image-studio-v3','image-studio-v3','poster-xl','studio-'+('x'.repeat(90))]
    await r.fulfill({json:{models,truncated:models.length>3}})
  }
  await page.route(route,upstream)
  try{
    await click('模型渠道设置');await click('添加渠道')
    const f=page.locator('.st-add-channel')
    const field=n=>f.locator(`[name=${n}]`)
    const option=id=>f.locator(`.st-upstream-list input[value="${id}"]`)
    await field('url').fill('https://fixture-studio.com');await field('secret').fill(fake)
    check(calls===0,'typing does not transmit credentials')
    await click('获取模型');await started
    await field('url').fill('https://fixture-studio.com/v1');release()
    await f.getByText(/连接信息已更改/).waitFor()
    check(await option('gpt-image-2').count()===0,'late responses discarded')
    await click('获取模型');await f.getByRole('alert').waitFor()
    check(!(await f.innerText()).includes('private provider'),'error redacted')
    await click('重新获取模型');await f.getByText(/上游没有返回模型/).waitFor()
    await click('重新获取模型');await option('gpt-image-2').waitFor()
    check((await field('name').inputValue())===''&&await option('image-studio-v3').count()===1,'directory before save, deduplicated')
    check(await option('gemini-nano-banana-3').isDisabled(),'protocol mismatch blocked')
    const search=f.getByRole('searchbox',{name:'搜索上游模型'})
    await search.fill('IMAGE-STU');await click('全选匹配项 (1)')
    check(await option('gpt-image-2').count()===0 && await option('image-studio-v3').isChecked(),'search narrows list and selects matches')
    await search.clear();await option('gpt-image-2').check()
    await field('customModels').fill('poster-xl');await field('name').fill('设计工作室');await field('shared').check()
    check(await option('poster-xl').isDisabled()&&await option('poster-xl').isChecked(),'manual and remote selections merge')
    await f.getByLabel('保存后使用').selectOption('gpt-image-2')
    await f.locator('.st-upstream').scrollIntoViewIfNeeded()
    check(await fits(),'wide catalog fits');await shot('catalog-wide')
    await page.setViewportSize({width:375,height:830})
    await f.locator('.st-upstream').scrollIntoViewIfNeeded()
    check(await fits(),'narrow catalog fits');await shot('catalog-mobile')
    check(await button('保存渠道').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight),'sticky save reachable')
    await page.setViewportSize({width:1440,height:960})
    const response=page.waitForResponse(r=>r.url()===origin+'/api/channels/batch'&&r.request().method()==='POST')
    await click('保存渠道')
    const saved=await response
    const rows=await saved.json()
    check(saved.status()===201&&rows.length===3&&rows[0].model==='gpt-image-2'&&rows.every(c=>c.shared)&&!JSON.stringify(rows).includes(fake),'real local batch binding and preferred model')
    await click('添加渠道');await field('kind').selectOption('gemini')
    await field('url').fill('https://fixture-studio.com');await field('automatic').check();await field('secret').fill(fake)
    check(calls===4,'automatic mode waits until secret complete')
    await field('name').focus();await option('gemini-nano-banana-3').check()
    check(calls===5,'automatic mode reads once on completion')
    await field('secret').fill(fake+'2')
    check(!(await option('gemini-nano-banana-3').count()) && await button('保存渠道').isDisabled(),'Gemini and credential change clear selection')
    await field('url').fill('https://another-fixture.com')
    check(!await field('automatic').isChecked() && calls===5,'changed destination needs new consent')
    await click('取消');await click('MCP')
    await click('新建连接');const access=dialog.getByLabel('访问权限')
    check(await access.inputValue()==='read','default read-only')
    await access.selectOption('edit');await dialog.getByLabel('连接名称').fill('本地设计助手')
    await shot('mcp-edit')
    await click('创建令牌')
    const fieldToken=dialog.getByLabel('连接令牌')
    await fieldToken.waitFor()
    const secret=await fieldToken.inputValue()
    check(secret.length>40 && await fieldToken.getAttribute('type')==='password','token masked')
    await click('已保存，关闭')
    check(await fieldToken.count()===0,'token removed from view')
    await click('关闭设置')
    // No raw credentials or request logs leave the disposable browser context.
    const call=async (name,args)=>page.evaluate(async({name,args,secret})=>{
      const result=await fetch('/api/mcp',{method:'POST',credentials:'omit',headers:{authorization:'Bearer '+secret,accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})})
      if(!result.ok)return {status:result.status}
      const data=await result.json();return {status:result.status,...data.result?.structuredContent}
    },{name,args,secret})
    const info=await call('canvas_read',{})
    check(info.status===200 && info.access==='edit' && info.items?.length>=3,'MCP through Vite proxy')
    const added=await call('canvas_add_note',{revision:info.revision,text:'灵感：暮色海岸',tone:'blue',x:60,y:530})
    check(added.revision===info.revision+1,'Agent note saved')
    const newId=added.items[0].id
    const note=page.locator(`[data-item="${newId}"]`)
    await note.waitFor({timeout:10000})
    await click('撤销 (Ctrl + Z)');await note.waitFor({state:'detached'});await button('已保存到网站').waitFor()
    await click('重做 (Ctrl + Y)');await note.waitFor();await button('已保存到网站').waitFor()
    check(await note.isVisible(),'live sync, undo and redo')
    const now=await call('canvas_read',{})
    const draft=await call('canvas_add_draft',{x:635,y:524,prompt:'以图 1 的构图为参考',revision:now.revision,inputs:[info.items[0].id,newId]})
    check(draft.revision===now.revision+1,'linked draft created')
    await page.locator(`[data-item="${draft.items[0].id}"]`).waitFor({timeout:10000})
    await page.reload();await button('账号设置').waitFor();await click('适应画布 (Shift + 1)');await button('已保存到网站').waitFor()
    check(await note.isVisible() && (await call('canvas_read',{})).items.at(-1).inputs.join(',')===[info.items[0].id,newId].join(','),'persisted board order and reload')
    await shot('mcp-board')
    await click('外观主题');await page.getByRole('menuitemradio',{name:/石墨黑/}).click()
    await click('账号设置');await click('MCP');await button('撤销').waitFor()
    await dialog.locator('.mc-guide summary').click()
    check(!((await dialog.innerText()).includes(secret)),'template contains no key')
    await shot('mcp-dark');await page.setViewportSize({width:375,height:812})
    check(await fits(),'narrow MCP fits');await shot('mcp-mobile')
    await click('撤销');await click('确认撤销');await dialog.getByText(/连接已撤销/).waitFor()
    check((await call('canvas_read',{})).status===401,'revocation immediate')
    await page.setViewportSize({width:1440,height:960});await click('模型渠道');await click('添加渠道')
    await field('url').fill('https://fixture-studio.com');await field('secret').fill(fake);await click('获取模型');await option('gpt-image-2').check();await shot('catalog-dark')
    check(errors.length===0,'no uncaught page errors')
    return checks
  }finally{ release(); await page.unroute(route,upstream) }
}
