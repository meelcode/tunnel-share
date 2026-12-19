import { spawn } from 'node:child_process'
import { isWindows } from '../lib/platform.js'

const DIALOGS = {
  kdialog: (cwd) => ['--title', 'Select a file to share', '--getopenfilename', cwd],
  zenity: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
  yad: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
}

export async function openFileDialog({
  cwd = process.cwd(),
  env = process.env,
  launch = launchDialog,
  platform = process.platform,
} = {}) {
  if (isWindows(platform)) {
    const quoted = cwd.replaceAll("'", "''")
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      `$dialog = New-Object System.Windows.Forms.OpenFileDialog`,
      `$dialog.InitialDirectory = '${quoted}'`,
      'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.FileName) } else { exit 1 }',
    ].join('; ')
    try {
      const path = await launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true })
      if (!path.trim()) throw new FileSelectionCancelledError()
      return path.trim()
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('PowerShell is not available to open the file picker. Enter the file path instead.')
      throw error
    }
  }

  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new Error('No graphical desktop session is available. Enter the file path instead.')
  }

  for (const name of dialogOrder(env)) {
    try {
      const path = await launch(name, DIALOGS[name](cwd))
      if (!path.trim()) throw new FileSelectionCancelledError()
      return path.trim()
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
  }

  throw new Error('No supported file picker found. Install kdialog, zenity, or yad.')
}

function dialogOrder(env) {
  const desktop = `${env.XDG_CURRENT_DESKTOP ?? ''} ${env.DESKTOP_SESSION ?? ''}`
  return /kde|plasma/i.test(desktop) || env.KDE_FULL_SESSION === 'true'
    ? ['kdialog', 'zenity', 'yad']
    : ['zenity', 'yad', 'kdialog']
}

function launchDialog(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: options.windowsHide ?? isWindows() })
    let output = ''
    let errors = ''

    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { errors += chunk })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) return resolve(output)
      if ([1, 5, 252].includes(code)) return reject(new FileSelectionCancelledError())
      reject(new Error(`${command} failed: ${errors.trim() || `exit code ${code}`}`))
    })
  })
}

class FileSelectionCancelledError extends Error {
  constructor() {
    super('File selection was canceled.')
    this.name = 'FileSelectionCancelledError'
  }
}
