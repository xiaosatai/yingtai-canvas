import type { Item } from '../../shared/types.ts'
import { type Board, type Point, bounds } from './board.ts'
import { noteHeight } from './note-layout.ts'
import { uuid } from './uuid.ts'

type Options = {
  board: Board
  userId: string
  center: () => Point | undefined
  importFiles: (files: File[], at?: Point) => void | Promise<void>
  notify: (message: string) => void
  onPaste?: () => void
  blocked?: boolean
}

const flavor = 'application/x-yingtai-nodes'
const marker = '映台画板节点 · '
const maxItems = 3000
const MiB = 1024 * 1024
const imageHelp = '未读取到可用图片。请在 Photoshop 启用「导出剪贴板」后重新复制，或导入 PNG。'
// Only a random marker goes to the OS. No node, prompt, account or media data
// leaves this page. A workspace remount on a project switch keeps the snapshot.
let copied: { userId: string; token: string; items: Item[] } | undefined
let current: Options | undefined
const importing = new WeakSet<Board>()

function selection(board: Board) {
  const { selected, selectedRegion } = board.get()
  const ids = new Set(selected)
  // Layer order is the document order, not the order of Shift clicks.
  return board.items.filter(
    (i) => !i.hidden && (selectedRegion ? i.region?.id === selectedRegion : ids.has(i.id)),
  )
}

function uniqueGroups(ids: (string | undefined)[]) {
  const seen = new Set<string>()
  const groups = new Map<string, string>()
  for (const id of ids) {
    if (!id) continue
    if (seen.has(id) && !groups.has(id)) groups.set(id, uuid())
    seen.add(id)
  }
  return groups
}

export function cloneNodes(source: Item[]): Item[] {
  const items = structuredClone(source)
  const ids = new Map(items.map((i) => [i.id, uuid()]))
  const groups = uniqueGroups(items.map((i) => i.group))
  const regions = uniqueGroups(items.map((i) => i.region?.id))
  const internal = (links?: string[]) => links?.filter((id) => ids.has(id)).map((id) => ids.get(id)!)
  const missing = new Map<string, string>()
  for (const i of items) {
    i.id = ids.get(i.id)!
    i.inputs = internal(i.inputs)
    i.parents = internal(i.parents)
    i.mutedParents = internal(i.mutedParents)
    for (const m of i.mentions ?? []) {
      // Retain a broken mention as broken, even when the destination was itself
      // cloned from the source and happens to contain the old id.
      if (!ids.has(m.itemId) && !missing.has(m.itemId)) missing.set(m.itemId, uuid())
      m.itemId = ids.get(m.itemId) ?? missing.get(m.itemId)!
    }
    i.group = i.group ? groups.get(i.group) : undefined
    const region = i.region && regions.get(i.region.id)
    i.region = region && i.region ? { ...i.region, id: region, collapsed: false } : undefined
    i.locked = false
    // Copies are not additional outputs of a pending or historical job.
    delete i.task
    if (i.generation) delete i.generation.previous
  }
  return items
}

function place(options: Options, items: Item[]) {
  const { board, notify } = options
  if (items.length + board.items.length > maxItems) return notify('画板最多 3000 个元素，请减少粘贴数量')
  const box = bounds(items)
  const at = options.center() ?? { x: 0, y: 0 }
  const dx = at.x - box.x - box.w / 2,
    dy = at.y - box.y - box.h / 2
  // Repeated paste cascades instead of hiding a previous copy at the same point.
  const first = items[0]
  const occupied = new Set(board.items.map((i) => `${Math.round(i.x)},${Math.round(i.y)}`))
  let shift = 0
  while (occupied.has(`${Math.round(first.x + dx + shift)},${Math.round(first.y + dy + shift)}`)) shift += 36
  for (const i of items) {
    i.x += dx + shift
    i.y += dy + shift
    if (Math.max(Math.abs(i.x), Math.abs(i.y)) > 1e8) return notify('粘贴位置超出画板范围，请移近画板中心')
  }
  const all = [...board.items, ...items]
  const doc = board.get().doc
  const next = { ...doc, scene: { ...doc.scene, items: all } }
  if (new TextEncoder().encode(JSON.stringify(next)).length >= 2 * MiB - 128)
    return notify('粘贴后画板过大，请减少内容或新建画板')
  const links = items.some((i) => i.inputs?.length)
  board.edit(
    all,
    items.map((i) => i.id),
    links ? { links: true } : {},
  )
  options.onPaste?.()
  notify(`已粘贴 ${items.length} 个元素 · Ctrl + Z 撤销`)
}

