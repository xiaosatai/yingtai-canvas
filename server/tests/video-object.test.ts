import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import {
  ObjectOperationError,
  type ObjectRequest,
  type ObjectTarget,
  type ObjectTransport,
} from '../src/object-store.ts'
import { videoObject, videoObjectKey } from '../src/video-object.ts'

const s3: ObjectTarget = {
  provider: 's3',
  endpoint: 'https://s3.us-east-1.amazonaws.com',
  bucket: 'synthetic-images',
  prefix: 'qa/图',
  region: 'us-east-1',
  virtualHosted: false,
  accessKey: 'SyntheticID',
  secretKey: 'SyntheticOnlyKey-NotASecret',
  sessionToken: "Fake+/Token=!~'*()",
}
const oss: ObjectTarget = {
  ...s3,
  provider: 'oss',
  endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
  region: 'cn-hangzhou',
  virtualHosted: true,
}
const token = '0123456789abcdef'.repeat(4)
const now = new Date('2025-12-09T12:34:56.999Z')
const file = `studio-web/video-reference/${token}.jpg`
const noNetwork: ObjectTransport = async () => assert.fail('离线签名不应调用存储')
const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#2457ab' } })
  .jpeg()
  .toBuffer()

// Fixed vectors calculated separately with Python urllib.parse.quote, hashlib and hmac.
test('S3 path-style and OSS virtual-hosted GET signatures include a UTF-8 prefix and RFC 3986 STS token', () => {
  assert.equal(videoObjectKey(s3, token), `qa/图/${file}`)
  assert.equal(videoObjectKey({ ...oss, prefix: '/qa/图/' }, token), `qa/图/${file}`)
  assert.equal(videoObjectKey({ ...s3, prefix: '' }, token), file)
  assert.equal(
    videoObject(s3, noNetwork).signedUrl(token, now),
    `https://s3.us-east-1.amazonaws.com/synthetic-images/qa/%E5%9B%BE/${file}?` +
      'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=SyntheticID%2F20251209%2Fus-east-1%2Fs3%2Faws4_request&' +
      'X-Amz-Date=20251209T123456Z&X-Amz-Expires=900&X-Amz-Security-Token=Fake%2B%2FToken%3D%21~%27%2A%28%29&' +
      'X-Amz-SignedHeaders=host&X-Amz-Signature=d6e14685d330315076c32932fcdc87743272f5786dd30737d65978e630214244',
  )
  assert.equal(
    videoObject(oss, noNetwork).signedUrl(token, now),
    `https://synthetic-images.oss-cn-hangzhou.aliyuncs.com/qa/%E5%9B%BE/${file}?` +
      'x-oss-additional-headers=host&x-oss-credential=SyntheticID%2F20251209%2Fcn-hangzhou%2Foss%2Faliyun_v4_request&' +
      'x-oss-date=20251209T123456Z&x-oss-expires=900&x-oss-security-token=Fake%2B%2FToken%3D%21~%27%2A%28%29&' +
      'x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-signature=ef82166fac66b9522775ae2ef222c42d5d8d15674dd91c799cc71ca0e4d7d6f6',
  )
})

test('OBS virtual host and RainS3 path use SigV4 without empty session parameters', () => {
  const obs: ObjectTarget = {
    ...s3,
    provider: 'obs',
    endpoint: 'https://obs.cn-north-4.myhuaweicloud.com',
    region: 'cn-north-4',
    virtualHosted: true,
    prefix: '',
    sessionToken: undefined,
  }
  const rain: ObjectTarget = { ...s3, provider: 'rains3', sessionToken: undefined }
  const a = new URL(videoObject(obs, noNetwork).signedUrl(token, now))
  const b = new URL(videoObject(rain, noNetwork).signedUrl(token, now))
  assert.equal(a.host, 'synthetic-images.obs.cn-north-4.myhuaweicloud.com')
  assert.equal(a.pathname, `/${file}`)
  assert.equal(b.pathname, `/synthetic-images/qa/%E5%9B%BE/${file}`)
  for (const url of [a, b]) {
    assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
    assert.equal(url.searchParams.has('X-Amz-Security-Token'), false)
  }
  assert.equal(
    a.searchParams.get('X-Amz-Signature'),
    '2a02d3a10a358de35e640561fc70179b883ca6ea77429a132fb3af811cbb972e',
  )
  assert.equal(
    b.searchParams.get('X-Amz-Signature'),
    '85fbf532294abfb44626822789cb25af92c686aad30b464840dcd79d8a14a0a4',
  )
})

