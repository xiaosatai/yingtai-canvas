import { lookup } from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent, request } from 'undici'

// Only these fixed messages may cross the job boundary. In particular, never echo an
// upstream error body, DNS/TLS exception, signed image URL or request header.
export class RenderError extends Error {
  readonly status = 400
}

// Only allowlisted categories and numeric status codes may reach generation history.
export function providerFailure(status?: number, detail?: unknown, context?: 'video') {
  const e = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : {}
  const code = status ?? e.code
  status = typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined
  const signals = [detail, e.code, e.status, e.type, e.param, e.message, e.msg]
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.slice(0, 512))
    .join(' ')
  const reason = () => {
    if (status === 401 || /invalid_api_key|unauthenticated/i.test(signals))
      return '密钥无效或已过期，请检查渠道密钥'
    if (
      /insufficient_quota|billing_hard_limit|insufficient balance|余额不足|额度不足/i.test(signals) ||
      status === 402
    )
      return '渠道余额或额度不足，请检查上游账户用量'
    if (/content_policy|moderation_blocked|safety|内容审核/i.test(signals))
      return '上游内容审核未通过，请检查描述和参考图'
    if (/model_not_found|no available channel|无可用渠道/i.test(signals))
      return '当前分组没有可用的模型渠道，请核对型号和分组'
    if (status === 403 || /permission_denied/i.test(signals))
      return '上游拒绝访问，请核对密钥分组、模型权限与配额'
    if (status === 404) return '找不到模型或接口，请核对模型 ID 和 API 根路径'
    if (status === 413 || /request body too large|请求体大小超过限制/i.test(signals))
      return '上传内容过大，请减少参考图或压缩文件'
    if (status === 429 || /rate_limit|resource_exhausted/i.test(signals))
      return '请求过于频繁或配额不足，请核对用量后再试'
    if (status === 408 || status === 504 || /deadline_exceeded/i.test(signals))
      return '上游等待超时，请先核对用量再决定是否重试'
    if (status && status >= 500) return '上游服务暂不可用，请先核对用量，未自动重试'
    if ((status === 400 || status === 422 || !status) && context === 'video') {
      if (
        /\bgroup\b|model[_ -](?:unavailable|not[_ -]supported)|模型分组|分组.*模型/.test(
          signals.toLowerCase(),
        )
      )
        return '当前分组没有可用的视频模型渠道，请核对型号和分组'
      if (/\bduration\b|\bseconds\b|时长|秒数/i.test(signals))
        return '上游不接受该视频时长，请选择模型支持的秒数'
      if (
        /\bsize\b|invalid_size|aspect[_ -]?ratio|resolution|\bwidth\b|\bheight\b|分辨率|尺寸|宽高比/i.test(
          signals,
        )
      )
        return '上游不接受该视频尺寸，请选择模型支持的比例或分辨率'
      if (
        /\b(?:base64|mime|input_reference|reference_images?|first_frame|last_frame|image_url|images?|jpe?g|png|webp)\b|参考图|图片格式|首帧|尾帧/i.test(
          signals,
        )
      )
        return '上游不接受该视频参考图，请检查图片格式及模型支持的参考方式'
      if (
        /\b(?:content|schema|field|parameter|payload|required|unknown|unrecognized)\b|invalid[_ -](?:argument|request)|字段|参数/i.test(
          signals,
        )
      )
        return '上游不支持所提交的视频字段，请核对模型和渠道的接口规格'
      if (status) return '上游不接受该视频请求，请核对模型、参考图、比例和时长'
    }
    if (/\bsize\b|invalid_size|aspect_ratio|imageSize/i.test(signals))
      return '上游不接受该尺寸，请改用支持的比例或分辨率'
    if (status === 400 || status === 422 || /invalid_argument|invalid_request/i.test(signals))
      return '请求参数不受支持，请核对模型、尺寸、画质和文件格式'
    return '上游未提供可识别的失败原因，请核对渠道和用量，未自动重试'
  }
  return new RenderError(`${status ? `模型接口 HTTP ${status}：` : ''}${reason()}`)
}

