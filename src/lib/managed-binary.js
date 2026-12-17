import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export function selectRelease({ name, label, version, baseUrl, assets }, { platform = process.platform, arch = process.arch } = {}) {
  const asset = platform === 'linux' ? assets[arch] : null
  if (!asset) throw new Error(`${label} automatic installation is not available for ${platform}/${arch}.`)
  return { name, label, version, platform, arch, url: `${baseUrl}/${asset.asset}`, ...asset }
}

export async function findManagedBinary(release, {
  accessFile = access,
  read = readFile,
  envPath = process.env.PATH,
  trustPath = false,
} = {}) {
  const managed = getInstallPath(release)
  if (await isExecutable(managed, accessFile) && await hasExpectedHash(managed, release.sha256, read)) return managed

  for (const directory of (envPath ?? '').split(delimiter).filter(isAbsolute)) {
    const candidate = join(directory, release.name)
    if (!await isExecutable(candidate, accessFile)) continue
    if (trustPath || await hasExpectedHash(candidate, release.sha256, read)) return candidate
  }

  return null
}

export async function installManagedBinary(release, {
  destination = getInstallPath(release),
  onProgress = () => {},
  fetchImpl,
  signal = AbortSignal.timeout(600_000),
} = {}) {
  const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })

  try {
    const response = await fetchImpl(release.url, { signal })
    if (!response.ok || !response.body) throw new Error(`Download failed with HTTP ${response.status}.`)

    const hash = createHash('sha256')
    let size = 0
    const verifier = new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length
        if (size > release.size) return callback(new Error(`${release.label ?? 'The'} download is larger than expected.`))
        hash.update(chunk)
        onProgress(size, release.size)
        callback(null, chunk)
      },
    })
    const output = await open(temporary, 'wx', 0o600)
    await pipeline(Readable.fromWeb(response.body), verifier, output.createWriteStream())

    if (size !== release.size || hash.digest('hex') !== release.sha256) {
      throw new Error(`${release.label ?? 'The'} download failed SHA-256 verification.`)
    }

    await chmod(temporary, 0o700)
    await rename(temporary, destination)
    return destination
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function getInstallPath(release, options) {
  return join(getAppHome(options), release.name, release.version, release.arch, release.name)
}

export function getAppHome({
  appHome = process.env.TUNNEL_SHARE_HOME,
  dataHome = process.env.XDG_DATA_HOME,
  home = homedir(),
} = {}) {
  if (appHome && isAbsolute(appHome)) return appHome
  return join(dataHome && isAbsolute(dataHome) ? dataHome : join(home, '.local', 'share'), 'tunnel-share')
}

async function isExecutable(filePath, accessFile) {
  try {
    await accessFile(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function hasExpectedHash(filePath, expected, read) {
  try {
    return createHash('sha256').update(await read(filePath)).digest('hex') === expected
  } catch {
    return false
  }
}
