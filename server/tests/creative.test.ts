import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Express } from 'express'
import sharp from 'sharp'
import type { Channel, JobInput, ModelType, User } from '../../shared/types.ts'
import type { Core } from '../src/core.ts'
import { installJobs } from '../src/jobs.ts'
import { mediaStorage } from '../src/media.ts'
import { render, RenderError, validateRecipe, type RenderArgs } from '../src/render.ts'
import type { exchange, Upload } from '../src/transport.ts'

const preview: Channel = {
  id: 'preview',
  kind: 'preview',
  name: '本地试绘',
  model: '试绘',
  url: '',
  shared: true,
}
const recipe: JobInput = {
  project: 'p',
  key: 'k',
  channel: preview.id,
  refs: [],
  sources: [],
  prompt: '',
  count: 1,
  ratio: '16:9',
  tier: '1K',
  action: 'create',
  format: 'png',
}
type Source = RenderArgs['refs'][number]

async function square(background: string): Promise<Source> {
  const data = await sharp({ create: { width: 32, height: 32, channels: 3, background } })
    .png()
    .toBuffer()
  return { data, meta: { id: background, name: 'img', width: 32, height: 32, mime: 'image/png', created: 0 } }
}

async function sheet(refs: Source[], options: Partial<JobInput> = {}) {
  const input = { ...recipe, refs: refs.map((r) => r.meta.id), ...options }
  const [asset] = await render({
    channel: preview,
    secret: '',
    input,
    refs,
    index: 0,
    signal: new AbortController().signal,
  })
  assert.match(asset.name, /本地试绘.*拼版/)
  const { data, info } = await sharp(asset.data).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height } = info
  function pixel(x: number, y: number) {
    const i = (Math.floor(y * height) * width + Math.floor(x * width)) * 3
    return '#' + data.toString('hex', i, i + 3)
  }
  return { width, height, pixel }
}

test('本地多图按参考顺序拼版，自动选横竖网格并保留浅灰间距与完整画面', async () => {
  const colors = ['#cf2534', '#123456', '#44cf37', '#202428', '#889955', '#cf6622', '#fefefe', '#432014']
  const refs = await Promise.all(colors.map(square))
  const wide = await sheet(refs)
  assert.deepEqual([wide.width, wide.height], [1024, 576])
  assert.deepEqual(
    colors.map((_, i) => wide.pixel(((i % 4) + 0.5) / 4, i < 4 ? 0.25 : 0.75)),
    colors,
  )
  assert.equal(wide.pixel(0, 0), '#f1f2f4')
  assert.equal(wide.pixel(0.5, 0.5), '#f1f2f4')
  const tall = await sheet([refs[3], refs[1]], { ratio: '9:16', tier: '2K', prompt: '黑白' })
  assert.deepEqual([tall.width, tall.height], [1152, 2048])
  assert.deepEqual([tall.pixel(0.5, 0.25), tall.pixel(0.5, 0.75)], [colors[3], colors[1]])

  // A wide stripe with contrasting ends: neither end may disappear into a centre crop.
  const stripe = await sharp(refs[0].data)
    .extend({ left: 48, right: 48, background: colors[1] })
    .png()
    .toBuffer()
  const banner = { data: stripe, meta: { ...refs[0].meta, width: 128 } }
  const squareSheet = await sheet([banner, banner], { ratio: '1:1' })
  assert.deepEqual(
    [0.1, 0.5, 0.9].map((x) => squareSheet.pixel(x, 0.25)),
    [colors[1], colors[0], colors[1]],
  )
  assert.equal(squareSheet.pixel(0.5, 0.05), '#f1f2f4')
})

