import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function initialFilePath({ argv = process.argv, appPath, isPackaged = false } = {}) {
  const args = argv.slice(1)
  const appIndex = appPath === undefined ? -1 : args.findIndex((value) => resolve(value) === appPath)
  const candidates = isPackaged || appIndex === -1 ? args : args.slice(appIndex + 1)
  for (const value of candidates) {
    if (!value || value.startsWith('-')) continue
    if (appPath !== undefined && resolve(value) === appPath) continue
    if (value.startsWith('file://')) {
      try {
        return fileURLToPath(value)
      } catch {
        continue
      }
    }
    return value
  }
  return undefined
}
