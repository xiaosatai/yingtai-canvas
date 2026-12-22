// Playwright CLI: use an isolated 17426 guest. No operating-system clipboard access.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('仅可在隔离环境 17426 执行')
  const checks = [], errors = [], uploads = []
  const check = (ok, label) => {
    if (!ok) throw Error(label)
    checks.push(label)
  }
  const button = name => page.getByRole('button', {name, exact:true})
  const stage = page.locator('.stage')
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', req => {
    if (req.method() === 'POST' && req.url() === origin + '/api/media') uploads.push(req.headers()['content-type'])
  })
  page.setDefaultTimeout(10000)
  await page.setViewportSize({width:1440,height:920})
  await page.locator('.composer').waitFor()
  const fixture = await page.evaluate(async () => {
    const get = async path => (await fetch('/api'+path)).json()
    const [user, boards, channels] = await Promise.all([get('/me'), get('/projects'), get('/channels')])
    if (user.role !== 'guest' || boards.length !== 1 || boards[0].title !== '山海之间 · 示例画板' ||
        channels.some(c=>c.kind!=='preview')) throw Error('仅限全新访客、未改动的隔离示例画板')
    const [first, second] = (await get('/projects/'+boards[0].id)).scene.items
    if (first?.media !== 'sample-ocean' || second?.media !== 'sample-hills') throw Error('不是全新访客示例')
    const id=()=>crypto.randomUUID()
    const photo = {...first, id:id(), x:0,y:0,w:216,h:192}
    const note = {id:id(),name:'便签',text:'保留 @图1 的山',x:0,y:260,w:260,h:80,mentions:[{start:3,end:6,itemId:photo.id}]}
    const draft = {id:id(),name:'生成框',x:338,y:60,w:280,h:192,draft:true,prompt:'不应写到外部剪贴板',inputs:[note.id,photo.id]}
    const output = {...second,id:id(),x:738,y:80,w:216,h:126,parents:[draft.id,photo.id,note.id]}
    const r = await fetch('/api/projects',{
      method:'POST',headers:{'X-Studio':'1','Content-Type':'application/json'},
      body:JSON.stringify({title:'隔离剪贴板验证',scene:{items:[photo,note,draft,output],links:true}}),
    })
    if(!r.ok) throw Error('建立隔离画板失败')
    return (await r.json()).id
  })
  await page.goto(origin+'/#'+fixture)
  await page.locator('.piece').nth(3).waitFor()
  await stage.focus()
  await page.keyboard.press('Control+a')
  await page.locator('.piece.picked').nth(3).waitFor()
  const transfer = await page.evaluate(() => {
    const data = new DataTransfer()
    const event = new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data})
    document.querySelector('.stage').dispatchEvent(event)
    return {copied:event.defaultPrevented,values:Array.from(data.types,key=>[key,data.getData(key)])}
  })
  check(transfer.copied && transfer.values.length && !/sample-ocean|不应写到外部剪贴板|保留|media|prompt/.test(JSON.stringify(transfer.values)), '仅复制随机标记，不向剪贴板写入画板数据')
  const paste = (entries, selector='.stage') => page.evaluate(({entries,selector})=>{
    const data=new DataTransfer()
    for(const [key,value] of entries) data.setData(key,value)
    const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data})
    document.querySelector(selector).dispatchEvent(event)
    return event.defaultPrevented
  },{entries,selector})
  const saved = async count => {
    const deadline=Date.now()+12000
    while(Date.now()<deadline){
      await button('已保存到网站').waitFor()
      const items=await page.evaluate(async()=> (await(await fetch('/api/projects/'+location.hash.slice(1))).json()).scene.items)
      if(items.length===count)return items
      await page.waitForTimeout(180)
    }
    throw Error('等待落板超时：'+count)
  }
  check(await paste(transfer.values),'画布接收结构化粘贴')
  const originals=await saved(8)
  const [a,n,g,out]=originals.slice(4)
  check(new Set(originals.map(i=>i.id)).size===8 && a.media==='sample-ocean' && out.media==='sample-hills' &&
    out.x-a.x===738 && out.y-a.y===80 && g.inputs.join(',')===`${n.id},${a.id}` &&
    n.mentions[0].itemId===a.id && out.parents[0]===g.id,'原有相对坐标、生成框、输入顺序、@ 与来源线正确重映射')
  await stage.focus()
  await page.keyboard.press('Control+z')
  check((await saved(4)).every((i,j)=>i.id===originals[j].id),'Ctrl+Z 整组撤销，不影响原有图文')
  const words = [['text/plain','外部纯文字\r\n第二行']]
  check(!await paste(words,'#instruction'),'输入框内不抢占系统粘贴')
  await button('新建画板').click()
  await page.getByRole('dialog',{name:'新建画板'}).waitFor()
  check(!await paste(words),'弹窗打开时不修改画布')
  await button('创建').click()
  await page.locator('.empty-board').waitFor()
  check(await paste(transfer.values.filter(([key])=>key==='text/plain')),'仅保留普通标记仍可在同一账号其他画板粘贴')
  const cross=await saved(4)
  check(cross[2].inputs[1]===cross[0].id && cross[3].parents[0]===cross[2].id && uploads.length===0,'跨画板重建连接且无重复上传')
  await page.screenshot({path:'output/playwright/clipboard-nodes.png',animations:'disabled'})
  await paste(words)
  check((await saved(5))[4].text==='外部纯文字\n第二行','外部多行文本直接落为便签')
  const bitmaps = await page.evaluate(async()=>{
    const canvas=document.createElement('canvas')
    canvas.width=36;canvas.height=24
    const ctx=canvas.getContext('2d');ctx.fillStyle='#C08954';ctx.fillRect(0,0,24,24)
    const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
    const raw=new Uint8Array(56), view=new DataView(raw.buffer)
    view.setUint32(0,40,true);view.setInt32(4,2,true);view.setInt32(8,2,true)
    view.setUint16(12,1,true);view.setUint16(14,24,true);view.setUint32(20,16,true)
    raw.set([0,0,255,0,255,0,0,0,255,0,0,255,255,255,0,0],40)
    const bmp=new Uint8Array(70), fileHeader=new DataView(bmp.buffer)
    fileHeader.setUint16(0,0x4d42,true);fileHeader.setUint32(2,70,true);fileHeader.setUint32(10,54,true)
    bmp.set(raw,14)
    const data=new DataTransfer()
    data.setData('text/plain','位图优先，不应粘贴此行')
    data.items.add(new File([png],'截图.png',{type:'image/png'}))
    data.items.add(new File([raw],'图层.dib',{type:'image/dib'}))
    data.items.add(new File([bmp],'图层.bmp',{type:'image/bmp'}))
    const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data})
    document.querySelector('.stage').dispatchEvent(event)
    return event.defaultPrevented
  })
  check(bitmaps,'接收 PNG、DIB 和 BMP 共存的模拟文件列表')
  const images=(await saved(8)).slice(5)
  check(images.every(i=>i.media && !i.text) && uploads.length===3 && uploads.every(m=>m==='image/png'),'图片优先，位图转为 PNG，每张仅上传一次')
  const dimensions=await page.evaluate(async ids=>{
    const results=[]
    for(const id of ids){
      const bitmap=await createImageBitmap(await(await fetch('/api/media/'+id)).blob())
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height
      const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0)
      results.push([bitmap.width,bitmap.height,ctx.getImageData(bitmap.width-1,0,1,1).data[3]])
      bitmap.close()
    }
    return results
  },images.map(i=>i.media))
  check(JSON.stringify(dimensions)==='[[36,24,0],[2,2,255],[2,2,255]]','PNG 透明度与 Windows 位图尺寸：'+JSON.stringify(dimensions))
  await page.reload()
  await stage.waitFor()
  await paste(transfer.values)
  await page.getByText(/节点剪贴板已失效/).waitFor()
  check((await saved(8)).length===8,'刷新后快照失效，旧标记不能插入节点或被当作便签')
  check(!errors.length,'页面无脚本异常 '+errors.join(';'))
  return checks
}
