import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import type { Asset, RenderArgs } from './render.ts'

// An offline printmaker, not a prompt-to-image model. All shapes, colours and SVG
// attributes are local; prompt text is never interpolated into the SVG document.
const inks = [
  // sky, mid-sky, horizon, disc, far ridges → near shore, water, deep water, black
  [
    '192342',
    '46588c',
    'c4acbe',
    'fff8d6',
    '9090b5',
    '5a6895',
    '364d79',
    '1f3659',
    '8eaac3',
    '324c78',
    '101c37',
  ],
  [
    '9d4051',
    'f57e51',
    'ffdfa5',
    'fff6c7',
    'de8d62',
    'b25c52',
    '794253',
    '482d43',
    'ffc581',
    'b65d56',
    '251d32',
  ],
  [
    '4985aa',
    'bddcdf',
    'fff1d2',
    'fffdea',
    '96b7c7',
    '6994aa',
    '416981',
    '21445e',
    'c3dada',
    '56889e',
    '122d45',
  ],
  [
    '488e89',
    'ccdcb0',
    'ffecbf',
    'ff7553',
    '9cbbae',
    '659897',
    '306c72',
    '20515b',
    'd7ddac',
    '4b9290',
    '0e3441',
  ],
  [
    '747ab2',
    'ffb4af',
    'ffe6bc',
    'f75d65',
    'deb2ae',
    'ac819d',
    '715b88',
    '493c68',
    'ffd7ba',
    'af7392',
    '262342',
  ],
  [
    '35707d',
    'f5b961',
    'ffe2a1',
    'fff5c8',
    'bf9e76',
    '8a7168',
    '475866',
    '283c4c',
    'ffda87',
    'aa7463',
    '142c3b',
  ],
]
const themes = [
  /月|夜|星|night|moon|star/i,
  /夕|落日|橙|暖|晚霞|黄昏|sunset|warm|dusk/i,
  /雪|冰|冬|冷|snow|winter|ice|cold/i,
  /绿|青|森林|松林|forest|green|jade/i,
  /粉|樱|桃|pink|cherry/i,
  /金|秋|gold|autumn/i,
]

// Auto preserves the original renderer's 1:1 samples and Lanczos3 filtering.
// Quality never changes the output size; even high stays within 3072 × 3072.
function sampling({ quality }: RenderArgs['input']) {
  switch (quality) {
    case 'low':
      return { factor: 0.5, kernel: sharp.kernel.linear, lossy: 66 }
    case 'medium':
      return { factor: 0.875, kernel: sharp.kernel.cubic, lossy: 84 }
    case 'high':
      return { factor: 1.5, kernel: sharp.kernel.mks2021, lossy: 96 }
    default:
      return { factor: 1, kernel: sharp.kernel.lanczos3, lossy: 92 }
  }
}

function randomSource(prompt: string, index: number) {
  let seed = createHash('sha256').update(`${prompt}\0${index}`).digest().readUInt32LE(0) || 1
  return () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 4294967296
  }
}

const n = (a: number) => Math.round(a * 10) / 10
const xy = (x: number, y: number) => `${n(x)},${n(y)}`

// Layered one-dimensional value noise gives the distant terrain large sweeping
// profiles as well as the small, broken edges of a carved block.
function terrain(rng: () => number) {
  const octaves = [4, 9, 21, 47, 109, 257, 587].map((count) =>
    Array.from({ length: count + 1 }, () => rng() - 0.5),
  )
  return (t: number) =>
    octaves.reduce((sum, values, i) => {
      const pos = t * (values.length - 1),
        a = Math.floor(pos),
        f = pos - a
      return sum + (values[a] + ((values[a + 1] ?? values[a]) - values[a]) * f) * 0.56 ** i
    }, 0)
}

