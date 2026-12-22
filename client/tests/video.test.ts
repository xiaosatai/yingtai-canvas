import assert from 'node:assert/strict'
import test from 'node:test'
import type { Channel, Item, Job, Media } from '../../shared/types.ts'
import { videoDefaults, videoIssue, videoSpec, videoModels } from '../../shared/video.ts'
import { Board, inputError, references } from '../src/board.ts'
import { relatedFrames } from '../src/batch.ts'
import { jobCategory, matchesMedia, mediaCategory, settingsSummary } from '../src/drawing.ts'
import { mentionGroups } from '../src/mentions.ts'
import {
  historicVideoChannel,
  isVideoChannel,
  matchingVideoChannel,
  newlyConnectedVideoChannel,
  videoInput,
} from '../src/video-input.ts'

const channel: Channel = {
  id: 'wan',
  name: '视频',
  url: 'https://api.wukong.support/v1',
  kind: 'openai',
  model: 'happywan',
  modelType: 'video',
  shared: false,
}
const settings = videoDefaults(channel)
const box = { x: 0, y: 0, w: 320, h: 180 }
const one: Item = { ...box, id: 'a', name: '参考 A', media: 'sample-hills' }
const two: Item = { ...box, id: 'b', name: '参考 B', media: 'sample-sun', y: 300 }
const note: Item = {
  ...box,
  id: 'note',
  name: '镜头',
  text: '移向@图1',
  mentions: [{ start: 2, end: 5, itemId: 'a' }],
  y: 600,
}
const clip: Media = {
  id: 'movie',
  name: '成片.mp4',
  mime: 'video/mp4',
  width: 1920,
  height: 1080,
  created: 1,
}
const make = () =>
  new Board(
    { id: 'project', title: '视频', rev: 1, updated: 0, scene: { items: [one, two, note] } },
    async (p) => p,
  )

test('视频框只提交本框连线：文字自动改图号，图像按序，丢失和隐藏不静默减参', async () => {
  const board = make()
  const frame = board.draft(['b', 'note', 'a'], '慢推', undefined, undefined, settings)
  assert.equal(frame.drawing, undefined)
  const sources = references(board.items, [frame])
  const input = videoInput(frame, settings, sources, channel)
  assert.equal(input.prompt, '移向图2\n慢推')
  const full = { ...channel, model: 'seedance-2.5-720p-满参' }
  assert.equal(videoInput(frame, videoDefaults(full), sources, full).prompt, '移向@image2\n慢推')
  assert.deepEqual(input.refs, ['sample-sun', 'sample-hills'])
  assert.deepEqual(input.sources, [frame.id, 'b', 'note', 'a'])
  assert.equal(input.videoConfirmed, undefined)
  assert.throws(() => videoInput(frame, settings, sources.slice(0, 2), channel), /隐藏/)
  assert.throws(
    () => videoInput({ ...frame, inputs: ['b', 'note'] }, settings, [two, note], channel),
    /未接入/,
  )
  assert.throws(() => videoInput({ ...frame, locked: true }, settings, sources, channel), /解锁/)
  assert.equal(videoInput({ ...frame, prompt: '' }, settings, sources, channel).prompt, '移向图2')
  assert.deepEqual(relatedFrames(board.items, [one, frame]), [])
  assert.deepEqual(mentionGroups(board.items, 'note')[0].images, [two, one])
  await board.flush()
})

test('文字便签可直接生成；模型切换校正规格，但不截断参考或静默重定向', async () => {
  const board = make(),
    frame = board.draft(['note'], '', undefined, undefined, settings)
  const text = { ...note, text: '移动镜头', mentions: [] }
  const input = videoInput(frame, settings, [text], channel)
  assert.deepEqual(input.refs, [])
  const legacy = { ...channel, id: 'pro', model: 'doubao-seedance-1-5-pro-251215' }
  const changed = videoDefaults(legacy, { ...settings, resolution: '480p', seconds: 45 })
  assert.deepEqual([changed.seconds, changed.resolution, changed.mode], [12, '720p', 'frames'])
  assert.throws(() => videoInput(frame, settings, [text], legacy), /变更/)
  assert.match(videoIssue(channel, { ...input, refs: Array(17).fill('sample-sun') }), /16 张/)
  assert.match(
    videoIssue({ ...channel, model: 'seedance-2.0-mini' }, { ...input, refs: Array(10).fill('sample-sun') }),
    /9 张/,
  )
  assert.match(
    videoIssue(channel, { ...input, video: { ...input.video!, mode: 'frames' }, refs: ['a', 'b', 'c'] }),
    /首尾帧/,
  )
  assert.match(videoIssue(channel, { ...input, quality: 'auto' }), /图片生成参数/)
  assert.match(videoIssue(channel, { ...input, prompt: ' ' }), /文字/)
  await board.flush()
})

