// Browser and offline Agent exports use the same PSD v1, RGB/8 writer.
// Each layer stores straight-alpha planar pixels.
// The merged image stores white-matted RGB plus its own transparency channel.
export const PSD_MAX_SIDE = 8192
export const PSD_MAX_DOCUMENT_PIXELS = 32_000_000
export const PSD_MAX_TOTAL_PIXELS = 48_000_000
export const PSD_MAX_LAYERS = 512

type Rgba = Uint8Array | Uint8ClampedArray

type RasterLayer = {
  name: string
  hidden?: boolean
  left: number
  top: number
  width: number
  height: number
  rgba: Rgba
}

function block(size: number, write: (view: DataView, bytes: Uint8Array<ArrayBuffer>) => void) {
  const bytes = new Uint8Array(size)
  write(new DataView(bytes.buffer), bytes)
  return bytes
}

function ascii(bytes: Uint8Array, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i)
}

function alphaBounds({ width, height, rgba }: RasterLayer) {
  let x0 = width,
    y0 = height,
    x1 = 0,
    y1 = 0
  for (let y = 0, a = 3; y < height; y++) {
    for (let x = 0; x < width; x++, a += 4) {
      if (rgba[a] === 0) continue
      if (x < x0) x0 = x
      if (x >= x1) x1 = x + 1
      if (y < y0) y0 = y
      y1 = y + 1
    }
  }
  // Keep purposefully empty layers as editable transparent layers, too.
  return x1 ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 1, y1: 1 }
}

function layerRecord(layer: RasterLayer, x0: number, y0: number, x1: number, y1: number) {
  const name = layer.name.replaceAll('\0', '').trim() || '未命名图层'
  const legacy = name.replace(/[^\x20-\x7e]/gu, '?').slice(0, 255)
  const pascalSize = Math.ceil((legacy.length + 1) / 4) * 4
  const unicodeSize = 4 + name.length * 2
  const extraSize = 8 + pascalSize + 12 + unicodeSize
  const length = 2 + (x1 - x0) * (y1 - y0)
  return block(58 + extraSize, (view, bytes) => {
    view.setInt32(0, layer.top + y0)
    view.setInt32(4, layer.left + x0)
    view.setInt32(8, layer.top + y1)
    view.setInt32(12, layer.left + x1)
    view.setUint16(16, 4)
    for (const [n, id] of [0, 1, 2, -1].entries()) {
      view.setInt16(18 + 6 * n, id)
      view.setUint32(20 + 6 * n, length)
    }
    ascii(bytes, 42, '8BIMnorm')
    bytes[50] = 255 // opacity; clipping and filler remain zero
    bytes[52] = layer.hidden ? 2 : 0 // bit 1 is set for invisible layers
    view.setUint32(54, extraSize)
    // Empty layer mask / blending ranges (two 32-bit lengths) precede the names.
    bytes[66] = legacy.length
    ascii(bytes, 67, legacy)
    const tag = 66 + pascalSize
    ascii(bytes, tag, '8BIMluni')
    view.setUint32(tag + 8, unicodeSize)
    view.setUint32(tag + 12, name.length) // UTF-16 code units, including surrogate pairs
    for (let i = 0; i < name.length; i++) view.setUint16(tag + 16 + i * 2, name.charCodeAt(i))
  })
}

export class PsdWriter {
  #layers: { record: Uint8Array<ArrayBuffer>; channels: Blob }[] = []
  #pixels: number
  #width: number
  #height: number

  constructor(width: number, height: number) {
    if (
      ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= PSD_MAX_SIDE) ||
      width * height > PSD_MAX_DOCUMENT_PIXELS
    )
      throw Error('PSD 画布过大，请缩小选区')
    this.#width = width
    this.#height = height
    this.#pixels = width * height
  }

  addLayer(layer: RasterLayer) {
    const { width, height, rgba, left, top } = layer
    if (this.#layers.length >= PSD_MAX_LAYERS) throw Error('PSD 图层太多，请分批导出')
    if (
      ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= PSD_MAX_SIDE) ||
      ![left, top].every((n) => Number.isInteger(n) && Math.abs(n) <= 2 ** 30) ||
      width * height > PSD_MAX_DOCUMENT_PIXELS ||
      rgba.length !== width * height * 4
    )
      throw Error('PSD 图层的像素或尺寸无效')
    const { x0, y0, x1, y1 } = alphaBounds(layer)
    const pixels = (x1 - x0) * (y1 - y0)
    if (this.#pixels + pixels > PSD_MAX_TOTAL_PIXELS) throw Error('PSD 文件过大，请减少图层或分批导出')
    const stride = pixels + 2
    const channels = new Uint8Array(4 * stride)
    // Each plane starts with its own two-byte compression value (0 = raw).
    for (let y = y0, n = 2; y < y1; y++) {
      for (let x = x0, p = (y * width + x0) * 4; x < x1; x++, n++, p += 4) {
        channels[n] = rgba[p]
        channels[n + stride] = rgba[p + 1]
        channels[n + 2 * stride] = rgba[p + 2]
        channels[n + 3 * stride] = rgba[p + 3]
      }
    }
    // Use immutable slices so finishing the document needn't copy every layer again.
    this.#layers.push({ record: layerRecord(layer, x0, y0, x1, y1), channels: new Blob([channels]) })
    this.#pixels += pixels
  }

  finish(merged: Rgba) {
    const pixels = this.#width * this.#height
    if (!this.#layers.length || merged.length !== pixels * 4) throw Error('PSD 缺少图层或合成预览')
    const layerLength =
      2 + this.#layers.reduce((sum, { record, channels }) => sum + record.length + channels.size, 0)
    const pad = layerLength % 2
    const header = block(44, (view, bytes) => {
      ascii(bytes, 0, '8BPS')
      view.setUint16(4, 1) // PSD, not PSB
      view.setUint16(12, 4) // RGB and merged transparency
      view.setUint32(14, this.#height)
      view.setUint32(18, this.#width)
      view.setUint16(22, 8)
      view.setUint16(24, 3) // RGB color mode
      // Color mode data and image resources are empty.
      view.setUint32(34, 8 + layerLength + pad) // layer/mask section, including global mask length
      view.setUint32(38, layerLength + pad)
      view.setInt16(42, -this.#layers.length) // negative count flags the merged transparency channel
    })
    const composite = new Uint8Array(2 + pixels * 4)
    for (let n = 2, p = 0; p < merged.length; n++, p += 4) {
      const a = merged[p + 3]
      composite[n] = 255 - Math.round(((255 - merged[p]) * a) / 255)
      composite[n + pixels] = 255 - Math.round(((255 - merged[p + 1]) * a) / 255)
      composite[n + 2 * pixels] = 255 - Math.round(((255 - merged[p + 2]) * a) / 255)
      composite[n + 3 * pixels] = a
    }
    // PSD records and their channel data both use stack order (bottom first).
    const blob = new Blob(
      [
        header,
        ...this.#layers.map((i) => i.record),
        ...this.#layers.map((i) => i.channels),
        new Uint8Array(pad + 4),
        composite,
      ],
      { type: 'image/vnd.adobe.photoshop' },
    )
    this.#layers.length = 0
    return blob
  }
}
