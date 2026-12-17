export function isAllowedRequest(url) {
  try {
    const { protocol, host } = new URL(url)
    return protocol === 'app:' && host === 'tunnel-share'
  } catch {
    return false
  }
}
