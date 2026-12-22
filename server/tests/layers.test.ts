import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Express } from 'express'
import sharp from 'sharp'
import type { Channel, Job, JobInput } from '../../shared/types.ts'
import { httpError, type Core } from '../src/core.ts'
import { installJobs, recipe } from '../src/jobs.ts'
import { mediaStorage } from '../src/media.ts'
import { render, RenderError, type RenderArgs } from '../src/render.ts'
import type { Upload } from '../src/transport.ts'

const channel: Channel = {
  id: 'native',
  kind: 'gemini',
  model: 'gemini-nano-banana-3',
  url: 'https://generativelanguage.googleapis.com',
  name: '模拟分层',
  shared: false,
}
const input: JobInput = {
  project: 'board',
  key: 'split',
  sources: ['node'],
  channel: channel.id,
  refs: ['source'],
  prompt: '',
  action: 'layers',
  format: 'png',
  tier: '2K',
  ratio: 'auto',
  count: 1,
  layers: [],
}

const solid = (background: string, width = 2048, height = 1024) =>
  sharp({ create: { background, width, height, channels: 4 } })
    .png()
    .toBuffer()
// Small compressed fixtures, but genuine full-canvas PNGs with distinct alpha masks.
const cutout = (background: string, left: number) =>
  sharp({ create: { width: 64, height: 64, channels: 4, background } })
    .extend({ left, right: 1984 - left, top: 480, bottom: 480, background: '#0000' })
    .png()
    .toBuffer()
const source = {
  meta: { id: 'source', name: 'photo.png', mime: 'image/png', width: 64, height: 32, created: 0 },
  data: await solid('#663366', 64, 32),
}
const plate = await solid('#f8f3ed')
const shadow = await cutout('#26282f80', 650)
const object = await cutout('#b63443', 675)
const secret = 'fake-for-in-memory-tests'
const args: RenderArgs = {
  input,
  channel,
  secret,
  index: 0,
  refs: [source],
  signal: new AbortController().signal,
}
const inline = (data: Buffer) => ({ inlineData: { mimeType: 'image/png', data: data.toString('base64') } })
const candidate = (...parts: object[]) => ({ content: { parts } })
const stack = (...buffers: Buffer[]) => ({ candidates: [candidate(...buffers.map(inline))] })
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const simulate = (result: unknown, options: Partial<JobInput> = {}) =>
  render({ ...args, input: { ...input, ...options } }, async () => json(result))

test('指定拆层一次原生请求，先图后文；多候选、混合字段及独立下载仍按底到顶排序', async () => {
  const calls: { url: string; upload?: Upload }[] = []
  const a = 'https://static.test.invalid/a.png',
    b = 'https://static.test.invalid/b.png'
  const request = { ...input, layers: ['阴影', '产品/文字'], prompt: '不要混入之前的生成指令', ratio: '1:1' }
  const assets = await render({ ...args, input: request }, async (url, _, upload) => {
    calls.push({ url, upload })
    if (!upload) return url === a ? shadow : object
    return json({
      modelVersion: channel.model,
      candidates: [
        candidate({ ...inline(object), thought: true }, { text: '说明' }, inline(plate)),
        {
          ...candidate({ inline_data: { data: '', ossUrl: a } }, { fileData: { file_uri: b } }),
          finish_reason: 'STOP',
        },
      ],
      data: [{ url: 'https://static.test.invalid/duplicate.png' }],
    })
  })
  assert.equal(calls[0].url, `${channel.url}/v1beta/models/${channel.model}:generateContent`)
  assert.deepEqual(calls.slice(1), [
    { url: a, upload: undefined },
    { url: b, upload: undefined },
  ])
  const upload = calls[0].upload!
  assert.equal(upload.headers['x-goog-api-key'], secret)
  const { contents, generationConfig, tools } = JSON.parse(upload.body.toString())
  assert.equal(tools, undefined)
  assert.deepEqual(generationConfig, {
    thinkingConfig: { thinkingLevel: 'HIGH' },
    responseModalities: ['TEXT', 'IMAGE'],
    imageConfig: {
      imageSize: '2K',
      background: 'AUTO',
    },
  })
  const text = contents[0].parts[1].text
  assert.deepEqual(contents, [{ role: 'user', parts: [inline(source.data), { text }] }])
  assert.match(text, /exactly 3.*bottom to top.*阴影.*产品\/文字.*opaque.*transparent.*full canvas/)
  assert.ok(!text.includes(request.prompt))
  assert.deepEqual(
    assets.map((a) => a.name),
    ['背景.png', '阴影.png', '产品_文字.png'],
  )
  assert.deepEqual(
    assets.map((a) => a.data),
    [plate, shadow, object],
  )
})

