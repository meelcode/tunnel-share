import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export function isWindows(platform = process.platform) {
  return platform === 'win32'
}

export function executableName(name, platform = process.platform) {
  return isWindows(platform) && !/\.exe$/i.test(name) ? `${name}.exe` : name
}

export function localAppData({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (!isWindows(platform)) return null
  return env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : join(home, 'AppData', 'Local')
}

export function roamingAppData({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (!isWindows(platform)) return null
  return env.APPDATA && isAbsolute(env.APPDATA) ? env.APPDATA : join(home, 'AppData', 'Roaming')
}

export function bundledBinaryPath(name, {
  resourcesPath = process.resourcesPath,
  platform = process.platform,
} = {}) {
  if (!resourcesPath || typeof resourcesPath !== 'string' || !isAbsolute(resourcesPath)) return null
  return join(resourcesPath, 'bin', executableName(name, platform))
}

/** Local IPC endpoint: a filesystem Unix socket on POSIX, a named pipe on Windows. */
export function localIpcPath(runDirectory, name, { platform = process.platform } = {}) {
  if (isWindows(platform)) return `\\\\.\\pipe\\tunnel-share-${randomUUID()}-${name}`
  return join(runDirectory, `${name}.sock`)
}
