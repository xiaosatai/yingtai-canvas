import sharp from 'sharp'

export const MAX_EDITABLE_SVG = 24 * 1024 * 1024
const maxPixels = 64 * 1024 * 1024
const start = /^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[^]*?-->\s*)*<svg(?=[\s/>])/
const active =
  /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|<\s*(?:[\w-]+:)?(?:script|foreignObject|iframe|object|embed)\b|\son[\w-]+\s*=|xml:base\s*=|@import/i
const tags = new Set(
  'svg g defs title desc metadata path rect circle ellipse line polyline polygon text tspan textPath image use symbol clipPath mask pattern linearGradient radialGradient stop marker filter feBlend feColorMatrix feComponentTransfer feComposite feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset style'.split(
    ' ',
  ),
)
const elements =
  /<!--[\s\S]*?-->|<\?xml\s[^?]*\?>|<\/?[A-Za-z][\w-]*(?:\s+[\w:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy
const attributes = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy
const local = /^#[\w.-]+$/
const reference = /url\(\s*(?:"(#[\w.-]+)"|'(#[\w.-]+)'|(#[\w.-]+))\s*\)/gi
const embedded = /^data:image\/(png|jpeg|webp);base64,([\w+/=\s]+)$/
const decoder = new TextDecoder('utf-8', { fatal: true })

export function isSvg(source: string) {
  return start.test(source)
}

export function looksLikeSvg(data: Buffer) {
  // Allow XML declaration, BOM and a short preamble, but do not decode bitmaps as XML.
  return isSvg(data.toString('utf8', 0, 4096))
}

export class SvgError extends Error {}

function unsafe(): never {
  throw new SvgError('SVG 不允许脚本、动画或外部资源')
}

function style(value: string) {
  // This deliberately allows only plain CSS and literal local url(#id) references.
  // Reject escapes, entities, comments, at-rules and CSS resource-loading functions.
  if (/[\\&@]|\/\*|\*\/|\b(?:image(?:-set)?|src|paint|element|expression)\s*\(/i.test(value)) unsafe()
  if (/\burl\s*\(/i.test(value.replace(reference, ''))) unsafe()
}

/** Reject active XML. Optionally prepare a separate rendering copy; preserve the source bytes. */
export async function validateSvg(data: Buffer, thumbnail = false) {
  if (data.length > MAX_EDITABLE_SVG) throw new SvgError('SVG 超过 24 MiB')
  let source: string
  try {
    source = decoder.decode(data)
  } catch {
    throw new SvgError('SVG 必须使用有效的 UTF-8 编码')
  }
  if (!isSvg(source) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(source) || active.test(source))
    unsafe()
  const stack: string[] = []
  const tokens = new RegExp(elements)
  const attrs = new RegExp(attributes)
  const replacements: { start: number; end: number; key: string; bytes: Buffer }[] = []
  let offset = 0,
    nodes = 0,
    embeddedPixels = 0,
    images = 0
  while (offset < source.length) {
    const match = tokens.exec(source)
    if (!match) unsafe()
    const token = match[0]
    const tokenStart = offset
    offset = tokens.lastIndex
    if (token.startsWith('<!--')) {
      if (stack.at(-1) === 'style') unsafe()
      continue
    }
    if (token.startsWith('<?xml')) {
      if (
        offset !== token.length ||
        !/^<\?xml\s+version\s*=\s*(['"])1\.0\1(?:\s+encoding\s*=\s*(['"])UTF-8\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*\?>$/i.test(
          token,
        )
      )
        unsafe()
      continue
    }
    if (!token.startsWith('<')) {
      if (!stack.length && token.trim()) unsafe()
      if (stack.at(-1) === 'style') style(token)
      continue
    }
    const tag = /^<\/?([\w-]+)/.exec(token)![1]
    if (token[1] === '/') {
      if (!/^<\/[\w-]+\s*>$/.test(token) || stack.pop() !== tag) unsafe()
      continue
    }
    if (stack.at(-1) === 'style') unsafe()
    if (!tags.has(tag) || (!stack.length && (nodes || tag !== 'svg'))) unsafe()
    if (++nodes > 50_000 || stack.length > 64) throw new SvgError('SVG 结构超过处理上限')
    attrs.lastIndex = tag.length + 1
    const seen = new Set<string>()
    for (let entry = attrs.exec(token); entry; entry = attrs.exec(token)) {
      const [, key, double, single] = entry
      const value = double ?? single
      if (seen.has(key) || /^on/i.test(key)) unsafe()
      seen.add(key)
      if (key === 'href' || key === 'xlink:href') {
        if (local.test(value)) continue
        const bitmap = tag === 'image' && embedded.exec(value)
        if (!bitmap || ++images > 64) unsafe()
        const encoded = bitmap[2].replace(/\s/g, '')
        if (!/^[A-Za-z\d+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) unsafe()
        const bytes = Buffer.from(encoded, 'base64')
        const magic =
          bitmap[1] === 'png'
            ? bytes.toString('hex', 0, 8) === '89504e470d0a1a0a'
            : bitmap[1] === 'jpeg'
              ? bytes.toString('hex', 0, 3) === 'ffd8ff'
              : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        if (!magic) unsafe()
        const meta = await sharp(bytes, { limitInputPixels: maxPixels })
          .metadata()
          .catch(() => unsafe())
        embeddedPixels += meta.width * meta.height
        if (meta.format !== bitmap[1] || (meta.pages ?? 1) !== 1 || embeddedPixels > maxPixels) unsafe()
        if (thumbnail && value.length > 6 * 1024 * 1024) {
          // libxml caps a single attribute near 10 MB. Never enable its unlimited
          // mode: shrink only the embedded bitmap used by our 512px thumbnail.
          replacements.push({
            start: tokenStart + entry.index,
            end: tokenStart + attrs.lastIndex,
            key,
            bytes,
          })
        }
      } else if (key === 'xmlns' || key === 'xmlns:xlink') {
        if (value !== (key === 'xmlns' ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xlink'))
          unsafe()
      } else {
        if (key.includes(':') && key !== 'xml:space' && key !== 'xml:lang') unsafe()
        style(value)
      }
    }
    if (!token.endsWith('/>')) stack.push(tag)
  }
  if (stack.length || !nodes) unsafe()
  if (!replacements.length) return data
  const result: string[] = []
  let from = 0
  for (const { start, end, key, bytes } of replacements) {
    const resized = await sharp(bytes, { limitInputPixels: maxPixels, failOn: 'error' })
      .timeout({ seconds: 15 })
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
    result.push(source.slice(from, start), ` ${key}="data:image/png;base64,${resized.toString('base64')}"`)
    from = end
  }
  result.push(source.slice(from))
  return Buffer.from(result.join(''))
}
