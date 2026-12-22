// Only use on a fresh temporary preview on 17426/17427, never on the daily instance.
async (page) => {
  const {protocol,hostname,port}=new URL(page.url())
  if(protocol!=='http:'||port!=='17426'||!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname))throw Error('仅允许独立的私网验收实例')
  const checks=[],errors=[]
  const check=(v,s)=>{if(!v)throw Error(s);checks.push(s)}
  page.setDefaultTimeout(10000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.locator('.composer').waitFor()
  check(await page.evaluate(()=>!window.isSecureContext && !crypto.randomUUID),'HTTP 非安全上下文')
  const status=await page.evaluate(async()=>{
    const headers={'content-type':'application/json','x-studio':'1'}
    const send=async(path,payload)=>fetch('/api/'+path,{method:'POST',headers,body:JSON.stringify(payload)})
    const read=async path=>(await fetch('/api/'+path)).json()
    if((await read('me')).role!=='guest'||(await read('projects')).length!==1||(await read('channels')).length!==1)throw Error('仅允许全新隔离访客')
    const salt=crypto.getRandomValues(new Uint32Array(4)).join('')
    const temp={name:'qa'+salt.slice(0,12),password:salt}
    const reg=await send('register',temp)
    const before=(await read('projects'))[0]
    const exit=await send('logout',{})
    const login=await send('login',temp)
    const after=(await read('projects'))[0]
    return [reg.status,exit.status,login.status,before.id===after.id]
  })
  check(status.join(',')==='200,204,200,true','测试账号注册、退出及登录恢复')
  await page.reload();await page.locator('.composer').waitFor()
  await page.locator('.piece:has(img[alt="归帆"])').click()
  const saved=page.waitForResponse(r=>r.url().includes('/api/projects/')&&r.request().method()==='PUT'&&r.ok())
  await page.keyboard.press('Control+d')
  await page.locator('.piece').nth(3).waitFor()
  await page.keyboard.press('Control+s');await saved
  await page.reload();await page.locator('.piece').nth(3).waitFor()
  check(await page.locator('.piece').count()===4,'复制节点并持久化刷新')
  await page.getByRole('button',{name:'新建画板',exact:true}).click()
  const d=page.getByRole('dialog',{name:'新建画板'})
  await d.getByLabel('画板名称').fill('局域网验收')
  await d.getByRole('button',{name:'创建',exact:true}).click()
  await page.locator('.title-btn strong').filter({hasText:'局域网验收'}).waitFor()
  await page.reload();await page.locator('.title-btn strong').filter({hasText:'局域网验收'}).waitFor()
  check(!errors.length,'新建画板、刷新无脚本异常')
  return checks
}
