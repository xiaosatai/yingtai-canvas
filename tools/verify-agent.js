// Run in a fresh isolated Playwright session with drawing-fixture.mjs only.
async page=>{
  const origin='http://127.0.0.1:17426'
  if(new URL(page.url()).origin!==origin)throw Error('isolated fixture only')
  const checks=[],errors=[]
  const check=(ok,label)=>{if(!ok) throw Error(label);checks.push(label)}
  page.setDefaultTimeout(10500)
  const btn=name=>page.getByRole('button',{name,exact:true})
  const click=name=>btn(name).click()
  page.on('pageerror',()=>errors.push('script'))
  await page.locator('.composer').waitFor()
  check(await page.evaluate(async()=>{
    const r=await fetch('/__drawing_login',{method:'POST',headers:{'x-studio':'1'}})
    if(!r.ok)return false
    const actor=await (await fetch('/api/me')).json()
    return actor.name==='DrawFixtureQA'&&actor.role==='admin'
  }),'独立管理员')
  await page.goto(origin)
  await page.setViewportSize({width:1440,height:920})
  await click('新建画板');await click('创建');await page.locator('.empty-board').waitFor()
  await click('账号设置');await click('管理');await click('任务队列')
  const concurrency=page.locator('input[name=concurrency]')
  check(await concurrency.getAttribute('max')==='128','并发上限 128')
  await concurrency.fill('129');check(!await concurrency.evaluate(el=>el.validity.valid),'129 未通过校验')
  await concurrency.fill('128')
  const saving=page.waitForResponse(r=>r.url()===origin+'/api/admin/queue'&&r.request().method()==='PUT')
  await click('保存队列设置');check((await saving).ok(),'保存 128 到隔离库')
  await page.screenshot({path:'output/playwright/queue-128.png',animations:'disabled'})
  await click('MCP');await click('新建连接')
  const form=page.locator('.mc-form'),scope=form.getByLabel('访问权限')
  check(await scope.inputValue()==='read','默认只读')
  await form.getByLabel('连接名称').fill('离线设计助手')
  await scope.selectOption('full')
  check(await btn('创建令牌').isDisabled()&&await form.getByLabel('有效期').inputValue()==='1','全权须明确确认且默认一天')
  await page.screenshot({path:'output/playwright/agent-full.png',animations:'disabled'})
  await page.setViewportSize({width:390,height:844})
  check(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'窄屏表单宽度')
  await form.getByRole('checkbox').check();await scope.selectOption('edit');await scope.selectOption('full')
  check(await btn('创建令牌').isDisabled(),'切换范围重置确认')
  await form.getByRole('checkbox').check();await click('创建令牌')
  const token=page.getByLabel('连接令牌',{exact:true})
  check(await token.getAttribute('type')==='password','一次性令牌遮罩')
  const secret=await token.inputValue()
  await click('已保存，关闭');await click('关闭设置');await page.setViewportSize({width:1440,height:920})
  const call=(name,args={})=>page.evaluate(async({name,args,secret})=>{
    const r=await fetch('/api/mcp',{method:'POST',credentials:'omit',headers:{authorization:'Bearer '+secret,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})})
    if(!r.ok)return {status:r.status}
    const data=await r.json();return data.result?.structuredContent??{}
  },{name,args,secret})
  const account=await call('account_info')
  check(account.role==='admin'&&account.projectId===new URL(page.url()).hash.slice(1),'令牌独立访问登录账号')
  check((await call('admin_queue')).concurrency===128,'MCP 读取网页保存的并发')
  const b=await call('project_read',{id:account.projectId})
  const note={id:'test-note',x:0,y:0,w:300,h:65,name:'验收',text:'账号授权 · 本地同步'}
  const s=await call('project_save',{id:b.id,rev:b.rev,scene:{...b.scene,items:[note]},title:b.title,confirmed:true})
  check(s.rev===b.rev+1,'账号整板改写')
  await page.locator('[data-item=test-note]').waitFor()
  const j=await call('job_submit',{confirmed:true,project:b.id,key:await page.evaluate(()=>crypto.randomUUID()),prompt:'试绘',channel:'preview',sources:[],refs:[],action:'create',count:1,format:'png',tier:'1K',ratio:'1:1'})
  check(!!j.id,'仅执行本地试绘')
  await page.locator('.piece img').first().waitFor({timeout:24000});await btn('已保存到网站').waitFor()
  check((await call('project_read',{id:b.id})).scene.items.some(i=>i.task===j.id),'自动同步并接收成图')
  await click('账号设置');await click('MCP');await click('撤销');await click('确认撤销');await btn('新建连接').waitFor()
  await page.getByText(/连接已撤销/).waitFor()
  check((await call('account_info')).status===401,'撤销后立即失效')
  check(!errors.length,'无脚本异常')
  return checks
}
