import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export async function hashFile(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

export async function hashFileHandle(fileHandle) {
  const hash = createHash('sha256')
  for await (const chunk of fileHandle.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk)
  return hash.digest('hex')
}