function print(
  width: number,
  height: number,
  prompt: string,
  rng: () => number,
  cutout: boolean,
  factor: number,
) {
  const match = themes.findIndex((re) => re.test(prompt))
  const palette = match < 0 ? Math.floor(rng() * inks.length) : match
  const [sky, peach, fog, disc, far, middle, land, pine, lake, deep, black] = inks[palette].map(
    (hex) => '#' + hex,
  )
  const scale = Math.max(width, height) / 1024
  const w = width / scale,
    h = height / scale,
    d = Math.min(w, h)
  const zoom = /近景|特写|close.?up/i.test(prompt)
    ? 1.32
    : /远景|全景|广角|panorama|wide/i.test(prompt)
      ? 0.69
      : 1
  const horizon = h * (0.62 + rng() * 0.075 - (zoom - 1) * 0.16)
  const sx = w * (0.27 + rng() * 0.46),
    sy = h * (0.225 + rng() * 0.113),
    radius = d * (0.087 + rng() * 0.065) * zoom
  const left = sx > w / 2
  // Integer sample bounds avoid a translucent border on odd-sized canvases.
  const sw = Math.round(width * factor),
    sh = Math.round(height * factor)
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">`,
  ]
  function fade(id: string, a: string, b: string, mid?: string) {
    svg.push(
      `<linearGradient id="${id}" x2="0" y2="1"><stop stop-color="${a}"/>`,
      mid ? `<stop offset=".58" stop-color="${mid}"/>` : '',
      `<stop offset="1" stop-color="${b}"/></linearGradient>`,
    )
    return `url(#${id})`
  }
  function path(data: string, ink: string, alpha = 1) {
    svg.push(`<path d="${data}" fill="${ink}" opacity="${alpha}"/>`)
  }
  function circle(x: number, y: number, r: number, color: string, a: number) {
    svg.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" opacity="${a}"/>`)
  }
  function fleck(x: number, y: number, length: number, size: number) {
    return `M${xy(x - length, y)}l${xy(length * 0.83, -size)} ${xy(length * 1.17, size)} ${xy(-length, size * 0.5)}Z`
  }
  // Omit the atmospheric layers at source, not with chroma keying. Consume the
  // same random sequence so switching the sky off does not move the landscape.
  if (!cutout) path(`M0 0H${w}V${horizon + 1}H0Z`, fade('sky', sky, fog, peach))
  if (palette === 0) {
    for (let i = 0; i < 130; i++) {
      const x = w * rng(),
        y = h * rng() * 0.39,
        r = d * (0.0004 + 0.00135 * rng()),
        a = 0.3 + 0.65 * rng()
      if (!cutout) circle(x, y, r, disc, a)
    }
  }
  if (!cutout) for (let i = 6; i > 0; i--) circle(sx, sy, radius * (1 + i ** 1.45 * 0.15), disc, 0.032)
  circle(sx, sy, radius, disc, 1)
  // Wind streaks are assembled from clusters of irregular paper-thin strokes.
  for (let i = 0; i < 24; i++) {
    const x = rng() * w,
      y = (0.09 + rng() * 0.41) * h
    let cloud = ''
    for (let j = 0; j < 12; j++)
      cloud += fleck(
        x + (rng() - 0.5) * d * 0.3,
        y + (rng() - 0.5) * d * 0.024,
        d * (0.02 + rng() * 0.16),
        d * (0.001 + rng() * 0.004),
      )
    const opacity = 0.08 + 0.16 * rng()
    if (!cutout) path(cloud, fog, opacity)
  }
  // Three ridgelines, each fading into warm valley mist. One has exposed rock
  // facets on the sunward face, cut from the same outline as the silhouette.
  for (const [k, color] of [far, middle, land].entries()) {
    const noise = terrain(rng),
      side = (k % 2 === 0) === left
    const ridge = Array.from({ length: 541 }, (_, i) => {
      const t = i / 540,
        slope = side ? 1 - t : t
      const rise = 0.145 - k * 0.06 + slope ** 1.7 * (0.115 + k * 0.02) + noise(t) * (0.185 - k * 0.018)
      return horizon - h * Math.max(0.01, rise)
    })
    const fill = fade('ridge' + k, color, k === 2 ? middle : fog, color)
    let outline = `M0,${horizon + 0.5}`
    ridge.forEach((y, i) => {
      outline += 'L' + xy((w * i) / 540, y)
    })
    path(outline + `V${horizon + 0.5}Z`, fill)
    let facets = ''
    for (let i = 3; i < 537; i++) {
      const x = (w * i) / 540,
        dir = x > sx ? -1 : 1,
        y = ridge[i]
      if (ridge[i + dir] <= y || rng() < 0.22) continue
      const len = (0.015 + rng() ** 2 * 0.121) * (horizon - y)
      facets += `M${xy(x, y)}L${xy((w * (i + dir)) / 540, ridge[i + dir])}L${xy(x + dir * len * 0.6, y + len)}Z`
    }
    if (facets) path(facets, fog, palette === 2 && k === 0 ? 0.7 : 0.22)
  }
  path(`M0 ${horizon}H${w}V${h}H0Z`, fade('water', lake, deep))
  // Reflection broadens toward the viewer; alternate dark ripples and gilded cuts.
  for (let band = 0; band < 5; band++) {
    let ripples = ''
    for (let i = 0; i < 330; i++) {
      const f = rng() ** 1.5,
        depth = 0.2 + f
      const x =
        band < 3 ? w * rng() : sx + (rng() + rng() - 1) * radius * (band === 4 ? 0.64 : 1.6) * (0.7 + depth)
      ripples += fleck(
        x,
        horizon + f * (h - horizon),
        d * (0.005 + rng() ** 2 * 0.073) * depth,
        d * (0.00045 + 0.0028 * rng()) * depth,
      )
    }
    path(ripples, [land, pine, fog, disc, disc][band], [0.18, 0.13, 0.25, 0.42, 0.84][band])
  }
  for (let k = 0; k < 3; k++) {
    const fromLeft = k % 2 === 0 ? left : !left
    const x = (t: number) => (fromLeft ? t : w - t)
    const noise = terrain(rng),
      span = w * (0.62 - 0.15 * k + rng() * 0.12)
    const base = horizon + h * (0.012 + 0.018 * k ** 2)
    let coast = `M${xy(x(0), base)}`
    for (let j = 0; j <= 460; j++) {
      const t = j / 460,
        y = base - Math.max(0.002, (0.12 + k * 0.013 + noise(t) * 0.11) * (1 - t) ** 0.8) * h
      coast += `L${xy(x(t * span), y)}`
      if (rng() < 0.45) coast += `l${xy(0.6, -rng() * d * 0.019 * (1 - t))}`
    }
    path(coast + `L${xy(x(span), base)}Z`, [land, pine, black][k])
    let edge = ''
    for (let i = 0; i < 85; i++)
      edge += fleck(x(rng() * span), base + h * rng() ** 3 * 0.023, d * rng() * 0.06, d * rng() * 0.003)
    path(edge, pine, 0.64)
  }
  // A small lateen sail and its broken reflection give the inlet a sense of scale.
  const bx = (0.4 + 0.21 * rng()) * w,
    by = horizon + (h - horizon) * (0.33 + 0.17 * rng()),
    b = d * (0.047 + 0.035 * rng()) * zoom
  svg.push(`<g transform="translate(${bx} ${by}) scale(${b / 50})">`)
  path('M-23,-5Q-8,-2 23,-6L16,0H-15ZM-2,-4L-1,-53L0,-4Z', black)
  path('M1,-50Q13,-32 19,-10L1,-8Z', '#fff1d0')
  path('M-4,-40L-20,-9L-4,-9Z', fog)
  path('M-26,2H24L5,4ZM-15,7H13L4,9ZM-7,13H10L0,15Z', black, 0.57)
  svg.push('</g>')
  const flockX = w * (left ? 0.32 : 0.68),
    flockY = h * (0.15 + rng() * 0.1)
  for (let i = 0; i < 7; i++) {
    const size = d * (0.00038 + rng() * 0.00075)
    svg.push(
      `<g transform="translate(${flockX + d * (rng() - 0.5) * 0.34} ${flockY + d * (rng() - 0.5) * 0.12}) rotate(${rng() * 32 - 16}) scale(${size})">`,
    )
    path('M-15,-5Q-7,-6 0,0Q7,-8 16,-7Q7,-5 0,4Q-6,-3 -15,-5Z', black)
    svg.push('</g>')
  }
  // Broken branches, not a repeated triangle stamp. The taper and lean vary by tree.
  function fir(x: number, y: number, size: number, lean: number) {
    const trunk = (t: number) => x + lean * (1 - t) * size
    let tree = `M${xy(x - 0.011 * size, y)}L${xy(trunk(0), y - size)}L${xy(x + 0.012 * size, y)}Z`
    for (let i = 1; i < 29; i++) {
      const t = i / 34,
        tx = trunk(t),
        ty = y - (1 - t) * size
      const end = size * (0.018 + t ** 0.8 * 0.14) * (0.42 + 0.77 * rng()) * (i % 2 ? 1 : -1)
      tree += `M${xy(tx, ty)}`
      for (let j = 1; j <= 9; j++)
        tree += `L${xy(tx + (end * j) / 9, ty + size * (0.006 * j - rng() * 0.039))}`
      for (let j = 9; j >= 0; j--)
        tree += `L${xy(tx + (end * j) / 9, ty + size * (0.004 * j + rng() * 0.05 + 0.02))}`
      tree += 'Z'
    }
    path(tree, black)
  }
  const edge = terrain(rng)
  const bank = (t: number) =>
    h * (0.84 + 0.18 * Math.sin(Math.PI * t) + 0.044 * edge(t) + 0.085 * (left ? t : 1 - t))
  let shore = `M0,${h}`
  for (let j = 0; j <= 360; j++) shore += `L${xy((w * j) / 360, bank(j / 360))}`
  path(shore + `V${h}Z`, black)
  for (let i = 0; i < 24; i++) {
    const near = i < 15,
      t = i === 0 ? 0.078 : rng() * (near ? 0.31 : 0.19)
    const pos = near === left ? t : 1 - t
    const size =
      d * (i === 0 ? 0.34 + rng() * 0.096 : (0.082 + rng() ** 2 * (near ? 0.27 : 0.16)) * (1 - t * 2.5))
    fir(w * pos, bank(pos) + 0.018 * d, size, (rng() - 0.5) * 0.21)
  }
  return Buffer.from(svg.join('') + '</svg>')
}

