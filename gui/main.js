import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, Notification, protocol, session, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stopTor, torStatus, useTor } from '../src/core/tor-session.js'
import { diagnoseSandbox } from '../src/server/sandbox.js'
import { DEFAULT_CONFIG, loadConfig } from '../src/lib/config.js'
import { findCloudflaredBinary, getCloudflaredRelease } from '../src/lib/cloudflared-install.js'
import { buildDiagnosticsReport, createDiagnosticsLog, writeDiagnosticsFile } from '../src/lib/diagnostics.js'
import { findPicocryptBinary, getPicocryptRelease } from '../src/lib/picocrypt-install.js'
import { findTorBinary } from '../src/lib/tor-install.js'
import { bundledBinaryPath } from '../src/lib/platform.js'
import { recoverReceiveWorkspaces } from '../src/lib/receive-file.js'
import { getAppHome } from '../src/lib/managed-binary.js'
import { generatePassword } from '../src/lib/password.js'
import { RELEASES_URL, UPDATE_API_URL, checkForUpdate } from '../src/lib/update-check.js'
import { createController } from './controller.js'
import { initialFilePaths } from './initial-file.js'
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
const diagnosticsLog = createDiagnosticsLog()
const appVersion = app.getVersion()
let updateInfo = {
  status: 'idle',
  currentVersion: appVersion,
  latestVersion: null,
  updateAvailable: false,
  releaseUrl: RELEASES_URL,
  checkedAt: null,
  error: null,
}
const UPDATE_TOR_TIMEOUT_MS = 45_000
let updateCheckPromise
let pendingUpdateBroadcast = false

function withTimeout(promise, milliseconds, message) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function checkForUpdateThroughTor() {
  const tor = await withTimeout(useTor(), UPDATE_TOR_TIMEOUT_MS, 'Tor did not connect in time to check for updates.')
  const fetchImpl = tor.fetch('update-check')
  try {
    return await checkForUpdate({
      currentVersion: appVersion,
      fetchImpl,
      apiUrl: process.env.TUNNEL_SHARE_UPDATE_API_URL || UPDATE_API_URL,
    })
  } finally {
    await fetchImpl.close().catch(() => {})
  }
}

function broadcastUpdate() {
  tray?.setUpdateInfo(updateInfo)
  if (!window || window.isDestroyed()) return
  if (window.webContents.isLoading()) {
    pendingUpdateBroadcast = true
    return
  }
  pendingUpdateBroadcast = false
  window.webContents.send('update-status', updateInfo)
}

function refreshUpdate() {
  if (updateCheckPromise) return updateCheckPromise
  updateInfo = {
    ...updateInfo,
    status: 'checking',
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: RELEASES_URL,
    error: null,
  }
  broadcastUpdate()
  updateCheckPromise = checkForUpdateThroughTor().then((result) => {
    updateInfo = { ...result, error: null }
    diagnosticsLog.add('info', result.updateAvailable ? `Update available: ${result.latestVersion}` : `Up to date (${result.latestVersion})`)
  }).catch((error) => {
    updateInfo = {
      ...updateInfo,
      status: 'error',
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: RELEASES_URL,
      checkedAt: Date.now(),
      error: error.message,
    }
    diagnosticsLog.add('info', `Update check failed: ${error.message}`)
  }).finally(() => {
    updateCheckPromise = undefined
    broadcastUpdate()
  })
  return updateCheckPromise
}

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
    diagnosticsLog.addEvent(event)
    tray?.update(event)
    notifyEvent(event)
    if (window && !window.isDestroyed()) window.webContents.send('event', event)
  },
})

async function sandboxDiagnostics() {
  const cloudflaredPath = process.platform === 'win32' ? await findCloudflaredBinary().catch(() => null) : undefined
  return diagnoseSandbox({ cloudflaredPath })
}

async function binaryInfo(find, version) {
  try {
    const path = await find()
    if (!path) return { found: false, version }
    const info = await stat(path).catch(() => null)
    return { found: true, version, path, size: info?.size ?? null }
  } catch (error) {
    return { found: false, version, error: error.message }
  }
}

async function collectTools() {
  const tools = {
    tor: await binaryInfo(findTorBinary, 'bundled or system'),
    cloudflared: await binaryInfo(findCloudflaredBinary, getCloudflaredRelease().version),
    picocrypt: await binaryInfo(findPicocryptBinary, getPicocryptRelease().version),
  }
  if (process.platform === 'win32') {
    const helper = bundledBinaryPath('conpty-helper', { platform: 'win32' })
    const info = helper ? await stat(helper).catch(() => null) : null
    tools['conpty-helper'] = info?.isFile() ? { found: true, path: helper, size: info.size } : { found: false, path: helper }
  }
  return tools
}