test('空数组和省略均自动拆分；兼容中转数组，纯文本或思考图不作为最终图层', async () => {
  for (const layers of [[], undefined]) {
    const calls: Upload[] = []
    const assets = await render({ ...args, input: { ...input, layers } }, async (_, __, upload) => {
      calls.push(upload!)
      return json({
        candidates: [candidate({ text: `data:image/png;base64,${object.toString('base64')}` })],
        results: [
          { b64_json: plate.toString('base64') },
          { url: `data:image/png;base64,${shadow.toString('base64')}` },
        ],
      })
    })
    assert.equal(calls.length, 1)
    assert.match(JSON.parse(calls[0].body.toString()).contents[0].parts[1].text, /1 to 5.*bottom to top/)
    assert.deepEqual(
      assets.map((a) => a.name),
      ['背景.png', '前景 1.png'],
    )
    assert.deepEqual(assets[1].data, shadow)
  }
  await assert.rejects(
    simulate({
      candidates: [
        candidate(
          inline(plate),
          { ...inline(object), thought: true },
          { text: `data:image/png;base64,${object.toString('base64')}` },
        ),
      ],
    }),
    /图层数量/,
  )
})

test('指定一层或五层前景时，固定背景不占用前景名额', async () => {
  const names = ['阴影', '道具', '主体', '装饰', '文字']
  const layers = await Promise.all(names.map((_, i) => cutout('#c90', 120 * i)))
  for (const n of [1, 5]) {
    const selected = names.slice(0, n)
    const files = await simulate(stack(plate, ...layers.slice(0, n)), { layers: selected })
    assert.deepEqual(
      files.map((file) => file.name),
      ['背景.png', ...selected.map((name) => `${name}.png`)],
    )
  }
})

test('拆层拒绝错误通道、数量、参考图及冲突参数，不触发传输', async () => {
  let calls = 0
  const deny = async (overrides: Partial<RenderArgs>) => {
    await assert.rejects(
      render({ ...args, ...overrides }, async () => {
        calls++
        return json(stack(plate, object))
      }),
      RenderError,
    )
  }
  for (const layers of [[' '], ['a'.repeat(101)], Array(6).fill('a'), [1]]) {
    assert.ok(!recipe.safeParse({ ...input, layers }).success)
  }
  for (const change of [
    { count: 2 },
    { refs: [] },
    { refs: ['source', 'another'] },
    { refs: ['other'] },
    { tier: '1K' },
    { tier: '4K' },
    { format: 'jpeg' },
    { transparent: true },
    { mask: 'mask' },
    { pixels: '2048x1024' },
    { search: true },
    { layers: [''] },
  ] satisfies Partial<JobInput>[])
    await deny({ input: { ...input, ...change } })
  for (const change of [
    { kind: 'preview', model: 'local' },
    { kind: 'openai', model: 'gpt-image-2' },
    { kind: 'openai' },
    { model: 'gemini-nano-banana-2.1' },
    { model: 'custom' },
  ] satisfies Partial<Channel>[])
    await deny({ channel: { ...channel, ...change } })
  await deny({ refs: [{ ...source, meta: { ...source.meta, mime: 'image/svg+xml' } }] })
  await deny({ refs: [{ ...source, data: Buffer.from('<svg width="64" height="32"/>') }] })
  await deny({ refs: [{ ...source, meta: { ...source.meta, width: 32 } }] })
  assert.equal(calls, 0)
})

