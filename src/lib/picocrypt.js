import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, lstat, rename, rm, stat } from 'node:fs/promises'
import { CancelledError } from './cancelled-error.js'
import { addDeniability, looksLikeStandardVolume, removeDeniability } from './deniability.js'
import { MINIMUM_VOLUME_SIZE } from './picocrypt-format.js'
import { bundledBinaryPath, isWindows } from './platform.js'
import { killTree } from './process-tree.js'
import { trace } from './trace.js'
import { missingPtyMessage, ptyCommand, ptyEnv } from './pty.js'

export async function encryptWithPicocrypt(filePath, {
  binary,
  password,
  paranoid = true,
  reedSolomon = true,
  deniability = false,
  signal,
  spawnProcess = spawn,
  statFile = stat,
  lstatFile = statFile === stat ? lstat : statFile,
  chmodFile = chmod,
  removeFile = rm,
  applyDeniability = addDeniability,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Picocrypt was cancelled.')
  if (filePath.toLowerCase().endsWith('.pcv')) {
    throw new Error('Picocrypt treats .pcv files as encrypted volumes and cannot encrypt this file again.')
  }

  const outputPath = `${filePath}.pcv`
  await assertOutputDoesNotExist(outputPath, lstatFile)
  if (!binary) throw new Error('A Picocrypt binary path is required.')
  if (deniability && !password) throw new Error('Deniability requires a password.')
  const input = await statFile(filePath)
  const flags = []
  if (paranoid) flags.push('-p')
  if (reedSolomon) flags.push('-r')

  try {
    await runPicocrypt(binary, [...flags, '--', filePath], spawnProcess, password, signal)
    await assertValidOutput(outputPath, statFile, input.size + MINIMUM_VOLUME_SIZE)
    if (deniability) await applyDeniability(outputPath, password, { signal })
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
  fixCorrupted = false,
  keepCorrupted = false,
  signal,
  spawnProcess = spawn,
  statFile = stat,
  lstatFile = statFile === stat ? lstat : statFile,
  chmodFile = chmod,
  removeFile = rm,
  checkStandardVolume = looksLikeStandardVolume,
  removeDeniabilityImpl = removeDeniability,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Picocrypt was cancelled.')
  if (!volumePath.toLowerCase().endsWith('.pcv')) throw new Error('Expected a Picocrypt .pcv volume.')

  const outputPath = volumePath.slice(0, -4)
  await assertOutputDoesNotExist(outputPath, lstatFile)
  if (!binary) throw new Error('A Picocrypt binary path is required.')
  let standard = true
  try {
    standard = await checkStandardVolume(volumePath)
  } catch {
    standard = true
  }
  const flags = []
  if (fixCorrupted) flags.push('-f')
  if (keepCorrupted) flags.push('-k')

  let deniableError
  if (!standard && password) {
    const suffix = randomBytes(8).toString('hex')
    const innerVolume = `${volumePath}.inner-${suffix}.pcv`
    const innerOutput = innerVolume.slice(0, -4)
    try {
      await removeDeniabilityImpl(volumePath, password, innerVolume, {
        signal,
        validateHeader: !(fixCorrupted || keepCorrupted),
      })
      await runPicocrypt(binary, [...flags, '--', innerVolume], spawnProcess, password, signal)
      await assertDecryptedOutput(innerOutput, statFile)
      await rename(innerOutput, outputPath)
      await chmodFile(outputPath, 0o600)
      return outputPath
    } catch (error) {
      await removeFile(outputPath, { force: true }).catch(() => {})
      if (signal?.aborted || error.name === 'CancelledError') throw new CancelledError('Picocrypt was cancelled.')
      deniableError = error
    } finally {
      await rm(innerVolume, { force: true }).catch(() => {})
      await rm(innerOutput, { force: true }).catch(() => {})
    }
    // Only a volume with recovery options may still be a damaged standard
    // volume whose header could not be read; otherwise stop with the
    // Deniability error instead of running Picocrypt on the wrapped file.
    if (!fixCorrupted && !keepCorrupted) throw deniableError
  }

  try {
    await runPicocrypt(binary, [...flags, '--', volumePath], spawnProcess, password, signal)
    await assertDecryptedOutput(outputPath, statFile)
    await chmodFile(outputPath, 0o600)
    return outputPath
  } catch (normalError) {
    await removeFile(outputPath, { force: true }).catch(() => {})
    if (signal?.aborted) throw new CancelledError('Picocrypt was cancelled.')
    throw deniableError ?? normalError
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
    const pty = windows ? null : ptyCommand(command, args)
    if (!windows && !pty) return reject(new Error(missingPtyMessage()))
    const child = windows
      ? spawnProcess(helper, [command, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      : spawnWithPrivateUmask(spawnProcess, pty.file, pty.args, {
          env: ptyEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        })
    let output = ''
    let answered = 0
    let cancelled = false
    let forced
    const stopChild = (signalName) => {
      if (windows) {
        if (child.pid && killTree(child.pid, { platform: 'win32' })) return
        try { child.kill() } catch {}
        return
      }
      if (child.pid) {
        try {
          process.kill(-child.pid, signalName)
          return
        } catch {}
      }
      try { child.kill(signalName) } catch {}
    }
    const onAbort = () => {
      if (cancelled) return
      cancelled = true
      stopChild('SIGTERM')
      forced = setTimeout(() => stopChild('SIGKILL'), 5_000)
      forced.unref?.()
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      process.off('SIGINT', onAbort)
      process.off('SIGTERM', onAbort)
      if (windows) process.off('SIGBREAK', onAbort)
      clearTimeout(forced)
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    process.on('SIGINT', onAbort)
    process.on('SIGTERM', onAbort)
    if (windows) process.on('SIGBREAK', onAbort)
    child.stdin.on('error', () => {})
    const appendOutput = (chunk) => { output += chunk }
    child.stdout.on('data', (chunk) => {
      appendOutput(chunk)
      const prompts = output.match(/Password:|Confirm:/g)?.length ?? 0
      for (; answered < prompts; answered += 1) child.stdin.write(`${password}\n`)
    })
    child.stderr?.on('data', appendOutput)
    child.once('error', (error) => {
      cleanup()
      if (cancelled || signal?.aborted) return reject(new CancelledError('Picocrypt was cancelled.'))
      reject(new Error(error.code === 'ENOENT'
        ? (isWindows()
            ? 'The Windows password helper is missing. Reinstall Tunnel Share.'
            : missingPtyMessage())
        : `Could not start Picocrypt: ${error.message}`))
    })
    child.once('close', (code) => {
      cleanup()
      child.stdin.destroy()
      if (code !== 0 && !cancelled) trace('picocrypt', `exit code ${code} via ${windows ? 'conpty-helper' : pty.file}: ${lastLines(output.replaceAll(password, '<password>'))}`)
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

function outputLines(output) {
  return output.replaceAll(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean)
}

function lastLine(output) {
  return outputLines(output).at(-1)
}

function lastLines(output) {
  // The terminal may echo what is typed at a prompt, so those lines stay out.
  return outputLines(output).filter((line) => !/Password:|Confirm:/.test(line)).slice(-6).join(' | ')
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
