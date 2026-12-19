import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindows } from '../src/lib/platform.js'

function samePath(a, b, platform) {
  const left = resolve(a)
  const right = resolve(b)
  return isWindows(platform) ? left.toLowerCase() === right.toLowerCase() : left === right
}

export function initialFilePath({
  argv = process.argv,
  appPath,
  isPackaged = false,
  platform = process.platform,
  cwd = process.cwd(),
} = {}) {
  const args = argv.slice(1)
  const appIndex = appPath === undefined ? -1 : args.findIndex((value) => samePath(value, appPath, platform))
  const candidates = isPackaged || appIndex === -1 ? args : args.slice(appIndex + 1)
  for (const value of candidates) {
    if (!value || value.startsWith('-')) continue
    if (isWindows(platform) && /^\/[a-z][a-z0-9-]*(?::|$)/i.test(value)) continue
    if (appPath !== undefined && samePath(value, appPath, platform)) continue
    if (value.toLowerCase().startsWith('file://')) {
      try {
        return fileURLToPath(value)
      } catch {
        continue
      }
    }
    return resolve(cwd, value)
  }
  return undefined
}
