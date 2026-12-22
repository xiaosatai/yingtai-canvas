import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import type { Channel, JobInput } from '../../shared/types.ts'
import { needsVideoLinks, videoModels, videoDefaults, videoForm } from '../../shared/video.ts'
import { exchange, MAX_VIDEO, VideoQueryError } from '../src/transport.ts'
import { renderVideo } from '../src/video-provider.ts'

const endpoint = 'https://api.wukong.support/v1/videos'
const signed = 'https://cdn.wukong.support/clip.mp4?ticket=private-value'
const taskId = 'cgt-fixture'
const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex')
const json = (data: unknown) => Buffer.from(JSON.stringify(data))
const finished = () => json({ id: taskId, status: 'completed', progress: '100%', video_url: signed })

function fixture(model = 'doubao-seedance-1-5-pro-251215', videoProfile?: string) {
  const channel: Channel = {
    id: 'channel',
    name: 'Fixture',
    kind: 'openai',
    model,
    modelType: 'video',
    ...(videoProfile && { videoProfile }),
    url: 'https://api.wukong.support',
    shared: false,
  }
  const input: JobInput = {
    key: 'test',
    project: 'project',
    sources: [],
    channel: channel.id,
    prompt: 'move',
    action: 'video',
    count: 1,
    format: 'png',
    tier: '1K',
    ratio: '16:9',
    refs: [],
    video: { seconds: 5, resolution: '720p', mode: 'frames', ...(videoProfile && { videoProfile }) },
  }
  const progress: Array<[string, number]> = []
  const controller = new AbortController()
  const args: Parameters<typeof renderVideo>[0] = {
    channel,
    input,
    refs: [],
    secret: 'fake-key',
    signal: controller.signal,
    onProgress: (id, value) => {
      progress.push([id, value])
    },
  }
  return { args, controller, progress }
}

async function addImages(args: Parameters<typeof renderVideo>[0], colors: string[]) {
  for (const [index, background] of colors.entries()) {
    const id = `fixture-${index}`
    const data = await sharp({ create: { width: 48, height: 32, channels: 3, background } })
      .png()
      .toBuffer()
    args.input.refs.push(id)
    args.refs.push({
      meta: { id, name: 'never-forward-this.png', width: 48, height: 32, mime: 'image/png', created: 1 },
      data,
    })
  }
}

test('submits once, persists the ID before status, and downloads separately without credentials', async () => {
  const { args, progress } = fixture()
  const calls: string[] = []
  const result = await renderVideo(args, async (url, _signal, upload, options) => {
    calls.push(url)
    if (upload) {
      assert.equal(options, undefined)
      assert.equal(upload.headers.authorization, 'Bearer fake-key')
      assert.deepEqual(JSON.parse(upload.body.toString()), {
        model: args.channel.model,
        prompt: args.input.prompt,
        duration: 5,
        aspect_ratio: '16:9',
        resolution: '720p',
      })
      return json({ id: taskId })
    }
    if (options?.kind === 'video-query') {
      assert.deepEqual(progress, [[taskId, 0]])
      assert.deepEqual(options, {
        kind: 'video-query',
        origin: 'https://api.wukong.support',
        authorization: 'Bearer fake-key',
      })
      return finished()
    }
    assert.deepEqual(options, { kind: 'video-media' })
    return bytes
  })
  assert.deepEqual(calls, [endpoint, `${endpoint}/${taskId}`, signed])
  assert.deepEqual(progress, [
    [taskId, 0],
    [taskId, 100],
  ])
  assert.deepEqual(result, bytes)
})

