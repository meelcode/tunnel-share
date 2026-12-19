import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, Notification, protocol, session } from 'electron'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stopTor } from '../src/core/tor-session.js'
import { diagnoseSandbox } from '../src/server/sandbox.js'
import { DEFAULT_CONFIG, loadConfig } from '../src/lib/config.js'
import { findCloudflaredBinary } from '../src/lib/cloudflared-install.js'
import { recoverReceiveWorkspaces } from '../src/lib/receive-file.js'
import { getAppHome } from '../src/lib/managed-binary.js'
import { generatePassword } from '../src/lib/password.js'
import { createController } from './controller.js'
import { initialFilePath } from './initial-file.js'
import { notificationForEvent } from './notifications.js'
import { isAllowedRequest } from './policy.js'
import { createTray } from './tray.js'

const FILES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/app.css': ['app.css', 'text/css'],
  '/theme.css': ['../src/ui/theme.css', 'text/css'],
  '/icons.js': ['../src/ui/icons.js', 'text/javascript'],
  '/logo-light.svg': ['logo-light.svg', 'image/svg+xml'],
  '/logo-dark.svg': ['logo-dark.svg', 'image/svg+xml'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
}

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }])
for (const name of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability', 'disable-breakpad', 'no-pings', 'dns-prefetch-disable']) {
  app.commandLine.appendSwitch(name)
}
app.commandLine.appendSwitch('proxy-server', 'socks5://127.0.0.1:9')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')
app.setName('Tunnel Share')
if (process.platform === 'win32') app.setAppUserModelId('com.meelcode.tunnel-share')
const stateDirectory = join(getAppHome(), 'gui-state')
mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
app.setPath('userData', stateDirectory)
if (!app.requestSingleInstanceLock()) app.quit()

let window
let tray
let settings = { ...DEFAULT_CONFIG }
let quitting = false
let cleaned = false
let cleaning

function showWindow() {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function notifyEvent(event) {
  if (!settings.notifications || !Notification.isSupported()) return
  const message = notificationForEvent(event)
  if (!message) return
  const notification = new Notification({ ...message, silent: false })
  notification.on('click', showWindow)
  notification.show()
}

const controller = createController({
  emit: (event) => {
    tray?.update(event)
    notifyEvent(event)
    if (window && !window.isDestroyed()) window.webContents.send('event', event)
  },
})

app.whenReady().then(async () => {
  settings = await loadConfig()
  const defaultDownloadDirectory = () => settings.downloadDirectory
    ?? (process.platform === 'win32' ? app.getPath('downloads') : undefined)
  recoverReceiveWorkspaces({ downloadDirectory: defaultDownloadDirectory() }).then((recovered) => {
    if (recovered.length === 0 || !settings.notifications || !Notification.isSupported()) return
    new Notification({
      title: 'Recovered files',
      body: recovered.map((path) => basename(path)).join(', '),
    }).show()
  }).catch(() => {})
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isAllowedRequest(details.url) }))
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setSpellCheckerEnabled(false)

  protocol.handle('app', async (request) => {
    const entry = FILES[new URL(request.url).pathname]
    if (!entry) return new Response('Not found', { status: 404 })
    return new Response(await readFile(new URL(entry[0], import.meta.url)), { headers: { 'Content-Type': entry[1] } })
  })

  ipcMain.handle('choose-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile'] })
    return canceled ? null : controller.inspect(filePaths[0])
  })
  ipcMain.handle('inspect', (event, path) => controller.inspect(path))
  ipcMain.handle('share', (event, options) => controller.share(options))
  ipcMain.handle('receive', (event, options) => controller.receive({ ...options, downloadDirectory: defaultDownloadDirectory() }))
  ipcMain.handle('diagnostics', async () => {
    const cloudflaredPath = process.platform === 'win32' ? await findCloudflaredBinary().catch(() => null) : undefined
    return diagnoseSandbox({ cloudflaredPath })
  })
  ipcMain.handle('stop', () => controller.stop())
  ipcMain.handle('copy', (event, text) => clipboard.writeText(text))
  ipcMain.handle('generate-password', () => generatePassword())
  ipcMain.handle('config', () => settings)
  ipcMain.handle('initial-file', () => {
    const path = initialFilePath({ argv: process.argv, appPath: app.getAppPath(), isPackaged: app.isPackaged })
    return path ? controller.inspect(path).catch(() => null) : null
  })

  window = new BrowserWindow({
    width: 440,
    height: 680,
    minWidth: 380,
    minHeight: 560,
    title: 'Tunnel Share',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151514' : '#f3f1ea',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL('preload.cjs', import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  })
  window.removeMenu()
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.on('close', (event) => {
    if (!quitting && tray) {
      event.preventDefault()
      window.hide()
    }
  })
  window.on('minimize', () => {
    if (tray) window.hide()
  })
  window.once('ready-to-show', () => window.show())
  window.loadURL('app://tunnel-share/')

  try {
    tray = createTray({
      iconPath: fileURLToPath(new URL(process.platform === 'win32' ? 'tray.ico' : 'tray.png', import.meta.url)),
      onShow: showWindow,
      onQuit: () => {
        quitting = true
        app.quit()
      },
      onStop: () => controller.stop(),
      onCopyLink: (link) => clipboard.writeText(link),
    })
  } catch {}
})

app.on('second-instance', (event, commandLine, workingDirectory) => {
  showWindow()
  const path = initialFilePath({ argv: commandLine, appPath: app.getAppPath(), isPackaged: app.isPackaged, cwd: workingDirectory })
  if (!path) return
  controller.inspect(path).then((file) => {
    if (window && !window.isDestroyed()) window.webContents.send('open-file', file)
  }).catch(() => {})
})

app.on('before-quit', (event) => {
  if (cleaned) return
  event.preventDefault()
  if (cleaning) return
  quitting = true
  cleaning = Promise.allSettled([controller.stop(), stopTor()]).then(() => {
    cleaned = true
    tray?.destroy()
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (!tray || quitting) app.quit()
})
