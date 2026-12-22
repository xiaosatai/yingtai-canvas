import { homedir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app.ts'

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || '4311')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 应为 1–65535')
  const dir = process.env.STUDIO_DATA_DIR || join(homedir(), '.studio-web')
  const { app, close } = createApp(dir)
  const server = app.listen(port, host)
  server.once('listening', () => console.log(`Studio API listening on ${host}:${port}`))
  server.once('error', (error) => {
    close()
    console.error('Studio API 启动失败:', error.message)
    process.exitCode = 1
  })
  const shutdown = () => server.close(() => close())
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