test('空提示词只额外放行本地多图 create，其他动作不能使用多张底图', () => {
  const refs = Array.from({ length: 8 }, (_, i) => String(i))
  for (const invalid of [
    { refs: [] },
    { refs: ['a'] },
    { refs: [...refs, '9'] },
    { refs, tier: '4K' },
  ] as const)
    assert.throws(
      () => validateRecipe(preview, { ...recipe, ...invalid, refs: [...invalid.refs] }),
      RenderError,
    )
  const gemini: Channel = {
    ...preview,
    kind: 'gemini',
    model: 'gemini-nano-banana-3',
    url: 'https://generativelanguage.googleapis.com/v1beta',
  }
  const openai: Channel = {
    ...preview,
    kind: 'openai',
    model: 'gpt-image-2',
    url: 'https://api.openai.com/v1',
  }
  for (const channel of [gemini, openai]) {
    assert.throws(() => validateRecipe(channel, { ...recipe, refs }), /提示词/)
    validateRecipe(channel, { ...recipe, refs, prompt: '合成' })
  }
  for (const action of ['upscale', 'mask', 'svg', 'layers'] as const) {
    assert.throws(
      () =>
        validateRecipe(gemini, {
          ...recipe,
          refs,
          action,
          prompt: '编辑',
          tier: '2K',
          mask: action === 'mask' ? 'mask' : undefined,
        }),
      /一张/,
    )
  }
})

const secret = 'fake-credential+for-tests'
const vision = 'gpt-4o-mini'
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const completion = (content: unknown) => json({ choices: [{ message: { content } }] })

