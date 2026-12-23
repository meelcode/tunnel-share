import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindows } from '../src/lib/platform.js'

function samePath(a, b, platform) {
  const left = resolve(a)
  const right = resolve(b)
  return isWindows(platform) ? left.toLowerCase() === right.toLowerCase() : left === right
}

export function initialFilePaths({
  argv = process.argv,
  appPath,
  isPackaged = false,
  platform = process.platform,
  cwd = process.cwd(),
} = {}) {
  const args = argv.slice(1)
  const appIndex = appPath === undefined ? -1 : args.findIndex((value) => samePath(value, appPath, platform))
  const candidates = isPackaged || appIndex === -1 ? args : args.slice(appIndex + 1)
  const paths = []
  for (const value of candidates) {
    if (!value || value.startsWith('-')) continue
    if (isWindows(platform) && /^\/[a-z][a-z0-9-]*(?::|$)/i.test(value)) continue
    if (appPath !== undefined && samePath(value, appPath, platform)) continue
    let path = value
    if (value.toLowerCase().startsWith('file://')) {
      try {
        path = fileURLToPath(value)
      } catch {
        continue
      }
    } else {
      path = resolve(cwd, value)
    }
    if (!paths.some((existing) => samePath(existing, path, platform))) paths.push(path)
  }
  return paths
}

export function initialFilePath(options = {}) {
  return initialFilePaths(options)[0]
}