for (const [model, mode, colors, videoProfile] of [
  ['doubao-seedance-1-5-pro-251215', 'frames', ['red']],
  ['doubao-seedance-1-5-pro-251215', 'frames', ['red', 'green']],
  ['happywan', 'frames', ['red', 'green']],
  ['happywan', 'reference', ['red']],
  ['happywan', 'reference', ['red', 'green', 'blue']],
  ['seedance-2.0-mini', 'reference', ['red', 'green', 'blue']],
  ['vendor-wan-compact', 'frames', ['red', 'green'], 'happywan'],
  ['vendor-seedance-compact', 'reference', ['red', 'green', 'blue'], 'seedance-2.0-mini'],
] as const) {
  test(`compatible relay encodes ${colors.length} ordered images for ${model} ${mode}`, async () => {
    const { args } = fixture(model, videoProfile)
    args.channel.url = 'https://api.openai.com/relay/v1'
    const happywan = (videoProfile ?? model) === 'happywan'
    args.input.video!.mode = mode
    await addImages(args, [...colors])
    await renderVideo(args, async (_url, _signal, upload, options) => {
      if (!upload) return options?.kind === 'video-query' ? finished() : bytes
      const body = JSON.parse(upload.body.toString())
      assert.equal(body.model, model)
      assert.equal(body.videoProfile, undefined)
      assert.equal(body.reference_task_type, mode === 'reference' ? 'reference' : undefined)
      let images: string[]
      if (happywan) {
        assert.equal(body.resolution, '720P')
        assert.equal(body.seconds, '5')
        assert.equal(body.output_format, 'mp4')
        assert.equal(body.images, undefined)
        assert.deepEqual(
          body.media.map((item: { type: string }) => item.type),
          mode === 'reference' ? colors.map(() => 'reference_image') : ['first_frame', 'last_frame'],
        )
        images = body.media.map((item: { url: string }) => item.url)
      } else {
        assert.equal(body.media, undefined)
        images = body.images
      }
      assert.equal(images.length, colors.length)
      assert.doesNotMatch(upload.body.toString(), /never-forward-this|fixture-0/)
      for (const [i, uri] of images.entries()) {
        assert.match(uri, /^data:image\/jpeg;base64,/)
        const image = sharp(Buffer.from(uri.split(',')[1], 'base64'))
        if (happywan) assert.equal((await image.metadata()).height, 240)
        const stats = await image.stats()
        const expected = stats.channels[i].mean
        assert.ok(stats.channels.every((c, index) => index === i || c.mean < expected))
      }
      return json({ id: taskId })
    })
  })
}

for (const model of videoModels) {
  test(`悟空 ${model}：按型号提交、查询、匿名取片，无重发`, async () => {
    const { args, progress } = fixture(model)
    const { seconds, resolution, mode } = videoDefaults(args.channel)
    args.input.video = { seconds, resolution, mode }
    await addImages(args, ['red'])
    let released = 0,
      published = 0
    const source = 'https://cdn.openai.com/demo.jpg'
    args.publish = (copies) => {
      published++
      assert.equal(copies.length, 1)
      assert.equal(copies[0][0], 0xff)
      return {
        urls: [source],
        release: () => {
          released++
        },
      }
    }
    const calls: string[] = []
    const result = await renderVideo(args, async (url, _signal, upload, options) => {
      calls.push(url)
      assert.equal(released, 0)
      if (upload) {
        assert.match(upload.headers['idempotency-key'], /^[\da-f-]{36}$/)
        assert.doesNotMatch(
          upload.body.toString(),
          /never-forward-this|fixture-0|fake-key|videoProfile|linkCount/,
        )
        if (videoForm(model)) {
          const form = await new Response(Uint8Array.from(upload.body), {
            headers: { 'content-type': upload.headers['content-type'] },
          }).formData()
          assert.equal(form.get('model'), model)
          assert.equal(form.getAll('input_reference').length, 1)
          assert.equal(form.get('seconds'), model.startsWith('sora') ? '8' : null)
        } else {
          const body = JSON.parse(upload.body.toString())
          if (model.startsWith('grok-'))
            assert.deepEqual(body, {
              model,
              prompt: 'move',
              aspect_ratio: '16:9',
              seconds: '8',
              resolution: '720P',
              reference_images: [source],
            })
          else if (model === 'minimax-h3-特惠')
            assert.deepEqual(body, {
              model,
              prompt: 'move',
              aspect_ratio: '16:9',
              seconds: 6,
              resolution: '768p',
              reference_images: [source],
            })
          else if (model.startsWith('doubao-')) assert.match(body.images[0], /^data:image\/jpeg;base64,/)
          else
            assert.deepEqual(body, {
              model,
              prompt: 'move',
              aspect_ratio: '16:9',
              duration: 5,
              resolution: '720p',
              reference_images: [source],
            })
        }
        return json({ data: { task_id: taskId, status: 'queued' } })
      }
      if (options?.kind === 'video-query')
        return json({ data: { task_id: taskId, status: 'success', url: signed } })
      assert.deepEqual(options, { kind: 'video-media' })
      return bytes
    })
    assert.deepEqual(result, bytes)
    assert.equal(published, Number(needsVideoLinks(args.channel)))
    assert.equal(released, published)
    assert.deepEqual(calls, [endpoint, `${endpoint}/${taskId}`, signed])
    assert.deepEqual(progress, [
      [taskId, 0],
      [taskId, 100],
    ])
  })
}
test('悟空帧模式按序使用专用 URL 字段；满参跟随首帧，特惠使用整数 seconds', async () => {
  for (const model of ['happywan', 'seedance-2.0-720p-满参', 'seedance-2.5-720p-满参', 'minimax-h3-特惠']) {
    const { args } = fixture(model)
    args.input.video!.linkCount = 2
    args.urls = ['https://cdn.openai.com/a.jpg', 'https://cdn.openai.com/b.jpg']
    await renderVideo(args, async (_url, _signal, upload, options) => {
      if (!upload) return options?.kind === 'video-query' ? finished() : bytes
      assert.deepEqual(JSON.parse(upload.body.toString()), {
        model,
        prompt: 'move',
        resolution: '720p',
        ...(model.startsWith('minimax') ? { seconds: 5 } : { duration: 5 }),
        ...(!model.startsWith('seedance') && { aspect_ratio: '16:9' }),
        first_frame: args.urls![0],
        last_frame: args.urls![1],
      })
      return json({ id: taskId })
    })
  }
})

