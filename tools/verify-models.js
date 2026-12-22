// Run on a fresh guest of the isolated localhost test site only. All non-preview jobs are intercepted.
async (page) => {
  if(new URL(page.url()).origin!=='http://127.0.0.1:17426')throw Error('Use isolated test site only')
  const results=[],requests=[],errors=[]
  const test=(ok,name)=>{if(!ok)throw Error(name);results.push(name)}
  page.setDefaultTimeout(5200)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/api/jobs',async route=>{
    const req=route.request()
    if(req.method()!=='POST')return route.continue()
    const body=req.postDataJSON();requests.push(body)
    if(body.channel==='preview')return route.continue()
    return route.fulfill({status:200,json:{id:'captured',input:body,results:[],status:'done',model:'offline',created:Date.now(),updated:Date.now()}})
  })
  const el=s=>page.locator(s)
  const btn=(name,root=page)=>root.getByRole('button',{name,exact:true})
  const click=(name,root)=>btn(name,root).click()
  const sw=(name)=>page.getByRole('switch',{name,exact:true})
  const save=()=>btn('已保存到网站').waitFor()
  const shot=async n=>{await page.mouse.move(14,80);await page.screenshot({path:`output/playwright/${n}.png`,animations:'disabled'})}
  const p=el('.draw-options'),prompt=el('#instruction'),model=el('.model-choice')
  const option=(name)=>click(name,p)
  const selected=async name=>await btn(name,p).getAttribute('aria-pressed')==='true'
  const menu=async()=>{if(!await el('.model-menu').isVisible())await model.click()}
  const select=async name=>{await menu();await el('.model-row').filter({has:page.getByText(name,{exact:true})}).first().click()}
  const input=async(name,v)=>{const f=page.getByRole('spinbutton',{name});await f.fill(v);await f.press('Enter')}
  const panel=async()=>{if(!await p.isVisible())await click('生成参数')}
  const start=async()=>{await page.setViewportSize({width:1440,height:924});await btn('注册或登录').waitFor();await model.waitFor()}
  const sun='GPT Image 2.5 Sunburst',flare='GPT Image 2.5 Flare',gpt='GPT Image 2',nb='Nano Banana 3',v21='Nano Banana 2.1'
  await start();await menu();test(await el('.model-row').count()===6,'preview + 5 models');await shot('models-list')
  await select(sun);await panel();await option('最高');await option('4K');await option('16:9');await sw('透明背景').click()
  test(await p.getByText('3840 × 2160',{exact:true}).isVisible()&&await btn('JPEG',p).isDisabled(),'Sunburst max + 4K landscape + transparent PNG')
  await shot('models-sunburst');await option('1:1');test(await p.getByText('2880 × 2880',{exact:true}).isVisible(),'valid square 4K');await option('16:9')
  await select(gpt);test(await selected('高')&&await p.locator('.levels button').count()===4,'quality downgrade on GPT Image 2')
  await select(flare);await option('极高');await option('2K');await option('9:21');test(await p.getByText('1152 × 2688',{exact:true}).isVisible(),'Flare xhigh portrait')
  await input('输出宽度','1025');test(await p.getByText('1040 × 2688').isVisible(),'align to 16')
  await sw('向上对齐 16').click();await input('输出高度','1901');test(await p.getByRole('alert').isVisible(),'invalid pixels explained')
  await option('2K');await select(v21);test(await sw('透明背景').isDisabled()&&await p.locator('.levels button').count()===4,'NB 2.1 transparent disallowed')
  await select(sun);test(await selected('最高')&&await selected('4K'),'restore per-model controls')
  await select(nb);await option('2K');await option('16:9');await option('精细');await sw('联网搜索').click()
  test(await p.locator('.draw-ratios button').count()===15&&await p.getByText('2720 × 1530').isVisible()&&!await btn('8K',p).count(),'NB3 14 + auto, 8K policy, pixel preview')
  if(await sw('透明背景').isChecked())await sw('透明背景').click()
  await option('JPEG');await sw('透明背景').click();test(await selected('PNG')&&await sw('联网搜索').isChecked(),'NB3 transparency pins PNG')
  await click('外观主题');await page.getByRole('menuitemradio',{name:/午夜蓝/}).click();await el('.toast').waitFor({state:'hidden'});await shot('models-nano')
  await option('自定');await input('输出宽度','911');await input('输出高度','599');test(await p.getByText('911 × 599',{exact:true}).isVisible(),'NB3 custom without alignment')
  await save();await page.reload();await model.waitFor();await panel();test(await selected('自定')&&await sw('联网搜索').isChecked()&&await selected('精细'),'reload retains all settings')
  await click('连接模型',el('.draw-actions'));await el('.st-dialog').waitFor();test(requests.length===0,'unbound model cannot submit');await page.keyboard.press('Escape')
  await click('关闭侧栏');const picture=n=>el('.piece').filter({has:el(`img[alt="${n}"]`)})
  await picture('归帆').click();await select(flare);await prompt.fill('海上归帆');await panel();await option('极高');await option('16:9');await option('2K');await click('关闭侧栏')
  await picture('远山').click();await select(gpt);await prompt.fill('群山');await save();await page.reload();await picture('归帆').click()
  test(await prompt.inputValue()==='海上归帆'&&await btn('画质 极高').isVisible(),'node settings independent from project')
  await picture('远山').click();test(await prompt.inputValue()==='群山'&&await btn(gpt).isVisible(),'second node survives reload')
  await page.keyboard.press('Escape');await select('试绘 · 非 AI');await panel();await option('高');await option('4:5');await option('1K');if(!await sw('透明背景').isChecked())await sw('透明背景').click()
  await prompt.fill('黄昏的港口');await click('试绘');await el('.piece[data-alpha=true] img').first().waitFor({timeout:15000});await save()
  const output=await el('.piece[data-alpha=true] img').first().evaluate(async img=>{const pic=new Image();pic.src=img.src.split('?')[0];await pic.decode();const canvas=document.createElement('canvas');canvas.width=pic.width;canvas.height=pic.height;const ctx=canvas.getContext('2d');ctx.drawImage(pic,0,0);const a=ctx.getImageData(0,0,pic.width,pic.height).data;let clear=0,solid=0;for(let i=3;i<a.length;i+=4){if(!a[i])clear++;if(a[i]===255)solid++}return [pic.width,pic.height,clear,solid]})
  test(output[0]===819&&output[1]===1024&&output[2]>10000&&output[3]>10000&&requests[0].quality==='high','decoded true alpha '+output)
  await click('关闭侧栏');await el('.piece[data-alpha=true]').first().click();await page.keyboard.press('Shift+Digit2');await page.keyboard.press('Escape');await el('.toast').waitFor({state:'hidden'});await shot('model-transparent');await click('生成记录');await click('复用生成参数');await el('.draft-card').first().waitFor()
  test(await sw('透明背景').isChecked()&&await btn('画质 高').isVisible()&&await prompt.inputValue()==='黄昏的港口','reuse creates faithful draft')
  await save();await page.reload();await model.waitFor();await click('注册或登录');if(await btn('注册新账户').count())await click('注册新账户')
  await el('input[name=name]').fill('qa_'+Date.now());await el('input[name=password]').fill('test-account-'+Date.now());await click('注册并保留画板');await el('.st-dialog').waitFor({state:'hidden'});await model.waitFor()
  await select(sun);await click('连接模型',el('.draw-actions'));await el('input[name=model]').first().waitFor();test(await el('input[value="gpt-image-2.5-sunburst"]').isChecked(),'model prefilled on channel setup')
  await el('input[value="gpt-image-2.5-flare"]').check();await el('.st-dialog input[name=name]').fill('离线模拟');await el('input[name=url]').fill('https://api.openai.com/v1');await el('input[name=secret]').fill('offline-placeholder-no-key')
  await click('保存渠道');await el('input[name=secret]').waitFor({state:'hidden'});if(await el('.st-dialog').count())await page.keyboard.press('Escape')
  await panel();await option('最高');await option('2K');await option('3:2');await input('自定张数','15');if(!await sw('透明背景').isChecked())await sw('透明背景').click()
  await prompt.fill('只截获本机测试参数');const captured=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');await click('生成',el('.draw-actions'));await captured;const last=requests.at(-1)
  test(last.channel!=='preview'&&last.quality==='max'&&last.tier==='2K'&&last.ratio==='3:2'&&last.count===15&&last.transparent&&last.format==='png','intercepted connected model request; no upstream')
  await menu();test(await el('.model-row').filter({hasText:'离线模拟'}).count()===2,'two explicit model bindings');await page.keyboard.press('Escape')
  for(const w of [1440,1280,1024]){await page.setViewportSize({width:w,height:800});const ok=await el('.composer').evaluate(c=>c.scrollWidth<=c.clientWidth+1&&c.getBoundingClientRect().left>=0);test(ok,'layout '+w)}
  await save();test(!errors.length,'no page errors '+errors.join(','));return results
}