app.whenReady().then(async () => {
  diagnosticsLog.add('info', `Tunnel Share ${appVersion} starting on ${process.platform}/${process.arch}`)
  settings = await loadConfig()
  updateInfo = { ...updateInfo, currentVersion: appVersion }
  diagnosticsLog.add('info', `Config loaded: ttl=${settings.ttlMinutes} notifications=${settings.notifications}`)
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
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  ipcMain.handle('choose-files', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] })
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  ipcMain.handle('choose-folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'multiSelections'] })
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  ipcMain.handle('choose-volume', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'Encrypted files', extensions: ['pcv'] }],
    })
    return canceled || !filePaths.length ? null : controller.inspectVolume(filePaths[0])
  })
  ipcMain.handle('inspect-volume', (event, path) => controller.inspectVolume(path))
  ipcMain.handle('decrypt', (event, options) => controller.decryptLocal(options))
  ipcMain.handle('inspect', (event, path) => controller.inspect(path))
  ipcMain.handle('share', (event, options) => controller.share(options))
  ipcMain.handle('receive', (event, options) => controller.receive({ ...options, downloadDirectory: defaultDownloadDirectory() }))
  ipcMain.handle('diagnostics', () => sandboxDiagnostics())
  ipcMain.handle('app-info', () => ({ version: appVersion, update: updateInfo }))
  ipcMain.handle('open-update', async () => {
    const url = /^https:\/\/github\.com\/meelcode\/tunnel-share\/releases\//.test(updateInfo.releaseUrl ?? '')
      ? updateInfo.releaseUrl
      : RELEASES_URL
    await shell.openExternal(url)
  })
  ipcMain.handle('save-diagnostics', async () => {
    diagnosticsLog.add('info', 'Saving diagnostics bundle')
    const sandbox = await sandboxDiagnostics()
    const tools = await collectTools()
    const directory = settings.downloadDirectory ?? app.getPath('downloads')
    const report = buildDiagnosticsReport({
      appVersion,
      platform: process.platform,
      arch: process.arch,
      versions: process.versions,
      config: { ...settings, downloadDirectory: directory },
      sandbox,
      tools,
      tor: torStatus(),
      logs: diagnosticsLog.entries(),
      generatedAt: new Date(),
    })
    const path = await writeDiagnosticsFile({ directory, report })
    diagnosticsLog.add('info', `Diagnostics saved: ${path}`)
    return { path }
  })
  ipcMain.handle('stop', () => controller.stop())
  ipcMain.handle('copy', (event, text) => clipboard.writeText(text))
  ipcMain.handle('generate-password', () => generatePassword())
  ipcMain.handle('config', () => settings)
  ipcMain.handle('initial-file', () => {
    const paths = initialFilePaths({ argv: process.argv, appPath: app.getAppPath(), isPackaged: app.isPackaged })
    return paths.length ? controller.inspect(paths).catch(() => null) : null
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
  window.webContents.on('did-finish-load', () => {
    if (pendingUpdateBroadcast) broadcastUpdate()
  })
  window.loadURL('app://tunnel-share/')

  try {
    tray = createTray({
      iconPath: fileURLToPath(new URL(process.platform === 'win32' ? 'tray.ico' : 'tray.png', import.meta.url)),
      version: appVersion,
      update: updateInfo,
      onShow: showWindow,
      onQuit: () => {
        quitting = true
        app.quit()
      },
      onStop: () => controller.stop(),
      onCopyLink: (link) => clipboard.writeText(link),
      onCheckUpdate: () => { refreshUpdate() },
    })
  } catch {}
  if (settings.checkForUpdates !== false) refreshUpdate()
})

app.on('second-instance', (event, commandLine, workingDirectory) => {
  showWindow()
  const paths = initialFilePaths({ argv: commandLine, appPath: app.getAppPath(), isPackaged: app.isPackaged, cwd: workingDirectory })
  if (!paths.length) return
  controller.inspect(paths).then((file) => {
    if (window && !window.isDestroyed()) window.webContents.send('open-file', file)
  }).catch(() => {})
})

app.on('before-quit', (event) => {
  if (cleaned) return
  event.preventDefault()
  if (cleaning) return
  diagnosticsLog.add('info', 'Quitting and cleaning up')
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
