import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import sharp from 'sharp'
import { mediaStorage, uploadBitmap } from '../src/media.ts'
import { render, type RenderArgs } from '../src/render.ts'
import { MAX_EDITABLE_SVG } from '../src/svg.ts'
import type { Upload } from '../src/transport.ts'

const args: RenderArgs = {
  channel: {
    id: 'native',
    kind: 'gemini',
    model: 'gemini-nano-banana-3',
    name: '离线通道',
    url: 'https://generativelanguage.googleapis.com',
    shared: false,
  },
  input: {
    project: 'p',
    key: 'k',
    channel: 'native',
    prompt: '测试 SVG',
    sources: [],
    refs: [],
    ratio: '3:4',
    tier: '2K',
    format: 'png',
    action: 'svg',
    count: 1,
  },
  refs: [],
  index: 0,
  secret: 'fake-only-secret',
  signal: new AbortController().signal,
}
const vector = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 32"><g id="poster"><text>标题</text></g></svg>',
)
const inline = (data: Buffer, mimeType = 'image/svg+xml') => ({
  inlineData: { data: data.toString('base64'), mimeType },
})
const candidate = (...parts: unknown[]) => ({ content: { parts }, finishReason: 'STOP' })
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const simulate = (data: Buffer) => render(args, async () => data)

test('SVG: 官方任务参数；跨候选、OSS URL 和重复格式保留真实原件与独立预览', async () => {
  const preview = await sharp({ create: { width: 24, height: 32, channels: 3, background: '#abc' } })
    .png()
    .toBuffer()
  const url = 'https://asset.invalid.example/preview.png'
  const calls: { url: string; upload?: Upload }[] = []
  const files = await render(args, async (path, _, upload) => {
    calls.push({ url: path, upload })
    if (!upload) return preview
    return json({
      candidates: [
        candidate({ thought: true, ...inline(preview, 'image/png') }, { text: '结果准备完毕' }),
        candidate({ oss_url: url }, { inline_data: { data: '', oss_url: url } }),
        candidate({ text: `已生成：\n\`\`\`svg\n${vector}\n\`\`\`` }, inline(vector)),
      ],
      data: [{ url: 'https://asset.invalid.example/mirror.svg' }],
    })
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, `${args.channel.url}/v1beta/models/${args.channel.model}:generateContent`)
  assert.deepEqual(JSON.parse(calls[0].upload!.body.toString()).generationConfig, {
    responseModalities: ['TEXT', 'IMAGE'],
    thinkingConfig: { thinkingLevel: 'MEDIUM' },
    imageConfig: { imageSize: '2K', aspectRatio: '3:4', task: 'SVG_LAYERING' },
  })
  assert.deepEqual(calls[1], { url, upload: undefined })
  assert.deepEqual(
    files.map(({ name, data }) => [name, data]),
    [
      ['设计预览.png', preview],
      ['分层设计.svg', vector],
    ],
  )
})

test('SVG: 支持直接原始 XML、JSON 字符串、内联 XML 和兼容包装；拒绝被拦截或有冲突的候选', async () => {
  for (const data of [
    vector,
    json(String(vector)),
    json({ svg: String(vector) }),
    json({ candidates: [candidate({ inlineData: { data: String(vector) } })] }),
    json({
      candidates: [candidate({ text: '普通说明' })],
      results: [{ b64_json: vector.toString('base64') }],
    }),
  ])
    assert.deepEqual(
      (await simulate(data)).map((item) => item.data),
      [vector],
    )
  await assert.rejects(
    simulate(json({ candidates: [candidate(inline(vector)), { finishReason: 'IMAGE_SAFETY' }] })),
    /未正常完成/,
  )
  await assert.rejects(
    simulate(
      json({
        candidates: [candidate(inline(vector), inline(Buffer.from(String(vector).replace('标题', '其他'))))],
      }),
    ),
    /单个/,
  )
})

test('超过原 4 MiB 上限的自包含安全 SVG 保留可编辑源文件，不重编码；单独生成 WebP 缩略图', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT);
    INSERT INTO users VALUES('u','member');
    CREATE TABLE media(id TEXT PRIMARY KEY,owner TEXT,name TEXT,width INTEGER,height INTEGER,mime TEXT,created INTEGER,bytes INTEGER);
    CREATE TABLE media_content(id TEXT PRIMARY KEY,thumb BLOB,original BLOB);`)
  const storage = mediaStorage(db)
  const raster = await sharp(randomBytes(2048 * 2048 * 3), {
    raw: { width: 2048, height: 2048, channels: 3 },
  })
    .png()
    .toBuffer()
  const large = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="2048" height="2048"><style>.masked { mask: url(#alpha) }</style><defs><mask id="alpha" maskUnits="userSpaceOnUse"><rect width="2048" height="2048" fill="white"/></mask></defs><g class="masked"><image width="2048" height="2048" xlink:href="data:image/png;base64,${raster.toString('base64')}"/></g><text x="20" y="20">可编辑</text></svg>`,
  )
  assert.ok(large.length > 16 * 1024 * 1024)
  const [asset] = await simulate(large)
  assert.deepEqual(asset.data, large)
  const saved = await storage.store('u', asset.data, asset.name)
  assert.deepEqual(
    [saved.name, saved.mime, saved.width, saved.height],
    ['分层设计.svg', 'image/svg+xml', 2048, 2048],
  )
  assert.deepEqual((await storage.load('u', saved.id)).data, large)
  const thumb = sharp((await storage.load('u', saved.id, 'thumb')).data)
  assert.deepEqual((await thumb.metadata()).format, 'webp')
  assert.ok((await thumb.stats()).entropy > 1, 'mask and embedded pixels must render in the thumbnail')
  await assert.rejects(uploadBitmap(db, 'u', large, 'forged.png', 'image/png'), { status: 415 })
})

test('SVG 恶意内容在入库或解码前拒绝；输出字节和像素限制仍生效', async () => {
  for (const body of [
    '<script/>',
    '<animate attributeName="opacity"/>',
    '<image href="https://assets.invalid.example/blocked.png"/>',
    '<g style="fill: u\\72l(remote)"/>',
    '<style>@import "remote";</style>',
    '<g fill="url(remote)"/>',
    '<image href="data:image/png;base64,PHN2Zy8+"/>',
    '<use xlink:href="&#x23;symbol"/>',
  ])
    await assert.rejects(simulate(Buffer.from(`<svg>${body}</svg>`)), /SVG 不允许/)
  const excessive = Buffer.from('<svg><desc>' + 'a'.repeat(MAX_EDITABLE_SVG) + '</desc></svg>')
  await assert.rejects(simulate(excessive), /24 MiB/)
  await assert.rejects(simulate(Buffer.from('<svg>' + '<g/>'.repeat(50_000) + '</svg>')), /结构超过/)
})
