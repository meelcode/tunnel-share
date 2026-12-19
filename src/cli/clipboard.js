import { spawn } from 'node:child_process'
import { isWindows } from '../lib/platform.js'

const COMMANDS = [
  { command: 'wl-copy', args: [], display: 'WAYLAND_DISPLAY' },
  { command: 'xclip', args: ['-selection', 'clipboard'], display: 'DISPLAY' },
  { command: 'xsel', args: ['--clipboard', '--input'], display: 'DISPLAY' },
]

export async function copyToClipboard(text, { env = process.env, spawnProcess = spawn, platform = process.platform } = {}) {
  if (isWindows(platform)) {
    return writeTo('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard'], text, spawnProcess, platform)
  }
  for (const { command, args, display } of COMMANDS) {
    if (env[display] && await writeTo(command, args, text, spawnProcess, platform)) return true
  }
  return false
}

function writeTo(command, args, text, spawnProcess, platform) {
  return new Promise((resolve) => {
    const child = spawnProcess(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: isWindows(platform) })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
    child.stdin.once('error', () => {})
    child.stdin.end(text)
  })
}
