// Wire format only. Both applications use type-only imports. All times are Unix ms.
import type { RegionMeta } from './regions.ts'
import type { RetypeEdit } from './retype.ts'
export type Role = 'guest' | 'member' | 'admin'
export type User = { id: string; name: string; role: Role }
export type Media = { id: string; name: string; width: number; height: number; mime: string; created: number }
export type MediaSource = string // opaque media id; URLs never enter the saved board
// Explicit @图N spans in a note, anchored to a canvas item, not a mutable input index.
export type ImageMention = { start: number; end: number; itemId: string }
export type Item = {
  id: string
  name: string
  x: number
  y: number
  w: number
  h: number
  media?: MediaSource
  clip?: true // a playable MP4 result; never a still-image reference
  text?: string
  mentions?: ImageMention[]
  noteTone?: 'auto' | 'yellow' | 'blue' | 'rose' | 'green'
  // Ordered, editable inputs; unlike parents these are not a generated result's provenance.
  inputs?: string[]
  draft?: boolean
  video?: VideoDraft // present only on independent video generator nodes
  drawing?: Drawing
  composition?: string
  parents?: string[]
  mutedParents?: string[] // hidden provenance lines; original media and task lineage stay intact
  hidden?: boolean
  locked?: boolean
  prompt?: string
  model?: string
  task?: string
  group?: string
  region?: RegionMeta
  retype?: RetypeEdit
  generation?: Recipe
}
export type View = { x: number; y: number; k: number }
export type Scene = { items: Item[]; view?: View; links?: boolean; received?: string[]; drawing?: Drawing }
export type Project = { id: string; title: string; rev: number; updated: number; scene: Scene }
export type Summary = Omit<Project, 'scene'>
export type ModelType = 'image' | 'text' | 'video'
export type Channel = {
  id: string
  name: string
  kind: 'openai' | 'gemini' | 'preview'
  model: string
  modelType?: ModelType // legacy channel data without a classification is treated as image
  videoProfile?: string // custom video ID only: explicit wire-compatible preset, not the model sent upstream
  url: string
  shared: boolean
}
export type ImageTarget = { width: number; height: number; anchor?: number }
export type VideoOptions = {
  linkCount?: number // number of HTTPS images to re-enter at confirmation, never their URLs
  videoProfile?: string // snapshot; changing the channel profile requires reselecting before a new submission
  seconds: number
  resolution: '480p' | '720p' | '768p' | '960p' | '1024p' | '1080p' | '4k'
  mode: 'frames' | 'reference' | 'last'
}
export type VideoDraft = VideoOptions & { channel: string; model: string; ratio: string }
export type Recipe = {
  channel: string
  prompt: string
  count: number
  refs: string[]
  ratio: string
  tier: '1K' | '2K' | '4K' | '8K'
  action: 'create' | 'upscale' | 'layers' | 'svg' | 'mask' | 'outpaint' | 'video'
  video?: VideoOptions
  target?: ImageTarget // Final pixels, not the provider's working canvas. Anchor: 0–8 in row order.
  format: 'png' | 'jpeg' | 'webp'
  transparent?: boolean
  layers?: string[]
  mask?: string
  quality?: 'low' | 'medium' | 'high' | 'auto' | 'xhigh' | 'max'
  autoScale?: boolean
  pixels?: string
  thinking?: 'MINIMAL' | 'MEDIUM' | 'HIGH'
  search?: boolean
  previous?: string
}
// Editable settings do not hold historical inputs, prompts, URLs or provider credentials.
export type Drawing = Pick<
  Recipe,
  | 'channel'
  | 'count'
  | 'ratio'
  | 'tier'
  | 'format'
  | 'transparent'
  | 'quality'
  | 'pixels'
  | 'autoScale'
  | 'thinking'
  | 'search'
> & { model: string; kind: Channel['kind'] }
export type JobInput = Recipe & { project: string; key: string; sources: string[]; videoConfirmed?: true }
export type Job = {
  id: string
  input: JobInput
  created: number
  updated: number
  model: string
  progress?: number
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  results: { index: number; media: Media[]; error?: string; warning?: string }[]
}
export type Overview = {
  users: User[]
  projects: number
  media: number
  jobs: number
  running: number
  waiting: number
  concurrency: number
  errors: { message: string; created: number }[]
}
