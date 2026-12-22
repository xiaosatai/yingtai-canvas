import { useMemo, useRef, useState } from 'react'
import type { Channel, Drawing, Recipe, User } from '../../shared/types.ts'
import { batchLimit, modelName } from '../../shared/image-options.ts'
import { Board, references } from './board.ts'
import {
  available,
  defaultKey,
  readDefault,
  restore,
  selectedChannel,
  settingsFor,
  snapshot,
  switchTo,
  waiting,
} from './drawing.ts'
import type { DrawingControls } from './DrawingOptions.tsx'

export function useDrawing(
  board: Board,
  user: User,
  channels: Channel[],
  allow8k: boolean,
  open: () => void,
  notify: (msg: string) => void,
  synced?: Drawing,
  saveDefault?: (drawing: Drawing) => Promise<unknown>,
) {
  const limits = { guest: user.role === 'guest', allow8k }
  const choices = useMemo(() => available(channels), [channels])
  const scene = board.get().doc.scene,
    group = board.selected,
    target = group.length === 1 ? group[0] : undefined
  const [preference, setPreference] = useState(() => synced ?? readDefault(user.id, choices, limits))
  const [text, setText] = useState('')
  const perModel = useRef(new Map<string, Drawing>())
  const saved = target?.drawing ?? scene.drawing ?? preference
  const current = selectedChannel(choices, saved)
  const photos = references(board.items, group).filter((i) => i.media).length
  const prompt = target ? ((target.draft ? target.prompt : target.composition) ?? '') : text
  const recipe = settingsFor(current, restore(saved, prompt), limits, photos)
  const locked = !!target?.locked
  function write(next: Recipe, c: Channel = current, editPrompt = false) {
    if (target?.video || target?.clip) return
    if (locked) return notify('请先解锁当前元素')
    if (next.prompt.length > 8000) return notify('描述最多 8000 字，请精简后再使用')
    const prepared = settingsFor(c, next, limits, photos)
    if (prepared.count < next.count) notify(`当前输出规格每批最多 ${prepared.count} 张，张数已调整`)
    const drawing = snapshot(c, prepared)
    if (!target) {
      if (editPrompt) setText(next.prompt)
      else board.change({ drawing })
      return
    }
    const patch = editPrompt
      ? target.draft
        ? { prompt: next.prompt }
        : { composition: next.prompt }
      : { drawing }
    board.change({ items: board.items.map((i) => (i.id === target.id ? { ...i, ...patch } : i)) })
  }
  function choose(c: Channel) {
    if (
      locked ||
      target?.video ||
      target?.clip ||
      current.id === c.id ||
      (c.modelType && c.modelType !== 'image')
    )
      return
    const key = (ch: Channel) => `${target?.id ?? 'board'}:${ch.id}`
    const stash = perModel.current
    stash.set(key(current), snapshot(current, recipe))
    if (stash.size > 120) stash.delete(stash.keys().next().value!)
    const prev = stash.get(key(c))
    const next = prev
      ? { ...restore(prev, prompt), count: recipe.count }
      : switchTo(c, current, recipe, limits, photos)
    if (next.quality === 'high' && (recipe.quality === 'xhigh' || recipe.quality === 'max'))
      notify(`${modelName(c)} 最高支持「高」，已切换到高画质`)
    if (current.kind !== 'gemini' && c.kind === 'gemini' && current.model !== c.model && !prev)
      next.format = 'png'
    write(next, c)
  }
  function defaults() {
    const drawing = snapshot(current, recipe)
    board.change({ drawing })
    setPreference(drawing)
    if (user.role !== 'guest' && saveDefault) {
      void saveDefault(drawing).then(
        () => notify('已设为本画板及账号新建画板的默认参数'),
        () => notify('本画板已应用，账号默认参数同步失败，请重试'),
      )
      return
    }
    try {
      localStorage.setItem(defaultKey(user.id), JSON.stringify(drawing))
    } catch {
      return notify('已设置当前画板，浏览器无法记住偏好')
    }
    notify('已设为本画板及此浏览器新画板的默认参数')
  }
  const drawing: DrawingControls = {
    current,
    choices,
    recipe,
    photos,
    limits,
    locked,
    choose,
    defaults,
    settings: open,
    change: (patch) => write({ ...recipe, ...patch }),
    scope: target ? (target.draft ? target.name : target.media ? '当前图片' : '当前文字') : '当前画板',
  }
  function reuse(r: Recipe) {
    const c = channels.find((i) => i.id === r.channel)
    if (r.video || !c || (c.modelType && c.modelType !== 'image') || waiting(c))
      return notify('原绘图模型已不可用，未替换或重新提交')
    const used = new Set<string>()
    for (const media of r.refs) {
      const item = board.items.find((i) => !i.hidden && !i.clip && i.media === media && !used.has(i.id))
      if (!item) return notify('原参考图已隐藏或移除，请恢复后再复用')
      used.add(item.id)
    }
    if (r.tier === '8K' && !limits.allow8k) return notify('当前服务器暂未开放原任务的 8K 档位')
    const prepared = settingsFor(c, r, limits, r.refs.length)
    if (r.count > batchLimit(prepared, limits.guest)) return notify('原任务张数超过当前可用上限')
    // A fresh input node avoids pulling in a source image’s own connections or modifying the original.
    return board.draft([...used], r.prompt, undefined, snapshot(c, prepared))
  }
  return { drawing, setPrompt: (next: Recipe) => write(next, current, true), reuse }
}
