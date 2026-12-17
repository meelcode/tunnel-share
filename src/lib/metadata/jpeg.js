const SOI = 0xD8
const EOI = 0xD9
const SOS = 0xDA
const TEM = 0x01
const COM = 0xFE

export function stripJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xFF || buffer[1] !== SOI) return null
  const parts = [buffer.subarray(0, 2)]
  const removed = []
  let pos = 2
  let ended = false

  while (pos < buffer.length) {
    if (buffer[pos] !== 0xFF) return null
    let codePos = pos + 1
    while (codePos < buffer.length && buffer[codePos] === 0xFF) codePos += 1
    if (codePos >= buffer.length) return null
    const marker = buffer[codePos]
    if (marker === 0x00 || marker === SOI) return null
    if (marker === EOI) {
      parts.push(buffer.subarray(pos, codePos + 1))
      pos = codePos + 1
      ended = true
      break
    }
    if (marker === TEM || (marker >= 0xD0 && marker <= 0xD7)) {
      parts.push(buffer.subarray(pos, codePos + 1))
      pos = codePos + 1
      continue
    }
    if (codePos + 2 >= buffer.length) return null
    const length = buffer.readUInt16BE(codePos + 1)
    if (length < 2) return null
    const end = codePos + 1 + length
    if (end > buffer.length) return null

    if (marker >= 0xE0 && marker <= 0xEF) {
      removed.push(`APP${marker - 0xE0}`)
    } else if (marker === COM) {
      removed.push('COM')
    } else {
      parts.push(buffer.subarray(pos, end))
    }
    pos = end
    if (marker !== SOS) continue

    const scanStart = pos
    while (pos < buffer.length) {
      if (buffer[pos] !== 0xFF) {
        pos += 1
        continue
      }
      let next = pos + 1
      while (next < buffer.length && buffer[next] === 0xFF) next += 1
      if (next >= buffer.length) return null
      const code = buffer[next]
      if (code === 0x00 || (code >= 0xD0 && code <= 0xD7)) {
        pos = next + 1
        continue
      }
      break
    }
    if (pos > scanStart) parts.push(buffer.subarray(scanStart, pos))
  }

  if (!ended) return null
  if (pos < buffer.length) removed.push('trailing')
  if (removed.length === 0) return { buffer, changed: false, removed: [] }
  return { buffer: Buffer.concat(parts), changed: true, removed }
}