test('H3 可独立指定尾帧，其他型号不允许；满参官方链接不携带凭据', async () => {
  const { args } = fixture('minimax-h3-特惠')
  args.input.video = { mode: 'last', seconds: 6, resolution: '768p', linkCount: 1 }
  args.urls = ['https://cdn.openai.com/end.jpg']
  await renderVideo(args, async (url, _signal, upload, options) => {
    if (upload) {
      assert.deepEqual(JSON.parse(upload.body.toString()), {
        model: 'minimax-h3-特惠',
        prompt: 'move',
        seconds: 6,
        resolution: '768p',
        aspect_ratio: '16:9',
        last_frame: args.urls![0],
      })
      return json({ id: taskId })
    }
    if (options?.kind === 'video-query')
      return json({ id: taskId, status: 'completed', official_video_url: signed })
    assert.equal(url, signed)
    assert.deepEqual(options, { kind: 'video-media' })
    return bytes
  })
  args.channel.model = 'happywan'
  args.input.video.resolution = '720p'
  await assert.rejects(
    renderVideo(args, async () => assert.fail('unexpected network')),
    /尾帧/,
  )
})

test('悟空 Mini 不接受4秒、帧控制、内网地址或缺失的 HTTPS 桥；旧任务按原 ID 续查', async () => {
  const { args } = fixture('seedance-2.0-mini')
  const deny = async () => assert.fail('不应发出任何请求')
  await addImages(args, ['blue'])
  await assert.rejects(renderVideo(args, deny), /不能指定首尾帧/)
  args.input.video!.mode = 'reference'
  await assert.rejects(renderVideo(args, deny), /HTTPS/)
  args.refs = []
  args.input.video!.linkCount = 1
  args.urls = ['https://127.0.0.1/local.jpg']
  await assert.rejects(renderVideo(args, deny), /HTTPS/)
  args.input.video!.seconds = 4
  await assert.rejects(renderVideo(args, deny), /5–15/)
  args.taskId = taskId
  assert.deepEqual(
    await renderVideo(args, async (_url, _signal, upload, options) => {
      assert.equal(upload, undefined)
      return options?.kind === 'video-query' ? finished() : bytes
    }),
    bytes,
  )
})

