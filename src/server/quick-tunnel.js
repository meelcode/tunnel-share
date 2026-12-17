const API = 'https://api.trycloudflare.com/tunnel'
const HOSTNAME = /^[a-z0-9-]+\.trycloudflare\.com$/

export async function registerQuickTunnel({ fetch, version = '2026.10.0', signal, timeoutMs }) {
  const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  const requestSignal = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': `cloudflared/${version}` },
    signal: requestSignal,
  })
  if (!response.ok) {
    const error = new Error(`Cloudflare did not create a tunnel (HTTP ${response.status}).`)
    error.code = response.status === 429 || response.status >= 500 ? 'QUICK_TUNNEL_RETRYABLE' : 'QUICK_TUNNEL_REJECTED'
    throw error
  }

  const { result } = await response.json()
  if (!result?.id || !result.secret || !result.account_tag || !HOSTNAME.test(result.hostname ?? '')) {
    const error = new Error('Cloudflare returned an invalid tunnel registration.')
    error.code = 'QUICK_TUNNEL_INVALID'
    throw error
  }
  return {
    id: result.id,
    hostname: result.hostname,
    credentials: { AccountTag: result.account_tag, TunnelSecret: result.secret, TunnelID: result.id },
  }
}
