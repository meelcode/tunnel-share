import { readFile, statfs } from 'node:fs/promises'
import { availableParallelism, freemem, tmpdir, totalmem } from 'node:os'
import { formatBytes } from './format-bytes.js'

/** Facts about the computer that commonly explain a failure. Nothing here identifies the person. */
export async function collectSystemInfo({
  downloadDirectory,
  env = process.env,
  platform = process.platform,
  read = readFile,
  statfsImpl = statfs,
  packaged = false,
  execPath = process.execPath,
} = {}) {
  const free = async (path) => {
    try {
      const { bavail, bsize } = await statfsImpl(path)
      return `${formatBytes(bavail * bsize)} free`
    } catch (error) {
      return `unavailable (${error.code ?? error.message})`
    }
  }
  const info = {}
  if (platform === 'linux') {
    const release = await read('/etc/os-release', 'utf8').catch(() => '')
    info.distribution = release.match(/^PRETTY_NAME=(.*)$/m)?.[1].replaceAll('"', '') ?? 'unknown'
    info.desktop = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_TYPE].filter(Boolean).join(', ') || 'unknown'
  }
  info.package = packageKind({ env, platform, packaged, execPath })
  info.memory = `${formatBytes(freemem())} free of ${formatBytes(totalmem())}`
  info.processors = availableParallelism()
  info['download folder'] = downloadDirectory ? await free(downloadDirectory) : 'unknown'
  info['temporary folder'] = await free(tmpdir())
  return info
}

function packageKind({ env, platform, packaged, execPath }) {
  if (env.APPIMAGE) return 'AppImage'
  if (env.FLATPAK_ID) return 'Flatpak'
  if (!packaged) return 'source'
  return platform === 'win32' ? 'Windows installer' : execPath.startsWith('/opt/') ? 'system package (deb or rpm)' : 'unpacked'
}
