import { spawn } from 'node:child_process'
import { isWindows } from '../lib/platform.js'

const DIALOGS = {
  file: {
    kdialog: (cwd) => ['--title', 'Select a file to share', '--getopenfilename', cwd],
    zenity: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
    yad: (cwd) => ['--file-selection', '--title=Select a file to share', `--filename=${cwd}/`],
  },
  files: {
    kdialog: (cwd) => ['--title', 'Select files to share', '--getopenfilename', cwd, '--multiple', '--separate-output'],
    zenity: (cwd) => ['--file-selection', '--title=Select files to share', '--multiple', '--separator=\n', `--filename=${cwd}/`],
    yad: (cwd) => ['--file-selection', '--title=Select files to share', '--multiple', '--separator=\n', `--filename=${cwd}/`],
  },
  folder: {
    kdialog: (cwd) => ['--title', 'Select a folder to share', '--getexistingdirectory', cwd],
    zenity: (cwd) => ['--file-selection', '--directory', '--title=Select a folder to share', `--filename=${cwd}/`],
    yad: (cwd) => ['--file-selection', '--directory', '--title=Select a folder to share', `--filename=${cwd}/`],
  },
}

export function openFileDialog(options = {}) {
  return openDialog('file', options)
}

export function openFilesDialog(options = {}) {
  return openDialog('files', options)
}

export function openFolderDialog(options = {}) {
  return openDialog('folder', options)
}

async function openDialog(mode, {
  cwd = process.cwd(),
  env = process.env,
  launch = launchDialog,
  platform = process.platform,
} = {}) {
  if (isWindows(platform)) {
    const quoted = cwd.replaceAll("'", "''")
    let script
    if (mode === 'folder') {
      script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
        `$dialog.SelectedPath = '${quoted}'`,
        'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) } else { exit 1 }',
      ].join('; ')
    } else {
      script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
        `$dialog.InitialDirectory = '${quoted}'`,
        mode === 'files' ? '$dialog.Multiselect = $true' : '',
        mode === 'files'
          ? 'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write(($dialog.FileNames -join [Environment]::NewLine)) } else { exit 1 }'
          : 'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.FileName) } else { exit 1 }',
      ].filter(Boolean).join('; ')
    }
    try {
      return parseDialogOutput(mode, await launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true }))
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
      const output = await launch(name, DIALOGS[mode][name](cwd))
      return parseDialogOutput(mode, output)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
  }

  throw new Error('No supported file picker found. Install kdialog, zenity, or yad.')
}

function parseDialogOutput(mode, output) {
  const lines = output.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
  if (!lines.length) throw new FileSelectionCancelledError()
  return mode === 'files' ? lines : lines[0]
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
