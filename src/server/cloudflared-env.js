/**
 * cloudflared looks up cfd-features.argotunnel.com when it starts. On Windows
 * the default resolver hands that query to the system DNS service, which the
 * cloudflared.exe firewall rule does not cover. Go's built-in resolver sends it
 * from cloudflared.exe itself, where the rule blocks it.
 */
export function cloudflaredEnv(env = process.env) {
  const current = Object.entries(env).find(([name]) => name.toUpperCase() === 'GODEBUG')
  const result = { ...env }
  if (current) delete result[current[0]]
  const inherited = (current?.[1] ?? '').split(',').filter((item) => item && !item.startsWith('netdns='))
  result.GODEBUG = [...inherited, 'netdns=go'].join(',')
  return result
}
