import { spawn } from 'node:child_process'

const COMMANDS = [
  { command: 'wl-copy', args: [], display: 'WAYLAND_DISPLAY' },
  { command: 'xclip', args: ['-selection', 'clipboard'], display: 'DISPLAY' },
  { command: 'xsel', args: ['--clipboard', '--input'], display: 'DISPLAY' },
]

export async function copyToClipboard(text, { env = process.env, spawnProcess = spawn } = {}) {
  for (const { command, args, display } of COMMANDS) {
    if (env[display] && await writeTo(command, args, text, spawnProcess)) return true
  }
  return false
}

function writeTo(command, args, text, spawnProcess) {
  return new Promise((resolve) => {
    const child = spawnProcess(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
    child.stdin.once('error', () => {})
    child.stdin.end(text)
  })
}
