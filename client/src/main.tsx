import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { uuid } from './uuid.ts'
import {
  IconContext,
  StackSimple,
  CaretDown,
  CloudCheck,
  CloudArrowUp,
  ArrowCounterClockwise,
  ArrowClockwise,
  ClockCounterClockwise,
  FolderOpen,
  Export,
  GearSix,
  Cursor,
  HandGrabbing,
  ImageSquare,
  TextT,
  Graph,
  Scissors,
  Stack,
  Question,
  X,
  Plus,
  ArrowSquareOut,
  Sparkle,
  GridFour,
  CursorClick,
  Crop,
  SlidersHorizontal,
  PaintBrush,
  Trash,
  Copy,
  Columns,
  DownloadSimple,
  Eye,
  EyeSlash,
  LockSimple,
  LockSimpleOpen,
  NotePencil,
  ArrowsOut,
  ArrowUp,
  ArrowDown,
  FloppyDisk,
  ClipboardText,
  Check,
  WarningCircle,
  ArrowRight,
  UploadSimple,
  SelectionAll,
  Selection,
  TextAa,
  VideoCamera,
  Play,
} from '@phosphor-icons/react'
import type {
  Channel,
  Item,
  JobInput,
  Media,
  Project,
  Recipe,
  Summary,
  VideoDraft,
} from '../../shared/types.ts'
import { videoDefaults, videoProfileOf, videoBindingIssue } from '../../shared/video.ts'
import {
  historicVideoChannel,
  isVideoChannel,
  matchingVideoChannel,
  newlyConnectedVideoChannel,
  videoInput,
} from './video-input.ts'
import { VideoComposer, VideoPlayer, ConfirmVideo, type VideoReview } from './Video.tsx'
import {
  api,
  asset,
  boot,
  create,
  getProject,
  listProjects,
  message,
  sampleMedia,
  upload,
  saveAccountPreferences,
} from './api.ts'
import type { AccountPreferences } from '../../shared/account-sync.ts'
import { CanvasMenu, type Insertion } from './CanvasMenu.tsx'
import { compileGeneration } from './mentions.ts'
import { installClipboard } from './clipboard.ts'
import { Board, arrange, resolveIds, type Point } from './board.ts'
import {
  createRegion,
  dissolveRegions,
  canCreateRegion,
  canDissolveRegions,
  isCanvasItemVisible,
  updateRegion,
} from './regions.ts'
import { prepareBatch, relatedFrames, type BatchRow } from './batch.ts'
import { Stage, type Camera, type Mode } from './Stage.tsx'
import { type Edge } from './wire-geometry.ts'
import { Composer, Jobs, active, PromptLibrary } from './creator.tsx'
import { filterLabels, HistoryFilters } from './HistoryFilters.tsx'
import { layoutStack, stackLayers, stackMode } from './layer-stack.ts'
import {
  initial,
  issue,
  jobCategory,
  matchesMedia,
  mediaCategory,
  nano,
  snapshot,
  waiting,
  type MediaFilter,
} from './drawing.ts'
import { useDrawing } from './useDrawing.ts'
import { DrawingOptions } from './DrawingOptions.tsx'
import { referenceLimit, nb3 } from '../../shared/image-options.ts'
import { useTasks } from './useTasks.ts'
import { useAgentUpdates } from './useAgentUpdates.ts'
import { Ask, Tool, type PromptBox } from './ui.tsx'
import { composite, originals } from './output.ts'
import './base.css'
import { Appearance } from './Appearance.tsx'
import { BrandMark, BrandProvider, useBrand } from './Brand.tsx'
import { NoteColors } from './Note.tsx'
import { noteHeight } from './note-layout.ts'
import { PickBar, useReferences } from './References.tsx'
import { ImageActions, type Workshop } from './ImageActions.tsx'

const ImageWorkshop = lazy(() => import('./ImageWorkshop.tsx').then((m) => ({ default: m.ImageWorkshop })))
const PhotoLab = lazy(() => import('./PhotoLab.tsx').then((m) => ({ default: m.PhotoLab })))
const Settings = lazy(() => import('./Settings.tsx').then((m) => ({ default: m.Settings })))
const LayerForm = lazy(() => import('./LayerForm.tsx').then((m) => ({ default: m.LayerForm })))
const LayerStack = lazy(() => import('./LayerStack.tsx').then((m) => ({ default: m.LayerStack })))
const Batch = lazy(() => import('./Batch.tsx').then((m) => ({ default: m.Batch })))
const Retype = lazy(() => import('./Retype.tsx').then((m) => ({ default: m.Retype })))
const MentionEditor = lazy(() => import('./MentionEditor.tsx').then((m) => ({ default: m.MentionEditor })))
const panels = {
  layers: '画布图层',
  assets: '素材库',
  projects: '我的画板',
  jobs: '生成记录',
  options: '生成参数',
  prompts: '提示词库',
  inspect: '图片工具',
  export: '导出',
  help: '操作指南',
}
type Panel = keyof typeof panels
type Lab = 'compare' | 'crop' | 'adjust' | 'mask' | 'view' | 'click'
type Start = Awaited<ReturnType<typeof boot>>
const shortcutRows = [
  ['选择 / 抓手', 'V / H'],
  ['临时抓手', '空格 + 拖动'],
  ['缩放', '滚轮 / 双指捏合'],
  ['适应画布 / 选区', 'Shift + 1 / 2'],
  ['多选', 'Shift + 点击 / 框选'],
  ['创建区域 / 解散区域', 'Ctrl + G / Ctrl + Shift + G'],
  ['查看大图', '双击 / Enter'],
  ['添加文字 / 连线', 'T / L'],
  ['插入图片、文字或生成框', '右键空白处'],
  ['加选连线 / 只框选线', 'Shift + 点击 / Alt + 拖框'],
  ['断开选中连线', 'Delete / 退格'],
  ['复制 / 粘贴节点与连线', 'Ctrl + C / V'],
  ['粘贴文字或图片（含 PS）', 'Ctrl + V'],
  ['复制为 PNG', 'Ctrl + Shift + C'],
  ['复制副本', 'Ctrl + D'],
  ['撤销 / 重做', 'Ctrl + Z / Y'],
  ['提交生成', 'Ctrl + Enter'],
  ['隐藏侧栏 / 取消选择', 'Esc'],
]
function App() {
  const [data, set] = useState<Start>(),
    [error, fail] = useState('')
  useEffect(() => {
    boot()
      .then(set)
      .catch((e) => fail(message(e)))
  }, [])
  if (!data)
    return (
      <div className="boot">
        <StackSimple weight="fill" size={40} />
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button className="btn" onClick={() => location.reload()}>
              重新连接
            </button>
          </>
        ) : (
          <span>正在打开画板…</span>
        )}
      </div>
    )
  return (
    <Workspace
      key={data.project.id}
      data={data}
      switchTo={(p, projects, channels) => set((prev) => prev && { ...prev, project: p, projects, channels })}
      rememberPreferences={(patch) =>
        set((prev) => prev && { ...prev, preferences: { ...prev.preferences, ...patch } })
      }
    />
  )
}

