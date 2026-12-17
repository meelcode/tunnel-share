export function stripMp3(buffer) {
  let start = 0
  let end = buffer.length
  const removed = []

  while (end - start >= 10 && buffer.toString('ascii', start, start + 3) === 'ID3') {
    const version = buffer[start + 3]
    if (version < 2 || version > 4) return null
    const size = synchsafe(buffer, start + 6)
    if (size === null) return null
    const footer = buffer[start + 5] & 0x10 ? 10 : 0
    const total = 10 + size + footer
    if (start + total > end) return null
    start += total
    removed.push('ID3v2')
  }

  if (end - start >= 128 && buffer.toString('ascii', end - 128, end - 125) === 'TAG') {
    end -= 128
    removed.push('ID3v1')
  }

  if (end <= start) return null
  if (removed.length === 0) return { buffer, changed: false, removed: [] }
  return { buffer: buffer.subarray(start, end), changed: true, removed }
}

function synchsafe(buffer, offset) {
  if (offset + 4 > buffer.length) return null
  let size = 0
  for (let index = 0; index < 4; index += 1) {
    const byte = buffer[offset + index]
    if (byte & 0x80) return null
    size = (size << 7) | byte
  }
  return size
}
