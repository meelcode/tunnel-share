import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { stripGif } from './gif.js'
import { stripJpeg } from './jpeg.js'
import { stripMp3 } from './mp3.js'
import { stripPng } from './png.js'
import { stripWebp } from './webp.js'

export const MAX_SANITIZE_BYTES = 512 * 1024 * 1024

const FORMATS = [
  {
    name: 'jpeg',
    matches: (buffer) => buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF,
    strip: stripJpeg,
  },
  {
    name: 'png',
    matches: (buffer) => buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47,
    strip: stripPng,
  },
  {
    name: 'webp',
    matches: (buffer) => buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP',
    strip: stripWebp,
  },
  {
    name: 'gif',
    matches: (buffer) => buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6)),
    strip: stripGif,
  },
  {
    name: 'mp3',
    matches: (buffer) => isMp3(buffer),
    strip: stripMp3,
  },
]

export function detectFormat(header) {
  return FORMATS.find((format) => format.matches(header))?.name ?? null
}

export function sanitizeBuffer(buffer) {
  for (const format of FORMATS) {
    if (!format.matches(buffer)) continue
    const result = format.strip(buffer)
    if (!result) return { buffer, changed: false, format: format.name, supported: true, removed: [], failed: true }
    return { buffer: result.buffer, changed: result.changed, format: format.name, supported: true, removed: result.removed }
  }
  return { buffer, changed: false, format: null, supported: false, removed: [] }
}

export async function sanitizeSharedFile(filePath, { directory } = {}) {
  if (filePath.toLowerCase().endsWith('.pcv')) return unchanged(filePath)
  let stats
  const header = Buffer.alloc(16)
  let handle
  try {
    handle = await open(filePath, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return unchanged(filePath)
    throw error
  }
  try {
    stats = await handle.stat()
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_SANITIZE_BYTES) return unchanged(filePath)
    const length = Math.min(header.length, stats.size)
    await handle.read(header, 0, length, 0)
    if (!FORMATS.some((format) => format.matches(header.subarray(0, length)))) return unchanged(filePath)
  } finally {
    await handle.close()
  }

  const result = sanitizeBuffer(await readFile(filePath))
  if (!result.changed) return { ...unchanged(filePath), format: result.format, ...(result.failed ? { failed: true } : {}) }

  let tempDirectory = null
  let targetDirectory = directory
  try {
    if (targetDirectory) {
      await mkdir(targetDirectory, { recursive: true, mode: 0o700 })
    } else {
      tempDirectory = await mkdtemp(join(tmpdir(), 'tunnel-share-clean-'))
      targetDirectory = tempDirectory
    }
    const outputPath = join(targetDirectory, basename(filePath))
    await writeFile(outputPath, result.buffer, { mode: 0o600 })
    return { path: outputPath, changed: true, format: result.format, removed: result.removed, tempDirectory }
  } catch (error) {
    if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function isMp3(buffer) {
  if (buffer.length >= 3 && buffer.toString('ascii', 0, 3) === 'ID3') return true
  return buffer.length >= 2 && buffer[0] === 0xFF && (buffer[1] & 0xE0) === 0xE0
}

function unchanged(filePath) {
  return { path: filePath, changed: false, format: null, removed: [], tempDirectory: null }
}
