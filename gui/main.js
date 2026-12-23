import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, Notification, protocol, session, shell } from 'electron'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stopTor, torStatus, useTor } from '../src/core/tor-session.js'
import { diagnoseSandbox } from '../src/server/sandbox.js'
import { DEFAULT_CONFIG, loadConfig } from '../src/lib/config.js'
import { findCloudflaredBinary, getCloudflaredRelease } from '../src/lib/cloudflared-install.js'
import { buildDiagnosticsReport, createDiagnosticsLog, diagnosticsFileName, writeDiagnosticsFile } from '../src/lib/diagnostics.js'
import { findPicocryptBinary, getPicocryptRelease } from '../src/lib/picocrypt-install.js'
import { findOnPath } from '../src/lib/pty.js'
import { findTorBinary } from '../src/lib/tor-install.js'
import { bundledBinaryPath } from '../src/lib/platform.js'
import { recoverReceiveWorkspaces } from '../src/lib/receive-file.js'
import { getAppHome } from '../src/lib/managed-binary.js'
import { generatePassword } from '../src/lib/password.js'
import { collectSystemInfo } from '../src/lib/system-info.js'
import { setTraceSink } from '../src/lib/trace.js'
import { RELEASES_URL, UPDATE_API_URL, checkForUpdate } from '../src/lib/update-check.js'
import { createController } from './controller.js'
import { initialFilePaths } from './initial-file.js'
import { notificationForEvent } from './notifications.js'
import { isAllowedRequest } from './policy.js'
import { createTabs } from './tabs.js'
import { createTray } from './tray.js'

const FILES = {
  '/': ['index.html', 'text/html'],
  '/shell.js': ['shell.js', 'text/javascript'],
  '/shortcuts.js': ['shortcuts.js', 'text/javascript'],
  '/shell.css': ['shell.css', 'text/css'],
  '/tab.html': ['tab.html', 'text/html'],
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
const primary = app.requestSingleInstanceLock()
if (!primary) app.quit()

let window
let tray
let settings = { ...DEFAULT_CONFIG }
let quitting = false
let cleaned = false
let cleaning
const diagnosticsLog = createDiagnosticsLog()
const appVersion = app.getVersion()
setTraceSink((source, message) => diagnosticsLog.add('trace', `${source}: ${message}`))

// A crash takes the log in memory with it, so its details are kept on disk for
// the next diagnostics file. Ordinary errors and file names are never stored.
const crashFile = join(stateDirectory, 'last-crash.log')
const runningFile = join(stateDirectory, 'running')
function recordCrash(context, error) {
  diagnosticsLog.addError(context, error)
  try {
    const { at, message } = diagnosticsLog.entries().at(-1)
    writeFileSync(crashFile, `${at} Tunnel Share ${appVersion}\n${message}\n`, { mode: 0o600 })
  } catch {}
}
function readCrash() {
  try {
    return readFileSync(crashFile, 'utf8')
  } catch {
    return ''
  }
}
process.on('uncaughtExceptionMonitor', (error) => recordCrash('uncaught exception', error))
process.on('unhandledRejection', (error) => {
  recordCrash('unhandled rejection', error)
  console.error(error)
})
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
    diagnosticsLog.addError('update check', error)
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

function notifyEvent(tab, event) {
  if (!settings.notifications || !Notification.isSupported()) return
  const message = notificationForEvent(event)
  if (!message) return
  const notification = new Notification({ ...message, silent: false })
  notification.on('click', () => {
    showWindow()
    if (window && !window.isDestroyed()) window.webContents.send('activate-tab', tab)
  })
  notification.show()
}

// Inspecting files does not depend on a tab.
const controller = createController({ emit: () => {} })
const tabs = createTabs({
  torStatus,
  stopTor,
  onError: (tab, context, error) => diagnosticsLog.addError(context, error, tab),
  emit: (tab, event) => {
    diagnosticsLog.addEvent(event, tab)
    tray?.update(tab, event)
    notifyEvent(tab, event)
    if (window && !window.isDestroyed()) window.webContents.send('event', tab, event)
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
  } else {
    const terminal = findOnPath('script') ?? findOnPath('python3')
    const info = terminal ? await stat(terminal).catch(() => null) : null
    tools['password terminal'] = terminal ? { found: true, path: terminal, size: info?.size ?? null } : { found: false }
  }
  return tools
}

// Calls that fail before a transfer starts are visible only to the page.
function handle(channel, listener) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await listener(event, ...args)
    } catch (error) {
      diagnosticsLog.addError(channel, error)
      throw error
    }
  })
}

app.on('child-process-gone', (event, { type, reason, exitCode, name }) => {
  if (reason !== 'clean-exit') diagnosticsLog.add('error', `${name || type} process ended: ${reason} (exit code ${exitCode})`)
})

