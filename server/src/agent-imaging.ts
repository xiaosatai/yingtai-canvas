import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import sharp from 'sharp'
import { z } from 'zod'
import { grid, keyPixels } from '../../shared/image-ops.ts'
import { neutral, toneFilter } from '../../shared/lab-math.ts'
import { noteLayout, wrapNote } from '../../shared/note-layout.ts'
import { PsdWriter } from '../../shared/psd.ts'
import type { Item, Media, Scene } from '../../shared/types.ts'
import type { Core } from './core.ts'
import { isSample } from './media.ts'
import { validateSvg } from './svg.ts'

const MiB = 1024 * 1024
const side = 8192,
  pixels = 16_777_216,
  maxPsd = 8 * MiB
const running = new Set<string>()
const annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: false,
}
const mediaId = z.union([z.uuid(), z.enum(['sample-sun', 'sample-hills', 'sample-ocean'])])
const length = z.int().positive().max(side)
const offset = z.int().min(0).max(side)
const dimensions = { width: length, height: length }
const color = z.string().regex(/^#[\da-f]{6}$/i)
const level = z.number().min(-100).max(100).optional()
const percent = z.number().min(0).max(100)
const edit = z.strictObject({
  mediaId,
  crop: z.strictObject({ left: offset, top: offset, ...dimensions }).optional(),
  rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  flipX: z.boolean().default(false),
  flipY: z.boolean().default(false),
  resize: z.strictObject({ ...dimensions, smooth: z.boolean().default(true) }).optional(),
  tone: z
    .strictObject({
      exposure: z.number().min(-3).max(3).optional(),
      contrast: level,
      shadows: level,
      highlights: level,
      saturation: level,
      warmth: level,
    })
    .optional(),
  key: z.strictObject({ color, tolerance: percent.default(5), feather: percent.default(10) }).optional(),
  opacity: percent.default(100),
  extend: z
    .strictObject({
      left: offset.default(0),
      top: offset.default(0),
      right: offset.default(0),
      bottom: offset.default(0),
      fill: z.enum(['transparent', 'solid', 'mirror', 'blur']).default('transparent'),
      color: color.default('#ffffff'),
    })
    .optional(),
  format: z.enum(['png', 'jpeg', 'webp']).default('png'),
  quality: z.int().min(1).max(100).default(90),
})
const exportBoard = z.strictObject({
  projectId: z.uuid(),
  revision: z.int().positive().optional(),
  itemIds: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
  format: z.enum(['png', 'psd']).default('png'),
  scale: z.number().min(0.000001).max(128).optional(),
  includeHidden: z.boolean().default(false),
})
class ImagingError extends Error {}
function requireImage(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ImagingError(message)
}
function size(width: number, height: number) {
  requireImage(
    [width, height].every((v) => Number.isSafeInteger(v) && v > 0 && v <= side) && width * height <= pixels,
    '图片最长边 8192，最多 16777216 像素，请减小尺寸',
  )
}
type Raster = { width: number; height: number; data: Buffer }
function surface({ width, height, data }: Raster) {
  return sharp(data, { raw: { width, height, channels: 4 } }).timeout({ seconds: 15 })
}

async function backdrop(bitmap: Raster, width: number, height: number) {
  // Like the web editor, blur a small cover crop. Crop before resizing so a
  // one-pixel strip cannot be enlarged to a huge intermediate panorama.
  const scale = Math.min(1, 512 / Math.max(width, height))
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale))
  const factor = Math.min(bitmap.width / w, bitmap.height / h)
  const cw = Math.max(1, Math.round(w * factor)),
    ch = Math.max(1, Math.round(h * factor))
  const small = await raster(
    surface(bitmap)
      .extract({
        left: Math.floor((bitmap.width - cw) / 2),
        top: Math.floor((bitmap.height - ch) / 2),
        width: cw,
        height: ch,
      })
      .resize(w, h, { fit: 'fill' })
      .blur(Math.max(0.3, (Math.max(w, h) * 12) / 512)),
  )
  return surface(small).resize(width, height, { fit: 'fill' })
}
async function raster(image: sharp.Sharp): Promise<Raster> {
  const {
    data,
    info: { width, height, channels },
  } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  size(width, height)
  requireImage(channels === 4 && data.byteLength === width * height * 4, '无法转换图片颜色')
  return { width, height, data }
}