test('视频模型限制逐一生效，旧 4 秒 Mini 可以复用修改，但不能按原价重试', () => {
  const mini = { ...channel, model: 'seedance-2.0-mini' }
  const spec = videoDefaults(mini)
  const frame = {
    ...box,
    draft: true,
    id: 'frame',
    name: 'frame',
    inputs: ['a'],
    video: spec,
    prompt: '@图1 旋转',
  }
  const input = videoInput(frame, spec, [one], mini)
  const old = { ...input, video: { ...input.video!, seconds: 4 } }
  assert.throws(() => videoInput(frame, { ...spec, linkCount: 1 }, [one], mini), /重新选择参考模式/)
  const standalone = videoInput({ ...frame, inputs: [] }, { ...spec, linkCount: 1 }, [], mini)
  assert.equal(standalone.video?.linkCount, 1)
  assert.deepEqual(standalone.refs, [])
  assert.throws(() => historicVideoChannel([mini], old, mini.model), /5–15/)
  assert.equal(historicVideoChannel([mini], old, mini.model, true), mini)
  assert.equal(videoSpec(mini.model).frames, 0)
  assert.equal(videoSpec('happywan').min, 4)
  assert.equal(videoSpec('seedance-2.5-720p-满参').max, 30)
  assert.equal(videoSpec('seedance-2.0-720p-满参').max, 15)
  assert.equal(videoSpec('minimax-h3-特惠', { resolution: '1080p', ratio: '21:9' }).max, 10)
  assert.deepEqual(videoSpec('minimax-h3-特惠', { resolution: '720p' }).ratios, ['16:9', '9:16'])
  assert.deepEqual(videoSpec('veo3.1-components').seconds, [8])
  assert.deepEqual(videoSpec('sora-2-pro').seconds, [4, 8, 12, 15, 25])
  assert.equal(videoSpec('grok-imagine-video', { mode: 'reference' }, 3).max, 10)
  assert.equal(videoSpec('grok-imagine-video-1.5', { mode: 'reference' }, 2).references, 14)
  const alias = { ...mini, model: 'Seedance2.0', videoProfile: mini.model }
  assert.match(
    videoIssue(alias, { ...input, video: { ...input.video!, videoProfile: mini.model } }),
    /实际 ID/,
  )
  assert.equal(videoModels.length, 14)
  for (const model of videoModels) {
    const c = { ...channel, model }
    const v = videoDefaults(c)
    const fresh = videoInput({ ...frame, video: v }, v, [one], c)
    if (model.includes('满参')) assert.equal(fresh.prompt, '@image1 旋转')
    const bad = { ...fresh, video: { ...fresh.video!, seconds: videoSpec(model).max + 1 } }
    assert.match(videoIssue(c, bad), /时长/)
  }
})

test('占位显示进度；MP4 只接收一次，可主动找回，复制或素材插入仍不是图片', async () => {
  const board = make(),
    frame = board.draft(['a', 'note'], '', undefined, undefined, settings)
  const body = videoInput(frame, settings, [one, note], channel)
  const job: Job = {
    id: 'job',
    model: channel.model,
    input: { ...body, project: 'project', key: 'unique', videoConfirmed: true },
    status: 'running',
    progress: 35,
    results: [],
    created: 1,
    updated: 1,
  }
  board.trackGeneration([job])
  const slot = board.get().generationFrames[0]
  assert.ok(slot.isVideo && slot.progress === 35 && slot.w / slot.h === 16 / 9)
  assert.deepEqual(board.receive(job), [])
  job.results = [{ index: 0, media: [clip] }]
  job.status = 'done'
  const [result] = board.receive(job)
  assert.deepEqual(result.parents, [frame.id, 'a', 'note'])
  assert.equal(result.clip, true)
  assert.equal('videoConfirmed' in result.generation!, false)
  assert.equal(board.get().generationFrames.length, 0)
  assert.deepEqual(board.receive(job), [])
  assert.match(inputError(board.items, frame, [result.id]), /图片或文字/)
  assert.match(inputError(board.items, result, [one.id]), /成片/)
  assert.deepEqual(references(board.items, [result]), [])
  board.select([result.id])
  board.duplicate()
  assert.equal(board.selected[0].clip, true)
  assert.equal(board.add([clip])[0].clip, true)
  board.select([result.id])
  board.remove()
  assert.equal(board.receive(job, true)[0].clip, true)
  await board.flush()
})

