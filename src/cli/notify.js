import { spawn } from 'node:child_process'

export function notify({ title, body, enabled = true, env = process.env, spawnProcess = spawn } = {}) {
  if (!enabled || (!env.DISPLAY && !env.WAYLAND_DISPLAY)) return Promise.resolve(false)

  return new Promise((resolve) => {
    const child = spawnProcess('notify-send', ['--app-name', 'Tunnel Share', title, body], { stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
}
