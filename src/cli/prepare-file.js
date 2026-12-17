import input from '@inquirer/input'
import { constants } from 'node:fs'
import { chmod, copyFile, lstat, open, rm, unlink } from 'node:fs/promises'
import { CancelledError } from '../lib/cancelled-error.js'
import { sanitizeSharedFile } from '../lib/metadata/index.js'
import { encryptWithPicocrypt } from '../lib/picocrypt.js'
import { confirm } from './confirm.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'

export async function prepareSharedFile(filePath, {
  useEncryption,
  deleteOriginal,
  inputPrompt = input,
  encrypt = encryptWithPicocrypt,
  ensure = ensurePicocrypt,
  sanitize = sanitizeSharedFile,
  removeOriginal = removeUnchangedFile,
  log = console.log,
  signal,
  password,
  ...picocryptOptions
} = {}) {
  if (signal?.aborted) throw new CancelledError('Encryption cancelled.')
  if (filePath.toLowerCase().endsWith('.pcv')) return filePath
  if (!(useEncryption ?? await confirm(inputPrompt, 'Use Picocrypt?'))) return filePath

  const binary = await ensure({ log, ...picocryptOptions, signal })

  deleteOriginal ??= await confirm(inputPrompt, 'Delete the original file after encryption?')
  const original = deleteOriginal ? await lstat(filePath) : null

  log('\nPicocrypt: Paranoid mode · Reed-Solomon')
  let cleaned
  try {
    cleaned = await sanitize(filePath)
    if (cleaned.changed) log('Metadata removed.')
    let encryptedPath
    if (cleaned.changed) {
      const targetPath = `${filePath}.pcv`
      await assertOutputMissing(targetPath)
      encryptedPath = await encrypt(cleaned.path, { binary, signal, password })
      if (signal?.aborted) {
        await unlink(encryptedPath).catch(() => {})
        throw new CancelledError('Encryption cancelled.')
      }
      try {
        await moveEncryptedFile(encryptedPath, targetPath)
      } catch (error) {
        await unlink(encryptedPath).catch(() => {})
        throw error
      }
      encryptedPath = targetPath
    } else {
      encryptedPath = await encrypt(filePath, { binary, signal, password })
      if (signal?.aborted) {
        await unlink(encryptedPath).catch(() => {})
        throw new CancelledError('Encryption cancelled.')
      }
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
    if (cleaned?.tempDirectory) await rm(cleaned.tempDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

async function assertOutputMissing(outputPath) {
  try {
    await lstat(outputPath)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw new Error(`Picocrypt output already exists: ${outputPath}`)
}

async function moveEncryptedFile(sourcePath, targetPath) {
  let copied = false
  try {
    await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL)
    copied = true
    await chmod(targetPath, 0o600)
  } catch (error) {
    if (copied) await unlink(targetPath).catch(() => {})
    if (error.code === 'EEXIST') throw new Error(`Picocrypt output already exists: ${targetPath}`)
    throw error
  }
  await unlink(sourcePath).catch(() => {})
}

async function removeUnchangedFile(filePath, original, encryptedPath) {
  const encrypted = await open(encryptedPath, 'r')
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
