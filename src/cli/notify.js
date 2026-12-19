import { spawn } from 'node:child_process'
import { isWindows } from '../lib/platform.js'

export function notify({ title, body, enabled = true, env = process.env, spawnProcess = spawn, platform = process.platform } = {}) {
  if (!enabled) return Promise.resolve(false)
  if (isWindows(platform)) {
    // No built-in toast API is available from a console script without a
    // registered AppUserModelID; the GUI uses Electron's Notification instead.
    return Promise.resolve(false)
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return Promise.resolve(false)

  return new Promise((resolve) => {
    const child = spawnProcess('notify-send', ['--app-name', 'Tunnel Share', title, body], { stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
}
