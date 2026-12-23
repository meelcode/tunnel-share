export const UPDATE_API_URL = 'https://api.github.com/repos/meelcode/tunnel-share/releases/latest'
export const RELEASES_URL = 'https://github.com/meelcode/tunnel-share/releases/latest'
const RELEASE_URL_PATTERN = /^https:\/\/github\.com\/meelcode\/tunnel-share\/releases\/(?:tag\/[A-Za-z0-9._-]+|latest)$/
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = value.trim().match(VERSION_PATTERN)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

export function versionTag(value) {
  const version = parseVersion(value)
  if (!version) return null
  const core = `${version.major}.${version.minor}.${version.patch}`
  return `v${core}${version.prerelease.length ? `-${version.prerelease.join('.')}` : ''}`
}

export function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  if (!a || !b) throw new Error('Cannot compare invalid versions.')
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0
  if (!a.prerelease.length) return 1
  if (!b.prerelease.length) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index]
    const y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) return Number(x) > Number(y) ? 1 : -1
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0
}

export function releaseFromPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('GitHub returned an unexpected release response.')
  const tag = versionTag(payload.tag_name)
  if (!tag) throw new Error('GitHub returned an invalid release version.')
  const releaseUrl = typeof payload.html_url === 'string' && RELEASE_URL_PATTERN.test(payload.html_url)
    ? payload.html_url
    : RELEASES_URL
  return { latestVersion: tag, releaseUrl }
}

export async function checkForUpdate({
  currentVersion,
  fetchImpl,
  apiUrl = UPDATE_API_URL,
  timeoutMs = 8_000,
  now = Date.now,
  signal,
  headers = {},
} = {}) {
  if (!parseVersion(currentVersion)) throw new Error('Current app version is not a valid semantic version.')
  if (typeof fetchImpl !== 'function') throw new Error('A Tor fetch function is required for update checks.')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Update check timed out.')), timeoutMs)
  timer.unref?.()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    const response = await fetchImpl(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Tunnel-Share/${currentVersion}`,
        ...headers,
      },
      redirect: 'error',
      signal: requestSignal,
    })
    if (!response?.ok) throw new Error(`GitHub returned HTTP ${response?.status ?? 'error'}.`)
    const release = releaseFromPayload(await response.json())
    const updateAvailable = compareVersions(release.latestVersion, currentVersion) > 0
    return {
      status: updateAvailable ? 'available' : 'current',
      currentVersion,
      latestVersion: release.latestVersion,
      updateAvailable,
      releaseUrl: release.releaseUrl,
      checkedAt: now(),
    }
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new Error('Update check timed out.')
    throw error
  } finally {
    clearTimeout(timer)
  }
}
