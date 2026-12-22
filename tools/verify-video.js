// playwright-cli run-code --filename=tools/verify-video.js; isolated drawing-fixture.mjs only.
async page=>{
  const root='http://127.0.0.1:17426'
  if(new URL(page.url()).origin!==root) throw Error('请打开本地隔离站点')
  const errors=[], checks=[], posts=[]
  const check=(value,label)=>{if(!value)throw Error(label);checks.push(label)}
  page.setDefaultTimeout(11000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(r.method()==='POST'&&r.url()===root+'/api/jobs')posts.push(r.postDataJSON())})
  const desktop={width:1440,height:920}
  const b=(name,loc=page)=>loc.getByRole('button',{name,exact:true})
  const click=(name,loc)=>b(name,loc).click()
  const field=name=>page.getByLabel(name,{exact:true})
  const shot=async name=>{await page.mouse.move(3,5);await page.screenshot({path:`output/playwright/video-${name}.png`,animations:'disabled'})}
  const read=()=>page.evaluate(async()=>(await(await fetch('/api/projects/'+location.hash.slice(1))).json()).scene)
  const saved=()=>page.locator('button[title="已保存到网站"]').waitFor({state:'attached'})
  await page.setViewportSize(desktop)
  await page.goto(root);await page.locator('.composer').waitFor()
  const project=await page.evaluate(async()=>{
    const r=await fetch('/__drawing_login',{method:'POST',headers:{'x-studio':'1'}})
    if(!r.ok||r.headers.get('content-type')?.includes('html')||(await(await fetch('/api/me')).json()).name!=='DrawFixtureQA')throw Error('需要本地模拟站点')
    const items=[
      {id:'mountain',name:'远山',x:0,y:0,w:336,h:196,media:'sample-hills'},
      {id:'light',name:'暮林',x:0,y:262,w:336,h:196,media:'sample-sun'},
      {id:'note',name:'运镜',x:0,y:516,w:336,h:88,text:'薄雾掠过山脊，晨光渐暖。',noteTone:'yellow'},
    ]
    const response=await fetch('/api/projects',{method:'POST',headers:{'content-type':'application/json','x-studio':'1'},body:JSON.stringify({title:'山间晨雾 · 镜头练习',scene:{items}})})
    if(!response.ok)throw Error('创建隔离项目失败')
    return (await response.json()).id
  })
  await page.goto(root+'/#'+project);await page.reload()
  const piece=id=>page.locator(`[data-item="${id}"]`)
  await piece('mountain').click();await piece('note').click({modifiers:['Shift']})
  await click('新建视频生成框')
  check(await page.locator('.video-composer .ref-chip').count()===2,'多选图文新建视频框')
  await click('加参考');await piece('light').click();await click('完成')
  check(await page.locator('.video-composer .ref-chip').count()===3,'画布点选追加第二张参考图')
  for(const id of ['mountain','note']){
    await click('移除参考：'+(id==='note'?'运镜':'远山'))
    await piece(id).hover()
    await piece(id).locator('.source-port').dragTo(page.locator('.video-card'),{targetPosition:{x:30,y:35}})
    check(await page.locator('.video-composer .ref-chip').count()===3,`从${id==='note'?'便签':'图片'}端口拖线到视频框`)
  }
  await click('后移图1');await click('后移图2')
  const models=field('视频模型')
  if(await b('连接模型').isVisible()){
    await click('连接模型');const form=page.locator('.st-add-channel')
    await form.locator('[name=url]').fill('https://api.wukong.support/v1')
    await form.locator('[name=name]').fill('视频练习')
    await form.locator('[name=secret]').fill(await page.evaluate(()=>crypto.randomUUID()))
    await click('获取模型',form)
    const option=id=>form.locator(`.st-upstream-list input[value="${id}"]`)
    await option('happywan').check();await option('seedance-2.0-mini').check()
    await shot('channels')
    const response=page.waitForResponse(r=>r.url()===root+'/api/channels/batch')
    await click('保存渠道');const rows=await(await response).json()
    check(rows.length===2&&rows.every(c=>c.modelType==='video'&&c.kind==='openai'),'从模型目录保存两个视频绑定')
    await form.waitFor({state:'hidden'});await click('关闭设置')
  }
  await models.selectOption({label:'HappyWan'})
  await field('参考模式').selectOption('frames');await field('视频时长').selectOption('6')
  await field('视频描述').fill('镜头缓慢向前推进。')
  await click('前移图2');await click('前移图2');await saved()
  const node=(await read()).items.find(i=>i.video)
  check(node.inputs.join(',')==='light,mountain,note'&&node.video.model==='happywan'&&!node.drawing,'排序、独立模型和时长已保存')
  await page.getByText(/已加入「视频生成框/).waitFor({state:'hidden'});await shot('board')
  await page.setViewportSize({width:390,height:844});await page.keyboard.press('Shift+Digit1');await saved();await shot('mobile')
  check(await page.locator('.video-card').evaluate(el=>el.getBoundingClientRect().width>=105&&el.getBoundingClientRect().right<innerWidth)&&await piece('mountain').evaluate(el=>el.getBoundingClientRect().left>60),'窄屏适应画布不会二次缩小或遮住参考')
  check(await page.locator('.video-composer').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().bottom<=innerHeight),'窄屏参数和提交按钮可见')
  await click('生成视频');await shot('review-mobile');await click('返回修改');check(!posts.length,'取消费用确认不提交')
  await page.setViewportSize(desktop);await page.keyboard.press('Shift+Digit1')
  await click('生成视频');await field('首帧 HTTPS 直链').fill('http://127.0.0.1/private');await field('尾帧 HTTPS 直链').fill('https://cdn.openai.com/last.jpg')
  check(await b('确认并提交').isDisabled()&&!posts.length,'缺失或私网图片链接不提交')
  await field('首帧 HTTPS 直链').fill('https://cdn.openai.com/first.jpg');await shot('review');await click('确认并提交')
  const running=page.locator('.generation-placeholder')
  await running.getByText(/32%|64%/).waitFor();await shot('running')
  check(posts.length===1&&posts[0].action==='video'&&posts[0].videoConfirmed&&posts[0].prompt==='薄雾掠过山脊，晨光渐暖。\n镜头缓慢向前推进。'&&posts[0].refs.join(',')==='sample-sun,sample-hills'&&posts[0].sources.join(',')===node.id+',light,mountain,note','首尾帧顺序、文字与提示词、来源和确认正确')
  await page.reload();await running.waitFor();await running.waitFor({state:'detached'})
  const play=page.locator('.clip-play').first()
  await play.waitFor();await saved();const scene=await read();const result=scene.items.find(i=>i.clip)
  check(posts.length===1&&result&&result.parents.length===4&&scene.received.length===1&&!('videoConfirmed' in result.generation),'刷新期间只提交一次且落板保存来源，不复用付费确认')
  await page.keyboard.press('Shift+Digit1');await shot('result')
  await play.click();const video=page.locator('video.video-player');await video.waitFor()
  await page.waitForFunction(()=>document.querySelector('.video-player')?.currentTime>0)
  check(await video.evaluate(v=>v.videoWidth===1280&&v.videoHeight===720&&v.controls&&v.duration===6),'浏览器解码、播放并推进时间')
  await shot('playback')
  const download=page.waitForEvent('download');await page.getByRole('dialog').getByText('下载 MP4').click()
  const file=await download
  check(file.suggestedFilename().endsWith('.mp4')&&await file.failure()===null,'浏览器原片下载')
  await click('关闭',page.getByRole('dialog'));await click('生成记录')
  await page.locator('.job-photos video').waitFor();await click('复用视频参数',page.locator('.job').first());await saved()
  check((await read()).items.filter(i=>i.video).length===2&&await page.locator('.video-composer .ref-chip').count()===2,'复用不重复拼接已合并的便签')
  check(!JSON.stringify(scene).includes('cdn.openai.com')&&!JSON.stringify(scene).includes('videoReferenceUrls'),'画板与成片记录不保存直链')
  await models.selectOption({label:'Seedance 2.0 Mini'})
  check((await field('参考模式').inputValue())==='reference'&&!await field('参考模式').locator('option[value=frames]').count()&&!await field('视频时长').locator('option[value="4"]').count(),'Mini 只允许参考图，5 秒起')
  await field('视频时长').selectOption('5');await field('视频画幅').selectOption('1:1')
  await click('生成视频');await field('图1 HTTPS 直链').fill('https://cdn.openai.com/first.jpg');await field('图2 HTTPS 直链').fill('https://cdn.openai.com/last.jpg');await click('确认并提交');await running.getByText(/32%|64%/).waitFor()
  await click('生成记录');await click('停止等待');await running.waitFor({state:'detached'})
  check(posts.length===2&&posts[1].video.mode==='reference' && posts[1].prompt===posts[0].prompt,'Seedance 多图参考且停止等待后清除占位')
  await click('素材库');await page.locator('.assets button').filter({hasText:'视频 ·'}).first().click();await saved()
  check((await read()).items.filter(i=>i.clip).length===2&&!await b('图片改字').isVisible(),'素材库重新放入成片，不显示位图工具')
  check(!errors.length,'没有页面异常：'+errors.join(';'))
  return checks
}
