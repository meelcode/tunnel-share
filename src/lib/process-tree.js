import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isWindows } from './platform.js'

/**
 * Kill a process and everything below it. POSIX signals reach the process group
 * only when asked to; Windows has no SIGTERM delivery, so `taskkill /T /F` is
 * the only reliable way to stop the helper and its cloudflared/Picocrypt child.
 */
export function killTree(pid, { platform = process.platform, signal = 'SIGKILL', spawn = spawnSync } = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return false
  if (isWindows(platform)) {
    const result = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    })
    return result.status === 0
  }
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

export function killChildTree(child, { platform = process.platform, signal = 'SIGKILL' } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false
  if (isWindows(platform)) {
    if (child.pid && killTree(child.pid, { platform, signal })) return true
    try {
      child.kill()
      return true
    } catch {
      return false
    }
  }
  try {
    child.kill(signal)
    return true
  } catch {
    return false
  }
}

/** Process `exit` handler that terminates a process tree recorded in a pid file. */
export function killTreeOnExit(pidFile, { platform = process.platform } = {}) {
  if (!isWindows(platform)) return () => {}
  return () => {
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'))
      if (pid > 0) killTree(pid, { platform })
    } catch {
      // The helper already exited or the pid file was never written.
    }
  }
}