test('不把阻断、截断、空部件、模型降级或错误中的部分图层当成一次成功', async () => {
  const valid = stack(plate, shadow)
  const pair = valid.candidates[0]
  for (const result of [
    { ...valid, prompt_feedback: { block_reason: 'SAFETY' } },
    { ...valid, error: { message: secret } },
    { ...valid, modelVersion: 'gemini-nano-banana-2.1' },
    { candidates: [{ ...pair, finishReason: 'MAX_TOKENS' }] },
    { candidates: [pair, { finish_reason: 'IMAGE_SAFETY' }] },
    { candidates: [pair, candidate({ inlineData: { data: '' } })] },
    { images: [inline(plate), { error: secret }, inline(object)] },
    { data: [inline(plate), null, inline(object)] },
    { results: [inline(plate), { b64_json: shadow.toString('base64') + '=broken' }] },
  ])
    await assert.rejects(simulate(result), (e) => e instanceof RenderError && !e.message.includes(secret))
  await assert.rejects(simulate(valid, { layers: ['阴影', '主体'] }), /图层数量/)
  await assert.rejects(simulate(stack(plate, shadow, object), { layers: ['主体'] }), /图层数量/)
  await assert.rejects(simulate(stack(plate, ...Array(6).fill(plate))), /图层数量/)
})

test('实际解码：拒绝伪 PNG、坏图、错位、透明背景板、空白/全覆盖前景、重复和原图回显', async () => {
  const rgb = await sharp(plate).removeAlpha().png().toBuffer()
  const jpeg = await sharp(object).jpeg().toBuffer()
  const compatible = await simulate(stack(await sharp(plate).jpeg().toBuffer(), object))
  assert.equal((await sharp(compatible[0].data).metadata()).format, 'png')
  assert.deepEqual(compatible[1].data, object)
  const duplicate = await sharp(object).png({ compressionLevel: 9 }).toBuffer()
  const wrongSize = await sharp(shadow)
    .extract({ left: 0, top: 0, width: 2048, height: 1023 })
    .png()
    .toBuffer()
  const check = (match: RegExp, ...images: Buffer[]) => assert.rejects(simulate(stack(...images)), match)
  assert.equal((await simulate(stack(rgb, shadow))).length, 2)
  await check(/背景/, shadow, object)
  for (const fake of [rgb, plate, await solid('#0000'), await solid('#1238')])
    await check(/透明/, plate, fake)
  await check(/PNG/, plate, jpeg)
  await assert.rejects(simulate(stack(plate, shadow.subarray(0, 100))), RenderError)
  await check(/文件不完整/, plate, object.subarray(0, -12))
  await check(/画布尺寸/, plate, wrongSize)
  await check(/底图比例/, await solid('#fff', 2048, 1536), shadow)
  await check(/分辨率/, await solid('#fff', 1024, 512), shadow)
  await check(/重复/, plate, object, duplicate)
  const ref = { data: plate, meta: { ...source.meta, width: 2048, height: 1024 } }
  await assert.rejects(
    render({ ...args, refs: [ref] }, async () => json(stack(plate, object))),
    /原图/,
  )
})

