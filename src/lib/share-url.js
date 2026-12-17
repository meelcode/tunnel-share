const QUICK_TUNNEL_HOST = /^[a-z0-9-]+\.trycloudflare\.com$/
const SHARE_PATH = /^\/(?:share|download)\/([a-f0-9]{64})\/?$/

export function parseReceiveTarget(value) {
  let shareUrl
  try {
    shareUrl = new URL(value)
  } catch {
    throw new Error('Enter a valid Tunnel Share URL.')
  }

  const token = shareUrl.pathname.match(SHARE_PATH)?.[1]
  const validOrigin = shareUrl.protocol === 'https:'
    && QUICK_TUNNEL_HOST.test(shareUrl.hostname)
    && !shareUrl.port
    && !shareUrl.username
    && !shareUrl.password

  if (!validOrigin || !token) {
    throw new Error('Only token-protected HTTPS links on trycloudflare.com are accepted.')
  }

  return {
    shareUrl: `${shareUrl.origin}/share/${token}`,
    downloadUrl: `${shareUrl.origin}/download/${token}`,
    token,
  }
}
