// Playwright CLI run-code --filename=tools/verify-image-target.js against drawing-fixture.mjs only.
async page=>{
  const root='http://127.0.0.1:17426'
  if(new URL(page.url()).origin!==root)throw Error('仅可在隔离站点验收')
  const checks=[],errors=[],requests=[]
  const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)}
  page.setDefaultTimeout(12000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{if(r.url()===root+'/api/jobs' && r.method()==='POST')requests.push(r.postDataJSON())})
  const screen=async name=>{await page.mouse.move(5,7);await page.screenshot({path:`output/playwright/workshop-${name}.png`,animations:'disabled'})}
  const b=(name,ctx=page)=>ctx.getByRole('button',{name,exact:true})
  const dialog=page.getByRole('dialog',{name:'图片工具'})
  const click=name=>b(name,dialog).click()
  const input=name=>dialog.getByLabel(name,{exact:true})
  const viewport={width:1440,height:920}
  await page.setViewportSize(viewport)
  await page.locator('.composer').waitFor()
  if(await page.evaluate(async()=>(await(await fetch('/api/me')).json()).role==='guest')){
    await page.locator('.piece:has(img[alt="归帆"])').click()
    await b('更多工具').click();await b('AI 扩边',page.locator('.ia-tools')).click()
    await b('连接图像模型',dialog).waitFor()
    check(await dialog.getByText(/未连接可用模型/).isVisible(),'未连接不以本地填充冒充补画')
    await click('改尺寸');await click('模型超分');await click('连接图像模型')
    await b('关闭设置').waitFor()
    check(!await dialog.isVisible()&&!requests.length,'无模型可直接进入设置，未产生请求')
    await b('关闭设置').click()
  }
  const info=await page.evaluate(async()=>{
    const send=async(path,body)=>{
      const r=await fetch(path,{method:'POST',headers:{'x-studio':'1','content-type':'application/json'},body:JSON.stringify(body)})
      if(!r.ok||r.headers.get('content-type')?.includes('html'))throw Error(path+': '+r.status)
      return await r.json()
    }
    const login=await fetch('/__drawing_login',{method:'POST',headers:{'x-studio':'1'}})
    if(!login.ok||login.headers.get('content-type')?.includes('html')||(await(await fetch('/api/me')).json()).name!=='DrawFixtureQA')throw Error('不是离线夹具')
    const list=await (await fetch('/api/channels')).json()
    const channels=list.length>1?list:await send('/api/channels/batch',{name:'离线图像验收',shared:false,kind:'openai',url:'https://api.wukong.support/v1',secret:crypto.randomUUID(),models:['gpt-image-2','gemini-nano-banana-3',{id:'fixture-vision',modelType:'text'}]})
    const source={id:crypto.randomUUID(),media:'sample-hills',name:'远山',x:0,y:0,w:480,h:320}
    const project=await send('/api/projects',{title:'图片工具 · 隔离验收',scene:{items:[source]}})
    const image=new Image();image.src='/api/media/'+source.media;await image.decode()
    return {project:project.id,source,width:image.naturalWidth,height:image.naturalHeight,gpt:channels.find(c=>c.model==='gpt-image-2').id,nb:channels.find(c=>c.model==='gemini-nano-banana-3').id}
  })
  await page.goto(root+'/#'+info.project);await page.reload()
  const photo=page.locator('.piece:has(img[alt="远山"])')
  const open=async tool=>{
    await page.keyboard.press('Shift+Digit1');await photo.click();await b('更多工具').click();await b(tool,page.locator('.ia-tools')).click()
    await dialog.locator('.workshop-settings').waitFor()
  }
  const waitSaved=async count=>{
    await dialog.waitFor({state:'hidden'})
    await page.locator('.piece:has(img)').nth(count-1).waitFor()
    return page.evaluate(async ({count,id})=>{
      for(let i=0;i<35;i++){
        const p=await(await fetch('/api/projects/'+id)).json()
        if(p.scene.items.length===count && p.scene.items.every(item=>item.media))return p.scene.items
        await new Promise(done=>setTimeout(done,180))
      }
      throw Error('未保存完整的 '+count+' 张图片')
    },{count,id:info.project})
  }
  await open('AI 扩边')
  check(await dialog.getByText('斜纹区域由 AI 补画').isVisible(),'扩边只预览新增区域')
  const models=input('图像模型')
  check(await models.locator('option:not([disabled])').count()===2,'排除试绘和文字渠道')
  await models.selectOption(info.nb)
  await click('16:9');await click('左侧');await dialog.locator('textarea').fill('向右延续山峦和水面，保持清晨的薄雾')
  await input('宽度').fill(String(info.width+240));await input('高度').fill(String(info.height+124))
  check(await dialog.locator('.workshop-protected').evaluate(n=>n.style.left==='0%' && parseFloat(n.style.top)>0),'原图位置与补画边距预览')
  await screen('outpaint')
  await page.setViewportSize({width:390,height:844});await screen('mobile')
  check(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'窄屏不横向溢出')
  await page.setViewportSize(viewport)
  await click('确认 AI 扩边')
  const first=await waitSaved(2)
  check(requests.length===1&&requests[0].channel===info.nb&&requests[0].target.anchor===3&&requests[0].prompt.includes('薄雾')&&requests[0].refs[0]===info.source.media,'仅提交一次选定的 AI 扩边')
  check(first[1].generation.action==='outpaint'&&first[1].parents[0]===info.source.id,'扩边生成记录与来源线')
  const measured=await page.evaluate(async ({info,media})=>{
    const read=async id=>{const image=new Image();image.src='/api/media/'+id;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(image,0,0);return ctx}
    const a=await read(info.source.media),z=await read(media)
    const data=(ctx,y)=>ctx.getImageData(0,y,info.width,info.height).data
    const src=data(a,0),output=data(z,62)
    return {w:z.canvas.width,h:z.canvas.height,match:src.every((v,i)=>Math.abs(v-output[i])<4),visible:z.getImageData(info.width+5,8,1,1).data[3]===255}
  },{info,media:first[1].media})
  check(measured.w===info.width+240&&measured.h===info.height+124&&measured.visible,'补画结果尺寸和新增区域有效')
  check(measured.match,'浏览器逐像素核对保护区（允许 WebP 解码偏差）')
  await open('改尺寸')
  check(await b('传统超分',dialog).getAttribute('aria-pressed')==='true','用于改尺寸的传统超分默认选中')
  await input('自定义倍率').fill('1.25')
  await screen('traditional')
  await click('按分辨率')
  check(await input('宽度').inputValue()===String(Math.round(info.width*1.25)),'传统倍率转换至像素')
  await input('宽度').fill(String(info.width+160))
  const h=Math.round((info.width+160)*info.height/info.width)
  check(await input('高度').inputValue()===String(h),'传统分辨率等比联动')
  await click('保存为新图')
  const second=await waitSaved(3)
  check(requests.length===1&&second[2].parents[0]===info.source.id,'本地细节增强不提交模型')
  check(await page.evaluate(async({id,w,h})=>{const i=new Image();i.src='/api/media/'+id;await i.decode();return i.naturalWidth===w&&i.naturalHeight===h},{id:second[2].media,w:info.width+160,h}),'本地保存文件分辨率与输入一致')
  await open('改尺寸');await click('模型超分');await models.selectOption(info.gpt)
  await input('自定义倍率').fill('1.5');await click('按分辨率');await input('宽度').fill(String(info.width+232))
  check(await dialog.getByText(/参考图重建/).isVisible(),'兼容模型明确提示参考图重建')
  await screen('model')
  await models.selectOption(info.nb);await click('按倍率');await input('自定义倍率').fill('0.9')
  check(await b('确认模型超分',dialog).isDisabled(),'无效模型倍率不提交')
  await input('自定义倍率').fill('1.75');await screen('native')
  await click('确认模型超分');const third=await waitSaved(4)
  check(requests.length===2&&requests[1].channel===info.nb&&third[3].generation.target.width===Math.round(info.width*1.75),'原生模型自定义倍率生成')
  await open('改尺寸');await click('模型超分');await models.selectOption(info.gpt);await click('按分辨率')
  await input('宽度').fill(String(info.width+232));await click('确认模型超分');await waitSaved(5)
  const jobs=await page.evaluate(async id=>(await(await fetch('/api/jobs?project='+id)).json()),info.project)
  check(requests.length===3&&requests[2].channel===info.gpt&&jobs.every(j=>j.status==='done'&&j.results[0].media[0].width===j.input.target.width&&j.results[0].media[0].height===j.input.target.height),'三项模型任务实际输出匹配手动目标')
  await page.reload();await photo.waitFor();check(await page.locator('.piece').count()===5,'刷新不重复接图')
  check(!errors.length,'页面无异常 '+errors.join(', '))
  return {checks,measured}
}
