import { spawn } from 'node:child_process'
import { chmod, lstat, rm, stat } from 'node:fs/promises'
import { CancelledError } from './cancelled-error.js'
import { MINIMUM_VOLUME_SIZE } from './picocrypt-format.js'
import { bundledBinaryPath, isWindows } from './platform.js'
import { killTree } from './process-tree.js'

export async function encryptWithPicocrypt(filePath, {
  binary,
  password,
  signal,
  spawnProcess = spawn,
  statFile = stat,
  lstatFile = statFile === stat ? lstat : statFile,
  chmodFile = chmod,
  removeFile = rm,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Picocrypt was cancelled.')
  if (filePath.toLowerCase().endsWith('.pcv')) {
    throw new Error('Picocrypt treats .pcv files as encrypted volumes and cannot encrypt this file again.')
  }

  const outputPath = `${filePath}.pcv`
  await assertOutputDoesNotExist(outputPath, lstatFile)
  if (!binary) throw new Error('A Picocrypt binary path is required.')
  const input = await statFile(filePath)

  try {
    await runPicocrypt(binary, ['-p', '-r', '--', filePath], spawnProcess, password, signal)
    await assertValidOutput(outputPath, statFile, input.size + MINIMUM_VOLUME_SIZE)
    await chmodFile(outputPath, 0o600)
  } catch (error) {
    await removeFile(outputPath, { force: true }).catch(() => {})
    throw error
  }

  return outputPath
}

export async function decryptWithPicocrypt(volumePath, {
  binary,
  password,
  signal,
  spawnProcess = spawn,
  statFile = stat,
  lstatFile = statFile === stat ? lstat : statFile,
  chmodFile = chmod,
  removeFile = rm,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Picocrypt was cancelled.')
  if (!volumePath.toLowerCase().endsWith('.pcv')) throw new Error('Expected a Picocrypt .pcv volume.')

  const outputPath = volumePath.slice(0, -4)
  await assertOutputDoesNotExist(outputPath, lstatFile)
  if (!binary) throw new Error('A Picocrypt binary path is required.')

  try {
    await runPicocrypt(binary, ['--', volumePath], spawnProcess, password, signal)
    await assertDecryptedOutput(outputPath, statFile)
    await chmodFile(outputPath, 0o600)
    return outputPath
  } catch (error) {
    await removeFile(outputPath, { force: true }).catch(() => {})
    throw error
  }
}

async function assertOutputDoesNotExist(outputPath, lstatFile) {
  try {
    await lstatFile(outputPath)
    throw new Error(`Picocrypt output already exists: ${outputPath}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function assertValidOutput(outputPath, statFile, minimumSize) {
  let output
  try {
    output = await statFile(outputPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  if (!output?.isFile() || output.size < minimumSize) {
    throw new Error('Picocrypt completed without creating a valid output volume.')
  }
}

async function assertDecryptedOutput(outputPath, statFile) {
  let output
  try {
    output = await statFile(outputPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!output?.isFile()) throw new Error('Picocrypt completed without creating a decrypted file.')
}

function runPicocrypt(command, args, spawnProcess, password, signal) {
  return password === undefined
    ? runInTerminal(command, args, spawnProcess, signal)
    : runWithPassword(command, args, spawnProcess, password, signal)
}

function runWithPassword(command, args, spawnProcess, password, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
    const windows = isWindows()
    const helper = windows ? bundledBinaryPath('conpty-helper', { platform: 'win32' }) : null
    if (windows && !helper) {
      return reject(new Error('The Windows password helper (conpty-helper.exe) is missing. Reinstall Tunnel Share.'))
    }
    const child = windows
      ? spawnProcess(helper, [command, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      : spawnWithPrivateUmask(spawnProcess, 'script', ['-qec', [command, ...args].map(shellQuote).join(' '), '/dev/null'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
    let output = ''
    let answered = 0
    let cancelled = false
    let forced
    const onAbort = () => {
      cancelled = true
      if (windows) {
        if (child.pid) killTree(child.pid, { platform: 'win32' })
        else child.kill()
        return
      }
      child.kill('SIGTERM')
      forced = setTimeout(() => child.kill('SIGKILL'), 5_000)
      forced.unref?.()
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(forced)
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdin.once('error', () => {})
    child.stdout.on('data', (chunk) => {
      output += chunk
      const prompts = output.match(/Password:|Confirm:/g)?.length ?? 0
      for (; answered < prompts; answered += 1) child.stdin.write(`${password}\n`)
    })
    child.once('error', (error) => {
      cleanup()
      if (cancelled || signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
      reject(new Error(error.code === 'ENOENT'
        ? (isWindows()
            ? 'The Windows password helper is missing. Reinstall Tunnel Share.'
            : 'The script command from util-linux is required to enter a password.')
        : `Could not start Picocrypt: ${error.message}`))
    })
    child.once('close', (code) => {
      cleanup()
      child.stdin.destroy()
      if (cancelled || signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
      if (code === 0) return resolve()
      reject(new Error(lastLine(output.replaceAll(password, '')) || `Picocrypt exited with code ${code}.`))
    })
  })
}

function spawnWithPrivateUmask(spawnProcess, command, args, options) {
  const previous = process.umask(0o077)
  try {
    return spawnProcess(command, args, options)
  } finally {
    process.umask(previous)
  }
}

function lastLine(output) {
  return output.replaceAll(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).at(-1)
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function runInTerminal(command, args, spawnProcess, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
    const child = spawnWithPrivateUmask(spawnProcess, command, args, { stdio: 'inherit' })
    let cancelled = false
    let forced
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      child.kill('SIGTERM')
      forced = setTimeout(() => child.kill('SIGKILL'), 5_000)
      forced.unref?.()
    }
    const cleanup = () => {
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
      if (isWindows()) process.off('SIGBREAK', cancel)
      signal?.removeEventListener('abort', cancel)
      clearTimeout(forced)
    }

    process.on('SIGINT', cancel)
    process.on('SIGTERM', cancel)
    if (isWindows()) process.on('SIGBREAK', cancel)
    signal?.addEventListener('abort', cancel, { once: true })

    child.once('error', (error) => {
      cleanup()
      if (cancelled || signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
      const message = error.code === 'ENOENT'
        ? 'Picocrypt disappeared before it could be started. Try again to reinstall it.'
        : `Could not start Picocrypt: ${error.message}`
      reject(new Error(message))
    })

    child.once('close', (code, childSignal) => {
      cleanup()
      if (cancelled || signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
      if (code === 0) return resolve()
      if (childSignal) return reject(new Error(`Picocrypt was stopped by ${childSignal}.`))
      reject(new Error(`Picocrypt exited with code ${code}.`))
    })
  })
}
