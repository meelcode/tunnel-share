import input from '@inquirer/input'
import { chmod, lstat, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { CancelledError } from '../lib/cancelled-error.js'
import { linkOrCopy, moveToFreeName } from '../lib/free-name.js'
import { sanitizeSharedFile } from '../lib/metadata/index.js'
import { describeCleaningFailed } from '../lib/metadata/report.js'
import { encryptWithPicocrypt } from '../lib/picocrypt.js'
import { confirm } from './confirm.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'

// Not the prefix of receive workspaces: those are recovered after a crash.
const WORK_PREFIX = '.picocrypt-work-'
const encrypting = new Set()

export async function prepareSharedFile(filePath, {
  useEncryption,
  deleteOriginal,
  inputPrompt = input,
  encrypt = encryptWithPicocrypt,
  ensure = ensurePicocrypt,
  sanitize = sanitizeSharedFile,
  removeOriginal = removeUnchangedFile,
  log = console.log,
  onCleaningFailed = () => {},
  signal,
  password,
  paranoid = true,
  reedSolomon = true,
  deniability = false,
  ...picocryptOptions
} = {}) {
  if (signal?.aborted) throw new CancelledError('Encryption cancelled.')
  if (filePath.toLowerCase().endsWith('.pcv')) return filePath
  if (!(useEncryption ?? await confirm(inputPrompt, 'Use Picocrypt?'))) return filePath

  const binary = await ensure({ log, ...picocryptOptions, signal })

  deleteOriginal ??= await confirm(inputPrompt, 'Delete the original file after encryption?')
  const original = deleteOriginal ? await lstat(filePath) : null

  log(`\nPicocrypt: ${picocryptSummary({ paranoid, reedSolomon, deniability })}`)
  let cleaned
  let workDirectory
  try {
    cleaned = await sanitize(filePath)
    if (cleaned.changed) log('Metadata removed.')
    if (cleaned.failed) {
      log(`Warning: ${describeCleaningFailed([basename(filePath)])}`)
      onCleaningFailed([basename(filePath)])
    }
    const ownName = `${filePath}.pcv`
    // An encrypted copy from an earlier share, or one that another tab is still
    // writing, is never touched: the new copy gets the next free name.
    const taken = await exists(ownName) || encrypting.has(ownName)
    let encryptedPath
    if (cleaned.changed || taken) {
      if (!cleaned.changed) {
        // Picocrypt always writes next to its input, so give it a private folder.
        workDirectory = await mkdtemp(join(dirname(filePath), WORK_PREFIX))
        cleaned = { ...cleaned, path: join(workDirectory, basename(filePath)) }
        await linkOrCopy(filePath, cleaned.path)
      }
      encryptedPath = await encrypt(cleaned.path, { binary, signal, password, paranoid, reedSolomon, deniability })
      if (signal?.aborted) {
        await unlink(encryptedPath).catch(() => {})
        throw new CancelledError('Encryption cancelled.')
      }
      try {
        encryptedPath = await moveToFreeName(encryptedPath, dirname(filePath), basename(ownName))
        await chmod(encryptedPath, 0o600)
      } catch (error) {
        await unlink(encryptedPath).catch(() => {})
        throw error
      }
    } else {
      encrypting.add(ownName)
      try {
        encryptedPath = await encrypt(filePath, { binary, signal, password, paranoid, reedSolomon, deniability })
      } finally {
        encrypting.delete(ownName)
      }
    }

    if (signal?.aborted) {
      await unlink(encryptedPath).catch(() => {})
      throw new CancelledError('Encryption cancelled.')
    }

    if (deleteOriginal) {
      try {
        await removeOriginal(filePath, original, encryptedPath)
      } catch (error) {
        await unlink(encryptedPath).catch(() => {})
        throw error
      }
      log('Original file deleted.')
    }

    return encryptedPath
  } finally {
    if (workDirectory) await rm(workDirectory, { recursive: true, force: true }).catch(() => {})
    if (cleaned?.tempDirectory) await rm(cleaned.tempDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

export function picocryptSummary({ paranoid, reedSolomon, deniability = false }) {
  const options = []
  if (paranoid) options.push('Paranoid mode')
  if (reedSolomon) options.push('Reed-Solomon')
  if (deniability) options.push('Deniability')
  return options.length ? options.join(' · ') : 'Standard encryption'
}

function exists(path) {
  return lstat(path).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false
    throw error
  })
}

async function removeUnchangedFile(filePath, original, encryptedPath) {
  // Windows rejects FlushFileBuffers on a read-only handle; keep write access for fsync.
  const encrypted = await open(encryptedPath, 'r+')
  try {
    await encrypted.sync()
  } finally {
    await encrypted.close()
  }

  const current = await lstat(filePath)
  const changed = ['dev', 'ino', 'size', 'mtimeMs'].some((field) => current[field] !== original[field])
  if (changed) throw new Error('The original file changed during encryption and was not deleted.')
  await unlink(filePath)
}