test('悟空新任务 POST 丢失响应也必须立即撤销图片，不做第二次提交', async () => {
  const { args } = fixture('happywan')
  await addImages(args, ['red'])
  let release = 0,
    post = 0
  args.publish = () => ({
    urls: ['https://cdn.openai.com/demo.jpg'],
    release: () => {
      release++
    },
  })
  await assert.rejects(
    renderVideo(args, async () => {
      post++
      throw Error('no response')
    }),
    /未重新提交/,
  )
  assert.deepEqual([post, release], [1, 1])
})

test('resume tolerates temporary status failure without reposting or reloading images', async () => {
  const { args } = fixture()
  args.taskId = taskId
  args.input.refs = ['old-reference']
  let queries = 0
  const data = await renderVideo(args, async (_url, _signal, upload, options) => {
    assert.equal(upload, undefined)
    if (options?.kind === 'video-media') return bytes
    if (++queries === 1) throw new VideoQueryError(true, 502)
    return finished()
  })
  assert.equal(queries, 2)
  assert.deepEqual(data, bytes)
})

test('cancellation via caller interrupts status polling backoff', async () => {
  const { args, controller, progress } = fixture()
  args.taskId = taskId
  let queries = 0
  args.onProgress = (id, percent) => {
    progress.push([id, percent])
    controller.abort(new Error('fixture-cancel'))
  }
  await assert.rejects(
    renderVideo(args, async () => {
      queries++
      return json({ status: 'processing', progress: '25.8%' })
    }),
    /fixture-cancel/,
  )
  assert.equal(queries, 1)
  assert.deepEqual(progress, [[taskId, 25]])
})

test('lost POST response, invalid ID and terminal failure never leak details or cause a second POST', async () => {
  for (const fail of ['network', 'bad-id', 'terminal']) {
    const { args } = fixture()
    let posts = 0
    const result = renderVideo(args, async (_url, _signal, upload, options) => {
      if (upload) {
        posts++
        if (fail === 'network') throw new Error(`fake-key: ${signed}`)
        return json({ id: fail === 'bad-id' ? signed : taskId })
      }
      assert.equal(options?.kind, 'video-query')
      return json({ status: 'failed', error: { message: `${taskId} ${signed} fake-key` } })
    })
    await assert.rejects(result, (error: Error) => {
      assert.doesNotMatch(error.message, /fake-key|private-value|cgt-fixture|wukong/)
      return true
    })
    assert.equal(posts, 1)
  }
})

test('unsafe media URL, wrong query origin and third-argument credential mixing fail before network', async () => {
  const { args } = fixture()
  args.taskId = taskId
  let calls = 0
  await assert.rejects(
    renderVideo(args, async () => {
      calls++
      return json({ status: 'completed', video_url: 'https://127.0.0.1/secret' })
    }),
    /HTTPS/,
  )
  assert.equal(calls, 1)
  await assert.rejects(
    exchange(endpoint, args.signal, undefined, {
      kind: 'video-query',
      origin: 'https://cdn.wukong.support',
      authorization: 'Bearer fake-key',
    }),
    /目标不匹配/,
  )
  await assert.rejects(
    exchange(
      endpoint,
      args.signal,
      { body: bytes, headers: { authorization: 'Bearer fake-key' } },
      {
        kind: 'video-media',
      },
    ),
    /目标不匹配/,
  )
})

test('rejects non-still input and over-budget reference bytes before POST', async () => {
  for (const data of [Buffer.from('not a PNG'), Buffer.alloc(33 * 1024 * 1024)]) {
    const { args } = fixture()
    await addImages(args, ['red'])
    args.refs[0].data = data
    await assert.rejects(
      renderVideo(args, async () => {
        assert.fail('must not send')
      }),
      /静态位图|32 MiB/,
    )
  }
})

test('rejects empty and oversized media without marking the task as complete', async () => {
  for (const data of [Buffer.alloc(0), Buffer.allocUnsafe(MAX_VIDEO + 1)]) {
    const { args, progress } = fixture()
    args.taskId = taskId
    await assert.rejects(
      renderVideo(args, async (_url, _signal, upload, options) => {
        assert.equal(upload, undefined)
        return options?.kind === 'video-query' ? finished() : data
      }),
      /为空或超过 128 MiB/,
    )
    assert.deepEqual(progress, [])
  }
})
