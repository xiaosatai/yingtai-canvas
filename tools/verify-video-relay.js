// playwright-cli run-code --filename=tools/verify-video-relay.js on drawing-fixture.mjs only.
async page => {
  const root='http://127.0.0.1:17426',path='/api/admin/video-relay'
  if(new URL(page.url()).origin!==root) throw Error('只运行在本机隔离站')
  const checks=[],errors=[],posts=[]
  const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)}
  const button=name=>page.getByRole('button',{name,exact:true})
  const click=name=>button(name).click()
  const field=name=>page.getByLabel(name,{exact:true})
  const radio=name=>page.getByRole('radio',{name,exact:true})
  const desktop={width:1440,height:920},mobile={width:390,height:844}
  const shot=async name=>{await page.mouse.move(3,5);await page.screenshot({path:`output/playwright/relay-${name}.png`,animations:'disabled',mask:[page.locator('.vr-addresses > p:first-of-type')],maskColor:'#9faeb1'})}
  const api=(path,method='GET',body)=>page.evaluate(async({path,method,body})=>{
    const r=await fetch(path,{method,body:JSON.stringify(body),headers:{'x-studio':'1','content-type':'application/json'}})
    if(!r.ok)throw Error(path+' '+r.status)
    return r.json()
  },{path,method,body})
  page.setDefaultTimeout(11500)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(r.url()===root+'/api/jobs'&&r.method()==='POST')posts.push(r.postDataJSON())})
  await page.setViewportSize(desktop)
  await page.goto(root);await page.locator('.composer').waitFor()
  const isolated=await page.evaluate(async()=>{
    const login=await fetch('/__drawing_login',{method:'POST',headers:{'x-studio':'1'}})
    return login.ok&&!login.headers.get('content-type')?.includes('html')&&(await (await fetch('/api/me')).json()).name==='DrawFixtureQA'
  })
  if (!isolated) throw Error('模拟站校验失败')
  const initial=await api(path)
  if(initial.mode!=='manual') await api(path,'PUT',{mode:'manual',revision:initial.revision})
  const random=()=>page.evaluate(()=>crypto.randomUUID())
  if(!(await api('/api/channels')).some(c=>c.model==='seedance-2.0-mini')) await api('/api/channels','POST',{
    kind:'openai',name:'视频练习',model:'seedance-2.0-mini',url:'https://api.wukong.support/v1',secret:await random(),shared:false,
  })
  const {id}=await api('/api/projects','POST',{title:'山间流云 · 视频转发验证',scene:{items:[
    {id:'mountain',name:'远山',x:0,y:0,w:336,h:196,media:'sample-hills'},
  ]}})
  await page.goto(root+'/?audit='+id+'#'+id)
  const piece=page.locator('[data-item="mountain"]')
  await piece.click();await click('新建视频生成框')
  await field('视频模型').selectOption({label:'Seedance 2.0 Mini'})
  await field('视频时长').selectOption('5');await field('视频画幅').selectOption('1:1')
  await field('视频描述').fill('山间的云缓缓飘过。')
  await click('生成视频');await field('图1 HTTPS 直链').waitFor()
  check(await button('确认并提交').isDisabled(),'手动直链仍要求有效域名')
  await click('设置自动转发');await radio('手动直链').waitFor()
  check(await radio('手动直链').isChecked()&&!posts.length,'从确认框直接到视频参考图管理，未提交任务')
  await radio('公司 HTTPS 入口').check()
  const origin=field('公网 HTTPS 根地址')
  await origin.fill('https://192.168.1.15')
  check(await button('验证并启用').isDisabled()&&await page.getByText(/内网地址无法/).isVisible(),'局域网地址不可启用')
  await origin.fill('https://missing.openai.com');await click('验证并启用')
  await page.getByText(/未能回读临时测试图/).waitFor()
  check((await api(path)).mode==='manual','模拟入口无法回读时保留手动设置')
  await origin.fill('https://relay.openai.com');await page.locator('.vr-addresses summary').click()
  await shot('origin')
  await page.setViewportSize(mobile)
  const fits=()=>page.locator('.ac-main').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth)
  check(await fits(),'窄屏管理面板没有横向溢出');await shot('mobile')
  await page.setViewportSize(desktop);await click('验证并启用');await button('重新验证').waitFor()
  check((await api(path)).mode==='origin','使用随机测试 JPEG 启用公司入口')
  await click('关闭设置');await page.getByText(/提交时自动转发画板参考图/).waitFor()
  const confirm=async name=>{
    await click('生成视频');await page.locator('.video-relay-note').filter({hasText:name}).waitFor()
    check(await button('确认并提交').isEnabled()&&!await page.locator('.video-links input').count(),name+'：连图后直接确认，无需填写直链')
  }
  await confirm('公司 HTTPS 入口');await shot('review')
  await click('本次改用手动直链');await field('图1 HTTPS 直链').waitFor()
  check(await button('确认并提交').isDisabled(),'单次回退到手填直链，不自动改用画板原图')
  await click('恢复自动转发')
  await page.setViewportSize(mobile);await shot('review-mobile')
  check(await page.locator('.video-review').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().bottom<=innerHeight),'窄屏确认框可直接提交')
  await page.setViewportSize(desktop);await click('返回修改');check(!posts.length,'返回时不发送任务')
  await confirm('公司 HTTPS 入口');await click('确认并提交')
  const running=page.locator('.generation-placeholder')
  await running.getByText(/32%|64%/).waitFor();await running.waitFor({state:'detached'})
  await page.locator('.clip-play').first().waitFor()
  check(posts.length===1&&posts[0].videoRelayRevision&&!posts[0].videoReferenceUrls&&posts[0].refs[0]==='sample-hills','模拟渠道实际获取临时图并完成一次生成')
  let bucket=(await api(path)).profiles.find(p=>p.name==='测试私有桶')
  if(!bucket) bucket=(await api('/api/admin/storage/profiles','POST',{
    name:'测试私有桶',provider:'s3',endpoint:'https://synthetic.s3.us-east-1.amazonaws.com',bucket:'synthetic-images',region:'us-east-1',prefix:'qa',virtualHosted:false,accessKey:await random(),secretKey:await random(),
  })).profile
  await click('账号设置');await click('管理');await click('视频参考图')
  await radio('对象存储').check();await page.locator('.vr-profile select').selectOption(bucket.id)
  await shot('object');await click('验证并启用');await button('重新验证').waitFor();await click('关闭设置')
  check((await api(path)).mode==='object'&&(await api('/api/admin/storage')).mode==='local','切换私有对象转发不改变媒体写入模式')
  await page.locator('.video-card').first().click();await confirm('私有对象存储');await shot('review-object')
  await click('确认并提交');await running.getByText(/32%|64%/).waitFor()
  await click('生成记录');await click('停止等待');await running.waitFor({state:'detached'})
  const jobs=await api('/api/jobs?project='+id)
  check(jobs.length===2&&jobs[0].status==='cancelled'&&posts.length===2&&posts[1].videoRelayRevision>posts[0].videoRelayRevision,'私有桶签名回读，停止后撤销任务')
  check(!/https:|videoReferenceUrls|videoRelayRevision|X-Amz-|video-reference/.test(JSON.stringify([jobs,(await api('/api/projects/'+id)).scene])),'历史和画板中无地址、签名或提交版本')
  const current=await api(path);await api(path,'PUT',{revision:current.revision,mode:'manual'})
  check(!(await api('/api/image-options')).videoRelay,'切回手动模式，成员不再获取自动选项')
  check(!errors.length,'无页面异常：'+errors.join(';'))
  return checks
}
