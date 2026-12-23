import input from '@inquirer/input'
import { useTor } from '../core/tor-session.js'
import { formatBytes } from '../lib/format-bytes.js'
import { isWindows } from '../lib/platform.js'
import { decryptWithPicocrypt } from '../lib/picocrypt.js'
import { downloadVolume, publishReceivedFile, recoverReceiveWorkspaces, removeReceiveWorkspace } from '../lib/receive-file.js'
import { parseReceiveTarget } from '../lib/share-url.js'
import { confirm } from './confirm.js'
import { decryptWithRetry } from './decrypt.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'
import { createProgress } from './progress.js'

export async function receiveFile(value, {
  yes = false,
  downloadDirectory,
  password,
  interactive = true,
  fixCorrupted = false,
  keepCorrupted = false,
  tor = useTor,
  parseTarget = parseReceiveTarget,
  recover = recoverReceiveWorkspaces,
  download = downloadVolume,
  ensure = ensurePicocrypt,
  decrypt = decryptWithPicocrypt,
  publish = publishReceivedFile,
  removeWorkspace = removeReceiveWorkspace,
  inputPrompt = input,
  log = console.log,
  progress: showProgress = true,
} = {}) {
  const target = parseTarget(value)
  for (const path of await recover({ downloadDirectory })) log(`Recovered a file from an earlier session: ${path}`)

  let progress
  let received
  const fetchImpl = (await tor()).fetch('receive')
  try {
    received = await download(target.downloadUrl, {
      fetchImpl,
      downloadDirectory,
      expectEncrypted: false,
      confirm: async ({ name, size }) => {
        log(`\nFile:  ${name} (${formatBytes(size)})`)
        if (!yes && !await confirm(inputPrompt, 'Download and decrypt?', { defaultYes: true })) return false
        if (showProgress) progress = createProgress(size)
        return true
      },
      onProgress: (bytes) => progress?.update(bytes),
    })
  } finally {
    progress?.done()
    await fetchImpl.close()
  }
  if (received.sha256) log(`SHA-256${received.verified ? ' verified' : ''}: ${received.sha256}`)

  if (received.encrypted === false) {
    const destination = await publish(received.volumePath, received.name, received.downloadDirectory)
    await cleanupWorkspace(received.workspace, removeWorkspace, log)
    log(`\nSaved: ${destination}`)
    return destination
  }

  try {
    if (password === undefined && !interactive) {
      throw new Error('This file is encrypted. Provide --password-file to decrypt non-interactively.')
    }
    const binary = await ensure({ log })
    const decryptOptions = {
      binary,
      ...(fixCorrupted ? { fixCorrupted: true } : {}),
      ...(keepCorrupted ? { keepCorrupted: true } : {}),
    }
    const decryptedPath = password === undefined
      ? await decryptWithRetry(received.volumePath, { ...decryptOptions, decrypt, inputPrompt, log })
      : await decrypt(received.volumePath, { ...decryptOptions, password })
    const name = received.name.slice(0, -4)
    const destination = await publish(decryptedPath, name, received.downloadDirectory)
    await cleanupWorkspace(received.workspace, removeWorkspace, log)
    log(`\nSaved: ${destination}`)
    return destination
  } catch (error) {
    try {
      const preserved = await publish(received.volumePath, received.name, received.downloadDirectory)
      await cleanupWorkspace(received.workspace, removeWorkspace, log)
      log(`\nEncrypted file kept: ${preserved}`)
      const commandPath = isWindows() ? `"${preserved}"` : `'${preserved.replaceAll("'", "'\\''")}'`
      log(`Decrypt it later with: tunnel-share decrypt ${commandPath}`)
    } catch {
      log(`\nEncrypted file remains in: ${received.workspace}`)
    }
    throw error
  }
}

async function cleanupWorkspace(workspace, removeWorkspace, log) {
  try {
    await removeWorkspace(workspace)
  } catch {
    log(`\nTemporary workspace could not be removed: ${workspace}`)
  }
}