function canvasSize(ratio: string, limit: number) {
  const [x, y] = (ratio === 'auto' ? '3:2' : ratio).split(':').map(Number)
  const scale = limit / Math.max(x, y)
  return { width: Math.round(x * scale), height: Math.round(y * scale) }
}

async function contactSheet({ refs, input, signal }: RenderArgs, limit: number) {
  const { width, height } = canvasSize(input.ratio, limit)
  const { kernel } = sampling(input)
  const gap = Math.round(Math.min(width, height) / 48)
  // Maximise geometric mean fit so a single large image cannot crowd out the others.
  const layouts = refs.map((_, i) => {
    const cols = i + 1,
      rows = Math.ceil(refs.length / cols)
    const w = Math.floor((width - gap * (cols + 1)) / cols)
    const h = Math.floor((height - gap * (rows + 1)) / rows)
    const score = refs.reduce((sum, { meta }) => sum + Math.log(Math.min(w / meta.width, h / meta.height)), 0)
    return { cols, rows, w, h, score }
  })
  const { cols, rows, w, h } = layouts.sort(
    (a, b) => b.score - a.score || a.rows * a.cols - b.rows * b.cols || b.cols - a.cols,
  )[0]
  const tiles: sharp.OverlayOptions[] = []
  // Decode sequentially: keep only the resized pixels, never eight full-size rasters.
  for (const [i, ref] of refs.entries()) {
    signal.throwIfAborted()
    const { data, info } = await sharp(ref.data, { limitInputPixels: 64 * 1024 * 1024 })
      .autoOrient()
      .resize(w, h, { fit: 'inside', kernel, fastShrinkOnLoad: input.quality !== 'high' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const row = Math.floor(i / cols),
      inRow = Math.min(cols, refs.length - row * cols)
    const cx = width / 2 + ((i % cols) - (inRow - 1) / 2) * (w + gap)
    const cy = height / 2 + (row - (rows - 1) / 2) * (h + gap)
    tiles.push({
      input: data,
      raw: { width: info.width, height: info.height, channels: info.channels },
      left: Math.round(cx - info.width / 2),
      top: Math.round(cy - info.height / 2),
    })
  }
  return sharp({
    create: {
      width,
      height,
      channels: input.transparent ? 4 : 3,
      background: input.transparent ? '#00000000' : '#f1f2f4',
    },
  }).composite(tiles)
}

async function landscape(args: RenderArgs, limit: number, rng: () => number) {
  const { width, height } = canvasSize(args.input.ratio, limit)
  const { factor, kernel } = sampling(args.input)
  const cutout = !!args.input.transparent
  const svg = print(width, height, args.input.prompt, rng, cutout, factor)
  const plate = sharp(svg)
  if (!cutout) plate.removeAlpha()
  // Rasterise before resizing: libvips otherwise renders the SVG directly at
  // output size, silently discarding the sampling differences between tiers.
  const { data, info } = await plate.raw().toBuffer({ resolveWithObject: true })
  args.signal.throwIfAborted()
  const { channels } = info
  const pixels =
    factor === 1
      ? data
      : await sharp(data, { raw: info }).resize(width, height, { fit: 'fill', kernel }).raw().toBuffer()
  // Correlated RGB grain reads like textured stock rather than coloured digital
  // noise. Never add grain to the alpha channel or the empty part of a cutout.
  for (let row = 0; row < height; row += 128) {
    await setImmediate(undefined, { signal: args.signal })
    const end = Math.min(height, row + 128) * width * channels
    for (let i = row * width * channels; i < end; i += channels) {
      const grain = Math.round((rng() + rng() - 1) * 16)
      if (cutout && !pixels[i + 3]) continue
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.max(0, Math.min(255, pixels[i + c] + grain))
    }
  }
  return sharp(pixels, { raw: { width, height, channels } })
}

async function localEdit(args: RenderArgs, limit: number, rng: () => number, selection?: Buffer) {
  const { prompt, action } = args.input
  const source = sharp(args.refs[0].data, { limitInputPixels: 64 * 1024 * 1024 }).autoOrient()
  const { kernel } = sampling(args.input)
  if (action === 'upscale')
    return source.resize(limit, limit, { fit: 'inside', kernel }).sharpen({ sigma: 0.65 })
  if (!selection) source.resize(limit, limit, { fit: 'inside', withoutEnlargement: true, kernel })
  const { data, info } = await source.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const raw = { width: info.width, height: info.height, channels: info.channels }
  const mono = /黑白|灰度|monochrome|gr[ae]y|black and white/i.test(prompt)
  const warm = /暖|橙|复古|怀旧|黄|warm|sepia|vintage/i.test(prompt)
  const cool = /冷|冰|蓝|blue|cool|cold/i.test(prompt)
  const brightness = /亮|bright/i.test(prompt) ? 1.19 : /暗|dark/i.test(prompt) ? 0.8 : 0.97 + 0.11 * rng()
  const hue = mono || warm || cool ? 0 : (rng() > 0.5 ? 1 : -1) * (19 + 58 * rng())
  const graded = sharp(data, { raw }).modulate({ hue, brightness, saturation: mono ? 0 : 1.16 })
  if (!mono && (warm || cool))
    graded.linear(warm ? [1.06, 0.97, 0.84, 1] : [0.84, 1, 1.08, 1], warm ? [8, 3, 0, 0] : [0, 2, 9, 0])
  // Sharp can move JPEG flattening ahead of the four-channel tone curve. Finish
  // grading the RGBA source first so the curve never runs against three bands.
  if (!selection && args.input.format !== 'jpeg') return graded
  const changed = await graded.raw().toBuffer()
  if (!selection) return sharp(changed, { raw })
  for (let i = 0; i < selection.length; i++) {
    if (selection[i]) for (let c = 0; c < 3; c++) data[4 * i + c] = changed[4 * i + c]
  }
  return sharp(data, { raw })
}

export async function preview(args: RenderArgs, selection?: Buffer): Promise<Asset[]> {
  const { input, refs, index, signal } = args
  const rng = randomSource(input.prompt, index)
  const limit = input.tier === '2K' ? 2048 : 1024
  let result: sharp.Sharp, mode: string
  if (refs.length > 1) {
    mode = '按顺序拼版'
    result = await contactSheet(args, limit)
  } else if (refs.length) {
    mode = input.action === 'upscale' ? '插值放大' : selection ? '选区调色' : '调色'
    result = await localEdit(args, limit, rng, selection)
  } else {
    mode = '风景版画'
    result = await landscape(args, limit, rng)
  }
  signal.throwIfAborted()
  if (input.format === 'jpeg') result.flatten({ background: '#ffffff' })
  const data = await result
    .toFormat(
      input.format,
      input.format === 'png' ? { compressionLevel: 4 } : { quality: sampling(input).lossy },
    )
    .toBuffer()
  return [{ name: `本地试绘 · ${mode} ${index + 1}.${input.format}`, data }]
}
