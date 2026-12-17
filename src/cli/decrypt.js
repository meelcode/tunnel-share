import input from '@inquirer/input'
import { resolveSharedFile } from '../lib/file-path.js'
import { decryptWithPicocrypt } from '../lib/picocrypt.js'
import { confirm } from './confirm.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'

export async function decryptFile(value, {
  resolvePath = resolveSharedFile,
  ensure = ensurePicocrypt,
  decrypt = decryptWithPicocrypt,
  inputPrompt = input,
  log = console.log,
  password,
} = {}) {
  const volumePath = await resolvePath(value)
  if (!volumePath.toLowerCase().endsWith('.pcv')) throw new Error('Expected a Picocrypt .pcv volume.')
  const binary = await ensure({ log })
  const outputPath = password === undefined
    ? await decryptWithRetry(volumePath, { binary, decrypt, inputPrompt, log })
    : await decrypt(volumePath, { binary, password })
  log(`\nSaved: ${outputPath}`)
  return outputPath
}

export async function decryptWithRetry(volumePath, { binary, decrypt = decryptWithPicocrypt, inputPrompt = input, log = console.log }) {
  for (;;) {
    log('\nEnter the Picocrypt password below. It is read locally and is never sent over the network.')
    try {
      return await decrypt(volumePath, { binary })
    } catch (error) {
      if (error.name === 'CancelledError') throw error
      log(`\n${error.message}`)
      if (!await confirm(inputPrompt, 'Decryption failed. Try again?', { defaultYes: true })) throw error
    }
  }
}