test('private JPEG upload, anonymous denial, URL-only GET and deletion use the same object', async () => {
  for (const target of [s3, oss]) {
    for (const denial of [401, 403, 404]) {
      const calls: ObjectRequest[] = []
      const store = videoObject(target, async (request) => {
        calls.push(request)
        if (request.method === 'GET' && request.headers.authorization)
          return { status: 404, data: Buffer.alloc(0) }
        if (request.method === 'GET')
          return request.url.search
            ? { status: 200, data: Buffer.from(jpeg) }
            : { status: denial, data: Buffer.alloc(0) }
        return { status: request.method === 'PUT' ? 200 : 404, data: Buffer.alloc(0) }
      })
      await store.put(token, jpeg)
      await store.verify(token, jpeg)
      await store.remove(token)
      assert.deepEqual(
        calls.map((r) => r.method),
        ['PUT', 'GET', 'GET', 'DELETE', 'GET'],
      )
      const [put, anonymous, signed, remove] = calls
      assert.equal(put.headers['content-type'], 'image/jpeg')
      assert.equal(put.headers['cache-control'], 'private, no-store')
      assert.deepEqual(put.data, jpeg)
      assert.ok(put.headers.authorization && remove.headers.authorization)
      assert.equal(put.url.href, remove.url.href)
      assert.equal(calls[4].url.href, put.url.href)
      assert.equal(calls[4].maxBytes, 0)
      assert.equal(anonymous.url.href, put.url.href)
      assert.equal(anonymous.url.search, '')
      assert.equal(anonymous.maxBytes, 0)
      assert.equal(signed.url.origin + signed.url.pathname, put.url.href)
      assert.equal(signed.maxBytes, jpeg.length)
      assert.match(signed.url.search, /(?:x-oss-signature|X-Amz-Signature)=[a-f0-9]{64}/)
      for (const r of [anonymous, signed]) {
        assert.deepEqual(r.headers, { host: put.url.host })
        assert.equal(r.data, undefined)
      }
    }
  }
})

test('remove rejects successful DELETE when the object is still readable', async () => {
  const store = videoObject(s3, async () => ({ status: 200, data: Buffer.alloc(0) }))
  await assert.rejects(store.remove(token), /未能确认/)
})

test('verify rejects public or inconclusive anonymous results without attempting signed retrieval', async () => {
  for (const status of [200, 204, 206, 301, 400, 429, 500]) {
    let calls = 0
    const store = videoObject(s3, async () => {
      calls++
      return { status, data: jpeg }
    })
    await assert.rejects(store.verify(token, jpeg), /匿名访问受限/)
    assert.equal(calls, 1)
  }
})

test('verify requires HTTP 200 and byte-for-byte equality, not just a successful status or size', async () => {
  const changed = Buffer.from(jpeg)
  changed[10] ^= 1
  for (const [status, data] of [
    [200, changed],
    [200, jpeg.subarray(1)],
    [200, Buffer.concat([jpeg, jpeg])],
    [206, jpeg],
    [302, jpeg],
    [403, jpeg],
  ] as const) {
    const store = videoObject(oss, async ({ url }) =>
      url.search ? { status, data } : { status: 403, data: Buffer.alloc(0) },
    )
    await assert.rejects(store.verify(token, jpeg), /签名回读失败/)
  }
})

test('invalid tokens, insecure destinations, oversized URLs and invalid sizes fail before upload', async () => {
  let calls = 0
  const fail: ObjectTransport = async () => {
    calls++
    throw new Error('unexpected transport')
  }
  const store = videoObject(s3, fail)
  for (const bad of [
    '',
    token.slice(1),
    token + 'a',
    token.toUpperCase(),
    token + '\n',
    '../' + token,
    'g'.repeat(64),
  ]) {
    assert.throws(() => videoObjectKey(s3, bad), /标识无效/)
    assert.throws(() => store.signedUrl(bad), /标识无效/)
    await assert.rejects(store.put(bad, jpeg), /标识无效/)
    await assert.rejects(store.verify(bad, jpeg), /标识无效/)
    await assert.rejects(store.remove(bad), /标识无效/)
  }
  for (const target of [
    { ...s3, prefix: 'qa/../media' },
    { ...s3, endpoint: 'https://127.0.0.1' },
    { ...s3, endpoint: 'https://storage.example.com' },
    { ...s3, endpoint: 'https://storage.amazonaws.com:8443' },
    { ...oss, virtualHosted: false },
    { ...oss, sessionToken: '/'.repeat(3000) },
    { ...oss, secretKey: '' },
  ]) {
    const bad = videoObject(target, fail)
    assert.throws(() => bad.signedUrl(token))
    await assert.rejects(bad.put(token, jpeg))
    await assert.rejects(bad.verify(token, jpeg))
  }
  for (const data of [Buffer.alloc(0), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    await assert.rejects(store.put(token, data), /2 MiB/)
    await assert.rejects(store.verify(token, data), /2 MiB/)
  }
  assert.equal(calls, 0)
})

test('no transport failure leaks object keys, session tokens, signed queries or credentials', async () => {
  for (const failOn of ['anonymous', 'signed']) {
    const store = videoObject(oss, async ({ method, url }) => {
      if (method === 'GET' && !url.search && failOn === 'signed')
        return { status: 403, data: Buffer.alloc(0) }
      throw Error(`${url.href} ${oss.secretKey} ${oss.sessionToken}`)
    })
    const sanitized = (e: unknown) => {
      assert.ok(e instanceof ObjectOperationError)
      assert.doesNotMatch(
        `${e.message} ${e.detail} ${e.stack}`,
        /https:|aliyuncs|Fake|Synthetic|01234567|signature/i,
      )
      return true
    }
    await assert.rejects(store.put(token, jpeg), sanitized)
    await assert.rejects(store.verify(token, jpeg), sanitized)
    await assert.rejects(store.remove(token), sanitized)
  }
})
