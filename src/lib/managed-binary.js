import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { bundledBinaryPath, executableName, localAppData, isWindows } from './platform.js'

export function selectRelease({ name, label, version, baseUrl, assets }, { platform = process.platform, arch = process.arch } = {}) {
  const asset = assets?.[platform]?.[arch] ?? null
  if (!asset) throw new Error(`${label} automatic installation is not available for ${platform}/${arch}.`)
  return { name, label, version, platform, arch, url: `${baseUrl}/${asset.asset}`, ...asset }
}

export async function findManagedBinary(release, {
  accessFile = access,
  read = readFile,
  envPath = process.env.PATH,
  trustPath = false,
  platform = release.platform ?? process.platform,
  resourcesPath = process.resourcesPath,
} = {}) {
  const bundled = bundledBinaryPath(release.name, { resourcesPath, platform })
  if (bundled && await isExecutable(bundled, accessFile, platform) && await hasExpectedHash(bundled, release.sha256, read)) {
    return bundled
  }

  const binaryName = executableName(release.name, platform)
  const managed = getInstallPath(release, platform)
  if (await isExecutable(managed, accessFile, platform) && await hasExpectedHash(managed, release.sha256, read)) return managed

  for (const raw of (envPath ?? '').split(delimiter)) {
    const directory = isWindows(platform) ? raw.trim().replace(/^"+|"+$/g, '') : raw
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, binaryName)
    if (!await isExecutable(candidate, accessFile, platform)) continue
    if (trustPath || await hasExpectedHash(candidate, release.sha256, read)) return candidate
  }

  return null
}

export async function installManagedBinary(release, {
  destination = getInstallPath(release, release.platform ?? process.platform),
  onProgress = () => {},
  fetchImpl,
  signal = AbortSignal.timeout(600_000),
} = {}) {
  const platform = release.platform ?? process.platform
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
    await replaceFile(temporary, destination, platform)
    return destination
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

async function replaceFile(temporary, destination, platform) {
  if (!isWindows(platform)) {
    await rename(temporary, destination)
    return
  }
  // Windows refuses to rename over an existing file and antivirus scanners can
  // briefly lock a freshly written executable; retry after removing the old one.
  let lastError
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(destination, { force: true })
      await rename(temporary, destination)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(error.code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
  throw lastError
}

function getInstallPath(release, platform = process.platform) {
  return join(getAppHome({ platform }), release.name, release.version, release.arch, executableName(release.name, platform))
}

export function getAppHome({
  appHome = process.env.TUNNEL_SHARE_HOME,
  dataHome = process.env.XDG_DATA_HOME,
  localAppData: localRoot = process.env.LOCALAPPDATA,
  home = homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  if (appHome && isAbsolute(appHome)) return appHome
  if (isWindows(platform)) {
    const root = localRoot && isAbsolute(localRoot) ? localRoot : localAppData({ env, home, platform })
    return join(root, 'tunnel-share')
  }
  return join(dataHome && isAbsolute(dataHome) ? dataHome : join(home, '.local', 'share'), 'tunnel-share')
}

async function isExecutable(filePath, accessFile, platform = process.platform) {
  try {
    await accessFile(filePath, isWindows(platform) ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function hasExpectedHash(filePath, expected, read) {
  if (!expected) return false
  try {
    return createHash('sha256').update(await read(filePath)).digest('hex') === expected
  } catch {
    return false
  }
}
