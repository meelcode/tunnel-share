import { createHash, randomBytes } from 'node:crypto'
import { chmod, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { xchacha20 } from '@noble/ciphers/chacha.js'
import { argon2idInWorker } from './argon2.js'
import { CancelledError } from './cancelled-error.js'

const MIB = 1024 * 1024
const SALT_BYTES = 16
const NONCE_BYTES = 24
const HEADER_BYTES = SALT_BYTES + NONCE_BYTES
const REKEY_BYTES = 60 * 1024 * MIB
const VOLUME_VERSION = /^v\d\.\d{2}$/

export const DENIABILITY_ARGON2 = Object.freeze({
  iterations: 4,
  memorySize: 1 << 20,
  parallelism: 4,
  hashLength: 32,
})

export async function looksLikeStandardVolume(volumePath, {
  openFile = open,
} = {}) {
  let handle
  try {
    handle = await openFile(volumePath, 'r')
    const header = Buffer.alloc(5)
    const { bytesRead } = await handle.read(header, 0, 5, 0)
    return bytesRead === 5 && VOLUME_VERSION.test(header.toString('latin1'))
  } finally {
    await handle?.close().catch(() => {})
  }
}

export async function deriveDeniabilityKey(password, salt, {
  argon2Impl = argon2idInWorker,
  params = DENIABILITY_ARGON2,
  signal,
  encode = (value) => new TextEncoder().encode(String(value)),
} = {}) {
  if (!(salt?.length >= SALT_BYTES)) throw new Error('A deniability salt is required.')
  if (typeof password !== 'string') throw new Error('A password is required to derive deniability protection.')
  const key = await argon2Impl({
    password: encode(password),
    salt: Uint8Array.from(salt.subarray(0, SALT_BYTES)),
    iterations: params.iterations,
    memorySize: params.memorySize,
    parallelism: params.parallelism,
    hashLength: params.hashLength,
    outputType: 'binary',
  }, { signal })
  const bytes = Uint8Array.from(key ?? [])
  if (bytes.length !== params.hashLength) throw new Error('Could not derive the deniability key.')
  if (bytes.every((value) => value === 0)) throw new Error('Could not derive a valid deniability key.')
  return bytes
}

export async function addDeniability(volumePath, password, {
  signal,
  chachaImpl = xchacha20,
  argon2Impl = argon2idInWorker,
  params = DENIABILITY_ARGON2,
  chunkSize = MIB,
  replaceImpl = replaceVolume,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Encryption cancelled.')
  const salt = randomBytes(SALT_BYTES)
  const nonce = randomBytes(NONCE_BYTES)
  if (salt.every((value) => value === 0) || nonce.every((value) => value === 0)) {
    throw new Error('Could not generate a random deniability header.')
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize % 64 !== 0 || REKEY_BYTES % chunkSize !== 0) {
    throw new Error('The deniability chunk size must divide the 60 GiB rekey interval.')
  }
  const key = await deriveDeniabilityKey(password, salt, { argon2Impl, params, signal })
  if (signal?.aborted) throw new CancelledError('Encryption cancelled.')

  const input = await open(volumePath, 'r')
  const temporary = join(dirname(volumePath), `.deniable-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  let output
  let size
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size <= 0) throw new Error('Could not prepare the volume for deniability.')
    size = info.size
    output = await open(temporary, 'wx', 0o600)
    await writeAll(output, Buffer.concat([salt, nonce]))
    await xorVolume({ input, output, startOffset: 0, size, key, nonce, chachaImpl, chunkSize, signal })
    await output.close()
    output = undefined
    await input.close()
    await chmod(temporary, 0o600)
    await replaceImpl(temporary, volumePath)
  } catch (error) {
    await output?.close().catch(() => {})
    await input.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export async function removeDeniability(volumePath, password, outputPath, {
  signal,
  chachaImpl = xchacha20,
  argon2Impl = argon2idInWorker,
  params = DENIABILITY_ARGON2,
  chunkSize = MIB,
  validateHeader = true,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Decryption cancelled.')
  if (!outputPath) throw new Error('An output path is required for deniability.')

  const input = await open(volumePath, 'r')
  let output
  let created = false
  let completed = false
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size <= HEADER_BYTES) {
      throw new Error('Incorrect password or the volume is damaged.')
    }
    const header = Buffer.alloc(HEADER_BYTES)
    const { bytesRead } = await input.read(header, 0, HEADER_BYTES, 0)
    if (bytesRead !== HEADER_BYTES) throw new Error('Incorrect password or the volume is damaged.')
    const salt = header.subarray(0, SALT_BYTES)
    const nonce = header.subarray(SALT_BYTES, HEADER_BYTES)
    const key = await deriveDeniabilityKey(password, salt, { argon2Impl, params, signal })
    if (signal?.aborted) throw new CancelledError('Decryption cancelled.')
    output = await open(outputPath, 'wx', 0o600)
    created = true
    await xorVolume({
      input,
      output,
      startOffset: HEADER_BYTES,
      size: info.size - HEADER_BYTES,
      key,
      nonce,
      chachaImpl,
      chunkSize,
      signal,
    })
    await output.close()
    output = undefined
    await input.close()
    // When Picocrypt recovery options are enabled, hand a damaged inner
    // header to Picocrypt instead of rejecting it before repair can run.
    if (validateHeader && !await looksLikeStandardVolume(outputPath)) {
      throw new Error('Incorrect password or the volume is damaged.')
    }
    await chmod(outputPath, 0o600)
    completed = true
  } catch (error) {
    await output?.close().catch(() => {})
    await input.close().catch(() => {})
    if (created && !completed) await rm(outputPath, { force: true }).catch(() => {})
    throw error
  }
  return outputPath
}

async function xorVolume({
  input,
  output,
  startOffset,
  size,
  key,
  nonce,
  chachaImpl,
  chunkSize,
  signal,
}) {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize % 64 !== 0) {
    throw new Error('The deniability chunk size must be a positive multiple of 64 bytes.')
  }
  const buffer = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(size, 1)))
  const scrambled = Buffer.allocUnsafe(buffer.length)
  let offset = 0
  let counter = 0
  let sinceRekey = 0
  let currentNonce = Buffer.from(nonce)
  while (offset < size) {
    if (signal?.aborted) throw new CancelledError('Operation cancelled.')
    const length = Math.min(buffer.length, size - offset)
    const chunk = await readExact(input, buffer, length, startOffset + offset)
    chachaImpl(key, currentNonce, chunk, scrambled.subarray(0, chunk.length), counter)
    await writeAll(output, scrambled.subarray(0, chunk.length))
    offset += chunk.length
    counter += Math.ceil(chunk.length / 64)
    sinceRekey += chunk.length
    if (counter >= 0xffffffff || sinceRekey >= REKEY_BYTES) {
      currentNonce = createHash('sha3-256').update(currentNonce).digest().subarray(0, NONCE_BYTES)
      counter = 0
      sinceRekey = 0
    }
  }
}

async function readExact(handle, buffer, length, position) {
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (!bytesRead) throw new Error('The volume ended unexpectedly.')
    filled += bytesRead
  }
  return buffer.subarray(0, filled)
}

async function writeAll(handle, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null)
    if (!bytesWritten) throw new Error('Could not write the deniable volume.')
    offset += bytesWritten
  }
}

export async function replaceVolume(temporary, destination, {
  renameImpl = rename,
  removeImpl = rm,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  // POSIX rename replaces the destination atomically. Windows can refuse while
  // the destination is briefly locked (antivirus, indexer), so keep the old
  // volume as a backup until the new one is in place and restore it on failure.
  let directError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await renameImpl(temporary, destination)
      return
    } catch (error) {
      directError = error
      if (!['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(error.code)) throw error
      await delay(80 * (attempt + 1))
    }
  }

  const backup = `${destination}.backup-${process.pid}-${randomBytes(8).toString('hex')}`
  try {
    await renameImpl(destination, backup)
  } catch (error) {
    throw Object.assign(directError, {
      cause: error,
      message: `${directError.message} Could not move the original volume aside (${error.message}).`,
    })
  }
  try {
    await renameImpl(temporary, destination)
  } catch (error) {
    try {
      await renameImpl(backup, destination)
    } catch (restoreError) {
      throw Object.assign(error, {
        backup,
        cause: restoreError,
        message: `${error.message} The original volume was kept at ${backup}, but could not be restored automatically.`,
      })
    }
    throw error
  }
  // The backup contains the original standard Picocrypt volume. Remove it
  // reliably so a copy of the non-deniable header cannot be left behind.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await removeImpl(backup, { force: true })
      break
    } catch {
      if (attempt === 3) {
        await writeFile(backup, Buffer.alloc(0)).catch(() => {})
        await removeImpl(backup, { force: true }).catch(() => {})
      } else {
        await delay(100 * (attempt + 1))
      }
    }
  }
}