async function transform(image: sharp.Sharp, source: Media, options: z.infer<typeof edit>) {
  const { crop, rotate, flipX, flipY, resize, tone, key, opacity, extend, format, quality } = options
  if (crop)
    requireImage(
      crop.left + crop.width <= source.width && crop.top + crop.height <= source.height,
      '裁剪区域必须位于图片内',
    )
  const area = crop ?? source
  const rotated = rotate === 90 || rotate === 270
  const width = resize?.width ?? (rotated ? area.height : area.width),
    height = resize?.height ?? (rotated ? area.width : area.height)
  size(width, height)
  if (extend) size(width + extend.left + extend.right, height + extend.top + extend.bottom)
  // Resolve EXIF before cropping. Sharp applies flips before rotation, so use
  // the perpendicular axis for a quarter turn to flip in displayed coordinates.
  if (crop) image = image.extract(crop)
  if (rotate || flipX || flipY) {
    image = surface(await raster(image))
    if (rotated ? flipY : flipX) image = image.flop()
    if (rotated ? flipX : flipY) image = image.flip()
    image = image.rotate(rotate)
  }
  if (resize)
    image = image.resize(width, height, { fit: 'fill', kernel: resize.smooth ? 'lanczos3' : 'nearest' })
  const bitmap = await raster(image)
  requireImage(bitmap.width === width && bitmap.height === height, '编辑尺寸异常')
  const data = new Uint8ClampedArray(bitmap.data.buffer, bitmap.data.byteOffset, bitmap.data.byteLength)
  if (tone) toneFilter({ ...neutral, ...tone })(data)
  if (key) keyPixels(data, { kind: 'key', ...key })
  if (opacity < 100) for (let n = 3; n < data.length; n += 4) data[n] *= opacity / 100
  let result = surface(bitmap)
  if (extend) {
    const { fill, color, ...pad } = extend
    const w = width + pad.left + pad.right,
      h = height + pad.top + pad.bottom
    if (fill === 'solid' || fill === 'blur') {
      const back =
        fill === 'solid'
          ? sharp({ create: { width: w, height: h, channels: 4, background: color } })
          : await backdrop(bitmap, w, h)
      result = surface(
        await raster(
          back.composite([
            { input: bitmap.data, raw: { width, height, channels: 4 }, left: pad.left, top: pad.top },
          ]),
        ),
      )
    } else if (w !== width || h !== height) {
      result = result.extend({
        ...pad,
        extendWith: fill === 'mirror' ? 'mirror' : 'background',
        // Sharp flattens the source *before* extending it for a JPEG.
        background: format === 'jpeg' ? '#ffffff' : '#00000000',
      })
    }
  }
  if (format === 'jpeg') return result.flatten({ background: '#fff' }).jpeg({ quality }).toBuffer()
  if (format === 'webp') return result.webp({ quality }).toBuffer()
  return result.png().toBuffer()
}

function note(item: Item, width: number, height: number) {
  const text = item.text ?? ''
  requireImage(text.length <= 4000, '便签过长，请分批导出')
  const lines = wrapNote(text),
    box = noteLayout(lines, item.w, item.h)
  const fill = { auto: '#ffffff', yellow: '#fff0b6', green: '#c7f0d9', rose: '#ffdae0', blue: '#cde5fc' }[
    item.noteTone ?? 'auto'
  ]
  const words = lines
    .map((line, index) => {
      const safe = line
        .replace(/[\u0000-\u001f]/g, ' ')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
      return `<text x="${box.x}" y="${box.baseline + index * box.lineHeight}">${safe}</text>`
    })
    .join('')
  const xml = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 300 ${box.height}" preserveAspectRatio="none"><rect width="300" height="${box.height}" fill="${fill}" rx="${box.radius}" stroke="#b6bfbb" stroke-width="${box.stroke}"/><g font-family="sans-serif" font-weight="600" font-size="${(25 * box.lineHeight) / 37}" fill="#212b27" xml:space="preserve">${words}</g></svg>`
  return sharp(Buffer.from(xml), { limitInputPixels: pixels }).timeout({ seconds: 10 })
}