// Capture Express handlers in memory. The real channel vault, media ownership checks and queue use
// only :memory: SQLite. No socket, file, external request or actual credential is involved.
function fixture(t: TestContext, send: typeof exchange) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT);
    CREATE TABLE projects(id TEXT PRIMARY KEY,owner TEXT);
    INSERT INTO projects VALUES('p','a');
    CREATE TABLE media(id TEXT PRIMARY KEY,owner TEXT,name TEXT,width INTEGER,height INTEGER,mime TEXT,created INTEGER,bytes INTEGER);
    CREATE TABLE media_content(id TEXT PRIMARY KEY,thumb BLOB,original BLOB);`)
  for (const id of ['a', 'b', 'c', 'd', 'e', 'guest']) {
    db.prepare('INSERT INTO users VALUES(?,?,?)').run(
      id,
      id,
      id === 'guest' ? 'guest' : id === 'a' ? 'admin' : 'member',
    )
  }
  const core: Core = {
    db,
    key: Buffer.alloc(32),
    dir: '',
    ...mediaStorage(db),
    user: (req) => db.prepare('SELECT * FROM users WHERE id=?').get(String(req.params.owner)) as User,
  }
  type Handler = (req: unknown, res: unknown) => unknown
  const posts = new Map<string, Handler>()
  const app = {
    post(path: string, handler: Handler) {
      posts.set(path, handler)
    },
    get() {},
    patch() {},
    put() {},
    delete() {},
  } as unknown as Express
  const jobs = installJobs(app, core, send)
  t.after(() => {
    jobs.stop()
    db.close()
  })
  async function post(path: string, body: unknown, owner: string) {
    let result: unknown
    const res = Object.assign(new EventEmitter(), {
      status() {
        return this
      },
      json(value: unknown) {
        result = value
      },
    })
    await posts.get(path)!({ body, params: { owner } }, res)
    return result
  }
  async function channel(
    kind: 'openai' | 'gemini' = 'openai',
    shared = false,
    modelType: ModelType = 'text',
  ) {
    const value = (await post(
      '/api/channels',
      {
        name: kind,
        kind,
        shared,
        secret,
        modelType,
        model: modelType === 'image' ? 'image-generator' : kind === 'gemini' ? 'gemini-2.5-flash' : vision,
        url:
          kind === 'openai'
            ? 'https://api.openai.com/v1/'
            : 'https://generativelanguage.googleapis.com/v1beta/',
      },
      'a',
    )) as Channel
    return value.id
  }
  const save = async (data: Buffer, owner = 'a') => (await core.store(owner, data, 'private-name.png')).id
  const request = (body: unknown, owner = 'a') => post('/api/describe', body, owner)
  return { channel, save, request, post, db }
}

test('仅显式反推才发送一张去元数据 JPEG；两种通道均使用服务端凭据和指定理解模型', async (t) => {
  const calls: { url: string; upload: Upload }[] = []
  const { channel, save, request, db } = fixture(t, async (url, _signal, upload) => {
    assert.ok(upload)
    calls.push({ url, upload })
    return calls.length === 1
      ? completion('```text\n提示词：“绿\u200b叶，\n逆光”\n```')
      : json({
          candidates: [
            {
              content: {
                parts: [{ thought: true, text: '推理过程' }, { text: '晨光' }, { text: '下的绿叶' }],
              },
            },
          ],
        })
  })
  const openai = await channel()
  const gemini = await channel('gemini')
  const media = await save(
    await sharp({ create: { width: 2048, height: 1024, channels: 4, background: '#12345600' } })
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer(),
  )
  assert.equal(calls.length, 0)
  assert.deepEqual(await request({ channel: openai, media }), { prompt: '绿叶， 逆光' })
  assert.deepEqual(await request({ channel: gemini, media, model: 'gemini-2.5-flash' }), {
    prompt: '晨光下的绿叶',
  })
  assert.equal(calls.length, 2)
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get()!.n, 0)
  for (const { url, upload } of calls) {
    assert.equal(upload.headers['content-type'], 'application/json')
    assert.ok(!url.includes(secret) && !upload.body.includes(secret) && !upload.body.includes('private-name'))
  }
  const [a, b] = calls
  assert.equal(a.url, 'https://api.openai.com/v1/chat/completions')
  assert.equal(a.upload.headers.authorization, `Bearer ${secret}`)
  const chat = JSON.parse(a.upload.body.toString())
  assert.equal(chat.model, vision)
  assert.equal(chat.messages.length, 1)
  const content = chat.messages[0].content
  assert.equal(content.length, 2)
  assert.equal(content[0].type, 'text')
  assert.equal(content[1].type, 'image_url')
  assert.equal(
    b.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  )
  assert.equal(b.upload.headers['x-goog-api-key'], secret)
  const parts = JSON.parse(b.upload.body.toString()).contents[0].parts
  assert.equal(parts.length, 2)
  assert.equal(parts[0].inlineData.mimeType, 'image/jpeg')
  assert.equal(content[1].image_url.url, `data:image/jpeg;base64,${parts[0].inlineData.data}`)
  const jpeg = sharp(Buffer.from(parts[0].inlineData.data, 'base64'))
  const { width, height, format, exif, hasAlpha } = await jpeg.metadata()
  assert.deepEqual([width, height, format, exif, hasAlpha], [768, 1536, 'jpeg', undefined, false])
  assert.ok((await jpeg.stats()).channels.every((c) => c.mean > 250))
})

test('文字绑定不能提交单图或批量绘图，且不允许替换反推绑定的上游模型', async (t) => {
  const { post, channel, request, save, db } = fixture(t, async () => assert.fail('不能向上游发起请求'))
  const text = await channel()
  const image = await channel('openai', false, 'image')
  const media = await save((await square('red')).data)
  await assert.rejects(request({ channel: text, media, model: 'some-other-vision' }), { status: 400 })
  await assert.rejects(request({ channel: image, media }), { status: 400 })
  await assert.rejects(request({ channel: image, media, model: vision }), { status: 400 })
  const { project, key, ...draft } = {
    ...recipe,
    channel: text,
    sources: ['board-frame'],
    prompt: '画一只猫',
  }
  await assert.rejects(post('/api/jobs', { project, key, ...draft }, 'a'), { status: 400 })
  await assert.rejects(post('/api/jobs/batch', { project, key, confirmed: true, items: [draft] }, 'a'), {
    status: 400,
  })
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get()!.n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM job_batches').get()!.n, 0)
})

test('反推仅为真正未分类的旧绑定保留显式理解模型参数', async (t) => {
  let sent = 0
  const { channel, request, save, db } = fixture(t, async (_url, _signal, upload) => {
    assert.equal(JSON.parse(upload!.body.toString()).model, vision)
    sent++
    return completion('逆光')
  })
  const image = await channel('openai', false, 'image')
  // Old image credentials use the original AAD; this simulates the ALTER of the old row.
  db.prepare('UPDATE channels SET modelType=NULL WHERE id=?').run(image)
  const media = await save((await square('red')).data)
  await assert.rejects(request({ channel: image, media }), { status: 400 })
  assert.deepEqual(await request({ channel: image, media, model: vision }), { prompt: '逆光' })
  assert.equal(sent, 1)
})

test('拒绝访客、私有通道或图片越权、本地试绘、SVG、多图和客户端密钥，均不发送请求', async (t) => {
  let count = 0
  const { channel, save, request } = fixture(t, async () => {
    count++
    return completion('不应调用')
  })
  const body = { channel: await channel(), media: await save((await square('red')).data), model: vision }
  const svg = await save(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>',
    ),
  )
  const shared = await channel('openai', true)
  await assert.rejects(request(body, 'b'), { status: 404 })
  await assert.rejects(request({ ...body, channel: shared }, 'b'), { status: 404 })
  await assert.rejects(request({ ...body, channel: shared }, 'guest'), { status: 403 })
  for (const fields of [
    { model: '../test' },
    { model: ' ' },
    { channel: 'preview' },
    { media: svg },
    { media: [body.media] },
    { secret },
  ]) {
    await assert.rejects(request({ ...body, ...fields }), { status: 400 })
  }
  assert.equal(count, 0)
})

test('反推拒绝不完整、超限或含密钥的结果，错误脱敏且绝不重试，失败后释放并发槽', async (t) => {
  let count = 0
  const replies = [
    new Error(secret),
    new RenderError(secret),
    json({ error: { message: secret } }),
    Buffer.from('not json'),
    completion(''),
    completion(secret),
    completion(encodeURIComponent(secret)),
    completion('x'.repeat(8001)),
    json({ choices: [{ finish_reason: 'length', message: { content: '半句' } }] }),
    Buffer.alloc(1024 * 1024 + 1),
  ]
  const { channel, save, request } = fixture(t, async () => {
    const value = replies[count++]
    if (value instanceof Error) throw value
    return value ?? completion('日落')
  })
  const body = { channel: await channel(), media: await save((await square('red')).data), model: vision }
  for (let i = 0; i < replies.length; i++) {
    await assert.rejects(
      request(body),
      (e) => e instanceof RenderError && !e.message.includes(secret) && e.message.includes('未自动重试'),
    )
    assert.equal(count, i + 1)
  }
  assert.deepEqual(await request(body), { prompt: '日落' })
})

test('反推每用户限一项，全局四项，超时中断且不自动重试', async (t) => {
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let count = 0
  const { channel, save, request } = fixture(t, async () => {
    count++
    await hold
    return completion('日落')
  })
  const shared = await channel('openai', true)
  const { data } = await square('red')
  const users = ['a', 'b', 'c', 'd', 'e']
  const media = await Promise.all(users.map((owner) => save(data, owner)))
  const run = (i: number) => request({ channel: shared, media: media[i], model: vision }, users[i])
  const batch = [run(0)]
  try {
    await assert.rejects(run(0), { status: 429 })
    batch.push(...[1, 2, 3].map(run))
    await assert.rejects(run(4), { status: 429 })
  } finally {
    release()
    await Promise.all(batch)
  }
  assert.equal(count, 4)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000)
    return AbortSignal.abort(new DOMException('deadline', 'TimeoutError'))
  })
  await assert.rejects(run(4), { status: 408, message: /超时.*未自动重试/ })
  assert.equal(count, 4)
})
