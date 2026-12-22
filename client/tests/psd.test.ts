import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PsdWriter } from '../src/psd.ts'

test('PSD v1: independently parse Unicode, stack order, hidden/empty layers, channels, and merged alpha', async () => {
  const writer = new PsdWriter(3, 2)
  const red = [240, 0, 0, 255],
    blue = [0, 0, 255, 255],
    half = [100, 50, 200, 128],
    green = [0, 230, 0, 255],
    clear = [0, 0, 0, 0]
  writer.addLayer({ name: '底层', left: 0, top: 0, width: 2, height: 1, rgba: Uint8Array.of(...red, ...red) })
  writer.addLayer({
    name: '蓝色😀',
    left: 0,
    top: 0,
    width: 3,
    height: 1,
    rgba: Uint8Array.of(...clear, ...blue, ...half),
  })
  writer.addLayer({
    name: '隐形绿层',
    hidden: true,
    left: 1,
    top: 0,
    width: 1,
    height: 1,
    rgba: Uint8Array.of(...green),
  })
  writer.addLayer({
    name: '空白',
    left: 1,
    top: 1,
    width: 2,
    height: 1,
    rgba: Uint8Array.of(...clear, ...clear),
  })
  const psd = writer.finish(Uint8Array.of(...red, ...blue, ...half, ...clear, ...clear, ...clear))
  assert.equal(psd.type, 'image/vnd.adobe.photoshop')

  const file = Buffer.from(await psd.arrayBuffer())
  assert.equal(file.subarray(0, 4).toString(), '8BPS')
  assert.equal(file.readUInt16BE(4), 1)
  assert.deepEqual([...file.subarray(6, 12)], [0, 0, 0, 0, 0, 0])
  assert.equal(file.readUInt16BE(12), 4)
  assert.deepEqual([file.readUInt32BE(18), file.readUInt32BE(14)], [3, 2])
  assert.deepEqual([file.readUInt16BE(22), file.readUInt16BE(24)], [8, 3])

  const maskOffset = 26 + 4 + file.readUInt32BE(26)
  const layerOffset = maskOffset + 4 + file.readUInt32BE(maskOffset)
  const previewOffset = layerOffset + 4 + file.readUInt32BE(layerOffset)
  const infoEnd = layerOffset + 8 + file.readUInt32BE(layerOffset + 4)
  assert.equal(file.readInt16BE(layerOffset + 8), -4)

  const records = []
  let p = layerOffset + 10
  while (records.length < 4) {
    const box = [0, 4, 8, 12].map((offset) => file.readInt32BE(p + offset))
    p += 16
    const channels = []
    const channelCount = file.readUInt16BE(p)
    p += 2
    for (let i = 0; i < channelCount; i++, p += 6)
      channels.push([file.readInt16BE(p), file.readUInt32BE(p + 2)])
    assert.equal(file.toString('ascii', p, p + 8), '8BIMnorm')
    assert.equal(file[p + 8], 255)
    const hidden = !!(file[p + 10] & 2)
    const extra = file.readUInt32BE(p + 12)
    p += 16
    const tag = p + 8 + Math.ceil((1 + file[p + 8]) / 4) * 4
    assert.equal(file.toString('ascii', tag, tag + 8), '8BIMluni')
    const nameUnits = file.readUInt32BE(tag + 12)
    assert.equal(file.readUInt32BE(tag + 8), 4 + nameUnits * 2)
    const name = new TextDecoder('utf-16be').decode(file.subarray(tag + 16, tag + 16 + nameUnits * 2))
    records.push({ name, box, hidden, channels })
    p += extra
  }
  assert.deepEqual(
    records.map(({ name, box, hidden }) => [name, box, hidden]),
    [
      ['底层', [0, 0, 1, 2], false],
      ['蓝色😀', [0, 1, 1, 3], false], // transparent left pixel cropped; offset retained
      ['隐形绿层', [0, 1, 1, 2], true],
      ['空白', [1, 1, 2, 2], false],
    ],
  )
  const planes = records.map(({ channels }) =>
    channels.map(([id, size]) => {
      assert.equal(file.readUInt16BE(p), 0)
      const bytes = [...file.subarray(p + 2, p + size)]
      p += size
      return [id, bytes]
    }),
  )
  assert.deepEqual(planes, [
    [
      [0, [240, 240]],
      [1, [0, 0]],
      [2, [0, 0]],
      [-1, [255, 255]],
    ],
    [
      [0, [0, 100]],
      [1, [0, 50]],
      [2, [255, 200]],
      [-1, [255, 128]],
    ],
    [
      [0, [0]],
      [1, [230]],
      [2, [0]],
      [-1, [255]],
    ],
    [
      [0, [0]],
      [1, [0]],
      [2, [0]],
      [-1, [0]],
    ],
  ])
  assert.equal(p, infoEnd)
  assert.equal(file.readUInt32BE(infoEnd), 0)
  assert.equal(previewOffset, infoEnd + 4)
  assert.equal(file.readUInt16BE(previewOffset), 0)
  assert.deepEqual(
    [...file.subarray(previewOffset + 2)],
    [
      240,
      0,
      177,
      255,
      255,
      255, // R, white matte under partial alpha
      0,
      0,
      152,
      255,
      255,
      255, // G
      0,
      255,
      227,
      255,
      255,
      255, // B
      255,
      255,
      128,
      0,
      0,
      0, // A
    ],
  )
})

test('reject oversized canvases and invalid or missing layer pixels before writing a PSD', () => {
  assert.throws(() => new PsdWriter(8193, 1), /画布过大/)
  assert.throws(() => new PsdWriter(8192, 8192), /画布过大/)
  const writer = new PsdWriter(1, 1)
  assert.throws(() => writer.finish(new Uint8Array(4)), /缺少图层/)
  assert.throws(
    () => writer.addLayer({ name: '坏图层', left: 0, top: 0, width: 1, height: 1, rgba: new Uint8Array(3) }),
    /尺寸无效/,
  )
})
