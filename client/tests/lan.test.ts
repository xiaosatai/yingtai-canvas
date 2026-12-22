import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lanAccess } from '../lan-preview.ts'
import { uuid } from '../src/uuid.ts'

test('局域网预览只接受选定私网的同一子网与当前入口，不开放其他网卡', () => {
  const allow = lanAccess('192.168.9.14', 22, 17425)!
  const host = '192.168.9.14:17425'
  assert.ok(allow('192.168.9.14', host))
  assert.ok(allow('192.168.11.25', host))
  for (const ip of ['192.168.7.20', '192.168.12.10', '10.0.0.4', '127.0.0.1', '203.0.113.1', undefined])
    assert.equal(allow(ip, host), false)
  for (const other of ['127.0.0.1:17425', '192.168.9.14:4311', 'localhost:17425', 'other.test', undefined])
    assert.equal(allow('192.168.9.20', other), false)
})

test('忽略公网、通配、非法子网及非私网 IPv4', () => {
  for (const ip of ['0.0.0.0', '203.0.113.1', '172.15.0.1', '172.32.0.1', '169.254.5.8', '::1'])
    assert.equal(lanAccess(ip, 24, 17425), undefined)
  for (const prefix of [0, 11, 33, NaN]) assert.equal(lanAccess('172.16.5.1', prefix, 17425), undefined)
  assert.ok(lanAccess('172.31.5.9', 24, 17425)?.('172.31.5.1', '172.31.5.9:17425'))
  assert.ok(lanAccess('10.1.2.3', 24, 80)?.('10.1.2.4', '10.1.2.3'))
})

test('局域网 HTTP 缺少 randomUUID 时仍通过安全随机数创建 v4 标识', () => {
  const source = { getRandomValues: crypto.getRandomValues.bind(crypto) }
  const ids = new Set(Array.from({ length: 100 }, () => uuid(source)))
  assert.equal(ids.size, 100)
  for (const id of [...ids, uuid()])
    assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
})