function layout(items: Item[], natural: number, options: z.infer<typeof exportBoard>) {
  const x = Math.min(...items.map((i) => i.x)),
    y = Math.min(...items.map((i) => i.y))
  const w = Math.max(...items.map((i) => i.x + i.w)) - x,
    h = Math.max(...items.map((i) => i.y + i.h)) - y
  requireImage(w > 0 && h > 0, '画板区域尺寸无效')
  const sum = items.reduce((n, i) => n + i.w * i.h, 0)
  const psd = options.format === 'psd'
  const budget = psd ? (maxPsd - 65536) / 4 : 2 * pixels
  const scale =
    options.scale ??
    Math.min(natural, side / Math.max(w, h), Math.sqrt(pixels / (w * h)), Math.sqrt(budget / (w * h + sum)))
  const width = Math.max(1, Math.round(w * scale)),
    height = Math.max(1, Math.round(h * scale))
  size(width, height)
  let area = width * height
  const layers = items.map((item) => {
    const left = Math.min(width - 1, Math.round(((item.x - x) / w) * width)),
      top = Math.min(height - 1, Math.round(((item.y - y) / h) * height))
    const lw = Math.max(1, Math.min(width, Math.round(((item.x - x + item.w) / w) * width)) - left)
    const lh = Math.max(1, Math.min(height, Math.round(((item.y - y + item.h) / h) * height)) - top)
    area += lw * lh
    return { item, left, top, width: lw, height: lh }
  })
  requireImage(
    area <= (psd ? (maxPsd - 49152) / 4 : 2 * pixels),
    psd ? 'PSD 超过 8 MiB，请减小 scale 或减少图层' : '叠加图层过大，请减小 scale 或减少图层',
  )
  return { width, height, layers }
}

