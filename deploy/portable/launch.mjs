import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { homedir, tmpdir, networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { prepareVideo, videoToolsAvailable } from '../../server/src/video-media.ts'
import { accountName, validPassword } from '../../server/src/session.ts'
import { lanAccess } from '../../client/lan-access.ts'
import { serve } from './site.mjs'

const root = resolve(import.meta.dirname, '../..')
const www = join(root, 'client/dist')
const linux = process.platform === 'linux'
const base = join(homedir(), linux ? '.local/share/yingtai' : 'Library/Application Support/Yingtai')
const dir = join(base, 'data')
const { stdin, stdout } = process

async function ask(label, secret = false) {
  if (!stdin.isTTY) throw Error('首次启动请在交互式终端中创建管理员。')
  const mute = new Writable({ write: (_data, _enc, done) => done() })
  if (secret) stdout.write(label)
  const rl = createInterface({ input: stdin, output: secret ? mute : stdout, terminal: true, historySize: 0 })
  const controller = new AbortController()
  rl.once('SIGINT', () => controller.abort())
  try {
    return await rl.question(secret ? '' : label, { signal: controller.signal })
  } finally {
    rl.close()
    if (secret) stdout.write('\n')
  }
}

async function setup() {
  console.log('\n首次使用 · 创建画布管理员（不是系统账号）。密码不回显，请自行妥善保存。')
  for (;;) {
    try {
      const { name } = accountName(await ask('管理员账号（2–32 个字，可用中文）：'))
      const password = validPassword(await ask('新密码（8–128 个字符）：', true))
      if ((await ask('再次输入密码：', true)) === password) return { name, password }
      console.log('两次密码不一致，请重新输入。')
    } catch (error) {
      if (error.status !== 400) throw error
      console.log(error.message)
    }
  }
}

async function chooseLan() {
  const choices = []
  for (const [adapter, rows] of Object.entries(networkInterfaces())) {
    if (!(linux ? /^(?:en|eth|wl)[a-zA-Z0-9_.-]+$/ : /^en\d+$/).test(adapter)) continue
    for (const row of rows ?? []) {
      const prefix = Number(row.cidr?.split('/')[1])
      if (!row.internal && row.family === 'IPv4' && lanAccess(row.address, prefix, 17425))
        choices.push({ adapter, address: row.address, prefix })
    }
  }
  if (!choices.length) throw Error('未找到可用的私网网卡，请检查网络或改用本机启动。')
  console.log('仅适用于可信局域网。HTTP 不加密，不要传输敏感凭据。换网前请先停止。')
  choices.forEach((n, i) => console.log(`  ${i + 1}. ${n.adapter}   ${n.address}/${n.prefix}`))
  const choice = await ask('输入网卡编号确认共享（直接回车不共享）：')
  if (!choice.trim()) return
  const nic = choices[Number(choice) - 1]
  if (!nic) throw Error('编号无效，请重新启动。')
  return nic
}

async function diagnostic() {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  for (const [path, digest] of Object.entries(manifest.files)) {
    if (
      createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex') !== digest
    )
      throw Error(`文件内容不符：${path}，请重新完整解压。`)
  }
  console.log('✓ 文件完整性 · ' + manifest.version)
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE ok (id INTEGER PRIMARY KEY) STRICT')
  db.close()
  await sharp(join(root, 'server/samples/sample-hills.webp')).resize(32).jpeg().toBuffer()
  console.log('✓ SQLite · Sharp · WebP → JPEG')
  const tmp = mkdtempSync(join(tmpdir(), 'yingtai-check-'))
  try {
    const site = await serve({
      dir: tmp,
      www,
      port: 0,
      setup: () => ({ name: 'check', password: randomUUID() }),
    })
    try {
      const page = await fetch(site.url)
      const api = await fetch(site.url + 'api/branding')
      if (!page.ok || !(await page.text()).includes('/assets/') || !api.ok)
        throw Error('本机服务检查未通过。')
      await api.json()
      console.log('✓ 本机网页 · API · 独立测试数据库')
    } finally {
      await site.stop()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const video = await prepareVideo(readFileSync(join(root, 'check.mp4')))
  if (video.width !== 160 || video.height !== 96 || !video.thumb.length) throw Error('视频封面检查失败。')
  console.log('✓ FFmpeg · FFprobe · MP4 封面\n全部自检通过，未访问正式画板数据。')
}

async function backup() {
  // Both startup modes reserve this port before opening the database. Never copy a live store.
  const lock = createServer((socket) => socket.destroy())
  lock.listen(17425, '127.0.0.1')
  await once(lock, 'listening')
  try {
    if (!existsSync(join(dir, 'studio.sqlite')) || !existsSync(join(dir, 'channel.key')))
      throw Error('未找到完整的数据目录。请先启动画板，或从同一份备份恢复数据和密钥。')
    const folder = join(base, 'backups')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const ext = linux ? 'tar.gz' : 'zip'
    const out = join(folder, `Yingtai-${new Date().toISOString().replaceAll(':', '-')}.${ext}`)
    if (existsSync(out)) throw Error('已有同名备份。')
    if (linux) {
      execFileSync('tar', ['-czf', out, '-C', base, 'data'])
      execFileSync('tar', ['-tzf', out], { stdio: 'ignore' })
    } else {
      execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', dir, out])
      execFileSync('/usr/bin/unzip', ['-tq', out], { stdio: 'ignore' })
    }
    console.log(`本机数据备份完成（含密钥，请加密保存，勿外发）：\n${out}\n不包含远程桶中的文件。`)
    if (linux) return
    try {
      execFileSync('/usr/bin/open', ['-R', out], { stdio: 'ignore' })
    } catch {
      console.log('可在 Finder 中打开上面的目录。')
    }
  } finally {
    lock.close()
  }
}

async function main() {
  process.umask(0o077)
  const mode = process.argv[2]
  console.log(`映台画布  /  ${linux ? 'Linux' : 'Intel Mac'}     Node ${process.version} · ${process.arch}`)
  if (mode === 'check') return diagnostic()
  if (mode === 'backup') return backup()
  if (!['local', 'lan'].includes(mode)) throw Error('请选择本机或局域网启动脚本。')
  const nic = mode === 'lan' ? await chooseLan() : undefined
  await sharp(join(root, 'server/samples/sample-sun.webp')).resize(16).jpeg().toBuffer()
  if (!(await videoToolsAvailable())) console.warn('视频工具不可用，绘图不受影响。请运行「环境自检」。')
  const site = await serve({ dir, www, setup, nic })
  if (site.first) console.log('管理员已创建，自助注册默认关闭。请用刚创建的账号登录。')
  console.log(`\n本机画板    ${site.url}`)
  if (site.lan) console.log(`同网段访问  ${site.lan}`)
  console.log(`数据目录    ${dir}\n请保持窗口打开。任务结束后按 Control+C 停止。`)
  let closing = false
  const stop = async () => {
    if (closing) return
    closing = true
    await site.stop()
    console.log('映台已停止。')
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop)
  if (linux) return
  try {
    execFileSync('/usr/bin/open', [site.url], { stdio: 'ignore' })
  } catch {
    console.log('请在浏览器中打开上面的本机地址。')
  }
}

if (import.meta.main) {
  main().catch((error) => {
    if (error.code === 'EADDRINUSE') console.error('17425 端口已被使用。请先停止旧窗口，不要重复启动。')
    else if (error.name === 'AbortError') console.log('已取消。')
    else console.error('未完成：', error.message)
    process.exitCode = 1
  })
}
