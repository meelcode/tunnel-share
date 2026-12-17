import { spawn } from 'node:child_process'

const DIALOGS = {
  kdialog: (cwd) => ['--title', 'Select a file to share', '--getopenfilename', cwd],
  zenity: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
  yad: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
}

export async function openFileDialog({
  cwd = process.cwd(),
  env = process.env,
  launch = launchDialog,
} = {}) {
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

function launchDialog(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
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
