import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { httpError } from './core.ts'

const run = promisify(execFile)
export const videoMime = 'video/mp4'
export const maxVideoBytes = 128 * 1024 * 1024
export const videoBlockBytes = 256 * 1024
const maxSide = 4096
const maxDuration = 300
// A missing decoder should fail before a new, potentially billable POST, not after it.
export async function videoToolsAvailable() {
  try {
    await Promise.all(
      ['ffmpeg', 'ffprobe'].map((tool) =>
        run(tool, ['-version'], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 }),
      ),
    )
    return true
  } catch {
    return false
  }
}
const mp4Brand = /^(?:isom|iso[2-9]|mp4[12]|avc1|dash|M4V |MSNV|cmf[cs])$/

function hasMp4Signature(data: Buffer) {
  if (data.length < 16 || data.toString('latin1', 4, 8) !== 'ftyp') return false
  const size = data.readUInt32BE(0)
  if (size < 16 || size > 4096 || size > data.length || size % 4 !== 0) return false
  for (let i = 8; i < size; i += 4) {
    if (i !== 12 && mp4Brand.test(data.toString('latin1', i, i + 4))) return true
  }
  return false
}

let processing = 0
export async function prepareVideo(data: Buffer) {
  if (data.length > maxVideoBytes) throw httpError(413, '单个视频不能超过 128 MiB')
  if (!hasMp4Signature(data)) throw httpError(415, '视频结果必须是 MP4')
  if (processing >= 2) throw httpError(429, '正在处理其他视频，请稍后重试')
  processing++
  let dir: string | undefined
  try {
    try {
      dir = await mkdtemp(join(tmpdir(), 'studio-video-'))
      // Seekable input is needed for MP4s whose moov box is at the end.
      await writeFile(join(dir, 'input.mp4'), data, { flag: 'wx', mode: 0o600 })
    } catch {
      throw httpError(503, '临时视频存储不可用')
    }

    // Only the fixed local input is allowed. MOV references are explicitly disabled,
    // even file:// references; the selected decoder and process work are bounded.
    const input = [
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-enable_drefs',
      '0',
      '-use_absolute_path',
      '0',
      '-max_streams',
      '16',
      '-codec_whitelist',
      'h264,hevc,av1,vp9,mpeg4,aac,opus,mp3,alac,ac3',
      '-max_pixels',
      String(maxSide * maxSide),
      '-threads',
      '1',
      '-i',
      'input.mp4',
    ]
    const quiet = ['-hide_banner', '-v', 'error', '-max_alloc', String(64 * 1024 * 1024)]
    const opts = { cwd: dir, timeout: 12_000, killSignal: 'SIGKILL' as const, windowsHide: true }
    const { stdout } = await run(
      'ffprobe',
      [
        ...quiet,
        ...input,
        '-select_streams',
        'V',
        '-show_entries',
        'stream=width,height,duration:stream_side_data=rotation:format=duration',
        '-of',
        'json',
      ],
      { ...opts, maxBuffer: 64 * 1024 },
    )
    const probe = JSON.parse(stdout) as {
      streams?: {
        width?: number
        height?: number
        duration?: string
        side_data_list?: { rotation?: number }[]
      }[]
      format?: { duration?: string }
    }
    if (probe.streams?.length !== 1) throw httpError(415, 'MP4 必须包含一个可播放的视频轨道')
    let { width = 0, height = 0 } = probe.streams[0]
    const rotation =
      probe.streams[0].side_data_list?.find((side) => side.rotation !== undefined)?.rotation ?? 0
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
      throw httpError(400, '无法读取视频尺寸')
    if (width > maxSide || height > maxSide) throw httpError(413, '视频单边不能超过 4096 像素')
    if (Math.abs(rotation % 180) === 90) [width, height] = [height, width]
    const duration = Number(probe.format?.duration ?? probe.streams[0].duration)
    if (!Number.isFinite(duration) || duration <= 0) throw httpError(400, '无法读取视频时长')
    if (duration > maxDuration) throw httpError(413, '视频时长不能超过 5 分钟')

    const size = Math.min(1, 512 / Math.max(width, height))
    const scale = `scale=${Math.max(1, Math.round(width * size))}:${Math.max(1, Math.round(height * size))},setsar=1`
    const { stdout: frame } = await run(
      'ffmpeg',
      [
        ...quiet,
        '-nostdin',
        '-xerror',
        '-filter_threads',
        '1',
        ...input,
        '-map',
        '0:V:0',
        '-an',
        '-sn',
        '-dn',
        '-vf',
        scale,
        '-frames:v',
        '1',
        '-c:v',
        'png',
        '-threads',
        '1',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      { ...opts, encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 },
    )
    const thumb = await sharp(frame, { limitInputPixels: 512 * 512, failOn: 'error' })
      .webp({ quality: 82 })
      .toBuffer()
    return { width, height, thumb }
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      throw httpError(503, '视频处理工具不可用，请安装 FFmpeg 和 FFprobe')
    if (error instanceof Error && 'killed' in error && error.killed) throw httpError(422, '视频校验超时')
    throw httpError(400, '无法解码 MP4 视频或生成预览')
  } finally {
    try {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
    } finally {
      processing--
    }
  }
}

export type VideoRange = { start: number; end: number }

/** One inclusive byte interval, open-ended interval, or suffix; null means 416. */
export function parseVideoRange(header: string, size: number): VideoRange | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size < 1) return null
  if (!match[1]) {
    const count = Number(match[2])
    return count > 0 ? { start: Math.max(0, size - count), end: size - 1 } : null
  }
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start <= end ? { start, end } : null
}