// Chrome normally exposes CF_DIB as a PNG. For browsers that supply an actual
// DIB file, validate the bitmap header before wrapping it as a BMP for decoding.
export async function clipboardBitmap(file: Blob) {
  if (file.size > 129 * MiB) throw Error('剪贴板位图过大，请导出 PNG 后导入')
  const head = new DataView(await file.slice(0, 138).arrayBuffer())
  if (head.byteLength < 40) throw Error(imageHelp)
  const base = head.getUint16(0, true) === 0x4d42 ? 14 : 0
  if (head.byteLength < base + 40) throw Error(imageHelp)
  const size = head.getUint32(base, true)
  const w = head.getInt32(base + 4, true),
    h = Math.abs(head.getInt32(base + 8, true))
  const planes = head.getUint16(base + 12, true),
    depth = head.getUint16(base + 14, true)
  const compression = head.getUint32(base + 16, true)
  const palette = head.getUint32(base + 32, true)
  if (
    ![40, 52, 56, 108, 124].includes(size) ||
    w <= 0 ||
    !h ||
    w > 24576 ||
    h > 24576 ||
    w * h > 32 * MiB ||
    planes !== 1 ||
    ![24, 32].includes(depth) ||
    ![0, 3].includes(compression)
  )
    throw Error(imageHelp)
  const min = size + (size === 40 && compression === 3 ? 12 : 0) + palette * 4
  const offset = base ? head.getUint32(10, true) - base : min
  if (offset < min || offset + base + Math.ceil((w * depth) / 32) * 4 * h > file.size) throw Error(imageHelp)
  if (base) return file.slice(0, file.size, 'image/bmp')
  const header = new DataView(new ArrayBuffer(14))
  header.setUint16(0, 0x4d42, true)
  header.setUint32(2, 14 + file.size, true)
  header.setUint32(10, 14 + offset, true)
  return new Blob([header.buffer, file], { type: 'image/bmp' })
}

async function convertBitmap(file: File) {
  const bitmap = await createImageBitmap(await clipboardBitmap(file))
  const canvas = document.createElement('canvas')
  try {
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error(imageHelp)
    ctx.drawImage(bitmap, 0, 0)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw Error(imageHelp)
    return new File([png], (file.name.replace(/\.(?:bmp|dib)$/i, '') || '剪贴板') + '.png', {
      type: 'image/png',
    })
  } finally {
    bitmap.close()
    canvas.width = canvas.height = 0
  }
}

async function imageFile(file: File) {
  if (/^image\/(png|jpeg|webp)$/.test(file.type)) return file
  if (
    /^(?:image|application)\/(?:x-)?(?:ms-)?(?:bmp|dib|dibv5|bitmap)$/.test(file.type) ||
    /\.(bmp|dib)$/i.test(file.name)
  )
    return convertBitmap(file)
  // Some clipboard applications send a valid bitmap in an untyped file.
  if (!file.type || file.type === 'application/octet-stream' || file.type === 'image/jpg') {
    const b = new Uint8Array(await file.slice(0, 12).arrayBuffer())
    const tag = String.fromCharCode(...b)
    const mime = tag.startsWith('\x89PNG\r\n\x1a\n')
      ? 'image/png'
      : tag.startsWith('\xff\xd8\xff')
        ? 'image/jpeg'
        : tag.startsWith('RIFF') && tag.endsWith('WEBP')
          ? 'image/webp'
          : undefined
    if (mime) return new File([file], file.name || '剪贴板', { type: mime })
    return convertBitmap(file)
  }
  throw Error(imageHelp)
}