test('自定义视频型号用兼容规格校验，确认快照与画板保留真实渠道和型号', async () => {
  const alias = { ...channel, id: 'alias', model: 'wan-studio-v3', videoProfile: 'happywan' }
  const custom = videoDefaults(alias, { ...settings, resolution: '1080p', seconds: 45 })
  assert.equal(isVideoChannel(alias), true)
  assert.equal(isVideoChannel({ ...alias, videoProfile: 'invalid' }), false)
  assert.equal(isVideoChannel({ ...alias, url: '' }), false)
  assert.equal(matchingVideoChannel([channel, alias], custom), alias)
  assert.equal(custom.model, 'wan-studio-v3')
  assert.equal(custom.channel, 'alias')
  assert.equal(custom.videoProfile, 'happywan')
  assert.equal(custom.seconds, 45)
  assert.equal(custom.resolution, '1080p')

  const board = make()
  const frame = board.draft(['a'], '慢推', undefined, undefined, custom)
  const body = videoInput(frame, custom, [one], alias)
  assert.equal(body.channel, alias.id)
  assert.deepEqual(body.video, {
    seconds: 45,
    resolution: '1080p',
    mode: 'reference',
    videoProfile: 'happywan',
  })
  assert.match(settingsSummary(body), /1080p · 45 秒 · 兼容规格：HappyWan/)
  assert.equal(historicVideoChannel([alias], body, alias.model), alias)

  const [result] = board.receive({
    id: 'alias-result',
    model: alias.model,
    input: { ...body, project: 'project', key: 'custom', videoConfirmed: true },
    status: 'done',
    results: [{ index: 0, media: [clip] }],
    created: 1,
    updated: 1,
  })
  assert.equal(result.model, alias.model)
  assert.deepEqual(result.generation?.video, body.video)
  assert.equal('videoConfirmed' in result.generation!, false)
  await board.flush()
})

test('渠道断开、重分类或兼容规格变化，不会在生成、复用或重试时隐式替换', async () => {
  const alias = { ...channel, id: 'alias', model: 'wan-studio-v3', videoProfile: 'happywan' }
  const spec = videoDefaults(alias)
  const board = make()
  const frame = board.draft(['a'], '慢推', undefined, undefined, spec)
  const body = videoInput(frame, spec, [one], alias)
  const substitute = { ...alias, id: 'second-channel' }
  const changes: Channel[] = [
    substitute,
    { ...alias, model: 'new-id' },
    { ...alias, modelType: 'image', videoProfile: undefined },
    { ...alias, modelType: 'text', videoProfile: undefined },
    { ...alias, videoProfile: 'doubao-seedance-1-5-pro-251215' },
  ]
  for (const changed of changes) {
    assert.equal(matchingVideoChannel([changed], spec), undefined)
    assert.throws(() => videoInput(frame, spec, [one], changed), /重新选择/)
    assert.throws(() => historicVideoChannel([changed], body, alias.model), /不可用|兼容规格已变更/)
  }
  const next = changes.at(-1)!
  const picked = videoDefaults(next, { ...spec, seconds: 45, resolution: '480p' })
  assert.deepEqual(
    [picked.model, picked.videoProfile, picked.seconds, picked.resolution, picked.mode],
    [alias.model, next.videoProfile, 12, '720p', 'frames'],
  )
  assert.equal(matchingVideoChannel([next], picked), next)
  const builtin = videoDefaults(channel, picked)
  assert.equal(builtin.videoProfile, undefined)
  assert.equal(matchingVideoChannel([channel], builtin), channel)
  assert.deepEqual(board.items.find((i) => i.id === frame.id)?.video, spec)
  await board.flush()
})

test('生成记录按动作筛选待处理或失败任务，素材库按 MIME 和文件名筛选', () => {
  assert.deepEqual(
    ['video', 'create', 'layers', 'mask'].map((action) => jobCategory({ action } as Job['input'])),
    ['video', 'image', 'image', 'image'],
  )
  const photo: Media = { ...clip, mime: 'image/webp', name: '成片.PNG.webp' }
  assert.equal(mediaCategory(photo), 'image')
  assert.equal(matchesMedia(photo, 'video', '成片'), false)
  assert.equal(matchesMedia(clip, 'image', '成片'), false)
  assert.equal(matchesMedia(clip, 'video', ' MP4 '), true)
  assert.equal(matchesMedia(clip, 'all', ''), true)
  assert.equal(matchesMedia(photo, 'all', '不存在'), false)
})

test('只有由未连接草稿发起、确切且唯一的新渠道才自动回选', () => {
  const pending = videoDefaults(undefined, settings)
  const alternate = { ...channel, id: 'duplicate' }
  assert.equal(pending.channel, '')
  assert.equal(newlyConnectedVideoChannel([], [channel], pending, pending.model), channel)
  assert.equal(newlyConnectedVideoChannel([], [channel], pending), undefined)
  assert.equal(newlyConnectedVideoChannel([channel], [channel], pending, pending.model), undefined)
  assert.equal(newlyConnectedVideoChannel([], [channel, alternate], pending, pending.model), undefined)
  assert.equal(newlyConnectedVideoChannel([], [alternate], settings, settings.model), undefined)
})
