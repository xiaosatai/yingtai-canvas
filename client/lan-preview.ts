import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import type { Plugin } from 'vite'
import { privateIp, lanAccess } from './lan-access.ts'
export { lanAccess }

// Never bind a wildcard or guess which of the host's virtual/VPN adapters is trusted.
const discover = `
$ErrorActionPreference = 'Stop'
$physical = (Get-NetAdapter -Physical | Where-Object Status -eq 'Up').ifIndex
$trusted = (Get-NetConnectionProfile | Where-Object NetworkCategory -in Private,DomainAuthenticated).InterfaceIndex
Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' |
  Where-Object { $_.InterfaceIndex -in $physical -and $_.InterfaceIndex -in $trusted } |
  Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1 |
  ForEach-Object { Get-NetIPAddress -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 -AddressState Preferred |
    Where-Object { -not $_.SkipAsSource } | Select-Object -ExpandProperty IPAddress }
`

export function lanPreview(): Plugin {
  return {
    name: 'studio-private-lan-preview',
    async configurePreviewServer({ httpServer, middlewares, config }) {
      const { port, host } = config.preview
      const mode = process.env.STUDIO_LAN ?? 'auto'
      if (process.platform !== 'win32' || host !== '127.0.0.1' || !port || config.preview.https) return
      // Keep development, test instances and custom deployments local unless explicitly requested.
      if (
        mode !== '1' &&
        (mode !== 'auto' || port !== 17425 || process.env.STUDIO_API || process.env.STUDIO_DATA_DIR)
      )
        return
      let ip: string | undefined
      try {
        const { stdout } = await promisify(execFile)(
          'pwsh.exe',
          ['-NoProfile', '-NonInteractive', '-Command', discover],
          { timeout: 10000, windowsHide: true },
        )
        ip = stdout.trim().split(/\s+/).find(privateIp)
      } catch {
        config.logger.warn('局域网网卡检测失败，仅开放本机预览。')
        return
      }
      const nic = Object.values(networkInterfaces())
        .flat()
        .find((a) => a && a.address === ip && !a.internal)
      const allow = ip && nic?.cidr && lanAccess(ip, Number(nic.cidr.split('/')[1]), port)
      if (!ip || !allow) {
        config.logger.warn('未找到有默认路由的专用网络，仅开放本机预览。')
        return
      }
      // Reuse Vite's built assets and same-origin API proxy without starting a second API.
      const lan = createServer((req, res) => {
        if (!allow(req.socket.remoteAddress, req.headers.host)) {
          res.writeHead(403).end()
          return
        }
        delete req.headers.forwarded
        delete req.headers['x-forwarded-for']
        delete req.headers['x-forwarded-host']
        delete req.headers['x-forwarded-proto']
        middlewares(req, res)
      })
      lan.on('error', (e) => config.logger.warn(`局域网入口未启动：${e.message}。本机预览仍可用。`))
      httpServer.once('listening', () =>
        lan.listen(port, ip, () => config.logger.info(`局域网画板：http://${ip}:${port}/`)),
      )
      httpServer.once('close', () => lan.close())
    },
  }
}
