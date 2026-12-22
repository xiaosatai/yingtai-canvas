import { BlockList, isIPv4 } from 'node:net'

export const privateIp = (ip: string) =>
  isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)

export function lanAccess(ip: string, prefix: number, port: number) {
  const min = ip.startsWith('10.') ? 8 : ip.startsWith('172.') ? 12 : 16
  if (!privateIp(ip) || !Number.isInteger(prefix) || prefix < min || prefix > 32) return
  const subnet = new BlockList()
  subnet.addSubnet(ip, prefix, 'ipv4')
  const authority = port === 80 ? ip : `${ip}:${port}`
  return (peer?: string, host?: string) =>
    host === authority && !!peer && privateIp(peer) && subnet.check(peer, 'ipv4')
}
