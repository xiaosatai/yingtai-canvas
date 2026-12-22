type Protocol = 'openai' | 'gemini'

/** Only the documented Wukong origins and standard roots use the provider's split routes. */
export function isWukongStandardRoot(url: URL) {
  const path = url.pathname.replace(/\/+$/, '')
  return (
    ['https://api.wukong.support', 'https://wukong.support', 'https://codex-origin.wukong.support'].includes(
      url.origin,
    ) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (path === '' || path === '/v1' || path === '/v1beta')
  )
}

export function defaultChannelRoot(kind: Protocol) {
  return kind === 'gemini' ? '/v1beta' : '/v1'
}

export function wukongStandardAddress(raw: string) {
  const text = raw.trim()
  if (!/^https:\/\//i.test(text) || /[\s\\?#]/.test(text)) return undefined
  const url = URL.canParse(text) ? new URL(text) : undefined
  return url && isWukongStandardRoot(url) ? url : undefined
}

/** Update the displayed route on an explicit protocol change, never the host or a relay prefix. */
export function wukongRootForProtocol(raw: string, kind: Protocol, secret: string) {
  const url = wukongStandardAddress(raw)
  if (!url || (secret && (raw.includes(secret) || url.href.includes(secret)))) return raw
  url.pathname = defaultChannelRoot(kind)
  return secret && url.href.includes(secret) ? raw : url.href
}
