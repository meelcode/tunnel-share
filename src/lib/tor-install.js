import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { getAppHome } from './managed-binary.js'

function bundledTorPath(options) {
  return join(getAppHome(options), 'tor', 'bundle', 'tor', 'tor')
}

export async function findTorBinary({ envPath = process.env.PATH, accessFile = access, appHome } = {}) {
  const pathCandidates = (envPath ?? '').split(delimiter).filter(isAbsolute).map((directory) => join(directory, 'tor'))
  for (const fallback of ['/usr/bin/tor', '/usr/sbin/tor', '/usr/local/bin/tor']) {
    if (!pathCandidates.includes(fallback)) pathCandidates.push(fallback)
  }
  const candidates = [bundledTorPath({ appHome }), ...pathCandidates]
  for (const candidate of candidates) {
    if (await accessFile(candidate, constants.X_OK).then(() => true, () => false)) return candidate
  }
  return null
}
