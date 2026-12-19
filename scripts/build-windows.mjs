#!/usr/bin/env node
// Build the Windows release artifacts on Linux:
//   dist/Tunnel-Share-Setup-<version>-x64.exe  (NSIS installer)
//   dist/Tunnel-Share-<version>-x64-windows.zip
// Downloads are pinned by SHA-256; the Windows Electron runtime is injected
// explicitly so the Linux node_modules/electron/dist is never packaged.
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, cpSync, chmodSync, writeFileSync, statSync, readdirSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CACHE = join(ROOT, '.cache', 'windows')
const STAGE = join(CACHE, 'build-resources')
const DIST = join(ROOT, 'dist')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const ELECTRON_VERSION = '44.12.2'

const ASSETS = {
  electron: {
    url: `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip`,
    file: `electron-v${ELECTRON_VERSION}-win32-x64.zip`,
    sha256: '32068f41ef9675b08358d9a0e90566eea3fdd5046ce259db0d7cce22fe83c821',
  },
  tor: {
    url: 'https://dist.torproject.org/torbrowser/16.0.4/tor-expert-bundle-windows-x86_64-16.0.4.tar.gz',
    file: 'tor-expert-bundle-windows-x86_64-16.0.4.tar.gz',
    sha256: 'a604c095282582fb7a466a47c945715f0ea148cbe8bbfe71a070970c702dbbd9',
  },
  cloudflared: {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.0/cloudflared-windows-amd64.exe',
    file: 'cloudflared-windows-amd64.exe',
    sha256: '86aee4017b26625cee8484c113558f48effa4cd47f7aa05fcf425604e5d2b23c',
  },
  picocrypt: {
    url: 'https://github.com/Picocrypt/CLI/releases/download/1.49/picocrypt-windows-amd64.exe',
    file: 'picocrypt-windows-amd64.exe',
    sha256: 'f4849510fb7250582f5060c1b629a46477fad6794ba95607721109f75aff5665',
  },
  nsis: {
    url: 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z',
    file: 'nsis-3.0.4.1.7z',
    sha256: '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa',
  },
  nsisResources: {
    url: 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-resources-3.4.1/nsis-resources-3.4.1.7z',
    file: 'nsis-resources-3.4.1.7z',
    sha256: '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103',
  },
}

function log(...args) {
  console.log('[windows]', ...args)
}

function run(command, args, options = {}) {
  log('$', command, args.join(' '))
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: ROOT, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with code ${result.status}`)
}

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

async function ensureAsset(name) {
  const asset = ASSETS[name]
  const destination = join(CACHE, asset.file)
  mkdirSync(CACHE, { recursive: true })
  if (existsSync(destination) && await sha256File(destination) === asset.sha256) {
    log(`cached ${asset.file}`)
    return destination
  }
  const temporary = `${destination}.part`
  log(`downloading ${asset.file}`)
  const response = await fetch(asset.url, { redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`Failed to download ${asset.url}: HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), (await import('node:fs')).createWriteStream(temporary))
  const actual = await sha256File(temporary)
  if (actual !== asset.sha256) {
    rmSync(temporary, { force: true })
    throw new Error(`${asset.file} SHA-256 mismatch: expected ${asset.sha256}, got ${actual}`)
  }
  await rename(temporary, destination)
  log(`verified ${asset.file}`)
  return destination
}

function ensureElectronDir(assetPath) {
  const directory = join(CACHE, 'electron-win')
  if (existsSync(join(directory, 'electron.exe'))) return directory
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  run('unzip', ['-q', '-o', assetPath, '-d', directory])
  if (!existsSync(join(directory, 'electron.exe'))) throw new Error('Electron archive did not contain electron.exe')
  return directory
}

function prepareResources(torAsset) {
  rmSync(STAGE, { recursive: true, force: true })
  const bin = join(STAGE, 'bin')
  const torBundle = join(STAGE, 'tor-bundle')
  mkdirSync(bin, { recursive: true })
  mkdirSync(torBundle, { recursive: true })

  const torExtract = join(CACHE, 'tor-extract')
  if (!existsSync(join(torExtract, 'tor', 'tor.exe'))) {
    rmSync(torExtract, { recursive: true, force: true })
    mkdirSync(torExtract, { recursive: true })
    run('tar', ['-xzf', torAsset, '-C', torExtract])
  }
  cpSync(join(torExtract, 'tor'), join(torBundle, 'tor'), { recursive: true })
  mkdirSync(join(torBundle, 'data'), { recursive: true })
  for (const file of ['geoip', 'geoip6']) {
    cpSync(join(torExtract, 'data', file), join(torBundle, 'data', file))
  }
  // Not needed by the app and cuts ~21 MB from the installer.
  rmSync(join(torBundle, 'tor', 'tor-gencert.exe'), { force: true })
  rmSync(join(torBundle, 'tor', 'pluggable_transports', 'conjure-client.exe'), { force: true })
  rmSync(join(torBundle, 'tor', 'pluggable_transports', 'README.CONJURE.md'), { force: true })

  cpSync(join(CACHE, 'cloudflared-windows-amd64.exe'), join(bin, 'cloudflared.exe'))
  cpSync(join(CACHE, 'picocrypt-windows-amd64.exe'), join(bin, 'picocrypt.exe'))

  log('building conpty-helper.exe')
  run('go', [
    'build', '-trimpath', '-ldflags=-s -w',
    '-o', join(bin, 'conpty-helper.exe'), '.',
  ], {
    cwd: join(ROOT, 'packaging', 'windows', 'conpty-helper'),
    env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
  })
  for (const file of ['cloudflared.exe', 'picocrypt.exe', 'conpty-helper.exe']) {
    if (!existsSync(join(bin, file))) throw new Error(`Missing staged resource: ${file}`)
  }
}

