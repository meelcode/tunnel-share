import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { getAppHome } from './managed-binary.js'
import { executableName, isWindows } from './platform.js'

function bundledTorPaths({ appHome, platform = process.platform, resourcesPath = process.resourcesPath } = {}) {
  const binary = executableName('tor', platform)
  const candidates = []
  if (isWindows(platform)) {
    if (resourcesPath && typeof resourcesPath === 'string' && isAbsolute(resourcesPath)) {
      candidates.push(join(resourcesPath, 'tor-bundle', 'tor', binary))
    }
  }
  candidates.push(join(getAppHome({ appHome, platform }), 'tor', 'bundle', 'tor', binary))
  return candidates
}

export async function findTorBinary({
  envPath = process.env.PATH,
  accessFile = access,
  appHome,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
} = {}) {
  const binary = executableName('tor', platform)
  const pathCandidates = (envPath ?? '')
    .split(delimiter)
    .map((raw) => (isWindows(platform) ? raw.trim().replace(/^"+|"+$/g, '') : raw))
    .filter(isAbsolute)
    .map((directory) => join(directory, binary))
  if (!isWindows(platform)) {
    for (const fallback of ['/usr/bin/tor', '/usr/sbin/tor', '/usr/local/bin/tor']) {
      if (!pathCandidates.includes(fallback)) pathCandidates.push(fallback)
    }
  }
  const candidates = [...bundledTorPaths({ appHome, platform, resourcesPath }), ...pathCandidates]
  for (const candidate of candidates) {
    if (await accessFile(candidate, constants.X_OK).then(() => true, () => false)) return candidate
  }
  return null
}
