const QUICK_TUNNEL_HOST = /^[a-z0-9-]+\.trycloudflare\.com$/
const ONION_V3_HOST = /^[a-z2-7]{56}\.onion$/
const SHARE_PATH = /^\/(?:share|download)\/([a-f0-9]{64})\/?$/

export function isOnionHost(hostname) {
  return ONION_V3_HOST.test(String(hostname ?? '').toLowerCase())
}

export function parseReceiveTarget(value) {
  let shareUrl
  try {
    shareUrl = new URL(value)
  } catch {
    throw new Error('Enter a valid Tunnel Share URL.')
  }

  const token = shareUrl.pathname.match(SHARE_PATH)?.[1]
  const hostname = shareUrl.hostname.toLowerCase()
  const onion = isOnionHost(hostname)
  const cloudflare = shareUrl.protocol === 'https:' && QUICK_TUNNEL_HOST.test(hostname)
  const torOnly = shareUrl.protocol === 'http:' && onion
  const validOrigin = (cloudflare || torOnly)
    && !shareUrl.port
    && !shareUrl.username
    && !shareUrl.password

  if (!validOrigin || !token) {
    throw new Error('Only token-protected Tunnel Share links on trycloudflare.com or .onion are accepted.')
  }

  return {
    shareUrl: `${shareUrl.origin}/share/${token}`,
    downloadUrl: `${shareUrl.origin}/download/${token}`,
    token,
  }
}