app.whenReady().then(async () => {
  diagnosticsLog.add('info', `Tunnel Share ${appVersion} starting on ${process.platform}/${process.arch}`)
  if (!primary) return
  try {
    diagnosticsLog.add('warning', `The previous session (${readFileSync(runningFile, 'utf8')}) did not close normally`)
  } catch {}
  try {
    writeFileSync(runningFile, new Date().toISOString(), { mode: 0o600 })
  } catch {}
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
  }).catch((error) => diagnosticsLog.addError('recovering received files', error))
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isAllowedRequest(details.url) }))
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setSpellCheckerEnabled(false)

  protocol.handle('app', async (request) => {
    const entry = FILES[new URL(request.url).pathname]
    if (!entry) return new Response('Not found', { status: 404 })
    return new Response(await readFile(new URL(entry[0], import.meta.url)), { headers: { 'Content-Type': entry[1] } })
  })

  handle('choose-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile'] })
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  handle('choose-files', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] })
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  handle('choose-folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'multiSelections'] })
    return canceled || !filePaths.length ? null : controller.inspect(filePaths)
  })
  handle('choose-volume', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'Encrypted files', extensions: ['pcv'] }],
    })
    return canceled || !filePaths.length ? null : controller.inspectVolume(filePaths[0])
  })
  handle('inspect-volume', (event, path) => controller.inspectVolume(path))
  handle('decrypt', (event, tab, options) => tabs.get(tab).decryptLocal(options))
  handle('inspect', (event, path) => controller.inspect(path))
  handle('share', (event, tab, options) => tabs.get(tab).share(options))
  handle('receive', (event, tab, options) => tabs.get(tab).receive({ ...options, downloadDirectory: defaultDownloadDirectory() }))
  handle('diagnostics', () => sandboxDiagnostics())
  handle('app-info', () => ({ version: appVersion, update: updateInfo }))
  handle('open-update', async () => {
    const url = /^https:\/\/github\.com\/meelcode\/tunnel-share\/releases\//.test(updateInfo.releaseUrl ?? '')
      ? updateInfo.releaseUrl
      : RELEASES_URL
    await shell.openExternal(url)
  })
  handle('save-diagnostics', async () => {
    const directory = settings.downloadDirectory ?? app.getPath('downloads')
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: 'Save diagnostics',
      defaultPath: join(directory, diagnosticsFileName()),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    })
    if (canceled || !filePath) return null
    const sandbox = await sandboxDiagnostics()
    const tools = await collectTools()
    const report = buildDiagnosticsReport({
      appVersion,
      platform: process.platform,
      arch: process.arch,
      versions: process.versions,
      config: { ...settings, downloadDirectory: directory },
      system: await collectSystemInfo({ downloadDirectory: directory, packaged: app.isPackaged }),
      tabs: tabs.list(),
      previousCrash: readCrash(),
      sandbox,
      tools,
      tor: torStatus(),
      logs: diagnosticsLog.entries(),
      generatedAt: new Date(),
    })
    return { path: await writeDiagnosticsFile(filePath, report) }
  })
  handle('stop', (event, tab) => tabs.stop(tab))
  handle('close-tab', async (event, tab) => {
    await tabs.close(tab)
    tray?.remove(tab)
  })
  handle('copy', (event, text) => clipboard.writeText(text))
  handle('generate-password', () => generatePassword())
  handle('config', () => settings)
  handle('initial-file', () => {
    const paths = initialFilePaths({ argv: process.argv, appPath: app.getAppPath(), isPackaged: app.isPackaged })
    return paths.length ? controller.inspect(paths).catch((error) => {
      diagnosticsLog.addError('opening files from the command line', error)
      return null
    }) : null
  })

  window = new BrowserWindow({
    width: 480,
    height: 720,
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
  window.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (level === 'error' || level === 'warning') diagnosticsLog.add(level, `window: ${message} (${sourceId}:${lineNumber})`)
  })
  window.webContents.on('render-process-gone', (event, { reason, exitCode }) => {
    if (reason !== 'clean-exit') recordCrash('window process', new Error(`${reason} (exit code ${exitCode})`))
  })
  window.webContents.on('did-fail-load', (event, code, description, url) => diagnosticsLog.add('error', `window: could not load ${url}: ${description} (${code})`))
  window.on('unresponsive', () => diagnosticsLog.add('warning', 'window: not responding'))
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
      onStop: (ids) => { for (const id of ids) tabs.stop(id) },
      onCopyLink: (link) => clipboard.writeText(link),
      onCheckUpdate: () => { refreshUpdate() },
    })
  } catch (error) {
    diagnosticsLog.addError('tray', error)
  }
  if (settings.checkForUpdates !== false) refreshUpdate()
})

app.on('second-instance', (event, commandLine, workingDirectory) => {
  showWindow()
  const paths = initialFilePaths({ argv: commandLine, appPath: app.getAppPath(), isPackaged: app.isPackaged, cwd: workingDirectory })
  if (!paths.length) return
  controller.inspect(paths).then((file) => {
    if (window && !window.isDestroyed()) window.webContents.send('open-file', file)
  }).catch((error) => diagnosticsLog.addError('opening files from another window', error))
})

app.on('before-quit', (event) => {
  if (cleaned) return
  event.preventDefault()
  if (cleaning) return
  diagnosticsLog.add('info', 'Quitting and cleaning up')
  quitting = true
  cleaning = Promise.allSettled([tabs.stopAll(), stopTor()]).then(() => {
    cleaned = true
    if (primary) rmSync(runningFile, { force: true })
    tray?.destroy()
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (!tray || quitting) app.quit()
})
