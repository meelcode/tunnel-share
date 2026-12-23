import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { MAX_SANITIZE_BYTES, detectFormat } from './index.js'

const CLEANED = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp3'])
const KINDS = [
  ['HEIC photos', ['.heic', '.heif', '.hif', '.avif']],
  ['RAW and TIFF photos', ['.tif', '.tiff', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.raf', '.orf', '.rw2', '.psd']],
  ['PDF', ['.pdf']],
  ['Office documents', ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.pages', '.numbers', '.key', '.rtf', '.epub']],
  ['video', ['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.3gp', '.wmv']],
  ['this audio format', ['.m4a', '.flac', '.ogg', '.opus', '.wav', '.wma', '.aac']],
]
const KIND_BY_EXTENSION = new Map(KINDS.flatMap(([kind, extensions]) => extensions.map((extension) => [extension, kind])))
const NAME_LIMIT = 3

/** Returns why a file keeps its metadata, or null when it is cleaned or not known to carry any. */
export async function metadataKeptReason(path, size, { openFile = open } = {}) {
  const extension = extname(path).toLowerCase()
  const kind = KIND_BY_EXTENSION.get(extension)
  if ((!kind && !CLEANED.has(extension)) || size === 0) return null
  const header = await readHeader(path, openFile)
  if (!header) return kind ?? null
  if (detectFormat(header)) return size > MAX_SANITIZE_BYTES ? 'files over 512 MB' : null
  if (kind) return kind
  // iPhone photos are often HEIC even when the name says .jpg.
  return header.toString('latin1', 4, 8) === 'ftyp' ? 'HEIC photos' : 'files with an unrecognized format'
}

export function createMetadataReport() {
  const names = []
  const kinds = new Set()
  let count = 0
  return {
    async add(path, size) {
      const reason = await metadataKeptReason(path, size)
      if (!reason) return
      count += 1
      kinds.add(reason)
      if (names.length < NAME_LIMIT) names.push(basename(path))
    },
    result: () => {
      if (!count) return null
      const kept = { count, names, kinds: [...kinds] }
      return { ...kept, text: describeMetadataKept(kept) }
    },
  }
}

function describeMetadataKept({ count, names, kinds }) {
  const list = names.join(', ') + (count > names.length ? ` and ${count - names.length} more` : '')
  return `Metadata stays in ${count === 1 ? list : `${count} files: ${list}`}. `
    + `Tunnel Share can't clean ${new Intl.ListFormat('en', { type: 'disjunction' }).format(kinds)}. `
    + 'They may reveal a location, author or device.'
}

export function describeCleaningFailed(names) {
  const shown = names.slice(0, NAME_LIMIT).join(', ')
  const rest = names.length > NAME_LIMIT ? ` and ${names.length - NAME_LIMIT} more` : ''
  return `Metadata could not be removed from ${shown}${rest}. The file may be damaged; it is shared unchanged.`
}

async function readHeader(path, openFile) {
  let handle
  try {
    handle = await openFile(path, 'r')
    const header = Buffer.alloc(16)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    return header.subarray(0, bytesRead)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}