export function clipboardFiles(data: DataTransfer) {
  // Read within the event dispatch. `files` and `items` often expose the same
  // files with different File wrappers; consuming both would duplicate nodes.
  const files = Array.from(data.files ?? [])
  if (files.length) return files
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    try {
      const file = item.getAsFile()
      if (file) files.push(file)
    } catch {
      // A native app may expose a private item alongside a readable image.
    }
  }
  return files
}

async function pasteFiles({ board, userId, notify, center }: Options, files: File[]) {
  if (importing.has(board)) return notify('正在读取剪贴板图片，请稍候')
  if (files.length + board.items.length > maxItems) return notify('画板最多 3000 个元素，请减少粘贴数量')
  importing.add(board)
  try {
    const at = center()
    const images: File[] = []
    let failure = ''
    for (const file of files) {
      try {
        const image = await imageFile(file)
        if (image.size > 32 * MiB) failure = '单张图片不能超过 32 MiB'
        else images.push(image)
      } catch {
        failure = imageHelp
      }
      // Re-rendering the workspace re-installs listeners; switching boards or
      // opening a modal while decoding must not upload to a different context.
      if (
        current?.board !== board ||
        current.userId !== userId ||
        current.blocked ||
        document.querySelector('dialog[open]')
      )
        return
    }
    if (images.length) await current?.importFiles(images, at)
    if (failure && current?.board === board) notify(failure)
  } catch {
    if (current?.board === board) notify('图片粘贴失败，请重试或从文件导入')
  } finally {
    importing.delete(board)
  }
}

export function installClipboard(options: Options) {
  current = options
  const { board, userId, notify } = options
  if (copied?.userId !== userId) copied = undefined
  const skip = (event: ClipboardEvent) =>
    event.defaultPrevented ||
    options.blocked ||
    document.querySelector('dialog[open]') ||
    (event.target as Element | null)?.closest?.(
      'input, textarea, select, [contenteditable], [role="textbox"], [role="dialog"]',
    )
  function copy(event: ClipboardEvent) {
    if (skip(event) || window.getSelection()?.toString()) return
    const items = selection(board)
    if (!items.length) return
    event.preventDefault()
    copied = undefined
    try {
      const data = event.clipboardData
      if (!data) throw Error()
      const token = uuid()
      // Plain marker backs up browsers that discard custom clipboard types.
      data.setData('text/plain', marker + token)
      try {
        data.setData(flavor, token)
      } catch {
        /* Plain marker is sufficient. */
      }
      copied = { userId, token, items: structuredClone(items) }
      notify(`已复制 ${items.length} 个元素，可在本页其他画板粘贴`)
    } catch {
      notify('浏览器无法复制节点，可用 Ctrl + D 创建副本')
    }
  }
  function paste(event: ClipboardEvent) {
    if (skip(event)) return
    event.preventDefault()
    try {
      const data = event.clipboardData
      if (!data) return notify(imageHelp)
      const files = clipboardFiles(data)
      if (files.length) return void pasteFiles(options, files)
      const text = data.getData('text/plain').replace(/\r\n?/g, '\n')
      const marked = text.startsWith(marker) && /^[\da-f-]{36}$/i.test(text.slice(marker.length))
      let token = marked ? text.slice(marker.length) : ''
      if (!text && data.types?.includes(flavor)) token = data.getData(flavor)
      if (token) {
        if (!copied || copied.userId !== userId || copied.token !== token)
          return notify('节点剪贴板已失效，请在当前页面重新复制')
        place(options, cloneNodes(copied.items))
        return
      }
      if (!text.trim()) return notify(imageHelp)
      if (text.length > 4000) return notify('便签最多 4000 字，请分段粘贴')
      place(options, [
        {
          id: uuid(),
          x: 0,
          y: 0,
          w: 300,
          h: noteHeight(text, 300),
          name: text.trim().slice(0, 26),
          text,
        },
      ])
    } catch {
      notify('浏览器无法读取剪贴板，请重新复制或从文件导入图片')
    }
  }
  window.addEventListener('copy', copy)
  window.addEventListener('paste', paste)
  return () => {
    window.removeEventListener('copy', copy)
    window.removeEventListener('paste', paste)
    if (current === options) current = undefined
  }
}
