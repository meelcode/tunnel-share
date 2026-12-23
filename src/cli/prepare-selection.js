import input from '@inquirer/input'
import { unlink } from 'node:fs/promises'
import { CancelledError } from '../lib/cancelled-error.js'
import { encryptWithPicocrypt } from '../lib/picocrypt.js'
import { createShareArchive, describeKeptFolders, finalizeEncryptedArchive } from '../lib/share-selection.js'
import { describeCleaningFailed } from '../lib/metadata/report.js'
import { confirm } from './confirm.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'
import { picocryptSummary } from './prepare-file.js'

export async function prepareShareArchive(selection, {
  compress = false,
  useEncryption,
  deleteOriginal,
  inputPrompt = input,
  encrypt = encryptWithPicocrypt,
  ensure = ensurePicocrypt,
  createArchive = createShareArchive,
  finalize = finalizeEncryptedArchive,
  log = console.log,
  signal,
  password,
  paranoid = true,
  reedSolomon = true,
  deniability = false,
  ...picocryptOptions
} = {}) {
  if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
  if (selection?.kind !== 'bundle') throw new Error('Only multiple files or a folder can be packed into a share archive.')
  const shouldEncrypt = useEncryption ?? await confirm(inputPrompt, 'Use Picocrypt?')
  const shouldDelete = shouldEncrypt
    ? deleteOriginal ?? await confirm(inputPrompt, 'Delete the original files after encryption?')
    : false
  if (signal?.aborted) throw new CancelledError('Link creation cancelled.')

  const binary = shouldEncrypt ? await ensure({ log, ...picocryptOptions, signal }) : null
  const archive = await createArchive(selection, { compress, signal, encrypted: shouldEncrypt, deniability })
  const cleanup = async () => {
    await archive.cleanup().catch(() => {})
  }
  if (archive.cleaningFailed?.length) log(`Warning: ${describeCleaningFailed(archive.cleaningFailed)}`)
  if (!shouldEncrypt) {
    if (signal?.aborted) {
      await cleanup()
      throw new CancelledError('Link creation cancelled.')
    }
    return { filePath: archive.path, archive, encrypted: false, cleanup }
  }

  try {
    log(`\nPicocrypt: ${picocryptSummary({ paranoid, reedSolomon, deniability })}`)
    const encryptedPath = await encrypt(archive.path, {
      binary,
      signal,
      password,
      paranoid,
      reedSolomon,
      deniability,
    })
    if (signal?.aborted) {
      await unlink(encryptedPath).catch(() => {})
      throw new CancelledError('Link creation cancelled.')
    }
    await archive.discardPlain?.().catch(() => {})
    let filePath = encryptedPath
    if (shouldDelete) {
      const saved = await finalize(archive, encryptedPath, { deleteOriginal: true })
      filePath = saved.filePath
      log('Original files deleted.')
      if (saved.keptFolders?.length) log(`Note: ${describeKeptFolders(saved.keptFolders)}`)
    }
    return { filePath, archive, encrypted: true, encryptedPath, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
