import input from '@inquirer/input'
import passwordPrompt from '@inquirer/password'
import { looksLikeStandardVolume } from '../lib/deniability.js'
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
  fixCorrupted = false,
  keepCorrupted = false,
} = {}) {
  const volumePath = await resolvePath(value)
  if (!volumePath.toLowerCase().endsWith('.pcv')) throw new Error('Expected a Picocrypt .pcv volume.')
  const binary = await ensure({ log })
  const options = {
    binary,
    ...(fixCorrupted ? { fixCorrupted: true } : {}),
    ...(keepCorrupted ? { keepCorrupted: true } : {}),
  }
  const outputPath = password === undefined
    ? await decryptWithRetry(volumePath, { ...options, decrypt, inputPrompt, log })
    : await decrypt(volumePath, { ...options, password })
  log(`\nSaved: ${outputPath}`)
  return outputPath
}

export async function decryptWithRetry(volumePath, {
  binary,
  decrypt = decryptWithPicocrypt,
  inputPrompt = input,
  passwordInput = passwordPrompt,
  looksStandard = looksLikeStandardVolume,
  log = console.log,
  fixCorrupted = false,
  keepCorrupted = false,
}) {
  const options = {
    binary,
    ...(fixCorrupted ? { fixCorrupted: true } : {}),
    ...(keepCorrupted ? { keepCorrupted: true } : {}),
  }
  const deniable = !(await Promise.resolve()
    .then(() => looksStandard(volumePath))
    .catch(() => true))
  let promptedPassword
  for (;;) {
    log('\nEnter the Picocrypt password below. It is read locally and is never sent over the network.')
    if (deniable) promptedPassword = await passwordInput({ message: 'Deniability password:' })
    try {
      return await decrypt(volumePath, {
        ...options,
        ...(deniable ? { password: promptedPassword } : {}),
      })
    } catch (error) {
      if (error.name === 'CancelledError') throw error
      log(`\n${error.message}`)
      if (!await confirm(inputPrompt, 'Decryption failed. Try again?', { defaultYes: true })) throw error
    }
  }
}