function Workspace({
  data,
  switchTo,
  rememberPreferences,
}: {
  data: Start
  switchTo: (p: Project, projects: Summary[], channels: Channel[]) => void
  rememberPreferences: (patch: AccountPreferences) => void
}) {
  const [board] = useState(() => {
      const { scene } = data.project
      const items = scene.items.map((i) =>
        i.media || i.draft ? i : { ...i, h: noteHeight(i.text ?? '', i.w) },
      )
      return new Board({ ...data.project, scene: { ...scene, items } })
    }),
    { doc, selected, edges, selectedRegion, status, error, undo, redo } = useSyncExternalStore(
      board.subscribe,
      board.get,
    )
  const { brand } = useBrand()
  const { user } = data,
    scene = doc.scene,
    items = scene.items,
    picked = board.selected,
    photos = picked.filter((i) => i.media && !i.clip),
    clips = picked.filter((i) => i.clip),
    focus = picked[0]
  const [mode, setMode] = useState<Mode>('select'),
    [panel, show] = useState<Panel>(),
    [lab, edit] = useState<Lab>(),
    [player, play] = useState<Item>(),
    [confirmation, confirmVideo] = useState<VideoReview>(),
    [workshop, work] = useState<Workshop>(),
    [settings, configure] = useState<'account' | 'channels' | 'admin' | 'video-relay'>(),
    [relay, setRelay] = useState(data.limits.videoRelay),
    [box, ask] = useState<PromptBox>(),
    [editingNote, editNote] = useState<Item>(),
    [insertion, insert] = useState<Insertion>(),
    [layers, split] = useState<Item>(),
    [retype, letter] = useState<Item>(),
    [batch, review] = useState<BatchRow[]>()
  const [channels, setChannels] = useState(data.channels),
    [suggestion, suggest] = useState<string>(),
    [media, store] = useState(sampleMedia),
    [projects, setProjects] = useState(data.projects)
  const [query, filter] = useState(''),
    [assetFilter, filterAssets] = useState<MediaFilter>('all'),
    [jobFilter, filterJobs] = useState<MediaFilter>('all'),
    [notice, say] = useState(''),
    [uploading, progress] = useState(false),
    [exporting, packing] = useState(false)
  const camera = useRef<Camera>(null),
    file = useRef<HTMLInputElement>(null),
    filePlacement = useRef<{ point?: Point; asInput?: boolean }>({}),
    assetPlacement = useRef<Point | undefined>(undefined),
    timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const notify = useCallback((t: string) => {
    say(t)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => say(''), 3800)
  }, [])
  const fail = useCallback((e: unknown) => notify(message(e)), [notify])
  useEffect(() => {
    let mounted = true
    function refreshRelay() {
      void api<Start['limits']>('/image-options').then((limits) => {
        if (mounted) setRelay(limits.videoRelay)
      }, fail)
    }
    window.addEventListener('studio-video-relay', refreshRelay)
    return () => {
      mounted = false
      window.removeEventListener('studio-video-relay', refreshRelay)
    }
  }, [fail])
  const saveDefaults = (patch: AccountPreferences) => {
    rememberPreferences(patch)
    return saveAccountPreferences(user, patch)
  }
  const drawingChannels = useMemo(
    () => channels.filter((c) => (!c.modelType || c.modelType === 'image') && !videoProfileOf(c)),
    [channels],
  )
  const videoChannels = useMemo(() => channels.filter(isVideoChannel), [channels])
  const nonVideoChannels = useMemo(
    () => channels.filter((c) => c.modelType !== 'video' && !videoProfileOf(c)),
    [channels],
  )
  const safe = (p: Promise<unknown>) => void p.catch(fail)
  function cut(lines: Edge[]) {
    const { changed, locked } = board.disconnect(lines)
    if (!changed) return notify(locked ? '请先解锁目标元素' : '连线已不存在')
    const label = lines.every((e) => e.kind === 'history')
      ? '已隐藏来源线'
      : lines.every((e) => e.kind === 'input')
        ? '已断开连线'
        : '已移除连线'
    notify(`${label} ${changed} 条${locked ? `，跳过 ${locked} 条锁定项` : ''} · Ctrl + Z 撤销`)
  }
  const draft = picked.length === 1 && focus.draft ? focus : undefined
  function connectModel() {
    suggest(waiting(current) ? current.model : undefined)
    configure('channels')
  }
  const {
    drawing,
    setPrompt: set,
    reuse: restoreDrawing,
  } = useDrawing(
    board,
    user,
    drawingChannels,
    data.limits.allow8k,
    connectModel,
    notify,
    data.preferences.drawing,
    (drawing) => saveDefaults({ drawing }),
  )
  const { recipe, current } = drawing
  const refs = useReferences(
    board,
    notify,
    focusOn,
    () => {
      setMode('select')
      show(undefined)
    },
    recipe.prompt,
    snapshot(current, recipe),
  )
  const preview = current.kind === 'preview'
  const lookup = useMemo(() => new Map(media.map((m) => [m.id, m])), [media])
  const remember = (list: Media[]) =>
    store((prev) => [...list, ...prev.filter((m) => !list.some((a) => a.id === m.id))])
  const editing = !!(
    player ||
    confirmation ||
    settings ||
    lab ||
    box ||
    editingNote ||
    insertion ||
    workshop ||
    refs.picking ||
    layers ||
    retype ||
    batch ||
    uploading
  )
  const toggle = (p: Panel) => {
    assetPlacement.current = undefined
    filter('')
    show(panel === p ? undefined : p)
  }
  useEffect(() => {
    if ((draft?.video || clips.length) && (panel === 'options' || panel === 'prompts')) show(undefined)
  }, [draft?.video, clips.length, panel])
  function focusOn(group: Item[]) {
    requestAnimationFrame(() => camera.current?.frame(group))
  }
  const batchProgress = useRef(
    new Map<string, { total: number; finished: number; photos: number; failed: number }>(),
  )
  const tasks = useTasks(
    board,
    (job, group) => {
      const errors = job.results.find((r) => r.error)
      if (group.length) {
        const src = board.items.filter((i) => job.input.sources.includes(i.id))
        if (
          !lab &&
          !player &&
          !confirmation &&
          !settings &&
          !box &&
          !editingNote &&
          !insertion &&
          !workshop &&
          !refs.picking &&
          !layers &&
          !retype &&
          !batch &&
          camera.current?.canFollowGeneration(job.input.key) !== false &&
          !board.get().selectedRegion &&
          !job.input.key.startsWith('group:') &&
          !board.get().edges.length &&
          board.selected.every((i) => src.includes(i))
        ) {
          if (job.input.action === 'layers') {
            board.select([group.at(-1)!.id])
            show('layers')
          } else if (job.input.video) board.select([group[0].id])
          else if (!draft) board.select([])
          focusOn([...src, ...group])
        }
        if (!job.input.key.startsWith('group:'))
          notify(
            job.input.video
              ? '视频已放入画板 · 点播放按钮查看'
              : job.input.action === 'layers'
                ? `已拆出 ${group.length} 层 · 原图已保留`
                : `已放入 ${group.length} 张图片${job.results.some((r) => r.warning) ? ' · 规格有差异，详见生成记录' : ''}`,
          )
      }
      if (job.input.key.startsWith('group:')) {
        const token = job.input.key.slice(0, job.input.key.lastIndexOf(':'))
        const counter = batchProgress.current.get(token)
        if (counter) {
          counter.finished++
          counter.photos += group.length
          if (errors || job.status === 'failed') counter.failed++
          if (counter.total === counter.finished) batchProgress.current.delete(token)
          notify(
            `批量生成 ${counter.finished}/${counter.total} · 已放入 ${counter.photos} 张图${counter.failed ? ` · ${counter.failed} 个任务有失败项` : ''}`,
          )
        }
      }
      if (errors && !retype && !batch && !lab && !layers) {
        filterJobs(jobCategory(job.input))
        show('jobs')
        notify(errors.error!)
      } else if (!group.length && job.status === 'cancelled') notify('已取消任务')
    },
    fail,
    remember,
    () => ({ viewport: camera.current?.generationViewport(), media: lookup }),
    (frames) => camera.current?.revealGeneration(frames),
  )
  useAgentUpdates(board, user.role !== 'guest', editing, notify, remember, tasks.refresh)
  useEffect(() => {
    history.replaceState(null, '', '#' + doc.id)
    if (user.role !== 'guest')
      void saveAccountPreferences(user, { lastProject: doc.id }).catch(() =>
        notify('未能同步最近打开的画板，仍可从「我的画板」进入'),
      )
    api<Media[]>('/media')
      .then((list) => store((prev) => [...prev, ...list.filter((m) => !prev.some((x) => x.id === m.id))]))
      .catch(fail)
    function leave(e: BeforeUnloadEvent) {
      if (board.get().status !== 'saved') {
        e.preventDefault()
        e.returnValue = true
      }
    }
    function save() {
      if (document.hidden) void board.flush().catch(fail)
    }
    window.addEventListener('beforeunload', leave)
    document.addEventListener('visibilitychange', save)
    return () => {
      clearTimeout(timer.current)
      window.removeEventListener('beforeunload', leave)
      document.removeEventListener('visibilitychange', save)
    }
  }, [board, doc.id, fail, user, notify])
  useEffect(() => {
    document.title = `${doc.title} · ${brand.name}`
  }, [doc.title, brand.name])
  useEffect(() => {
    function navigate() {
      const id = location.hash.slice(1)
      if (id === doc.id) return
      if (!id || uploading || tasks.busy || document.querySelector('dialog[open]')) {
        history.replaceState(null, '', '#' + doc.id)
        return
      }
      void changeProject(id).catch((err) => {
        history.replaceState(null, '', '#' + doc.id)
        fail(err)
      })
    }
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  })
  useEffect(() => {
    if (panel === 'projects') safe(listProjects().then(setProjects))
    if (panel === 'jobs') tasks.refresh()
    if (panel === 'assets') safe(api<Media[]>('/media').then((list) => store([...list, ...sampleMedia])))
  }, [panel])
  async function changeProject(id?: string, title = '未命名画板', copy = false) {
    if (uploading || tasks.busy) throw Error('请等待当前内容提交完成')
    if (!copy || board.get().status !== 'conflict') await board.flush()
    const next = id
      ? await getProject(id)
      : await create(title, copy ? { ...board.get().doc.scene, received: [] } : undefined)
    const list = await listProjects()
    if (!copy || board.get().status !== 'conflict') await board.flush()
    if (location.hash !== '#' + next.id) history.pushState(null, '', '#' + next.id)
    switchTo(next, list, channels)
  }
  function newProject() {
    ask({
      title: '新建画板',
      label: '画板名称',
      value: '未命名画板',
      button: '创建',
      run: (title) => changeProject(undefined, title),
    })
  }
  const rename = () =>
    ask({ title: '重命名画板', label: '画板名称', value: doc.title, run: (title) => board.change({}, title) })
  function openItem(i: Item) {
    board.select([i.id])
    if (i.draft) document.getElementById('instruction')?.focus()
    else if (i.clip) play(i)
    else if (i.media) edit('view')
    else if (!i.locked) editNote(i)
  }
  function addText(p: Point) {
    ask({
      title: '添加文字',
      label: '文字内容',
      long: true,
      run: (text) => {
        const id = uuid()
        board.edit(
          [...board.items, { ...p, id, w: 300, h: noteHeight(text, 300), name: text.slice(0, 26), text }],
          [id],
        )
      },
    })
  }
  async function importFiles(files: File[], p?: Point, asInput = false) {
    if (!files.length || uploading) return
    if (refs.picking) {
      notify('请先完成参考选择')
      return
    }
    const target = asInput ? refs.target : undefined
    progress(true)
    const added: Media[] = [],
      errors: string[] = []
    try {
      for (const file of files) {
        try {
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
            throw Error('请使用 PNG、JPEG 或 WebP 图片')
          added.push(await upload(file, file.name))
        } catch (e) {
          errors.push(message(e))
        }
      }
      if (added.length) {
        remember(added)
        const group = board.add(added, [], p)
        if (target && !target.locked) {
          try {
            board.inputs(target, [...(target.inputs ?? []), ...group.map((i) => i.id)])
            focusOn([target, ...refs.sources, ...group])
          } catch (e) {
            fail(e)
            focusOn(group)
          }
        } else if (asInput && picked.length > 1) {
          const all = [...picked, ...group]
          board.select(all.map((i) => i.id))
          focusOn(all)
        } else if (!p || group.length > 1) focusOn(group)
        setMode('select')
      }
      if (errors.length) notify(errors[0])
    } finally {
      progress(false)
    }
  }
  function chooseImage(point?: Point, asInput = false) {
    filePlacement.current = { point, asInput }
    file.current?.click()
  }
  const choose = () => chooseImage()
  function createVideo(
    point?: Point,
    spec = videoDefaults(videoChannels.find((c) => !videoBindingIssue(c)) ?? videoChannels[0]),
    prompt = '',
    inputs = point ? [] : refs.sources,
  ) {
    try {
      const node = board.draft(
        inputs.map((i) => i.id),
        prompt,
        point,
        undefined,
        spec,
      )
      refs.cancel()
      setMode('select')
      show(undefined)
      if (!point) focusOn([...inputs, node])
      requestAnimationFrame(() => document.getElementById('instruction')?.focus({ preventScroll: true }))
    } catch (e) {
      fail(e)
    }
  }
  function updateVideo(video: VideoDraft, prompt = draft?.prompt) {
    if (!draft?.video || draft.locked) return
    board.change({ items: board.items.map((i) => (i.id === draft.id ? { ...i, video, prompt } : i)) })
  }
  const videoJob = draft?.video
    ? tasks.jobs.find((j) => active(j) && j.input.sources[0] === draft.id)
    : undefined
  function prepareVideo() {
    if (!draft?.video || refs.picking || videoJob) return
    const spec = draft.video,
      channel = matchingVideoChannel(videoChannels, spec)
    if (!channel) return notify('请先重新选择已连接的视频渠道')
    try {
      const input = videoInput(draft, spec, refs.sources, channel)
      if (input.refs.some((id) => lookup.get(id)?.mime === 'image/svg+xml'))
        return notify('请将 SVG 转换为位图再作为视频参考')
      confirmVideo({ input, channel })
    } catch (e) {
      fail(e)
    }
  }
  function send(r: Recipe = recipe, sources = refs.sources) {
    if (draft?.video || clips.length || r.video) return Promise.reject(Error('请选择图片生成框'))
    if (refs.picking) return Promise.reject(Error('请先完成参考选择'))
    if (waiting(current)) {
      connectModel()
      return Promise.resolve()
    }
    if (r.action === 'create' && issue(current, r)) return Promise.reject(Error(issue(current, r)))
    const compiled = compileGeneration(sources, r.prompt)
    if (compiled.error) return Promise.reject(Error(compiled.error))
    const mediaIds = compiled.refs
    if (mediaIds.length > referenceLimit(current))
      return Promise.reject(Error(`当前模型最多使用 ${referenceLimit(current)} 张图片`))
    const montage = preview && r.action === 'create' && mediaIds.length > 1
    const prompt = compiled.prompt || (montage ? '按顺序拼版' : '')
    if (!prompt.trim() && r.action === 'create') {
      document.querySelector<HTMLTextAreaElement>('#instruction')?.focus()
      return Promise.reject(Error('请先输入画面描述'))
    }
    if (prompt.length > 8000) return Promise.reject(Error('文字参考和描述合计最多 8000 字'))
    return tasks.post({
      ...r,
      count: montage ? 1 : r.count,
      prompt,
      channel: current.id,
      refs: mediaIds,
      sources: [...(draft ? [draft.id] : []), ...sources.map((i) => i.id)],
    })
  }
  function special(action: Recipe['action'], prompt: string, extra: Partial<Recipe> = {}) {
    return send(
      {
        ...initial,
        channel: current.id,
        action,
        prompt,
        ratio: 'auto',
        tier: '2K',
        ...(action === 'mask' && current.kind === 'openai'
          ? { quality: recipe.quality, format: recipe.format, transparent: recipe.transparent }
          : {}),
        ...(action === 'mask' && nano(current) ? { thinking: recipe.thinking } : {}),
        ...extra,
      },
      photos.slice(0, 1),
    )
  }
  function retry(input: JobInput, model: string) {
    const { key, project, videoConfirmed, ...body } = input
    if (input.action === 'video') {
      try {
        const channel = historicVideoChannel(videoChannels, body, model)
        if (tasks.jobs.some((j) => active(j) && j.input.sources[0] === body.sources[0]))
          return notify('此生成框已有任务进行中')
        confirmVideo({ channel, input: body, retry: true })
      } catch (e) {
        fail(e)
      }
      return
    }
    if (!drawingChannels.some((c) => c.id === body.channel && c.model === model && !waiting(c)))
      return notify('原绘图渠道已不可用，未替换或提交')
    ask({
      title: '重试失败项',
      label:
        input.action === 'layers'
          ? '将使用原图和原渠道重新提交一组分层，可能按输出层数再次计费。'
          : `将重新提交 ${input.count} 张，使用原参数。模型渠道可能再次计费。`,
      danger: true,
      button: '重新提交',
      run: () => tasks.post(body),
    })
  }
  const downloadSet = (
    selectedRegion
      ? items.filter((i) => i.region?.id === selectedRegion)
      : picked.length
        ? items.filter((i) => selected.includes(i.id))
        : items
  ).filter((i) => !i.hidden && !i.draft)
  const originalSet = downloadSet.filter((i) => i.media)
  async function saveImage(how: 'original' | 'composite' | 'copy' | 'psd') {
    if (!downloadSet.length) {
      notify('请选择可见的图片、视频或文字')
      return
    }
    packing(true)
    try {
      if (how === 'original') await originals(originalSet, doc.title)
      else if (how === 'psd')
        await (await import('./psd-export.ts')).exportPsd(downloadSet, doc.title, lookup)
      else await composite(downloadSet, doc.title, lookup, how === 'copy')
      notify(how === 'copy' ? '已复制为 PNG' : '已开始下载')
    } catch (e) {
      fail(e)
    } finally {
      packing(false)
    }
  }
  function groupSelection(undoGroup = false) {
    const next = undoGroup ? dissolveRegions(items, selected, selectedRegion) : createRegion(items, selected)
    if (next === items)
      return notify(undoGroup ? '请选择没有锁定成员的区域' : '请选择至少两个未锁定、未分组的元素')
    board.edit(next, undoGroup ? selected : [])
    if (!undoGroup) {
      board.selectRegion(next.find((i) => i.id === selected[0])?.region?.id)
      setMode('select')
    }
    notify(undoGroup ? '区域已解散，内容和连线保留' : '已建立区域 · 拖动标题可整体移动')
  }
  function showNode(node: Item, append = false) {
    const ids = append ? [...selected, node.id] : [node.id]
    if (node.region?.collapsed) board.edit(updateRegion(items, node.region.id, { collapsed: false }), ids)
    else board.select(ids)
    if (!node.hidden && !append) focusOn(board.selected)
  }
  const consumers = relatedFrames(items, picked)
  function reviewFrames(frames: Item[]) {
    if (!frames.length) return notify('请选择生成框或已连接的上游元素')
    review(prepareBatch(items, frames, drawingChannels, drawing.limits, scene.drawing, tasks.jobs))
  }
  function compare() {
    if (photos.length === 2) edit('compare')
    else if (focus?.parents?.length || focus?.inputs?.length) {
      const prev = resolveIds(items, [...(focus.parents ?? []), ...(focus.inputs ?? [])]).find(
        (i) => i.media && !i.clip && !i.hidden,
      )
      if (prev) {
        board.select([prev.id, focus.id])
        edit('compare')
      } else notify('请选择两张图片')
    } else notify('按住 Shift 再选一张图，即可对比')
  }
  function align() {
    const first = photos[0]
    if (!first) return
    if (groupLayers.length) {
      const next = layoutStack(
        items,
        groupLayers,
        stackMode(items, groupLayers) === 'stack' ? 'spread' : 'stack',
      )
      if (next === items) return notify('请先解锁组内图层')
      board.edit(next)
      focusOn(stackLayers(next, first))
      show('layers')
      return
    }
    if (photos.some((i) => i.group && stackLayers(items, i).length))
      return notify('请在画布图层中管理已有图层组，或先复制所选图片')
    if (photos.some((i) => i.locked)) return notify('请先解锁要叠放的图片')
    const id = uuid()
    board.patch(
      () => ({ group: id, x: first.x, y: first.y }),
      photos.map((i) => i.id),
    )
    board.select(photos.map((i) => i.id))
    focusOn(board.selected)
    show('layers')
  }
  function reuse(r: Recipe, model?: string) {
    if (r.action === 'video' && r.video) {
      try {
        const channel = historicVideoChannel(videoChannels, r, model, true)
        const inputs: Item[] = []
        for (const id of r.refs) {
          const image = items.find(
            (i) => isCanvasItemVisible(i) && !i.clip && i.media === id && !inputs.includes(i),
          )
          if (!image) return notify('原参考图已隐藏或移除，请恢复后再复用')
          inputs.push(image)
        }
        createVideo(
          undefined,
          {
            ...r.video,
            linkCount: r.refs.length ? undefined : r.video.linkCount,
            channel: channel.id,
            model: channel.model,
            ratio: r.ratio,
          },
          r.prompt,
          inputs,
        )
      } catch (e) {
        fail(e)
      }
      return
    }
    if (r.action !== 'create') {
      set({ ...recipe, prompt: r.prompt })
      show(undefined)
      return
    }
    const node = restoreDrawing(r)
    if (!node) return
    show(undefined)
    focusOn([...resolveIds(items, node.inputs ?? []), node])
    notify('已新建生成框并恢复原始参数，尚未提交')
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        document.querySelector('dialog[open]') ||
        e.isComposing ||
        (e.target as HTMLElement).closest('input,select,textarea,video,[contenteditable]')
      )
        return
      const cmd = e.ctrlKey || e.metaKey,
        key = e.key.toLowerCase()
      if (refs.picking) {
        if (key === 'escape') refs.cancel()
        else if (key === 'enter' && !(e.target instanceof HTMLButtonElement)) refs.finish()
        else return
        e.preventDefault()
        return
      }
      if (cmd) {
        if (key === 'z' || key === 'y') board.history(e.shiftKey || key === 'y')
        else if (key === 'a') board.select(items.filter(isCanvasItemVisible).map((i) => i.id))
        else if (key === 'g') groupSelection(e.shiftKey)
        else if (key === 'd') board.duplicate()
        else if (key === 's') safe(board.flush())
        else if (key === 'c' && e.shiftKey && picked.length && !window.getSelection()?.toString())
          void saveImage('copy')
        else return
      } else if (key === 'escape') {
        setMode('select')
        if (edges.length) board.select([])
        else if (panel) show(undefined)
        else board.select([])
      } else if (key === 'delete' || key === 'backspace') {
        if (!e.repeat) {
          if (edges.length) cut(edges)
          else board.remove()
        }
      } else if (key === 'enter' && focus && !(e.target instanceof HTMLButtonElement)) openItem(focus)
      else if (key === 'v' || key === 'h' || key === 't' || key === 'l')
        setMode(({ v: 'select', h: 'pan', t: 'text', l: 'connect' } as const)[key])
      else if (e.code === 'Digit1' && e.shiftKey) camera.current?.frame()
      else if (e.code === 'Digit2' && e.shiftKey && picked.length) camera.current?.frame(picked)
      else if (key === '-' || key === '+' || key === '=') camera.current?.zoom(key === '-' ? 0.8 : 1.25)
      else if (key.startsWith('arrow') && picked.length) {
        const v = e.shiftKey ? 10 : 1
        board.patch((i) =>
          i.locked
            ? {}
            : {
                x: i.x + v * (key === 'arrowright' ? 1 : key === 'arrowleft' ? -1 : 0),
                y: i.y + v * (key === 'arrowdown' ? 1 : key === 'arrowup' ? -1 : 0),
              },
        )
      } else return
      e.preventDefault()
    }
    const removeClipboard = installClipboard({
      board,
      userId: user.id,
      center: () => camera.current?.center(),
      importFiles,
      notify,
      blocked: editing,
      onPaste: () => setMode('select'),
    })
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      removeClipboard()
    }
  })
  const showTools = !!picked.length && mode === 'select' && !refs.picking
  const canLab = photos.length === 1 && lookup.get(photos[0].media!)?.mime !== 'image/svg+xml'
  const groupLayers =
    focus?.group && picked.every((i) => i.group === focus.group) ? stackLayers(items, focus) : []
  const groupText = groupLayers.length
    ? stackMode(items, groupLayers) === 'stack'
      ? '展开平铺'
      : '对齐叠放'
    : '叠放'
  const splitting =
    photos.length === 1 &&
    tasks.jobs.some((j) => active(j) && j.input.action === 'layers' && j.input.sources.includes(photos[0].id))
  const configureAI = () => configure('channels')
  const assetButtons = media.filter((m) => matchesMedia(m, assetFilter, query))
  const taskAccess = (category: MediaFilter = 'image') => {
    filterJobs(category)
    show('jobs')
  }
  return (
    <main className="studio" data-project={doc.id}>
      <header className="app-bar row">
        <button
          className="brand row"
          title={`${brand.name} · 我的画板`}
          aria-label="我的画板"
          aria-description={brand.name}
          onClick={() => toggle('projects')}
        >
          <BrandMark {...brand} />
        </button>
        <b className="divider" />
        <button className="title-btn row" aria-label="切换画板" onClick={() => toggle('projects')}>
          <strong>{doc.title}</strong>
          <CaretDown />
        </button>
        <Tool
          label={status === 'saved' ? '已保存到网站' : status === 'saving' ? '保存中' : '保存失败'}
          onClick={() => (status === 'saved' ? notify('所有更改已保存') : safe(board.flush()))}
        >
          {status === 'saved' ? <CloudCheck /> : status === 'saving' ? <CloudArrowUp /> : <WarningCircle />}
        </Tool>
        <Tool label="新建画板" className="new-project" onClick={newProject}>
          <Plus />
        </Tool>
        <b className="divider desktop" />
        <Tool label="撤销 (Ctrl + Z)" disabled={!undo} onClick={() => board.history()}>
          <ArrowCounterClockwise />
        </Tool>
        <Tool label="重做 (Ctrl + Y)" disabled={!redo} onClick={() => board.history(true)}>
          <ArrowClockwise />
        </Tool>
        <div className="grow" />
        <button
          className={'nav row ' + (panel === 'assets' ? 'is-on' : '')}
          title="素材库"
          onClick={() => toggle('assets')}
        >
          <FolderOpen />
          <span>素材库</span>
        </button>
        <button
          className={'nav row ' + (panel === 'jobs' ? 'is-on' : '')}
          title="生成记录"
          onClick={() => toggle('jobs')}
        >
          <ClockCounterClockwise />
          <span>生成记录</span>
        </button>
        <button className="btn export-btn" onClick={() => toggle('export')} title="导出">
          <Export />
          <span>导出</span>
        </button>
        <b className="divider" />
        <Appearance
          saved={data.preferences.theme}
          persist={
            user.role === 'guest'
              ? undefined
              : (theme) => {
                  void saveDefaults({ theme }).catch(() => notify('主题已应用，未能同步到账号'))
                }
          }
        />
        <Tool label="模型渠道设置" onClick={configureAI}>
          <GearSix />
        </Tool>
        <button
          className={user.role === 'guest' ? 'login' : 'avatar'}
          aria-label={user.role === 'guest' ? '注册或登录' : '账号设置'}
          title={user.role === 'guest' ? '访客 · 注册或登录' : user.name}
          onClick={() => configure('account')}
        >
          {user.role === 'guest' ? '登录' : user.name.slice(0, 1)}
        </button>
      </header>
      <div className="workspace">
        <section className="stage-wrap" aria-label="画板编辑器">
          <Stage
            board={board}
            runGroup={(members) => reviewFrames(relatedFrames(items, members, true))}
            refs={refs}
            cut={cut}
            ref={camera}
            mode={mode}
            reset={() => setMode('select')}
            addText={addText}
            insertMenu={(screen, point) => insert({ screen, point })}
            open={openItem}
            options={(i) => {
              board.select([i.id])
              show('options')
            }}
            drop={(f, p) => void importFiles(f, p)}
            pick={choose}
            meta={lookup}
          />
          <input
            hidden
            ref={file}
            type="file"
            aria-label="选择图片文件"
            multiple
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const { point, asInput } = filePlacement.current
              filePlacement.current = {}
              void importFiles([...(e.target.files || [])], point, asInput)
              e.target.value = ''
            }}
          />
          {insertion && (
            <CanvasMenu
              insertion={insertion}
              close={() => insert(undefined)}
              select={(action, p) => {
                setMode('select')
                board.select([])
                if (action === 'assets') {
                  assetPlacement.current = p
                  filter('')
                  show('assets')
                } else if (action === 'image') chooseImage(p)
                else if (action === 'note') addText(p)
                else if (action === 'video') createVideo(p)
                else {
                  board.draft([], '', p, snapshot(current, recipe))
                  requestAnimationFrame(() =>
                    document.getElementById('instruction')?.focus({ preventScroll: true }),
                  )
                }
              }}
            />
          )}
          <nav className="rail float" aria-label="画布工具">
            <Tool label="选择 (V)" active={mode === 'select'} onClick={() => setMode('select')}>
              <Cursor weight={mode === 'select' ? 'fill' : 'regular'} />
              选择
            </Tool>
            <Tool label="抓手 (H)" active={mode === 'pan'} onClick={() => setMode('pan')}>
              <HandGrabbing />
              抓手
            </Tool>
            <hr />
            <Tool label="导入图片" onClick={choose}>
              <ImageSquare />
              图片
            </Tool>
            <Tool label="新建生成框" onClick={() => refs.create()}>
              <Sparkle />
              生成框
            </Tool>
            <Tool label="新建视频生成框" active={!!draft?.video} onClick={() => createVideo()}>
              <VideoCamera weight={draft?.video ? 'fill' : 'regular'} />
              视频
            </Tool>
            <Tool
              label="添加文字 (T)"
              active={mode === 'text'}
              onClick={() => {
                if (mode === 'text') addText(camera.current!.center())
                setMode(mode === 'text' ? 'select' : 'text')
              }}
            >
              <TextT />
              文字
            </Tool>
            <Tool
              label="引用连线 (L)"
              active={mode === 'connect'}
              onClick={() => setMode(mode === 'connect' ? 'select' : 'connect')}
            >
              <Graph />
              连线
            </Tool>
            <hr />
            <Tool label="画布图层" active={panel === 'layers'} onClick={() => toggle('layers')}>
              <Stack />
              图层
            </Tool>
          </nav>
          {refs.picking && <PickBar refs={refs} />}
          {!!edges.length && !refs.picking && (
            <div className="wire-toolbar float row" role="region" aria-label="连线操作">
              <Graph />
              <span aria-live="polite">
                <strong>已选 {edges.length} 条连线</strong>
                <small>
                  {edges.some((e) => e.kind === 'input')
                    ? '仅断开连接，保留两端元素'
                    : '仅隐藏虚线，保留历史来源'}
                </small>
              </span>
              <button className="btn solid" onClick={() => cut(edges)}>
                <Scissors />
                {edges.every((e) => e.kind === 'history') ? '隐藏来源线' : '断开连线'}
                <kbd>Del</kbd>
              </button>
              <Tool label="取消选择连线" onClick={() => board.select([])}>
                <X />
              </Tool>
            </div>
          )}
          {mode === 'text' && <div className="mode-note">点击画布放置文字，Esc 取消</div>}
          {showTools && (
            <div className="action-strip float row">
              {consumers.length > 1 && (
                <button onClick={() => reviewFrames(consumers)}>
                  <Sparkle />
                  批量生成 · {consumers.length}
                </button>
              )}
              {canCreateRegion(items, selected) && (
                <button title="创建区域 (Ctrl + G)" onClick={() => groupSelection()}>
                  <Selection />
                  创建区域
                </button>
              )}
              {picked.length > 1 && canDissolveRegions(items, selected) && (
                <button title="解散区域 (Ctrl + Shift + G)" onClick={() => groupSelection(true)}>
                  <Selection />
                  解散区域
                </button>
              )}
              {picked.length === 1 && focus.clip ? (
                <>
                  <button onClick={() => openItem(focus)}>
                    <Play weight="fill" />
                    播放视频
                  </button>
                  <a className="soft" download href={asset(focus.media!, 'download')}>
                    <DownloadSimple />
                    下载 MP4
                  </a>
                  {focus.generation?.video && (
                    <button onClick={() => reuse(focus.generation!, focus.model)}>
                      <VideoCamera />
                      复用视频参数
                    </button>
                  )}
                </>
              ) : picked.length === 1 ? (
                <button disabled={focus.locked} onClick={refs.begin}>
                  <CursorClick />
                  {focus.inputs?.length ? '管理参考' : '添加参考'}
                </button>
              ) : (
                !picked.some((i) => i.draft || i.clip) && (
                  <button onClick={() => refs.create()}>
                    <Sparkle />
                    组合参考
                  </button>
                )
              )}
              {canLab && (
                <>
                  <button onClick={() => letter(photos[0])}>
                    <TextAa />
                    图片改字
                  </button>
                  <button onClick={() => edit('click')}>
                    <CursorClick />
                    点选编辑
                  </button>
                  <button onClick={() => edit('adjust')}>
                    <SlidersHorizontal />
                    调色
                  </button>
                  <button onClick={() => edit('crop')}>
                    <Crop />
                    裁剪
                  </button>
                  <button onClick={() => work('slice')}>
                    <GridFour />
                    切片
                  </button>
                  {groupLayers.length ? (
                    <button onClick={() => show('layers')} title="独显、调整顺序、平铺或导出图层">
                      <Stack />
                      管理图层 · {groupLayers.length}
                    </button>
                  ) : (
                    <button
                      title="用 Nano Banana 3 自动识别或指定图层"
                      onClick={() => (splitting ? taskAccess() : split(photos[0]))}
                    >
                      <Stack />
                      {splitting ? '分层中…' : '图片分层'}
                    </button>
                  )}
                  {(preview || nano(current) || current.kind === 'openai') && (
                    <button onClick={() => edit('mask')}>
                      <PaintBrush />
                      局部编辑
                    </button>
                  )}
                </>
              )}
              {(photos.length === 2 ||
                (photos.length === 1 && (!!focus.parents?.length || !!focus.inputs?.length))) && (
                <button onClick={compare}>
                  <Columns />
                  对比
                </button>
              )}
              {photos.length > 1 && (
                <button onClick={align}>
                  <Stack />
                  {groupText}
                </button>
              )}
              {photos.length === 1 && (
                <button onClick={() => toggle('inspect')}>
                  <ArrowsOut />
                  更多工具
                </button>
              )}
              {!photos.length && !focus.draft && !focus.clip && (
                <button disabled={focus.locked} onClick={() => openItem(focus)}>
                  <NotePencil />
                  编辑文字
                </button>
              )}
              {!photos.length && !focus.draft && !focus.clip && (
                <NoteColors
                  item={focus}
                  onChange={(noteTone) =>
                    board.patch(
                      () => ({ noteTone }),
                      picked.filter((i) => !i.locked && !i.draft && !i.media).map((i) => i.id),
                    )
                  }
                />
              )}
              {draft && (
                <button onClick={() => document.getElementById('instruction')?.focus()}>
                  <NotePencil />
                  填写描述
                </button>
              )}
              {focus.parents?.length ? (
                <button
                  onClick={() => {
                    const parents = resolveIds(items, focus.parents ?? []).filter((i) => !i.hidden)
                    const src = parents.filter((i) => !i.draft)
                    const origin = parents.find((i) => i.draft)
                    if (focus.clip && !origin)
                      return focus.generation?.video
                        ? reuse(focus.generation, focus.model)
                        : notify('来源已移除')
                    if ((!src.length || focus.clip) && origin) {
                      setMode('select')
                      board.select([origin.id])
                      focusOn([origin])
                      requestAnimationFrame(() => document.getElementById('instruction')?.focus())
                      return
                    }
                    if (src.length) {
                      const sourceWords = compileGeneration(src, '').prompt
                      const stored = focus.text || focus.prompt || recipe.prompt
                      const prompt =
                        sourceWords && stored.startsWith(sourceWords)
                          ? stored.slice(sourceWords.length).trimStart()
                          : stored
                      refs.create(
                        src.map((i) => i.id),
                        undefined,
                        prompt.slice(0, 8000),
                      )
                      setMode('select')
                      document.getElementById('instruction')?.focus()
                    } else notify('来源已隐藏，请先在图层中显示')
                  }}
                >
                  <Graph />
                  使用来源
                </button>
              ) : null}
              <b className="divider" />
              <Tool label="复制副本" onClick={() => board.duplicate()}>
                <Copy />
              </Tool>
              <Tool label="删除所选" disabled={picked.every((i) => i.locked)} onClick={() => board.remove()}>
                <Trash />
              </Tool>
            </div>
          )}
          {panel !== 'inspect' && (
            <Tool label="操作指南" className="help float" onClick={() => toggle('help')}>
              <Question />
            </Tool>
          )}
          {!edges.length && draft?.video && (
            <VideoComposer
              key={draft.id}
              frame={draft}
              spec={draft.video}
              refs={refs}
              channels={videoChannels}
              autoLinks={!!relay}
              update={updateVideo}
              connect={() => {
                suggest(draft.video!.model)
                configure('channels')
              }}
              pick={() => chooseImage(undefined, true)}
              run={prepareVideo}
              busy={tasks.busy || uploading}
              job={videoJob}
              tasks={() => taskAccess('video')}
            />
          )}
          {!edges.length && !draft?.video && !clips.length && (
            <Composer
              drawing={{ ...drawing, photos: refs.sources.filter((i) => i.media).length }}
              opened={panel === 'options'}
              set={set}
              refs={refs}
              pick={() => chooseImage(undefined, true)}
              prompts={() => toggle('prompts')}
              options={() => toggle('options')}
              run={() => safe(send())}
              busy={tasks.busy || uploading}
              pending={tasks.jobs.filter((j) => active(j) && jobCategory(j.input) === 'image').length}
              tasks={() => taskAccess('image')}
            />
          )}
          {(status === 'error' || status === 'conflict') && (
            <div role="alert" className="save-error float row">
              <WarningCircle />
              {error}
              <button
                className="btn"
                onClick={() =>
                  safe(
                    status === 'conflict'
                      ? changeProject(undefined, doc.title.slice(0, 90) + ' · 冲突副本', true)
                      : board.flush(),
                  )
                }
              >
                {status === 'conflict' ? '另存副本' : '重试保存'}
              </button>
            </div>
          )}
          {(notice || uploading) && (
            <div className="toast" role="status">
              {uploading ? '正在导入图片…' : notice}
            </div>
          )}
        </section>
        {panel && (
          <aside className="inspector">
            <div className="row between side-title">
              <h2>{panels[panel]}</h2>
              <Tool label="关闭侧栏" onClick={() => show(undefined)}>
                <X />
              </Tool>
            </div>
            <div className="scroll">
              {panel === 'help' && (
                <>
                  <p className="subtle">
                    选中图片后，直接在下方描述需要的变化。新图片会放在原图旁，不会覆盖原件。
                  </p>
                  <p className="subtle">
                    选中图片和文字后点左侧「视频」，或把参考连入视频生成框。首尾帧按顺序分配。要求 HTTPS
                    的型号可在确认时填写图片直链；没有直链可改选支持本地图片的渠道。视频逐个确认费用，不参与批量绘图。
                  </p>
                  <p className="subtle">
                    点线或从空白处拖框划过曲线，按 Delete 断开。按住 Alt 拖框只选线，Shift
                    加选。也可点线中间的剪刀。虚线只会隐藏，不会清除生成记录。
                  </p>
                  <p className="subtle">
                    多选图片或文字后，从任一选中项的圆点拖到目标，即可批量连线。选中单张图后点「图片分层」，可用香蕉
                    3 生成独立的透明前景；点「管理图层」调整顺序或导出。
                  </p>
                  <p className="subtle">
                    点击「选参考」再按顺序点选图片，完成后会创建生成框。也可从图片右侧圆点拖向目标。选中图片作为目标时，它固定为图1。实线是本次输入，虚线表示历史来源。
                  </p>
                  <p className="subtle">
                    下方图号和提交顺序一致。可拖动或用箭头调序，点击图号插入 @图1。试绘多图只做拼版，选择 AI
                    模型后才能融合生成。
                  </p>
                  {shortcutRows.map(([a, b]) => (
                    <div className="row between shortcut" key={a}>
                      <span>{a}</span>
                      <kbd>{b}</kbd>
                    </div>
                  ))}
                  <p className="subtle">首次使用为访客模式。请注册账号以保留画板并连接 AI 模型。</p>
                  <button className="btn" onClick={() => configure('account')}>
                    账号设置
                    <ArrowRight />
                  </button>
                </>
              )}
              {panel === 'projects' && (
                <div className="fields">
                  <button className="btn solid" onClick={newProject}>
                    <Plus />
                    新建画板
                  </button>
                  <div className="row wrap">
                    <button className="soft" onClick={rename}>
                      <NotePencil />
                      重命名
                    </button>
                    <button
                      className="soft"
                      onClick={() =>
                        safe(changeProject(undefined, doc.title.slice(0, 100) + ' · 副本', true))
                      }
                    >
                      <Copy />
                      创建副本
                    </button>
                  </div>
                  <div>
                    {projects.map((p) => (
                      <div key={p.id} className={'row list-item ' + (p.id === doc.id ? 'is-on' : '')}>
                        <button
                          className="grow"
                          onClick={() => (p.id === doc.id ? show(undefined) : safe(changeProject(p.id)))}
                        >
                          <strong>{p.id === doc.id ? doc.title : p.title}</strong>
                          <small>{new Date(p.updated).toLocaleString('zh-CN')}</small>
                        </button>
                        {p.id === doc.id ? (
                          <Check />
                        ) : (
                          <Tool
                            label={'删除 ' + p.title}
                            onClick={() =>
                              ask({
                                title: '删除画板？',
                                label: `「${p.title}」与生成记录将永久删除。已有图片和视频仍保留在素材库。`,
                                danger: true,
                                button: '确认删除',
                                run: async () => {
                                  await api('/projects/' + p.id, 'DELETE')
                                  setProjects(await listProjects())
                                },
                              })
                            }
                          >
                            <Trash />
                          </Tool>
                        )}
                      </div>
                    ))}
                  </div>
                  {user.role === 'guest' && (
                    <button className="tip" onClick={() => configure('account')}>
                      当前使用访客身份。注册后保留这里的画板，并可跨设备使用。
                      <ArrowSquareOut />
                    </button>
                  )}
                </div>
              )}
              {panel === 'assets' && (
                <div className="fields">
                  <HistoryFilters label="素材类型" value={assetFilter} onChange={filterAssets} />
                  {assetFilter !== 'video' && (
                    <button
                      className="btn"
                      onClick={() => {
                        chooseImage(assetPlacement.current)
                        assetPlacement.current = undefined
                      }}
                    >
                      <UploadSimple />
                      上传图片并放入画布
                    </button>
                  )}
                  <input
                    type="search"
                    aria-label="搜索素材"
                    value={query}
                    placeholder="按文件名搜索"
                    onChange={(e) => filter(e.target.value)}
                  />
                  <div className="assets">
                    {assetButtons.map((m) => (
                      <button
                        key={m.id}
                        title={'添加 ' + m.name}
                        onClick={() => {
                          const point = assetPlacement.current
                          assetPlacement.current = undefined
                          const group = board.add([m], [], point)
                          if (point) show(undefined)
                          else focusOn(group)
                        }}
                      >
                        <img loading="lazy" src={asset(m.id, 'thumb')} alt={m.name} />
                        <span>{m.name}</span>
                        <small>
                          {mediaCategory(m) === 'video' ? '视频 · ' : ''}
                          {m.width} × {m.height}
                        </small>
                      </button>
                    ))}
                  </div>
                  {!assetButtons.length && (
                    <p className="subtle" role="status">
                      {query.trim()
                        ? '没有匹配的素材，请试试其他文件名或类型。'
                        : assetFilter === 'video'
                          ? '还没有视频。生成完成后，成片会出现在这里。'
                          : `还没有${assetFilter === 'all' ? '素材' : '图片'}。可以先上传一张图片。`}
                    </p>
                  )}
                </div>
              )}
              {panel === 'layers' && (
                <div className="fields">
                  {!!groupLayers.length && (
                    <Suspense fallback={<small>正在加载图层…</small>}>
                      <LayerStack board={board} item={focus} frame={focusOn} notify={notify} meta={lookup} />
                    </Suspense>
                  )}
                  <div className="row between">
                    <label className="row">
                      <input
                        type="checkbox"
                        checked={!!scene.links}
                        onChange={() => {
                          if (edges.length) board.select([])
                          board.change({ links: !scene.links })
                        }}
                      />
                      显示输入参考线
                    </label>
                    <Tool
                      label="全选"
                      onClick={() => board.select(items.filter(isCanvasItemVisible).map((i) => i.id))}
                    >
                      <SelectionAll />
                    </Tool>
                  </div>
                  <div className="reference-key">
                    <span>输入参考</span>
                    <span>历史来源</span>
                  </div>
                  {items.some((i) => i.mutedParents?.length && !i.locked) && (
                    <button
                      className="soft"
                      onClick={() =>
                        board.edit(
                          items.map((i) =>
                            !i.locked && i.mutedParents?.length ? { ...i, mutedParents: undefined } : i,
                          ),
                          [],
                          { links: true },
                        )
                      }
                    >
                      恢复隐藏的来源线
                    </button>
                  )}
                  <div>
                    {items
                      .filter((i) => !groupLayers.length || i.group !== focus.group)
                      .slice()
                      .reverse()
                      .map((i) => (
                        <div className={'layer row ' + (selected.includes(i.id) ? 'is-on' : '')} key={i.id}>
                          <button
                            className="row grow"
                            onClick={(e) => {
                              showNode(i, e.shiftKey)
                            }}
                          >
                            {i.clip || i.video ? (
                              <VideoCamera />
                            ) : i.media ? (
                              <img src={asset(i.media, 'thumb')} alt="" />
                            ) : i.draft ? (
                              <Sparkle />
                            ) : (
                              <TextT />
                            )}
                            <span>{i.name}</span>
                          </button>
                          <Tool
                            label={i.locked ? '解锁' : '锁定'}
                            onClick={() => board.patch(() => ({ locked: !i.locked }), [i.id])}
                          >
                            {i.locked ? <LockSimple /> : <LockSimpleOpen />}
                          </Tool>
                          <Tool
                            label={i.hidden ? '显示' : '隐藏'}
                            onClick={() => {
                              board.patch(() => ({ hidden: !i.hidden }), [i.id])
                              board.select(selected.filter((id) => id !== i.id))
                            }}
                          >
                            {i.hidden ? <EyeSlash /> : <Eye />}
                          </Tool>
                        </div>
                      ))}
                  </div>
                  {picked.length === 1 && !groupLayers.length && !focus.locked && (
                    <div className="row wrap">
                      <button
                        className="soft"
                        onClick={() =>
                          ask({
                            title: '重命名图层',
                            label: '图层名称',
                            value: focus.name,
                            run: (name) => board.patch(() => ({ name })),
                          })
                        }
                      >
                        <NotePencil />
                        重命名
                      </button>
                      {[-1, 1].map((d) => (
                        <button
                          className="soft"
                          key={d}
                          onClick={() => {
                            const a = [...items],
                              n = a.indexOf(focus)
                            if (n + d >= 0 && n + d < a.length) {
                              a.splice(n, 1)
                              a.splice(n + d, 0, focus)
                              board.edit(a)
                            }
                          }}
                        >
                          {d === 1 ? (
                            <>
                              <ArrowUp />
                              上移
                            </>
                          ) : (
                            <>
                              <ArrowDown />
                              下移
                            </>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                  {photos.length > 1 && !groupLayers.length && (
                    <button className="btn" onClick={align}>
                      对齐叠放
                    </button>
                  )}
                </div>
              )}
              {panel === 'export' && (
                <div className="fields">
                  <p className="subtle">
                    {selectedRegion
                      ? `当前区域 · ${downloadSet.length} 个可见元素`
                      : picked.length
                        ? `已选中 ${downloadSet.length} 个可见元素`
                        : `全部 ${downloadSet.length} 个可见元素`}
                    。在画布上选择可更改导出范围。
                  </p>
                  <button
                    className="btn solid"
                    disabled={!originalSet.length || exporting}
                    onClick={() => void saveImage('original')}
                  >
                    <DownloadSimple />
                    {originalSet.some((i) => i.clip)
                      ? originalSet.length > 1
                        ? '打包原件 · ZIP'
                        : '下载视频 · MP4'
                      : originalSet.length > 1
                        ? '打包原图 · ZIP'
                        : '下载原图'}
                  </button>
                  {originalSet.some((i) => i.clip) && (
                    <small>静态导出及复制将使用视频封面，不含动态画面和声音。</small>
                  )}
                  <button
                    className="btn"
                    disabled={!downloadSet.length || exporting}
                    onClick={() => void saveImage('composite')}
                  >
                    <FloppyDisk />
                    按画布排版合成 PNG
                  </button>
                  <button
                    className="btn"
                    disabled={!downloadSet.length || exporting}
                    onClick={() => void saveImage('psd')}
                  >
                    <StackSimple />
                    导出分层 PSD
                  </button>
                  <small>
                    图片和便签分别保留为独立像素层。导出叠放组的隐藏层，请使用「管理图层 → 分层 PSD」。
                  </small>
                  <button
                    className="btn"
                    disabled={!downloadSet.length || exporting}
                    onClick={() => void saveImage('copy')}
                  >
                    <ClipboardText />
                    复制到剪贴板
                  </button>
                  <small>合成图保留透明区域，长边最高 8192 像素，总像素不超过 3200 万。</small>
                </div>
              )}
              {panel === 'inspect' &&
                (photos.length !== 1 ? (
                  <p>请先选择一张图片。</p>
                ) : (
                  <div className="fields">
                    <ImageActions
                      key={photos[0].id}
                      item={photos[0]}
                      media={lookup.get(photos[0].media!)}
                      channel={current}
                      channels={nonVideoChannels}
                      busy={tasks.busy}
                      edit={edit}
                      retype={() => letter(photos[0])}
                      work={work}
                      compare={compare}
                      settings={configureAI}
                      notify={notify}
                      reuse={() => reuse(photos[0].generation!)}
                      download={() => safe(originals([photos[0]], doc.title))}
                      copy={() =>
                        safe(composite([photos[0]], doc.title, lookup, true).then(() => notify('已复制图片')))
                      }
                      apply={(prompt) => {
                        board.select([photos[0].id])
                        if (picked.length === 1) set({ ...recipe, prompt })
                        else
                          board.change({
                            items: board.items.map((i) =>
                              i.id === photos[0].id ? { ...i, composition: prompt } : i,
                            ),
                          })
                        show(undefined)
                        requestAnimationFrame(() => document.getElementById('instruction')?.focus())
                      }}
                      task={(type) => {
                        if (type === 'layers') {
                          if (splitting) taskAccess()
                          else split(photos[0])
                        } else safe(special(type, '将图片转为可编辑的分层 SVG'))
                      }}
                      replace={async (file) => {
                        const original = photos[0]
                        const media = await upload(file, file.name)
                        remember([media])
                        const currentItem = board.items.find((i) => i.id === original.id)
                        if (!currentItem || currentItem.locked || currentItem.media !== original.media)
                          throw Error('原图已变化，新图片已放入素材库')
                        board.patch(
                          (i) => ({
                            media: media.id,
                            retype: undefined,
                            name: media.name.replace(/\.[^.]+$/, ''),
                            h: Math.max(1, (i.w * media.height) / media.width),
                            generation: undefined,
                            parents: undefined,
                            mutedParents: undefined,
                            task: undefined,
                            prompt: undefined,
                            model: undefined,
                            group: undefined,
                          }),
                          [original.id],
                        )
                        notify('图片已替换，原图仍在素材库')
                      }}
                    />
                    {!!groupLayers.length && (
                      <button className="btn" onClick={() => show('layers')}>
                        <Stack />
                        管理这组图层
                      </button>
                    )}
                  </div>
                ))}
              {panel === 'options' && (
                <DrawingOptions key={drawing.current.id + ':' + (refs.target?.id ?? 'board')} d={drawing} />
              )}
              {panel === 'prompts' && (
                <PromptLibrary
                  text={recipe.prompt}
                  apply={(prompt) => {
                    set({ ...recipe, prompt })
                    show(undefined)
                    document.getElementById('instruction')?.focus()
                  }}
                  fail={fail}
                />
              )}
              {panel === 'jobs' && (
                <HistoryFilters label="生成记录类型" value={jobFilter} onChange={filterJobs} />
              )}
              {panel === 'jobs' && jobFilter !== 'video' && (
                <button
                  className="btn"
                  title="仅批量生成图片"
                  disabled={!items.some((i) => i.draft && !i.video && !i.hidden) || tasks.busy}
                  onClick={() => reviewFrames(items.filter((i) => i.draft && !i.video && !i.hidden))}
                >
                  <Sparkle />
                  批量生成 · 全画板
                </button>
              )}
              {panel === 'jobs' && (
                <Jobs
                  jobs={
                    jobFilter === 'all'
                      ? tasks.jobs
                      : tasks.jobs.filter((j) => jobCategory(j.input) === jobFilter)
                  }
                  empty={jobFilter === 'all' ? undefined : `本画板还没有${filterLabels[jobFilter]}生成记录。`}
                  names={new Map(items.filter((i) => i.draft).map((i) => [i.id, i.name]))}
                  retry={retry}
                  fail={fail}
                  reuse={(j) => reuse(j.input, j.model)}
                  refresh={tasks.refresh}
                  put={(j) => {
                    if (j.input.action === 'layers') {
                      const existing = items.filter((i) => i.task === j.id && i.group)
                      const stack = existing.length ? stackLayers(items, existing.at(-1)!) : []
                      const found =
                        stack.length === j.results[0]?.media.length ? stack : board.receive(j, true)
                      if (!found.length) return notify('该任务没有完整的图层组')
                      board.select([(found.filter((i) => !i.hidden).at(-1) ?? found.at(-1)!).id])
                      show('layers')
                      focusOn(found)
                      return
                    }
                    const group = items.filter((i) => i.task === j.id && !i.hidden)
                    const found = group.length
                      ? group
                      : j.input.video
                        ? board.receive(j, true)
                        : board.add(
                            j.results.flatMap((r) => r.media),
                            j.input.sources,
                          )
                    board.select(found.map((i) => i.id))
                    focusOn(found)
                  }}
                />
              )}
            </div>
          </aside>
        )}
      </div>
      {box && <Ask box={box} onClose={() => ask(undefined)} fail={fail} />}
      {player && <VideoPlayer item={player} close={() => play(undefined)} />}
      {confirmation && (
        <ConfirmVideo
          review={confirmation}
          onRelay={setRelay}
          configure={
            user.role === 'admin'
              ? () => {
                  confirmVideo(undefined)
                  configure('video-relay')
                }
              : undefined
          }
          close={() => confirmVideo(undefined)}
          send={async (input, urls, revision) => {
            await board.flush()
            await tasks.post(input, urls, revision)
          }}
          fail={fail}
        />
      )}
      {editingNote && (
        <Suspense fallback={null}>
          <MentionEditor
            item={editingNote}
            items={items}
            onClose={() => editNote(undefined)}
            fail={fail}
            onSave={({ text, mentions }) => {
              const note = board.items.find((n) => n.id === editingNote.id)
              if (!note || note.locked || note.text !== editingNote.text)
                throw Error('文字已改变或锁定，请重新打开后编辑')
              board.patch(
                () => ({
                  text,
                  mentions: mentions.length ? mentions : undefined,
                  name: text.slice(0, 26),
                  h: noteHeight(text, note.w),
                }),
                [note.id],
              )
            }}
          />
        </Suspense>
      )}
      <Suspense fallback={<div className="toast">正在加载工具…</div>}>
        {batch && (
          <Batch
            rows={batch}
            guest={user.role === 'guest'}
            close={() => review(undefined)}
            focus={(id) => {
              review(undefined)
              const node = items.find((i) => i.id === id)
              if (node) showNode(node)
            }}
            run={async (inputs) => {
              await board.flush()
              const results = await tasks.postBatch(inputs)
              const token = results[0].input.key.slice(0, results[0].input.key.lastIndexOf(':'))
              batchProgress.current.set(token, { total: results.length, finished: 0, photos: 0, failed: 0 })
              review(undefined)
              filterJobs('image')
              show('jobs')
              requestAnimationFrame(() => {
                const keys = new Set(results.map((job) => job.input.key))
                camera.current?.revealGeneration(
                  board.get().generationFrames.filter((slot) => keys.has(slot.key)),
                )
              })
              notify(`已提交 ${results.length} 个生成框 · 可分别取消`)
            }}
          />
        )}
        {retype && (
          <Retype
            key={retype.id}
            item={retype}
            channels={nonVideoChannels}
            current={current}
            close={() => letter(undefined)}
            configure={() => configure('channels')}
            save={async (file, edits) => {
              const media = await upload(file, file.name)
              remember([media])
              const [next] = arrange([media], board.items, [retype.id])
              next.retype = edits
              board.edit([...board.items, next], [next.id])
              show(undefined)
              focusOn([retype, next])
              notify('已另存改字副本，可再次编辑')
              letter(undefined)
            }}
          />
        )}
        {layers && (
          <LayerForm
            source={layers}
            meta={lookup.get(layers.media!)}
            channels={drawingChannels}
            current={current}
            previous={
              tasks.jobs.find((j) => j.input.action === 'layers' && j.input.layers?.length)?.input.layers
            }
            close={() => split(undefined)}
            configure={() => {
              suggest(nb3)
              configure('channels')
            }}
            submit={async (channel, names) => {
              if (!nano(channel) || waiting(channel) || !drawingChannels.some((c) => c.id === channel.id))
                throw Error('请先连接 Nano Banana 3 渠道')
              if (!board.items.some((i) => i.id === layers.id && i.media === layers.media && !i.hidden))
                throw Error('原图已变化，请重新选择图片')
              await tasks.post({
                ...initial,
                action: 'layers',
                channel: channel.id,
                refs: [layers.media!],
                sources: [layers.id],
                ratio: 'auto',
                tier: '2K',
                layers: names,
              })
              notify('已提交图片分层，可在生成记录中查看进度')
            }}
          />
        )}
        {settings && (
          <Settings
            tab={settings === 'video-relay' ? 'admin' : settings}
            openVideoRelay={settings === 'video-relay'}
            project={doc}
            suggestedModel={suggestion}
            user={user}
            channels={channels}
            onClose={() => {
              configure(undefined)
              suggest(undefined)
            }}
            onChannels={(a, added) => {
              setChannels(a)
              if (draft?.video) {
                const connected = newlyConnectedVideoChannel(channels, a, draft.video, suggestion)
                if (connected && !draft.locked) updateVideo(videoDefaults(connected, draft.video))
                else if (
                  matchingVideoChannel(videoChannels, draft.video) &&
                  !matchingVideoChannel(a, draft.video)
                )
                  notify('原视频渠道不可用或兼容规格已变更。生成参数已保留，请重新选择。')
                return
              }
              if (added) {
                if (retype || (layers && nano(added))) {
                  configure(undefined)
                  suggest(undefined)
                } else drawing.choose(added)
              } else if (
                !a.some((c) => c.id === recipe.channel && (!c.modelType || c.modelType === 'image')) &&
                !waiting(current)
              )
                notify('当前绘图渠道已移除或改为其他类型，请重新选择')
            }}
            beforeAuth={() => board.flush()}
          />
        )}
        {workshop && photos.length === 1 && (
          <ImageWorkshop
            mode={workshop}
            src={asset(photos[0].media!)}
            name={photos[0].name}
            channels={drawingChannels}
            current={current}
            allow8k={data.limits.allow8k}
            configure={() => {
              work(undefined)
              configureAI()
            }}
            submit={async (operation) => {
              const source = photos[0]
              if (!board.items.some((i) => i.id === source.id && i.media === source.media && !i.hidden))
                throw Error('原图已变化，请重新选择图片')
              if (
                !drawingChannels.some(
                  (c) => c.id === operation.channel && !waiting(c) && c.kind !== 'preview',
                )
              )
                throw Error('请选择已连接的图像模型')
              await tasks.post({
                ...initial,
                ...operation,
                ratio: 'auto',
                refs: [source.media!],
                sources: [source.id],
              })
              show(undefined)
              notify(
                `已提交${operation.action === 'outpaint' ? ' AI 扩边' : '模型超分'}，可在生成记录中查看进度`,
              )
              requestAnimationFrame(() =>
                camera.current?.revealGeneration(
                  board.get().generationFrames.filter((f) => f.sources.includes(source.id)),
                ),
              )
            }}
            onClose={() => work(undefined)}
            onSave={async (images) => {
              const made: Media[] = []
              try {
                for (const { file, name } of images) made.push(await upload(file, name))
              } catch (err) {
                if (made.length) throw Error(`已上传 ${made.length} 张到素材库，未放入画布。${message(err)}`)
                throw err
              } finally {
                remember(made)
              }
              const group = board.add(made, [photos[0].id])
              show(undefined)
              focusOn(group.length > 1 ? group : [photos[0], ...group])
              notify(`已另存 ${group.length} 张图片`)
            }}
          />
        )}
        {lab && photos.length > 0 && (
          <PhotoLab
            mode={lab}
            maskMode={
              preview
                ? 'preview'
                : waiting(current) || (!nano(current) && current.kind !== 'openai')
                  ? 'unavailable'
                  : 'online'
            }
            maskProvider={`${current.name} · ${current.model}`}
            images={photos.map((i) => ({ name: i.name, url: asset(i.media!) }))}
            onClose={() => edit(undefined)}
            onSave={async (file, name) => {
              const m = await upload(file, name)
              remember([m])
              const group = board.add([m], [photos[0].id])
              focusOn([photos[0], ...group])
            }}
            onMask={async (file, prompt) => {
              if (waiting(current) || (!preview && !nano(current) && current.kind !== 'openai'))
                throw Error('请先在创作栏连接支持局部编辑的模型')
              const mask = await upload(file, '选区.png')
              await special('mask', prompt, { mask: mask.id, tier: current.kind === 'openai' ? '1K' : '2K' })
            }}
          />
        )}
      </Suspense>
    </main>
  )
}
export default function Studio() {
  return (
    <IconContext.Provider value={{ size: 19, weight: 'regular' }}>
      <BrandProvider>
        <App />
      </BrandProvider>
    </IconContext.Provider>
  )
}