test('内存任务：校验授权、单次提交和顺序；下载失败、存储失败或取消均不发布半组', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT);
    INSERT INTO users VALUES('u','user','member'),('other','other','member');
    CREATE TABLE projects(id TEXT PRIMARY KEY,owner TEXT,scene TEXT);
    INSERT INTO projects VALUES('board','u','{"items":[]}');
    CREATE TABLE media(id TEXT PRIMARY KEY,owner TEXT,name TEXT,width INTEGER,height INTEGER,mime TEXT,created INTEGER,bytes INTEGER);
    CREATE TABLE media_content(id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,thumb BLOB,original BLOB);`)
  const storage = mediaStorage(db)
  const core: Core = {
    ...storage,
    db,
    key: Buffer.alloc(32),
    dir: '',
    user: () => ({ id: 'u', name: 'user', role: 'member' }),
  }
  // Call the actual route handlers, vault, scheduler and media storage without opening a socket.
  type Handler = (req: unknown, res: unknown) => void
  const routes = new Map<string, Handler>()
  const app = {
    post(path: string, handler: Handler) {
      routes.set(path, handler)
    },
    get() {},
    put() {},
    patch() {},
    delete() {},
  } as unknown as Express
  function post<T>(path: string, body: unknown, id?: string): T {
    let result: T
    routes.get(`/api/${path}`)!(
      { body, params: { id } },
      {
        status() {
          return this
        },
        json(value: T) {
          result = value
        },
      },
    )
    return result!
  }
  let posts = 0,
    downloads = 0,
    failDownload = false
  const jobs = installJobs(app, core, async (_, __, upload) => {
    if (!upload) {
      downloads++
      throw new RenderError('模拟图层下载失败')
    }
    posts++
    if (failDownload)
      return json({
        candidates: [
          candidate(inline(plate), inline(shadow), { url: 'https://static.test.invalid/lost.png' }),
        ],
      })
    return json(stack(plate, shadow, object))
  })
  t.after(() => {
    jobs.stop()
    db.close()
  })
  const { name, kind, model, url, shared } = channel
  const binding = post<Channel>('channels', { name, kind, model, url, shared, secret })
  const original = await storage.store('u', source.data, 'original.png')
  const remote = await storage.store('other', source.data, 'other.png')
  const submit = (key: string, id = original.id) =>
    post<Job>('jobs', {
      ...input,
      key,
      refs: [id],
      channel: binding.id,
      layers: [' 阴影 ', '主体'],
    })
  async function finish(id: string) {
    const query = db.prepare('SELECT status,results FROM jobs WHERE id=?')
    for (let i = 0; i < 500; i++) {
      const row = query.get(id)!
      if (row.status !== 'pending' && row.status !== 'running')
        return { status: row.status, results: JSON.parse(String(row.results)) as Job['results'] }
      await delay(10)
    }
    assert.fail('分层任务未能结束')
  }
  assert.throws(() => submit('foreign', remote.id), /无权/)
  assert.throws(() => submit('guest-sample', 'sample-nonexistent'), /图片不存在/)
  assert.equal(posts, 0)
  const job = submit('good')
  assert.equal(submit('good').id, job.id)
  const done = await finish(job.id)
  assert.equal(done.status, 'done')
  assert.equal(done.results.length, 1)
  assert.deepEqual(
    done.results[0].media.map((m) => m.name),
    ['背景.png', '阴影.png', '主体.png'],
  )
  assert.equal(posts, 1)
  const snapshot = () =>
    ['media', 'media_content'].map((table) => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all())
  const saved = snapshot()

  failDownload = true
  const partial = await finish(submit('download').id)
  assert.equal(partial.status, 'failed')
  assert.match(partial.results[0].error!, /下载失败/)
  assert.deepEqual(partial.results[0].media, [])
  assert.equal(downloads, 1)
  assert.deepEqual(snapshot(), saved)

  failDownload = false
  let writes = 0
  core.store = async (...args) => {
    if (++writes === 3) throw httpError(413, '模拟空间不足')
    return storage.store(...args)
  }
  const failed = await finish(submit('quota').id)
  assert.equal(failed.status, 'failed')
  assert.equal(writes, 3)
  assert.match(failed.results[0].error!, /配额/)
  assert.deepEqual(failed.results[0].media, [])
  assert.deepEqual(snapshot(), saved)

  core.store = async (_, __, name) => {
    if (name === '背景.png') return done.results[0].media[0]
    throw new Error('模拟存储复用了已有背景后中断')
  }
  assert.equal((await finish(submit('reuse').id)).status, 'failed')
  assert.deepEqual(snapshot(), saved)

  core.store = async (...args) => {
    const media = await storage.store(...args)
    if (media.name === '主体.png') post('jobs/:id/cancel', {}, cancelling.id)
    return media
  }
  const cancelling = submit('cancel')
  assert.deepEqual(await finish(cancelling.id), { status: 'cancelled', results: [] })
  assert.deepEqual(snapshot(), saved)
  assert.equal(posts, 5)
})