const MiB = 1024 * 1024
export const MAX_UPLOAD = 32 * MiB
export const MAX_IMAGE = 32 * MiB
export const MAX_RESULT = 64 * MiB
export const MAX_VIDEO = 128 * MiB
export const MAX_VIDEO_STATUS = MiB

export function publicUrl(raw: string) {
  const url = URL.parse(raw)
  const host = url?.hostname ?? ''
  if (
    !url ||
    !/^https:\/\//i.test(raw) ||
    /[\s\\#]/.test(raw) ||
    raw.length > 8192 ||
    url.port ||
    url.username ||
    url.password ||
    host.length > 253 ||
    isIP(host) ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/.test(host) ||
    /(?:^|\.)(?:localhost|local|internal|home|lan|arpa|onion|invalid|test|example|example\.(?:com|org|net))$/.test(
      host,
    )
  ) {
    throw new RenderError('仅支持使用公网域名的 HTTPS 地址（443 端口，不含凭据或片段）')
  }
  return url
}

export function validateBaseUrl(raw: string): URL {
  const url = publicUrl(raw)
  if (raw.includes('?') || !/^\/[\w./~-]*$/.test(url.pathname)) {
    throw new RenderError('请填写不带查询参数的 API 根路径')
  }
  return url
}

export function isPublicAddress(address: string) {
  if (!isIP(address)) return false
  const ip = ipaddr.parse(address)
  // Reject IPv4-mapped, DNS64, tunnel and local addresses as well as platform
  // management IPs. Only currently allocated global-unicast IPv6 space is eligible.
  return (
    ip.range() === 'unicast' &&
    (ip instanceof ipaddr.IPv4 ? ip.toString() !== '168.63.129.16' : ip.match(ipaddr.IPv6.parse('2000::'), 3))
  )
}

// Validate the very records passed to connect(), not a preliminary resolution that
// could change before the TLS handshake. Keep the hostname for SNI/cert validation.
const publicLookup: LookupFunction = (host, options, done) => {
  lookup(host, { all: true }, (error, records) => {
    if (error || !records.length || records.some((r) => !isPublicAddress(r.address))) {
      done(new RenderError('域名无法解析到安全的公网地址'), '')
    } else if (options.all) {
      done(null, records)
    } else {
      done(null, records[0].address, records[0].family)
    }
  })
}

export type Upload = { body: Buffer; headers: Record<string, string> }

// A catalog GET is authenticated only at the explicitly chosen provider origin. It cannot be
// reused for returned image URLs, and no response details are reflected to callers.
export async function exchangeModelCatalog(
  raw: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<Buffer> {
  const url = validateBaseUrl(raw)
  if (!url.pathname.endsWith('/models')) throw new RenderError('请填写模型 API 根地址')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const dispatcher = new Agent({
    connect: { lookup: publicLookup, timeout: 10000, rejectUnauthorized: true },
    maxResponseSize: MiB,
    pipelining: 0,
  })
  try {
    const auth: Record<string, string> = { accept: 'application/json' }
    for (const [key, value] of Object.entries(headers))
      if (['authorization', 'x-goog-api-key'].includes(key.toLowerCase())) auth[key.toLowerCase()] = value
    const res = await request(url, { method: 'GET', headers: auth, dispatcher, signal: deadline })
    if (res.statusCode !== 200) throw new RenderError(`获取模型目录失败（HTTP ${res.statusCode}）`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of res.body) {
      size += chunk.length
      if (size > MiB) throw new RenderError('上游目录过大')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    if (error instanceof RenderError) throw error
    throw new RenderError(deadline.aborted ? '读取模型目录超时' : '无法读取模型目录，请检查渠道配置')
  } finally {
    await dispatcher.destroy()
  }
}

export type VideoExchangeOptions =
  { kind: 'video-query' | 'video-content'; origin: string; authorization: string } | { kind: 'video-media' }

export class VideoQueryError extends RenderError {
  readonly retryable: boolean
  constructor(retryable: boolean, status?: number) {
    super(`视频状态查询失败${status ? `（HTTP ${status}）` : ''}，请核对上游任务，未重新提交`)
    this.retryable = retryable
  }
}

// A POST is the single billable call. Status and fixed content routes can only
// authenticate to the configured origin; provider-supplied media URLs never can.
// No ambient proxy, redirects, decompression or retry.
export async function exchange(
  raw: string,
  signal: AbortSignal,
  upload?: Upload,
  options?: VideoExchangeOptions,
): Promise<Buffer> {
  const url = publicUrl(raw)
  if (upload && upload.body.length > MAX_UPLOAD) throw new RenderError('请求超过 32 MiB，请减少参考图')
  const authenticated = options && options.kind !== 'video-media' ? options : undefined
  const query = options?.kind === 'video-query'
  const media = options?.kind === 'video-media' || options?.kind === 'video-content'
  if (
    options &&
    (upload ||
      (authenticated &&
        (url.origin !== authenticated.origin ||
          raw.includes('?') ||
          !(
            query ? /\/videos\/[a-z0-9][a-z0-9_-]{0,199}$/i : /\/videos\/[a-z0-9][a-z0-9_-]{0,199}\/content$/i
          ).test(url.pathname))))
  )
    throw new RenderError('视频请求目标不匹配')
  const videoPost = upload && url.pathname.endsWith('/videos')
  const limit = videoPost || query ? MAX_VIDEO_STATUS : upload ? MAX_RESULT : media ? MAX_VIDEO : MAX_IMAGE
  const dispatcher = new Agent({
    connect: { lookup: publicLookup, timeout: 15_000, rejectUnauthorized: true },
    headersTimeout: upload ? 350_000 : 30_000,
    bodyTimeout: 45_000,
    maxResponseSize: limit,
    pipelining: 0,
  })
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(upload ? 360_000 : query ? 20_000 : 60_000)])
  try {
    const { statusCode, body, headers } = await request(url, {
      method: upload ? 'POST' : 'GET',
      dispatcher,
      signal: deadline,
      body: upload?.body,
      headers: upload?.headers ?? {
        accept: query ? 'application/json' : media ? 'video/mp4, application/octet-stream' : 'image/*',
        ...(authenticated
          ? { authorization: authenticated.authorization }
          : { 'user-agent': 'Mozilla/5.0 Studio/1.0' }),
      },
    })
    if (statusCode < 200 || statusCode >= 300) {
      if (query) {
        const retryable = [404, 408, 425, 429, 500, 502, 503, 504].includes(statusCode)
        throw new VideoQueryError(retryable, statusCode)
      }
      if (!upload) throw new RenderError(`模型已响应，下载结果失败（HTTP ${statusCode}），请勿重复提交`)
      let detail: unknown
      try {
        const chunks: Buffer[] = []
        let length = 0
        for await (const chunk of body) {
          length += chunk.length
          if (length > 16 * 1024) break
          chunks.push(chunk)
        }
        if (length <= 16 * 1024) {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          detail = parsed?.error ?? parsed
        }
      } catch {
        // Non-JSON errors (including gateway HTML) still have a usable HTTP status.
      }
      throw providerFailure(statusCode, detail, videoPost ? 'video' : undefined)
    }
    if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
      throw new RenderError('不支持上游返回的压缩编码')
    }
    if (Number(headers['content-length']) > limit) throw new RenderError('模型返回内容过大')
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of body) {
      size += chunk.length
      if (size > limit) throw new RenderError('模型返回内容过大')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    if (error instanceof RenderError) throw error
    if (signal.aborted) signal.throwIfAborted()
    if (query) throw new VideoQueryError(true)
    throw new RenderError(
      deadline.aborted
        ? '请求超时，未自动重试，请先核实用量'
        : upload
          ? '模型请求失败，请检查公网连接、证书和返回大小，未自动重试'
          : media
            ? '模型已响应，下载视频失败，请勿重复提交'
            : '模型已响应，下载图片失败，请勿重复提交',
    )
  } finally {
    await dispatcher.destroy()
  }
}
