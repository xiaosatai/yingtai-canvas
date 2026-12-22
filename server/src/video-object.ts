import { createHash, createHmac } from 'node:crypto'
import {
  buildObjectRequest,
  objectClient,
  ObjectOperationError,
  validateObjectConfig,
  type ObjectRequest,
  type ObjectTarget,
  type ObjectTransport,
} from './object-store.ts'
import { publicUrl } from './transport.ts'

const expires = '900'
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
// URLSearchParams uses form encoding, not the RFC 3986 escaping used by both V4 protocols.
const encode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function videoObjectKey(target: ObjectTarget, token: string): string {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))
    throw new ObjectOperationError('临时视频参考图标识无效')
  const { prefix } = validateObjectConfig(target)
  return [prefix, 'studio-web', 'video-reference', `${token}.jpg`].filter(Boolean).join('/')
}

function checkSize(jpeg: Buffer) {
  if (!Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > 2 * 1024 * 1024)
    throw new ObjectOperationError('临时视频参考图须为不超过 2 MiB 的 JPEG')
}

export function videoObject(input: ObjectTarget, transport: ObjectTransport) {
  // Keep the destination and credentials stable across upload, verification and removal.
  const target = { ...input }
  const client = objectClient(target, (request) => {
    if (request.method === 'PUT') request.headers['cache-control'] = 'private, no-store'
    return transport(request)
  })

  function signedUrl(token: string, now = new Date()): string {
    const key = videoObjectKey(target, token)
    const { url } = buildObjectRequest(target, key, 'GET', { anonymous: true })
    const { accessKey, secretKey, sessionToken, region } = target
    if (!accessKey || !secretKey || !Number.isFinite(now.getTime()))
      throw new ObjectOperationError('无法为临时视频参考图签名，请检查存储凭据和时间')
    const oss = target.provider === 'oss'
    const algorithm = oss ? 'OSS4-HMAC-SHA256' : 'AWS4-HMAC-SHA256'
    const service = oss ? 'oss' : 's3'
    const terminator = oss ? 'aliyun_v4_request' : 'aws4_request'
    const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const day = stamp.slice(0, 8)
    const scope = [day, region, service, terminator]
    const credential = `${accessKey}/${scope.join('/')}`
    const params: Record<string, string> = oss
      ? {
          'x-oss-signature-version': algorithm,
          'x-oss-credential': credential,
          'x-oss-date': stamp,
          'x-oss-expires': expires,
          'x-oss-additional-headers': 'host',
        }
      : {
          'X-Amz-Algorithm': algorithm,
          'X-Amz-Credential': credential,
          'X-Amz-Date': stamp,
          'X-Amz-Expires': expires,
          'X-Amz-SignedHeaders': 'host',
        }
    if (sessionToken) params[oss ? 'x-oss-security-token' : 'X-Amz-Security-Token'] = sessionToken
    const query = Object.keys(params)
      .sort()
      .map((name) => `${name}=${encode(params[name])}`)
      .join('&')
    // OSS signs /bucket/key even when the bucket is already in the host. S3 signs the wire path.
    const path = oss ? `/${target.bucket}${url.pathname}` : url.pathname
    const canonical = ['GET', path, query, `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
    const digest = createHash('sha256').update(canonical).digest('hex')
    const toSign = [algorithm, stamp, scope.join('/'), digest].join('\n')
    const signingKey = scope.reduce<Buffer | string>(hmac, `${oss ? 'aliyun_v4' : 'AWS4'}${secretKey}`)
    const signature = hmac(signingKey, toSign).toString('hex')
    url.search = `${query}&${oss ? 'x-oss-signature' : 'X-Amz-Signature'}=${signature}`
    return publicUrl(url.href).href
  }

  async function read(request: ObjectRequest) {
    try {
      return await transport(request)
    } catch {
      // Transport errors can contain the entire signed URL, including the STS token.
      throw new ObjectOperationError('无法验证临时视频参考图，请检查存储端点和网络')
    }
  }

  return {
    signedUrl,
    async put(token: string, jpeg: Buffer): Promise<void> {
      checkSize(jpeg)
      signedUrl(token) // Reject unusable public endpoints and overlong URLs before sending bytes.
      await client.put(videoObjectKey(target, token), jpeg, 'image/jpeg')
    },
    async verify(token: string, jpeg: Buffer): Promise<void> {
      checkSize(jpeg)
      const url = new URL(signedUrl(token))
      const anonymous = buildObjectRequest(target, videoObjectKey(target, token), 'GET', {
        anonymous: true,
        maxBytes: 0,
      })
      const denied = await read(anonymous)
      if (![401, 403, 404].includes(denied.status))
        throw new ObjectOperationError('无法验证匿名访问受限，请将临时视频参考图及 Bucket 设为私有')
      // Exercise exactly what the model can fetch. Do not use the authenticated object client here.
      const result = await read({ ...anonymous, url, maxBytes: jpeg.length })
      if (result.status !== 200 || !jpeg.equals(result.data))
        throw new ObjectOperationError('临时视频参考图签名回读失败，请检查存储权限、签名地域和时间')
    },
    async remove(token: string): Promise<void> {
      const key = videoObjectKey(target, token)
      await client.remove(key)
      // A 2xx DELETE alone need not mean the object is unreadable. Check with authenticated
      // GET, as for gallery probes (missing S3 keys without ListBucket may give 403).
      const result = await read(buildObjectRequest(target, key, 'GET', { maxBytes: 0 }))
      if (result.status !== 404 && result.status !== 403)
        throw new ObjectOperationError('未能确认临时参考图已删除，请检查存储权限和版本策略')
    },
  }
}
