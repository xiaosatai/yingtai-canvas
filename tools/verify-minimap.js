// Playwright CLI run-code --filename=tools/verify-minimap.js. Fresh isolated guest, never a real site.
async (page) => {
  const origin = 'http://127.0.0.1:17426'
  if (new URL(page.url()).origin !== origin) throw Error('仅可在 17426 隔离站点验收')
  const checks = [], errors = []
  const check = (ok, label) => {
    if (!ok) throw Error(label)
    checks.push(label)
  }
  page.setDefaultTimeout(10000)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 920 })
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const map = btn('小地图导航')
  const camera = page.locator('.map-viewport')
  const shot = async name => {
    await page.mouse.move(10, 12)
    await page.screenshot({ path: `output/playwright/minimap-${name}.png`, animations: 'disabled' })
  }
  const zoom = async () => parseInt(await page.locator('.zoom .scale').innerText(), 10)
  const scene = () => page.evaluate(async () => (await (await fetch('/api/projects/' + location.hash.slice(1))).json()).scene)
  const view = () => page.locator('.world').evaluate(el => {
    const m = new DOMMatrix(getComputedStyle(el).transform)
    return { x: m.e, y: m.f, k: m.a }
  })
  const clear = async () => page.evaluate(() => {
    const panel = document.querySelector('.minimap,.map-toggle')?.getBoundingClientRect()
    return panel && panel.x>=0 && panel.y>=0 && panel.right<=innerWidth && panel.bottom<=innerHeight &&
      [...document.querySelectorAll('.composer,.tool.help,.zoom,.rail,.action-strip')].every(el=>{
        const box = el.getBoundingClientRect()
        return box.right<=panel.x || box.x>=panel.right || box.bottom<=panel.y || box.y>=panel.bottom
      })
  })
  await page.locator('.composer').waitFor()
  const fixture = await page.evaluate(async () => {
    const read = async (path, body) => {
      const r = await fetch('/api' + path, body ? {
        method: 'POST', headers: { 'X-Studio': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }: undefined)
      if (!r.ok) throw Error(`隔离接口异常 ${path} ${r.status}`)
      return r.json()
    }
    const [user,boards,channels] = await Promise.all([read('/me'), read('/projects'), read('/channels')])
    if (user.role!=='guest' || boards.length!==1 || boards[0].title!=='山海之间 · 示例画板' || channels.some(c=>c.kind!=='preview'))
      throw Error('必须使用全新隔离访客')
    const sample = await read('/projects/' + boards[0].id)
    if (sample.scene.items.length!==3 || sample.scene.items.some(i=>!i.media.startsWith('sample-'))) throw Error('示例板已经被改动')
    const [a,b,c] = sample.scene.items.map(i=>({...i,id:crypto.randomUUID()}))
    const items = [
      {...a,x:260,y:92},
      {...b,x:2170,y:130},
      {...c,x:2170,y:395},
      {id:crypto.randomUUID(),name:'便签',text:'暮色',x:940,y:120,w:360,h:78},
      {id:crypto.randomUUID(),name:'生成框',draft:true,prompt:'松林',x:1390,y:240,w:300,h:160},
      {...a,id:crypto.randomUUID(),x:9000,hidden:true},
    ]
    const doc = await read('/projects',{title:'小地图 · 隔离验收',scene:{items,view:{x:0,y:0,k:1}}})
    return {id:doc.id, a:a.id, b:b.id}
  })
  await page.goto(origin + '/#' + fixture.id)
  const target = id => page.locator(`[data-item="${id}"]`)
  await target(fixture.a).waitFor()
  await map.waitFor()
  const images = page.locator('[data-map-node=image]')
  check(await images.count()===3 && await images.locator('image').count()===3 && await page.locator('[data-map-node]').count()===5, '仅投影可见图片、文字和生成框，含屏外节点')
  check(await clear(), '桌面小地图避开工具及创作栏')
  await shot('desktop')
  const b = await images.nth(1).boundingBox()
  const before = await view()
  await page.mouse.click(b.x+b.width/2,b.y+b.height/2)
  await target(fixture.b).waitFor()
  const rect = await target(fixture.b).boundingBox()
  check(Math.abs(rect.x+rect.width/2-720)<20 && (await view()).k===before.k,'点击屏外缩略图居中定位且保持缩放')
  await target(fixture.b).click()
  await btn('已保存到网站').waitFor()
  const originalScene = await scene()
  await map.focus()
  const keyBefore=await view()
  await map.press('ArrowLeft')
  check((await view()).x > keyBefore.x,'方向键平移镜头')
  const dragStart = await camera.boundingBox()
  const startX = dragStart.x+dragStart.width/2, startY = dragStart.y+dragStart.height/2
  const dragBefore = await view()
  await page.mouse.move(startX,startY)
  await page.mouse.down()
  await page.mouse.move(startX-28,startY+6,{steps:5})
  const live=await view()
  await page.mouse.up()
  check(live.x>dragBefore.x && live.y<dragBefore.y && Math.abs((await view()).x-live.x)<1,'拖动视口实时平移，松手不跳位')
  await btn('已保存到网站').waitFor()
  const moved = await scene()
  check(JSON.stringify(moved.items)===JSON.stringify(originalScene.items) && moved.view.x!==originalScene.view.x,'导航保留原节点和选区，持久化视口')
  await btn('小地图放大画布').click()
  check(await zoom()===125,'小地图与旁边的缩放读数同步')
  await map.hover()
  await page.mouse.wheel(0,120)
  await page.waitForFunction(()=>parseInt(document.querySelector('.zoom .scale').textContent,10)<125)
  check(await zoom()<125,'小地图滚轮只触发一次缩放')
  await map.press('Home')
  await target(fixture.a).waitFor()
  await target(fixture.b).waitFor()
  check(await zoom()<100,'全览恢复包含远处节点的视口')
  await map.press('Escape')
  await btn('展开小地图').waitFor()
  await btn('展开小地图').click()
  await map.waitFor()
  check(await clear() && await page.locator('.piece.picked').count()===1,'折叠再展开不改变选区')
  await btn('外观主题').click()
  await page.getByRole('menuitemradio',{name:/石墨黑/}).click()
  await page.locator('html[data-theme=graphite]').waitFor()
  await shot('dark')
  await btn('已保存到网站').waitFor()
  const stored = await scene()
  await page.reload()
  await map.waitFor()
  const loaded = await view()
  check(Math.abs(loaded.x-stored.view.x)<1 && Math.abs(loaded.k-stored.view.k)<.001,'刷新保留镜头')
  await page.setViewportSize({width:390,height:844})
  await btn('展开小地图').waitFor()
  check(await clear(),'窄屏默认收起，不挡缩放、帮助和创作栏')
  await btn('展开小地图').click()
  await map.waitFor()
  check(await clear(),'窄屏展开避开工具和创作栏')
  await shot('mobile')
  await btn('收起小地图').click()
  await page.setViewportSize({width:1440,height:920})
  await map.waitFor()
  // Gate only this guest's local preview. Do not forward any provider requests.
  let release
  const waiting = new Promise(resolve=>release=resolve)
  const jobs = url => url.origin===origin && url.pathname==='/api/jobs'
  const guard = async route => {
    const request = route.request()
    if(request.method()!=='POST') return route.continue()
    const task = request.postDataJSON()
    if(task.project!==fixture.id || task.channel!=='preview' || task.action!=='create') return route.abort()
    await waiting
    return route.continue()
  }
  await page.route(jobs,guard)
  try {
    await page.locator('#instruction').fill('山丘')
    await btn('试绘').click()
    await page.locator('[data-map-frame=submitting]').first().waitFor({state:'attached'})
    check(await page.locator('[data-map-frame]').count()===1,'生成中出现临时缩略占位')
  } finally { release() }
  await page.locator('[data-map-frame]').waitFor({state:'detached', timeout:30000})
  await page.unroute(jobs,guard)
  await btn('已保存到网站').waitFor()
  check(await images.count()===4, '落板后缩略占位换成实际结果')
  check(!errors.length,'浏览器无脚本异常 '+errors.join(';'))
  return checks
}
