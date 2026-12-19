import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWindows } from './platform.js'

export function resolveFilePath(value, { cwd = process.cwd(), home = homedir(), platform = process.platform } = {}) {
  const path = unquote(value.trim(), platform)
  if (!path) throw new Error('File path cannot be empty.')

  if (path.startsWith('file://')) return fileURLToPath(path)
  if (path === '~') return home
  if (path.startsWith('~/') || (isWindows(platform) && path.startsWith('~\\'))) return resolve(home, path.slice(2))
  return resolve(cwd, path)
}

export async function resolveSharedFile(filePath) {
  let resolved
  try {
    resolved = await realpath(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`File not found: ${filePath}`)
    throw error
  }

  if (!(await stat(resolved)).isFile()) throw new Error(`Not a regular file: ${filePath}`)
  await access(resolved, constants.R_OK)
  return resolved
}

function unquote(value, platform = process.platform) {
  const quote = value[0]
  if (value.length >= 2 && ['"', "'"].includes(quote) && value.at(-1) === quote) return value.slice(1, -1)
  // Windows argv paths already arrive unescaped; stripping backslashes would
  // turn C:\Users\me\file.txt into C:Usersmefile.txt.
  if (isWindows(platform)) return value
  return value.replaceAll(/\\(.)/g, '$1')
}
