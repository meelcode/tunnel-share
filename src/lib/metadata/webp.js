const KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF'])
const METADATA_FLAGS = 0x2C

export function stripWebp(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null
  const declaredEnd = 8 + buffer.readUInt32LE(4)
  if (declaredEnd < 12 || declaredEnd > buffer.length) return null

  const parts = []
  const removed = []
  let pos = 12
  let flagsChanged = false

  while (pos < declaredEnd) {
    if (pos + 8 > declaredEnd) return null
    const fourcc = buffer.toString('ascii', pos, pos + 4)
    const size = buffer.readUInt32LE(pos + 4)
    const dataStart = pos + 8
    const dataEnd = dataStart + size
    const end = dataEnd + (size & 1)
    if (dataEnd > declaredEnd || end > declaredEnd) return null

    if (!KEEP.has(fourcc)) {
      removed.push(fourcc.trim())
    } else if (fourcc === 'VP8X' && size >= 1) {
      const flags = buffer[dataStart]
      const cleaned = flags & ~METADATA_FLAGS
      if (cleaned !== flags) {
        const payload = Buffer.from(buffer.subarray(dataStart, dataEnd))
        payload[0] = cleaned
        parts.push(makeChunk(fourcc, payload))
        flagsChanged = true
        if (flags & 0x20) removed.push('ICCP')
        if (flags & 0x08) removed.push('EXIF')
        if (flags & 0x04) removed.push('XMP')
      } else {
        parts.push(buffer.subarray(pos, end))
      }
    } else {
      parts.push(buffer.subarray(pos, end))
    }
    pos = end
  }

  if (pos !== declaredEnd) return null
  if (declaredEnd < buffer.length) removed.push('trailing')
  if (!flagsChanged && removed.length === 0) return { buffer, changed: false, removed: [] }

  const body = Buffer.concat(parts)
  const output = Buffer.alloc(12 + body.length)
  output.write('RIFF', 0, 'ascii')
  output.writeUInt32LE(body.length + 4, 4)
  output.write('WEBP', 8, 'ascii')
  body.copy(output, 12)
  return { buffer: output, changed: true, removed }
}

function makeChunk(fourcc, payload) {
  const output = Buffer.alloc(8 + payload.length + (payload.length & 1))
  output.write(fourcc, 0, 'ascii')
  output.writeUInt32LE(payload.length, 4)
  payload.copy(output, 8)
  return output
}