/** Register only for a full-account grant. No paths, URL inputs, model calls or scene writes. */
export function registerImaging(server: McpServer, core: Core, owner: string, valid: () => boolean) {
  const check = () => requireImage(valid(), '授权已失效')
  type Store = (data: Buffer, name: string) => Promise<Media>
  async function run(work: (save: Store) => Promise<Record<string, unknown>>): Promise<CallToolResult> {
    if (running.size >= 2 || running.has(owner))
      return { isError: true, content: [{ type: 'text', text: '正在处理其他图片，请稍后再试' }] }
    running.add(owner)
    const created: string[] = []
    try {
      check()
      let bytes = 0
      const payload = await work(async (data, name) => {
        check()
        bytes += data.length
        requireImage(data.length <= 32 * MiB && bytes <= 64 * MiB, '输出文件过大，请减小尺寸')
        const media = await core.store(owner, data, name, 'derived')
        created.push(media.id)
        check()
        return media
      })
      check()
      const { base64, ...summary } = payload
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: payload }
    } catch (e) {
      for (const id of created) {
        try {
          await core.discard?.(owner, id)
        } catch {
          /* storage cleanup retains failed deletions */
        }
      }
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: e instanceof ImagingError ? e.message : '图片处理失败，请检查素材权限、格式及剩余空间',
          },
        ],
      }
    } finally {
      running.delete(owner)
    }
  }
  async function load(id: string) {
    check()
    requireImage(mediaId.safeParse(id).success && core.load, '请选择有效图片')
    const { data, meta } = await core.load(owner, id)
    check()
    requireImage(!meta.mime.startsWith('video/'), '视频不能用于图片处理')
    size(meta.width, meta.height)
    requireImage(meta.id === id && data.length <= 32 * MiB, '原图无效或超过上限')
    const bytes = meta.mime === 'image/svg+xml' ? await validateSvg(data, true) : data
    const image = sharp(bytes, { limitInputPixels: pixels, failOn: 'error' }).timeout({ seconds: 15 })
    const info = await image.metadata()
    requireImage(
      (info.pages ?? 1) === 1 &&
        ['png', 'jpeg', 'webp', 'svg'].includes(info.format) &&
        meta.mime === (info.format === 'svg' ? 'image/svg+xml' : `image/${info.format}`) &&
        info.autoOrient.width === meta.width &&
        info.autoOrient.height === meta.height,
      '图片内容与记录不一致',
    )
    return { meta, image: image.autoOrient() }
  }
  server.registerTool(
    'image_edit',
    {
      annotations,
      inputSchema: edit,
      description:
        '离线编辑本人素材并另存为 media，不改画板。按显示像素先裁剪，再顺时针旋转、水平/垂直翻转、缩放、调色、按色抠透明、调整不透明度（百分比）、按边扩展、编码。JPEG 铺白底。单边 ≤8192，最多 16777216 像素。',
    },
    (options) =>
      run(async (save) => {
        const { image, meta } = await load(options.mediaId)
        return { media: await save(await transform(image, meta, options), '编辑副本') }
      }),
  )
  const count = z.int().min(1).max(16)
  server.registerTool(
    'image_slice',
    {
      annotations,
      description:
        '将本人图片切成 2–16 张 PNG。按从左到右、从上到下从 1 编号。tiles 可只选部分编号。返回各切片位置和 media，不改画板。',
      inputSchema: z.strictObject({
        mediaId,
        rows: count,
        columns: count,
        tiles: z.array(count).min(1).max(16).optional(),
      }),
    },
    ({ mediaId, rows, columns, tiles }) =>
      run(async (save) => {
        const { image, meta } = await load(mediaId)
        const parts = grid({ w: meta.width, h: meta.height }, rows, columns).filter(
          (p) => !tiles || tiles.includes(p.number),
        )
        requireImage(
          parts.length > 0 && (!tiles || parts.length === tiles.length),
          '请切成 2–16 张有效切片，编号不得重复或越界',
        )
        const bitmap = await raster(image)
        const results = []
        for (const { x: left, y: top, w: width, h: height, number } of parts) {
          check()
          const rect = { left, top, width, height }
          const data = await surface(bitmap).extract(rect).png().toBuffer()
          results.push({ ...rect, number, media: await save(data, `切片 ${number}`) })
        }
        return { tiles: results }
      }),
  )
  server.registerTool(
    'project_export',
    {
      annotations,
      inputSchema: exportBoard,
      description:
        '导出本人整板或 itemIds 选区，按画板顺序合成图片、便签，忽略生成框与连线。PNG 另存为 media；PSD 为像素层，返回 structuredContent.base64（≤8 MiB），includeHidden 仅 PSD 保留隐藏层。scale 为每画布单位像素，默认自动适配，最多 64 层。便签沿用固定浅色与服务端字体。',
    },
    (options) =>
      run(async (save) => {
        const { projectId, revision, itemIds, format, includeHidden } = options
        const psd = format === 'psd'
        requireImage(!includeHidden || psd, '仅 PSD 可保留隐藏图层')
        const row = core.db
          .prepare('SELECT rev,scene FROM projects WHERE id=? AND owner=?')
          .get(projectId, owner)
        requireImage(row, '画板不存在或无权访问')
        requireImage(revision === undefined || revision === row.rev, '画板版本已变化，请重新读取')
        const scene: Scene = JSON.parse(String(row.scene))
        const items = scene.items.filter(
          (i) => !i.draft && (!i.hidden || includeHidden) && (!itemIds || itemIds.includes(i.id)),
        )
        requireImage(
          items.length > 0 && items.length <= 64 && (!itemIds || items.length === itemIds.length),
          '请选择 1–64 个不重复、可导出的节点',
        )
        let natural = 1,
          decoded = 0,
          textLength = 0
        const lookup = core.db.prepare('SELECT width,height FROM media WHERE owner=? AND id=?')
        for (const item of items) {
          if (!item.media) {
            textLength += item.text?.length ?? 0
            continue
          }
          const meta = isSample(item.media)
            ? core.read(owner, item.media).meta
            : lookup.get(owner, item.media)
          requireImage(meta, '素材不存在或无权访问')
          const width = Number(meta.width),
            height = Number(meta.height)
          size(width, height)
          natural = Math.max(natural, width / item.w)
          decoded += width * height
        }
        requireImage(decoded <= 4 * pixels && textLength <= 16000, '源图像素或文字总量超限，请分批导出')
        const { width, height, layers } = layout(items, natural, options)
        const writer = psd ? new PsdWriter(width, height) : undefined
        const overlay: sharp.OverlayOptions[] = []
        for (const { item, left, top, width: w, height: h } of layers) {
          check()
          const src = item.media
            ? (await load(item.media)).image.resize(w, h, { fit: 'fill' })
            : note(item, w, h)
          const { data } = await raster(src)
          requireImage(data.length === w * h * 4, '图层尺寸不匹配')
          if (!item.hidden)
            overlay.push({ input: data, raw: { width: w, height: h, channels: 4 }, left, top })
          writer?.addLayer({
            name: item.name,
            hidden: item.hidden,
            left,
            top,
            width: w,
            height: h,
            rgba: data,
          })
        }
        const canvas = sharp({ create: { width, height, channels: 4, background: '#00000000' } }).timeout({
          seconds: 15,
        })
        if (overlay.length) canvas.composite(overlay)
        const output = { projectId, revision: Number(row.rev), format, width, height, layers: layers.length }
        const current = () =>
          requireImage(
            core.db.prepare('SELECT rev FROM projects WHERE id=? AND owner=?').get(projectId, owner)?.rev ===
              row.rev,
            '画板已变化，请重新导出',
          )
        if (!writer) {
          const png = await canvas.png().toBuffer()
          current()
          const media = await save(png, '画板合成')
          current()
          return { ...output, media }
        }
        const merged = await raster(canvas)
        check()
        const file = writer.finish(merged.data)
        requireImage(file.size <= maxPsd, 'PSD 超过 8 MiB，请减小 scale')
        const base64 = Buffer.from(await file.arrayBuffer()).toString('base64')
        current()
        return { ...output, mime: file.type, bytes: file.size, base64 }
      }),
  )
}
