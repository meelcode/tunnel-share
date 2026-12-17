import { crc32 } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'sRGB', 'sBIT', 'bKGD', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI'])

export function stripPng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) return null
  const parts = [buffer.subarray(0, 8)]
  const removed = []
  let pos = 8
  let first = true
  let ended = false

  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos)
    if (length > buffer.length - pos - 12) return null
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const end = pos + 12 + length
    if (first) {
      first = false
      if (type !== 'IHDR' || length !== 13) return null
    }
    if (crc32(buffer.subarray(pos + 4, pos + 8 + length)) !== buffer.readUInt32BE(pos + 8 + length)) return null
    if (type === 'IEND') {
      parts.push(buffer.subarray(pos, end))
      pos = end
      ended = true
      break
    }
    const isCritical = (type.charCodeAt(0) & 0x20) === 0
    if (KEEP.has(type) || isCritical) {
      parts.push(buffer.subarray(pos, end))
    } else {
      removed.push(type)
    }
    pos = end
  }

  if (!ended) return null
  if (pos < buffer.length) removed.push('trailing')
  if (removed.length === 0) return { buffer, changed: false, removed: [] }
  return { buffer: Buffer.concat(parts), changed: true, removed }
}
