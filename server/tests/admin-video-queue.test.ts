import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import express, { type ErrorRequestHandler } from 'express'
import type { AdminJob, AdminPage } from '../../shared/admin.ts'
import type { JobInput, User } from '../../shared/types.ts'
import { installAdmin } from '../src/admin.ts'
import { installChannels } from '../src/channels.ts'
import { httpError, type Core } from '../src/core.ts'
import { openStorage } from '../src/persistence.ts'
import { createQueue } from '../src/queue.ts'

test('管理队列按任务动作分页筛选，显示视频进度但不返回任务输入或上游编号', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-admin-video-queue-'))
  const disk = openStorage(dir)
  const { db } = disk
  const app = express()
  const admin: User = { id: randomUUID(), role: 'admin', name: '管理测试员' }
  const owner: User = { id: randomUUID(), role: 'member', name: '队列测试员' }
  const core: Core = {
    ...disk,
    user(req) {
      const user = [admin, owner].find(({ id }) => id === req.get('x-test-owner'))
      if (!user) throw httpError(401, '未登录')
      return user
    },
    read: () => assert.fail('不读媒体'),
    store: () => assert.fail('不写媒体'),
  }
  for (const { id, name, role } of [admin, owner])
    db.prepare('INSERT INTO users(id,name,role,created) VALUES(?,?,?,0)').run(id, name, role)

  const privateTaskId = 'private-upstream-task-fixture'
  const queue = createQueue(db, async (_owner, _input, _index, signal, video) => {
    video.onProgress(privateTaskId, 62)
    await once(signal, 'abort')
    return { media: [] }
  })
  const settings = { concurrency: 1, timeoutSeconds: 30, paused: true }
  queue.setSettings(settings)
  installAdmin(app, core, { channels: installChannels(app, core), queue })
  app.use(((error, _req, res, _next) => res.sendStatus(error.status ?? 500)) as ErrorRequestHandler)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    queue.stop()
    try {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/api/admin/queue/jobs`

  const project = randomUUID()
  db.prepare('INSERT INTO projects(id,owner,title,scene,rev,updated) VALUES(?,?,?,?,?,?)').run(
    project,
    owner.id,
    '隔离队列测试画板',
    '{"items":[]}',
    0,
    1,
  )
  const secret = 'synthetic-test-secret-never-exposed'
  const input: JobInput = {
    project,
    key: 'fixture-key-private',
    channel: 'fixture-channel-private',
    prompt: 'fixture-prompt-private',
    sources: [],
    refs: [],
    count: 1,
    ratio: '16:9',
    tier: '1K',
    action: 'video',
    video: { seconds: 5, resolution: '720p', mode: 'frames' },
    format: 'png',
  }
  const model = 'custom-alias-not-in-the-catalog'
  const first = queue.enqueue(owner.id, input, model, 4)
  const { video: _video, ...imageInput } = input
  const image = queue.enqueue(owner.id, { ...imageInput, action: 'create', key: 'image-key' }, model, 1)
  const second = queue.enqueue(owner.id, { ...input, key: 'second-video-key' }, model, 4)
  // Simulate tied timestamps and an unknown legacy input field that the admin view must not expose.
  db.prepare("UPDATE jobs SET created=1, input=json_set(input,'$.secret',?)").run(secret)

  const page = async (query = '') => {
    const response = await fetch(`${url}${query}`, { headers: { 'x-test-owner': admin.id } })
    assert.equal(response.status, 200)
    const text = await response.text()
    for (const sensitive of [
      privateTaskId,
      secret,
      input.prompt,
      input.channel,
      input.key,
      owner.id,
      project,
    ])
      assert.ok(!text.includes(sensitive), '管理队列返回非公开任务字段')
    return JSON.parse(text) as AdminPage<AdminJob>
  }
  const pending = {
    ownerName: owner.name,
    model,
    status: 'pending',
    created: 1,
    total: 1,
    finished: 0,
  } as const
  const firstVideo = { ...pending, id: first.id, modelType: 'video', progress: 0 }
  const imageJob = { ...pending, id: image.id, modelType: 'image' }
  const secondVideo = { ...pending, id: second.id, modelType: 'video', progress: 0 }
  assert.deepEqual(await page('?limit=2'), { items: [firstVideo, imageJob], more: true })
  assert.deepEqual(await page('?limit=2&offset=2'), { items: [secondVideo], more: false })
  assert.deepEqual(await page('?modelType=video&limit=1'), { items: [firstVideo], more: true })
  assert.deepEqual(await page('?modelType=video&limit=1&offset=1'), { items: [secondVideo], more: false })
  assert.deepEqual(await page('?modelType=image&limit=1'), { items: [imageJob], more: false })
  assert.deepEqual(await page('?modelType=image&offset=1'), { items: [], more: false })

  for (const query of ['?modelType=text', '?modelType=image&modelType=video']) {
    const response = await fetch(`${url}${query}`, { headers: { 'x-test-owner': admin.id } })
    assert.equal(response.status, 400)
    await response.text()
  }
  for (const [headers, status] of [
    [{}, 401],
    [{ 'x-test-owner': owner.id }, 403],
  ] as const) {
    const response = await fetch(`${url}?modelType=video`, { headers })
    assert.equal(response.status, status)
    await response.text()
  }

  // Classification is still video even if a legacy row does not have a progress value.
  db.prepare('UPDATE jobs SET video_progress=NULL WHERE id=?').run(second.id)
  const { progress: _progress, ...secondWithoutProgress } = secondVideo
  assert.deepEqual(await page('?modelType=video&offset=1'), { items: [secondWithoutProgress], more: false })

  queue.setSettings({ ...settings, paused: false })
  await nextTurn()
  queue.setSettings(settings)
  assert.deepEqual(await page('?modelType=video'), {
    items: [{ ...firstVideo, status: 'running', progress: 62 }, secondWithoutProgress],
    more: false,
  })
  const cancelled = await fetch(`${url}/${first.id}/cancel`, {
    method: 'POST',
    headers: { 'x-test-owner': admin.id },
  })
  assert.equal(cancelled.status, 204)
  assert.deepEqual(await page('?modelType=video'), { items: [secondWithoutProgress], more: false })
})
