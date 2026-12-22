import assert from 'node:assert/strict'
import test from 'node:test'
import { exchange, providerFailure } from '../src/transport.ts'
import { receiveVideo } from '../src/video-response.ts'

const origin = 'https://api.wukong.support'
const endpoint = `${origin}/fixture/v1/videos`
const taskId = 'Video_fixture-123'
const secret = 'fixture-not-a-real-key'
const authorization = `Bearer ${secret}`
const signed = 'https://cdn.wukong.support/result.mp4?ticket=fixture-private'
const bytes = Buffer.from('fixture-video')
const json = (data: unknown) => Buffer.from(JSON.stringify(data))

function fixture() {
  const controller = new AbortController()
  const progress: [string, number][] = []
  const options: Parameters<typeof receiveVideo>[0] = {
    endpoint,
    secret,
    signal: controller.signal,
    onProgress: (id, value) => progress.push([id, value]),
  }
  return { controller, progress, options }
}

test('submittal task_id is persisted before queries and nested terminal URLs carry no authorization', async () => {
  const { options, progress } = fixture()
  options.submitted = json({ status: 'success', data: { task_id: taskId, url: signed } })
  let calls = 0
  const result = await receiveVideo(options, async (url, _signal, upload, request) => {
    assert.equal(upload, undefined)
    assert.deepEqual(progress, [[taskId, 0]])
    if (++calls === 1) {
      assert.equal(url, `${endpoint}/${taskId}`)
      assert.deepEqual(request, { kind: 'video-query', origin, authorization })
      return json({
        id: taskId,
        data: { task_id: taskId, status: ' SuCcEeDeD ', result: { videos: [{ url: signed }] } },
      })
    }
    assert.equal(url, signed)
    assert.deepEqual(request, { kind: 'video-media' })
    return bytes
  })
  assert.equal(calls, 2)
  assert.deepEqual(result, bytes)
  assert.deepEqual(progress, [
    [taskId, 0],
    [taskId, 100],
  ])
})

test('an already terminal submit response downloads its direct URL without credentials even on the provider origin', async () => {
  const { options, progress } = fixture()
  const direct = `${origin}/fixture.mp4`
  options.submitted = json({ data: { id: taskId, status: 'COMPLeTED', result: { video_url: direct } } })
  assert.deepEqual(
    await receiveVideo(options, async (url, _signal, upload, request) => {
      assert.equal(url, direct)
      assert.equal(upload, undefined)
      assert.deepEqual(request, { kind: 'video-media' })
      assert.deepEqual(progress, [[taskId, 0]])
      return bytes
    }),
    bytes,
  )
})

test('resume rejects any conflicting top-level or wrapped task ID before downloading or updating progress', async () => {
  for (const response of [
    { id: 'wrong-task', task_id: taskId },
    { id: taskId, task_id: 'wrong-task' },
    { id: 'wrong-task', data: { task_id: taskId } },
    { id: taskId, data: { id: 'wrong-task' } },
    { id: taskId, task_id: null },
  ]) {
    const { options, progress } = fixture()
    options.taskId = taskId
    let calls = 0
    await assert.rejects(
      receiveVideo(options, async (_url, _signal, upload, request) => {
        calls++
        assert.equal(upload, undefined)
        assert.equal(request?.kind, 'video-query')
        return json({ ...response, status: 'completed', video_url: signed })
      }),
      (error: Error) =>
        /任务编号不匹配/.test(error.message) && !/wrong-task|fixture-private/.test(error.message),
    )
    assert.equal(calls, 1)
    assert.deepEqual(progress, [])
  }
})

test('ambiguous or malformed submit IDs do not initiate a query', async () => {
  for (const response of [{ id: taskId, task_id: 'wrong-task' }, { data: { task_id: '../fixture' } }]) {
    const { options, progress } = fixture()
    options.submitted = json(response)
    await assert.rejects(
      receiveVideo(options, async () => assert.fail('must not query')),
      /未收到有效的视频任务编号/,
    )
    assert.deepEqual(progress, [])
  }
})

test('nonterminal state overrides envelope success and cannot cause a download', async () => {
  const { options, controller, progress } = fixture()
  options.taskId = taskId
  const onProgress = options.onProgress
  options.onProgress = (id, value) => {
    onProgress(id, value)
    controller.abort(new Error('fixture-cancel'))
  }
  let queries = 0
  await assert.rejects(
    receiveVideo(options, async (_url, _signal, upload, request) => {
      assert.equal(upload, undefined)
      assert.equal(request?.kind, 'video-query')
      queries++
      return json({
        status: 'success',
        data: { id: taskId, state: 'In-Progress', progress: '27%', result: { video_url: signed } },
      })
    }),
    /fixture-cancel/,
  )
  assert.equal(queries, 1)
  assert.deepEqual(progress, [[taskId, 27]])
})

test('completed without a direct URL downloads only the fixed same-origin content route', async () => {
  const { options, progress } = fixture()
  options.taskId = taskId
  const calls: string[] = []
  assert.deepEqual(
    await receiveVideo(options, async (url, _signal, upload, request) => {
      calls.push(url)
      assert.equal(upload, undefined)
      if (request?.kind === 'video-query') {
        return json({ id: taskId, status: 'COMPLETED', content_url: signed })
      }
      assert.deepEqual(request, { kind: 'video-content', origin, authorization })
      return bytes
    }),
    bytes,
  )
  assert.deepEqual(calls, [`${endpoint}/${taskId}`, `${endpoint}/${taskId}/content`])
  assert.deepEqual(progress, [[taskId, 100]])
})

test('authenticated video content transport rejects cross-origin, query-string, and non-content paths', async () => {
  const { options } = fixture()
  for (const url of [
    `https://cdn.wukong.support/fixture/v1/videos/${taskId}/content`,
    `${endpoint}/${taskId}/content?ticket=fixture`,
    `${endpoint}/${taskId}`,
    `${endpoint}/${taskId}/assets`,
  ]) {
    await assert.rejects(
      exchange(url, options.signal, undefined, { kind: 'video-content', origin, authorization }),
      /目标不匹配/,
    )
  }
})

test('video-specific HTTP 400 reasons expose only the fixed category and numeric status', () => {
  for (const [detail, category] of [
    [{ param: 'input_reference', message: 'invalid base64' }, '参考图'],
    [{ param: 'reference_images', message: 'required' }, '参考图'],
    [{ param: 'first_frame', message: 'unavailable' }, '参考图'],
    [{ param: 'content', message: 'unknown field' }, '视频字段'],
    [{ message: 'model unavailable in group' }, '视频模型渠道'],
    [{ param: 'resolution', message: 'invalid size' }, '视频尺寸'],
    [{ param: 'seconds', message: 'unsupported' }, '视频时长'],
  ] as const) {
    const message = providerFailure(
      400,
      { ...detail, message: `${detail.message} ${secret} ${signed}` },
      'video',
    ).message
    assert.match(message, new RegExp(`^模型接口 HTTP 400：.*${category}`))
    assert.doesNotMatch(message, /cdn\.wukong|fixture-private|fixture-not-a-real-key/)
  }
  assert.equal(
    providerFailure(400, { param: 'content', message: 'unknown field' }).message,
    '模型接口 HTTP 400：请求参数不受支持，请核对模型、尺寸、画质和文件格式',
  )
})
