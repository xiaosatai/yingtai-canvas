import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { ObjectConfig, ProbeResult } from '../../shared/storage.ts'
import { httpError } from './core.ts'

export type ObjectCredentials = { accessKey: string; secretKey: string; sessionToken?: string }
export type ObjectTarget = ObjectConfig & ObjectCredentials
type Verb = 'PUT' | 'GET' | 'DELETE'
export type ObjectRequest = {
  url: URL
  method: Verb
  headers: Record<string, string>
  data?: Buffer
  maxBytes: number
}
export type ObjectTransport = (input: ObjectRequest) => Promise<{
  status: number
  data: Buffer
  contentRange?: string
}>

const restricted = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['168.63.129.16', 32],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  restricted.addSubnet(network, bits, 'ipv4')
// Exclude special-use IPv6 even from the globally routed aggregate (NAT tunnels and documentation).
for (const [network, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  restricted.addSubnet(network, bits, 'ipv6')
const globalIpv6 = new BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')

export function publicStorageAddress(address: string) {
  const kind = isIP(address)
  return kind === 4
    ? !restricted.check(address, 'ipv4')
    : kind === 6 && globalIpv6.check(address, 'ipv6') && !restricted.check(address, 'ipv6')
}

export function validateObjectConfig(input: ObjectConfig): ObjectConfig {
  let endpoint: URL
  try {
    endpoint = new URL(input.endpoint)
  } catch {
    throw httpError(400, '请输入有效的 HTTPS 对象存储端点')
  }
  const hostname = endpoint.hostname
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.href !== `${endpoint.origin}/` ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,62}$/i.test(hostname) ||
    isIP(hostname) ||
    /\.(?:localhost|local|internal|lan|test|invalid|onion|home\.arpa)$/i.test(hostname)
  )
    throw httpError(400, '端点必须为公开 HTTPS 服务域名，不得包含路径、查询、用户信息或 IP 地址')
  if (
    input.bucket.length < 3 ||
    input.bucket.length > 63 ||
    isIP(input.bucket) ||
    !/^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/.test(input.bucket)
  ) {
    throw httpError(400, 'Bucket 需为 3–63 位小写字母、数字、短横线或点，且不能是 IP 地址')
  }
  if (input.bucket.includes('.') && (input.provider === 'oss' || input.virtualHosted)) {
    throw httpError(400, '含点的 S3 Bucket 请使用路径寻址；阿里云 OSS 不支持含点的 Bucket')
  }
  if (
    !/^[a-z\d][a-z\d-]{0,62}$/.test(input.region) ||
    (input.provider === 'oss' && /^oss-/.test(input.region))
  ) {
    throw httpError(
      400,
      input.provider === 'oss' ? '地域请填写如 cn-hangzhou，不含 oss- 前缀' : '请填写存储服务的签名地域',
    )
  }
  const prefix = input.prefix.replace(/^\/+|\/+$/g, '')
  if (prefix && !/^[\p{L}\p{N}_-]+(?:[./][\p{L}\p{N}_-]+)*$/u.test(prefix)) {
    throw httpError(400, '对象前缀可用文字、数字、下划线、短横线及分隔用的点或斜线')
  }
  if (input.provider === 'oss' && !input.virtualHosted) {
    throw httpError(400, '阿里云 OSS 必须使用 Bucket 子域名寻址')
  }
  return { ...input, endpoint: endpoint.origin, prefix }
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
const uriPart = (part: string) =>
  encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const uriPath = (key: string) => key.split('/').map(uriPart).join('/')

export function buildObjectRequest(
  target: ObjectTarget,
  key: string,
  method: Verb,
  options: {
    data?: Buffer
    mime?: string
    maxBytes?: number
    anonymous?: boolean
    now?: Date
    range?: string
  } = {},
): ObjectRequest {
  const { data, mime, maxBytes = 1024, anonymous, now = new Date(), range } = options
  const url = new URL(target.endpoint)
  const bucketPath = `/${target.bucket}/${uriPath(key)}`
  if (target.virtualHosted) url.hostname = `${target.bucket}.${url.hostname}`
  url.pathname = target.virtualHosted ? `/${uriPath(key)}` : bucketPath
  const headers: Record<string, string> = { host: url.host }
  if (mime) headers['content-type'] = mime
  if (!anonymous) {
    const aliyun = target.provider === 'oss'
    const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const day = iso.slice(0, 8)
    const scheme = aliyun ? 'OSS4-HMAC-SHA256' : 'AWS4-HMAC-SHA256'
    const service = aliyun ? 'oss' : 's3'
    const terminator = aliyun ? 'aliyun_v4_request' : 'aws4_request'
    const scope = `${day}/${target.region}/${service}/${terminator}`
    const prefix = aliyun ? 'x-oss' : 'x-amz'
    const payload = aliyun ? 'UNSIGNED-PAYLOAD' : sha256(data ?? '')
    headers[`${prefix}-date`] = iso
    headers[`${prefix}-content-sha256`] = payload
    if (target.sessionToken) headers[`${prefix}-security-token`] = target.sessionToken
    const names = Object.keys(headers).sort()
    const canonicalHeaders = names.map((name) => `${name}:${headers[name].trim()}\n`).join('')
    const canonical = [
      method,
      aliyun ? bucketPath : url.pathname,
      '',
      canonicalHeaders,
      aliyun ? 'host' : names.join(';'),
      payload,
    ].join('\n')
    const toSign = [scheme, iso, scope, sha256(canonical)].join('\n')
    const signingKey = [day, target.region, service, terminator].reduce<Buffer | string>(
      hmac,
      `${aliyun ? 'aliyun_v4' : 'AWS4'}${target.secretKey}`,
    )
    const signature = hmac(signingKey, toSign).toString('hex')
    headers.authorization = aliyun
      ? `${scheme} Credential=${target.accessKey}/${scope},AdditionalHeaders=host,Signature=${signature}`
      : `${scheme} Credential=${target.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
  }
  if (data) headers['content-length'] = String(data.length)
  // The signature authorizes the private object key. Ranges stay on that key;
  // callers verify the interval and its persisted checksums on receipt.
  if (range) headers.range = range
  return { url, method, headers, data, maxBytes }
}

/** No redirects, proxy forwarding, or re-resolution after checking the connected address. */
export const httpsObjectTransport: ObjectTransport = async ({ url, method, headers, data, maxBytes }) => {
  const signal = AbortSignal.timeout(15_000)
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const expire = () => reject(signal.reason)
    signal.addEventListener('abort', expire, { once: true })
    void lookup(url.hostname, { all: true, verbatim: true })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', expire))
  })
  signal.throwIfAborted()
  if (!addresses.length || addresses.some(({ address }) => !publicStorageAddress(address))) {
    throw new Error('Storage endpoint resolved to a restricted address')
  }
  const { address, family } = addresses.find((item) => item.family === 4) ?? addresses[0]
  return await new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers,
        agent: false,
        rejectUnauthorized: true,
        signal,
        family,
        lookup: (_host, _options, done) => done(null, address, family),
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300 || maxBytes === 0) {
          res.destroy()
          resolve({ status, data: Buffer.alloc(0) })
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          if (total + chunk.length > maxBytes) {
            const error = new Error('Storage response exceeds allowed bytes')
            reject(error)
            req.destroy(error)
            return
          }
          total += chunk.length
          chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () =>
          resolve({ status, data: Buffer.concat(chunks, total), contentRange: res.headers['content-range'] }),
        )
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}

function passed(status: number) {
  return status >= 200 && status < 300
}

export class ObjectOperationError extends Error {
  detail: string
  constructor(detail: string) {
    super(detail)
    this.detail = detail
  }
}

export function objectClient(target: ObjectTarget, transport: ObjectTransport) {
  async function send(key: string, method: Verb, options?: Parameters<typeof buildObjectRequest>[3]) {
    try {
      return await transport(buildObjectRequest(target, key, method, options))
    } catch {
      throw new ObjectOperationError('无法连接存储端点，请检查公网 HTTPS、证书和网络')
    }
  }
  function check(status: number, operation: string) {
    if (passed(status)) return
    if (status === 401 || status === 403)
      throw new ObjectOperationError(`${operation}被拒绝，请检查密钥、签名地域和 Bucket 权限`)
    if (status === 404)
      throw new ObjectOperationError(`${operation}找不到 Bucket 或对象，请检查端点和 Bucket`)
    if (status >= 300 && status < 400)
      throw new ObjectOperationError('端点返回重定向，请使用 Bucket 对应地域的 API 地址')
    throw new ObjectOperationError(`${operation}未完成，请检查存储服务状态`)
  }
  return {
    async put(key: string, data: Buffer, mime: string) {
      check((await send(key, 'PUT', { data, mime, maxBytes: 0 })).status, '写入')
    },
    async get(key: string, maxBytes: number) {
      const result = await send(key, 'GET', { maxBytes })
      check(result.status, '读取')
      if (!result.data.length || result.data.length > maxBytes)
        throw new ObjectOperationError('对象数据大小异常')
      return result.data
    },
    async getRange(key: string, start: number, end: number, size: number) {
      const length = end - start + 1
      const { status, data, contentRange } = await send(key, 'GET', {
        maxBytes: length,
        range: `bytes=${start}-${end}`,
      })
      check(status, '读取')
      if (status !== 206 || contentRange !== `bytes ${start}-${end}/${size}` || data.length !== length)
        throw new ObjectOperationError('对象分段响应不一致')
      return data
    },
    async remove(key: string) {
      const { status } = await send(key, 'DELETE', { maxBytes: 0 })
      if (status !== 404) check(status, '删除')
    },
    async probe(): Promise<ProbeResult> {
      // Probe the same key layout as real media so bucket prefix policies cannot make a
      // dedicated test folder private while leaving the actual media folder public.
      const id = randomUUID()
      const keys = (['original', 'thumb'] as const).map((variant) => objectKey(target, id, variant))
      const data = Buffer.from(randomUUID())
      let uploadMs = 0
      let downloadMs = 0
      try {
        let start = performance.now()
        for (const key of keys) {
          check(
            (await send(key, 'PUT', { data, mime: 'application/octet-stream', maxBytes: 0 })).status,
            '探测写入',
          )
        }
        uploadMs = Math.round(performance.now() - start)
        for (const key of keys) {
          const anonymous = await send(key, 'GET', { anonymous: true, maxBytes: 0 })
          if (![401, 403, 404].includes(anonymous.status)) {
            throw new ObjectOperationError('无法验证匿名访问受限，请将 Bucket 和对象设为私有')
          }
        }
        start = performance.now()
        for (const key of keys) {
          const received = await send(key, 'GET', { maxBytes: 1024 })
          check(received.status, '探测读取')
          if (!data.equals(received.data)) throw new ObjectOperationError('探测对象回读内容不一致')
        }
        downloadMs = Math.round(performance.now() - start)
      } finally {
        const results = await Promise.allSettled(
          keys.map(async (key) => {
            const { status } = await send(key, 'DELETE', { maxBytes: 0 })
            if (status !== 404) check(status, '探测删除')
          }),
        )
        for (const result of results) if (result.status === 'rejected') throw result.reason
      }
      for (const key of keys) {
        const { status } = await send(key, 'GET', { maxBytes: 0 })
        // S3 may return Forbidden for missing keys when ListBucket was not granted.
        // We already verified the same signed read succeeded and DELETE was accepted.
        if (status !== 404 && status !== 403) {
          throw new ObjectOperationError(
            '探测对象删除后仍可读取，或无法确认删除结果，请检查 Bucket 权限及版本策略',
          )
        }
      }
      return { uploadMs, downloadMs }
    },
  }
}

export function objectKey(target: ObjectConfig, id: string, variant: 'original' | 'thumb') {
  return [target.prefix, 'studio-web', 'media', id, variant].filter(Boolean).join('/')
}
