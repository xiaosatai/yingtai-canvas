// playwright-cli run-code --filename=tools/verify-model-categories.js; fresh drawing-fixture.mjs only.
async page=>{
  const root='http://127.0.0.1:17426'
  if(new URL(page.url()).origin!==root)throw Error('只允许隔离的 drawing-fixture 站点')
  const checks=[],errors=[],posts=[]
  const check=(ok,text)=>{if(!ok)throw Error(text);checks.push(text)}
  const b=(name,p=page)=>p.getByRole('button',{name,exact:true})
  const click=(name,p=page)=>b(name,p).click()
  const group=(name,p=page)=>p.getByRole('group',{name,exact:true})
  const watch=p=>{
    p.setDefaultTimeout(7000);p.on('pageerror',e=>errors.push(e.message))
    p.on('request',r=>{if(r.method()==='POST'&&r.url()===root+'/api/jobs')posts.push(r.url())})
  }
  const run=(p,path,body)=>p.evaluate(async({path,body})=>{
    const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'x-studio':'1','content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    if(!r.ok)throw Error('隔离接口异常 '+path+' '+r.status);return r.json()
  },{path,body})
  const shot=async(name,p=page)=>{await p.mouse.move(2,2);await p.screenshot({path:`output/playwright/model-${name}.png`,animations:'disabled'})}
  const desktop={width:1440,height:920}
  const mobile={width:390,height:844}
  const checkScroll=async(p,text)=>check(await p.locator('.st-dialog').evaluate(d=>[d,...d.querySelectorAll('.ac-main,.ac-editor,.st-categories,.st-add-channel,.st-content,.ac-model-group,.st-model-grid,.st-model-types')].every(el=>el.scrollWidth<=el.clientWidth+2)),text)
  watch(page);await page.setViewportSize(desktop);await page.goto(root);await page.locator('.composer').waitFor()
  await page.evaluate(async()=>{
    const r=await fetch('/__drawing_login',{method:'POST',headers:{'x-studio':'1'}})
    if(!r.ok||r.headers.get('content-type')?.includes('html')||(await(await fetch('/api/me')).json()).name!=='DrawFixtureQA')throw Error('需要本地模拟站点')
  })
  await page.reload();await click('账号设置');await click('管理');await click('共享渠道')
  const consolePane=page.locator('.ac-main'), shared=group('共享模型分类'), row=id=>consolePane.locator('.ac-list>li').filter({has:page.getByText(id,{exact:true})})
  const all=()=>consolePane.locator('.ac-model-group .ac-list>li')
  const latest=()=>run(page,'admin/shared')
  await shared.waitFor()
  check((await latest()).channels.length===0,'首次打开为空，管理员无需先建个人渠道')
  await click('视频模型',shared);await click('添加共享渠道')
  const form=consolePane.locator('.st-add-channel'),field=name=>form.locator(`[name=${name}]`)
  check(await form.locator('[name=shared]').count()===0&&await b('视频模型',group('添加模型分类')).getAttribute('aria-pressed')==='true','从视频分类进入，强制共享')
  await field('name').fill('工作室 · 创作');await field('url').fill('https://api.wukong.support/v1');await field('secret').fill(await page.evaluate(()=>crypto.randomUUID()))
  await click('获取模型',form)
  const pick=id=>form.locator(`.st-upstream-list input[value="${id}"]`)
  await pick('happywan').check()
  check(!await pick('gpt-image-2').count(),'视频目录过滤内置绘图模型')
  const alias='studio-motion-v2'
  await field('customModels').fill(alias)
  check(await b('保存共享渠道').isDisabled(),'自定义视频不能在未指定规格时保存')
  await form.getByLabel(alias+'的视频兼容规格').selectOption('happywan')
  await click('图片模型',group('添加模型分类'));await pick('gpt-image-2').check()
  await click('文字模型',group('添加模型分类'));await pick('fixture-vision').check()
  check(await form.getByLabel('fixture-vision的模型分类').inputValue()==='text' && await form.locator('.st-model-types li').count()===4,'跨图片、视频、文字分类多选保留，未知目录型号按所选类别设置')
  await page.setViewportSize(mobile);await checkScroll(page,'窄屏共享添加表单不横溢');await page.setViewportSize(desktop)
  await click('保存共享渠道',form);await shared.waitFor();await row(alias).waitFor()
  const added=(await latest()).channels
  check(added.length===4&&added.every(c=>!c.enabled)&&added.filter(c=>c.modelType==='video').length===2&&added.find(c=>c.model===alias).videoProfile==='happywan'&&!added.some(c=>'secret' in c||'url'in c),'混合共享绑定默认全部停用，兼容规格已存且管理摘要无敏感连接信息')
  await click('绑定其他模型',row(alias))
  const bind=consolePane.locator('form.ac-editor');await click('视频模型',group('补绑模型分类'));await click('获取模型',bind)
  await bind.getByRole('searchbox').fill('seedance-2.0-mini');await bind.locator('.ac-catalog-options input').check();await click('绑定模型',bind)
  await row('seedance-2.0-mini').waitFor();check((await latest()).channels.length===5,'无须重填密钥，已有共享渠道可补绑视频')
  const pass=await page.evaluate(()=>crypto.randomUUID()), name='MemberFixture'+Date.now()
  await run(page,'admin/users',{name,password:pass})
  const ctx=await page.context().browser().newContext({viewport:desktop})
  try{
    const member=await ctx.newPage();watch(member);await member.goto(root);await member.locator('.composer').waitFor()
    await run(member,'login',{name,password:pass});await member.reload();await click('模型渠道设置',member)
    check(!await b('管理',member).count()&&!(await run(member,'channels')).some(c=>c.shared&&c.kind!=='preview'),'成员无管理入口，未启用的共享模型不可见')
    if(!(await latest()).enabled){await click('开启共享');await click('确认开启');await b('关闭共享').waitFor()}
    for(const id of ['gpt-image-2','fixture-vision',alias,'happywan']){
      await click('启用',row(id));await b('停用',row(id)).waitFor()
    }
    await click('图片模型',shared);check(await all().count()===1&&await row('gpt-image-2').isVisible(),'只列共享图片绑定')
    await click('文字模型',shared);check(await all().count()===1&&await row('fixture-vision').isVisible(),'只列共享文字绑定')
    await click('视频模型',shared);await consolePane.getByRole('searchbox').fill('studio-motion')
    check(await all().count()===1&&await row(alias).isVisible(),'共享视频分类与搜索交集正确')
    await consolePane.getByRole('searchbox').fill('');await click('全部',shared)
    await consolePane.evaluate(el=>el.scrollTop=0);await shot('admin');await checkScroll(page,'桌面共享管理不横溢')
    await click('视频模型',shared);await page.setViewportSize(mobile);await page.evaluate(()=>document.documentElement.dataset.theme='graphite')
    await shared.scrollIntoViewIfNeeded();await shot('mobile');await checkScroll(page,'深色窄屏分类和兼容规格不横溢')
    await page.setViewportSize(desktop);await page.evaluate(()=>document.documentElement.dataset.theme='pine')
    await click('刷新可用模型',member);await member.getByText('可用模型已刷新。').waitFor()
    const cat=group('可用模型分类',member)
    await click('视频模型',cat)
    check(await member.locator('.st-list li').count()===2&&await member.getByText(alias,{exact:true}).isVisible()&&!await member.locator('.st-list select').count(),'成员刷新后仅看到启用的视频绑定且不能改类')
    await shot('member',member);await click('关闭设置',member)
    await member.locator('.model-choice').click()
    check(!await member.locator('.model-row').filter({hasText:/studio-motion|fixture-vision|happywan/i}).count(),'绘图菜单不混入视频与文字')
    await member.keyboard.press('Escape');await click('新建视频生成框',member)
    const models=member.getByLabel('视频模型',{exact:true})
    const option=await models.locator('option').filter({hasText:alias}).getAttribute('value')
    await models.selectOption(option);await member.getByLabel('视频时长').selectOption('45');await member.getByLabel('视频描述').fill('镜头向湖畔平移。')
    await click('生成视频',member);await member.locator('.video-review').waitFor()
    check((await member.locator('.video-review').innerText()).includes(alias)&&(await member.locator('.video-review').innerText()).includes('HappyWan'),'成员视频框使用兼容时长，确认页显示真实型号和规格')
    await shot('confirm',member);await click('返回修改',member)
    await click('停用',row(alias));await b('启用',row(alias)).waitFor();await click('模型渠道设置',member);await click('刷新可用模型',member);await member.getByText('可用模型已刷新。').waitFor();await click('关闭设置',member)
    check((await models.inputValue())==='stale'&&await member.getByLabel('视频描述').inputValue()==='镜头向湖畔平移。','停用后保留草稿，不自动串到另一付费渠道')
    await click('任务队列',page);await click('视频',group('任务类型'));await consolePane.getByText('目前没有运行或排队的任务。').waitFor()
    check(posts.length===0&&!errors.length,'无页面异常，配置和取消确认不提交生成')
  }finally{await ctx.close()}
  return checks
}
