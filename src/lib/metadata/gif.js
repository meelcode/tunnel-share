const KEEP_APPLICATIONS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0'])

export function stripGif(buffer) {
  if (buffer.length < 13) return null
  const signature = buffer.toString('ascii', 0, 6)
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return null

  const parts = [buffer.subarray(0, 13)]
  const removed = []
  let pos = 13
  const screenFlags = buffer[10]
  if (screenFlags & 0x80) {
    const tableSize = 3 * (1 << ((screenFlags & 0x07) + 1))
    if (pos + tableSize > buffer.length) return null
    parts.push(buffer.subarray(pos, pos + tableSize))
    pos += tableSize
  }

  let ended = false
  while (pos < buffer.length) {
    const marker = buffer[pos]
    if (marker === 0x3B) {
      parts.push(buffer.subarray(pos, pos + 1))
      pos += 1
      ended = true
      break
    }
    if (marker === 0x21) {
      if (pos + 2 > buffer.length) return null
      const label = buffer[pos + 1]
      if (label === 0xFF) {
        if (pos + 3 > buffer.length || buffer[pos + 2] !== 11) return null
        if (pos + 14 > buffer.length) return null
        const id = buffer.toString('ascii', pos + 3, pos + 14)
        const end = subBlocksEnd(buffer, pos + 14)
        if (end < 0) return null
        if (KEEP_APPLICATIONS.has(id)) {
          parts.push(buffer.subarray(pos, end))
        } else {
          removed.push(id.trim())
        }
        pos = end
        continue
      }
      const end = subBlocksEnd(buffer, pos + 2)
      if (end < 0) return null
      if (label === 0xFE) {
        removed.push('COM')
      } else if (label === 0xF9 || label === 0x01) {
        parts.push(buffer.subarray(pos, end))
      } else {
        removed.push(`EXT${label}`)
      }
      pos = end
      continue
    }
    if (marker === 0x2C) {
      const start = pos
      if (pos + 10 > buffer.length) return null
      const imageFlags = buffer[pos + 9]
      pos += 10
      if (imageFlags & 0x80) {
        const tableSize = 3 * (1 << ((imageFlags & 0x07) + 1))
        if (pos + tableSize > buffer.length) return null
        pos += tableSize
      }
      if (pos >= buffer.length) return null
      pos += 1
      const end = subBlocksEnd(buffer, pos)
      if (end < 0) return null
      parts.push(buffer.subarray(start, end))
      pos = end
      continue
    }
    return null
  }

  if (!ended) return null
  if (pos < buffer.length) removed.push('trailing')
  if (removed.length === 0) return { buffer, changed: false, removed: [] }
  return { buffer: Buffer.concat(parts), changed: true, removed }
}

function subBlocksEnd(buffer, start) {
  let pos = start
  while (pos < buffer.length) {
    const length = buffer[pos]
    pos += 1
    if (length === 0) return pos
    if (pos + length > buffer.length) return -1
    pos += length
  }
  return -1
}