function ensureNsis(assetPath, resourcesAssetPath) {
  const directory = join(CACHE, 'nsis')
  const binary = process.platform === 'win32'
    ? join(directory, 'win32', 'makensis.exe')
    : join(directory, 'linux', 'makensis')
  if (!existsSync(binary)) {
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(directory, { recursive: true })
    run('7z', ['x', '-y', `-o${directory}`, assetPath])
    if (process.platform !== 'win32') chmodSync(binary, 0o755)
  }
  if (!existsSync(binary)) throw new Error('NSIS binary not found after extraction')

  // WinShell sets the shortcut AppUserModelID so Windows toast notifications
  // are attributed to Tunnel Share instead of Electron.
  const plugin = join(directory, 'Plugins', 'x86-unicode', 'WinShell.dll')
  if (!existsSync(plugin)) {
    const resources = join(CACHE, 'nsis-resources')
    const source = join(resources, 'plugins', 'x86-unicode', 'WinShell.dll')
    if (!existsSync(source)) {
      rmSync(resources, { recursive: true, force: true })
      mkdirSync(resources, { recursive: true })
      run('7z', ['x', '-y', `-o${resources}`, resourcesAssetPath])
    }
    if (!existsSync(source)) throw new Error('WinShell plugin not found in NSIS resources')
    mkdirSync(dirname(plugin), { recursive: true })
    cpSync(source, plugin)
  }
  return { binary, directory }
}

function directorySizeKb(directory) {
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    total += entry.isDirectory() ? directorySizeKb(path) : statSync(path).size
  }
  return total
}

async function writeChecksums() {
  const names = readdirSync(DIST)
    .filter((name) => /\.(?:AppImage|deb|rpm|exe|zip)$/.test(name))
    .sort()
  const lines = []
  for (const name of names) lines.push(`${await sha256File(join(DIST, name))}  ${name}`)
  writeFileSync(join(DIST, 'SHA256SUMS'), `${lines.join('\n')}\n`)
}

async function main() {
  mkdirSync(CACHE, { recursive: true })
  const electronAsset = await ensureAsset('electron')
  const torAsset = await ensureAsset('tor')
  await ensureAsset('cloudflared')
  await ensureAsset('picocrypt')
  const nsisAsset = await ensureAsset('nsis')
  const nsisResourcesAsset = await ensureAsset('nsisResources')
  const electronDir = ensureElectronDir(electronAsset)
  prepareResources(torAsset)
  const nsis = ensureNsis(nsisAsset, nsisResourcesAsset)

  const winOut = join(CACHE, 'dist-win')
  rmSync(winOut, { recursive: true, force: true })
  mkdirSync(winOut, { recursive: true })
  const builder = join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder')
  run(builder, [
    '--win', 'dir',
    '--x64',
    '--publish', 'never',
    `-c.electronDist=${electronDir}`,
    `-c.directories.output=${winOut}`,
  ])

  const unpacked = join(winOut, 'win-unpacked')
  const required = [
    'tunnel-share-gui.exe',
    'resources/app.asar',
    'resources/bin/cloudflared.exe',
    'resources/bin/picocrypt.exe',
    'resources/bin/conpty-helper.exe',
    'resources/tor-bundle/tor/tor.exe',
    'resources/LICENSE.txt',
    'resources/THIRD_PARTY_NOTICES.md',
  ]
  for (const file of required) {
    if (!existsSync(join(unpacked, file))) throw new Error(`Windows build is missing ${file}`)
  }

  const installerName = `Tunnel-Share-Setup-${VERSION}-x64.exe`
  const installerPath = join(winOut, installerName)
  run(nsis.binary, [
    '-V2',
    `-DVERSION=${VERSION}`,
    `-DSRC=${unpacked.replaceAll('\\', '/')}`,
    `-DICON=${join(ROOT, 'packaging', 'icon.ico')}`,
    `-DLICENSE=${join(ROOT, 'LICENSE')}`,
    `-DOUT=${installerPath}`,
    `-DSIZE_KB=${Math.ceil(directorySizeKb(unpacked) / 1024)}`,
    join(ROOT, 'packaging', 'windows', 'installer.nsi'),
  ], { cwd: join(ROOT, 'packaging', 'windows'), env: { ...process.env, NSISDIR: nsis.directory } })
  if (!existsSync(installerPath)) throw new Error('NSIS installer was not produced')

  const zipName = `Tunnel-Share-${VERSION}-x64-windows.zip`
  const zipPath = join(winOut, zipName)
  const zipStage = join(CACHE, 'zip-stage')
  rmSync(zipStage, { recursive: true, force: true })
  mkdirSync(zipStage, { recursive: true })
  const folderName = `Tunnel-Share-${VERSION}-x64`
  cpSync(unpacked, join(zipStage, folderName), { recursive: true })
  run('zip', ['-q', '-r', '-1', zipPath, folderName], { cwd: zipStage })
  rmSync(zipStage, { recursive: true, force: true })
  if (!existsSync(zipPath)) throw new Error('Windows zip was not produced')

  mkdirSync(DIST, { recursive: true })
  cpSync(installerPath, join(DIST, installerName))
  cpSync(zipPath, join(DIST, zipName))
  await writeChecksums()

  log('artifacts:')
  for (const name of [installerName, zipName]) {
    const size = statSync(join(DIST, name)).size
    log(`  ${name} (${(size / 1024 / 1024).toFixed(1)} MB)`)
  }
}

main().catch((error) => {
  console.error(`[windows] ${error.stack ?? error}`)
  process.exit(1)
})
