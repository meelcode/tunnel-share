import input from '@inquirer/input'
import { spawn, spawnSync } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderUnicodeCompact } from 'uqr'
import packageJson from '../../package.json' with { type: 'json' }
import { copyToClipboard } from './clipboard.js'
import { decryptFile } from './decrypt.js'
import { ensureCloudflared } from './ensure-cloudflared.js'
import { ensurePicocrypt } from './ensure-picocrypt.js'
import { prepareSharedFile } from './prepare-file.js'
import { notify } from './notify.js'
import { createProgress } from './progress.js'
import { receiveFile } from './receive.js'
import { selectFile } from './select-file.js'
import { DEFAULT_TTL_MINUTES, startShareSession } from '../core/share-session.js'
import { stopTor, useTor } from '../core/tor-session.js'
import { loadConfig } from '../lib/config.js'
import { estimateTransfer } from '../lib/estimate.js'
import { resolveFilePath, resolveSharedFile } from '../lib/file-path.js'
import { formatBytes } from '../lib/format-bytes.js'
import { isWindows } from '../lib/platform.js'
import { detectSandbox, requireSandbox, sandboxHint } from '../server/sandbox.js'

const OPTIONS = {
  'help': { type: 'boolean', short: 'h' },
  'version': { type: 'boolean', short: 'v' },
  'encrypt': { type: 'boolean' },
  'no-encrypt': { type: 'boolean' },
  'delete-original': { type: 'boolean' },
  'ttl': { type: 'string' },
  'no-qr': { type: 'boolean' },
  'yes': { type: 'boolean', short: 'y' },
  'password-file': { type: 'string' },
  'json': { type: 'boolean' },
  'quiet': { type: 'boolean' },
}

const HELP = `tunnel-share

Send or receive a local file through a temporary tunnel over Tor. Tor carries the sender's and CLI receiver's traffic.

Usage:
  tunnel-share [file] [options]
  tunnel-share send [file] [options]
  tunnel-share receive [share-url] [--yes]
  tunnel-share decrypt <file.pcv>
  tunnel-share gui [file]
  tunnel-share setup
  tunnel-share help | --help | --version

Send options:
  --encrypt            Encrypt with Picocrypt without asking
  --no-encrypt         Share the file as is without asking
  --delete-original    Delete the original after encryption
  --ttl <minutes>      Time to start the download, 1-60 (default 5)
  --no-qr              Do not print a QR code of the link
  --password-file      Read the Picocrypt password from a file

Receive options:
  -y, --yes            Skip the download confirmation
  --password-file      Read the Picocrypt password from a file

Decrypt options:
  --password-file      Read the Picocrypt password from a file

Automation:
  --json               Print JSON events for send, or one JSON result for receive/decrypt
  --quiet              Suppress human output; print only the link or path

Set TUNNEL_SHARE_BRIDGES to your own Tor bridge lines to use them instead of the built-in bridges.`

export async function run(args) {
  const { values, positionals } = parseOptions(args)

  if (values.help) return console.log(HELP)
  if (values.version) return console.log(packageJson.version)

  const config = await loadConfig()
  const [command, ...rest] = positionals
  const quiet = Boolean(values.quiet)
  const json = Boolean(values.json)
  try {
    if (command === 'help') {
      if (rest.length) throw new Error('help does not take arguments.')
      return console.log(HELP)
    }
    if (command === 'setup') {
      validateOptions('setup', values)
      if (rest.length) throw new Error('setup does not take arguments.')
      return await setup(rest)
    }
    if (command === 'gui') {
      validateOptions('gui', values)
      return await gui(rest)
    }
    if (command === 'decrypt') {
      validateOptions('decrypt', values)
      if (rest.length !== 1) throw new Error('Expected a single .pcv file path.')
      const password = await readPassword(values['password-file'])
      if (password === undefined) assertInteractive()
      const saved = await decryptFile(resolveFilePath(rest[0]), {
        password,
        log: quiet || json ? () => {} : console.log,
      })
      printSaved(saved, quiet, json)
      return saved
    }
    if (command === 'receive') {
      validateOptions('receive', values)
      if (rest.length > 1) throw new Error('Expected a single share URL.')
      const password = await readPassword(values['password-file'])
      const ready = rest[0] && values.yes && password !== undefined
      if (!ready) assertInteractive()
      const saved = await receiveFile(rest[0] ?? await input({ message: 'Share URL' }), {
        yes: values.yes,
        downloadDirectory: config.downloadDirectory ?? undefined,
        password,
        progress: !quiet && !json,
        log: quiet || json ? () => {} : console.log,
        tor: () => connectTor({ quiet: quiet || json }),
      })
      printSaved(saved, quiet, json)
      return saved
    }
    if (command === 'send') {
      validateOptions('send', values)
      return await sendWithNotify(rest, values, config, quiet, json)
    }
    validateOptions('send', values)
    return await sendWithNotify(positionals, values, config, quiet, json)
  } finally {
    await stopTor()
  }
}

async function sendWithNotify(positionals, values, config, quiet, json) {
  const password = await readPassword(values['password-file'])
  try {
    await send(positionals, values, config, { password, quiet, json })
  } catch (error) {
    if (config.notifications && !quiet && !json && error.name !== 'CancelledError') {
      await notify({ title: 'Share failed', body: error.message, enabled: true })
    }
    throw error
  }
}

function validateOptions(command, values) {
  const allowed = {
    send: new Set(['encrypt', 'no-encrypt', 'delete-original', 'ttl', 'no-qr', 'password-file', 'quiet', 'json']),
    receive: new Set(['yes', 'password-file', 'quiet', 'json']),
    decrypt: new Set(['password-file', 'quiet', 'json']),
    gui: new Set(),
    setup: new Set(),
  }[command]
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || value === false) continue
    if (!allowed.has(name)) throw new Error(`--${name} is not valid with ${command}.`)
  }
}

async function readPassword(value) {
  if (value === undefined) return undefined
  const content = await readFile(resolveFilePath(value), 'utf8')
  const password = content.split(/\r?\n/, 1)[0]
  if (!password) throw new Error('The password file is empty.')
  return password
}

function printSaved(saved, quiet, json) {
  if (json) console.log(JSON.stringify({ type: 'saved', path: saved }))
  else if (quiet) console.log(saved)
}

async function setup(rest) {
  if (rest.length) throw new Error('setup does not take arguments.')
  const sandbox = detectSandbox()
  const tor = await connectTor()
  const cloudflared = await ensureCloudflared().catch((error) => `unavailable (${error.message})`)
  const picocrypt = await ensurePicocrypt().catch((error) => `unavailable, so encryption is disabled (${error.message})`)
  console.log(`\nTor:         connected${tor.bridges ? ' through bridges' : ''}`)
  console.log(`Isolation:   ${sandbox?.name ?? `unavailable, so sharing is disabled; receiving works. ${sandboxHint()}`}`)
  console.log(`cloudflared: ${cloudflared}`)
  console.log(`Picocrypt:   ${picocrypt}`)
}

async function send(positionals, values, config, { password, quiet, json }) {
  if (positionals.length > 1) throw new Error('Expected a single file path.')
  if (values.encrypt && values['no-encrypt']) throw new Error('Use either --encrypt or --no-encrypt.')

  const useEncryption = values.encrypt ? true : values['no-encrypt'] ? false : undefined
  const deleteOriginal = values['delete-original'] ?? (useEncryption === undefined ? undefined : false)
  const ttlMinutes = parseTtl(values.ttl, config.ttlMinutes)
  if (values['password-file'] && useEncryption !== true) throw new Error('--password-file requires --encrypt.')
  if (values['delete-original'] && useEncryption === false) throw new Error('--delete-original requires encryption.')
  const needsPrompt = !positionals[0] || useEncryption === undefined || (useEncryption === true && password === undefined)
  if (needsPrompt) assertInteractive()

  const silent = quiet || json
  if (!silent) console.log('\n  Tunnel Share — local file, public link, all through Tor\n')

  const selectedFilePath = await resolveSharedFile(positionals[0] ? resolveFilePath(positionals[0]) : await selectFile())
  const selectedFile = await stat(selectedFilePath)
  if (!silent) {
    const estimate = estimateTransfer(selectedFile.size)
    console.log(`Estimate: ${estimate === 'under a minute' ? 'under a minute' : `${estimate} at ~1 MB/s`} through Tor`)
  }
  const sandbox = requireSandbox()
  const torReady = connectTor({ quiet: silent })
  torReady.catch(() => {})
  const filePath = await prepareSharedFile(selectedFilePath, {
    useEncryption,
    deleteOriginal,
    password,
    log: silent ? () => {} : console.log,
  })
  const tor = await torReady
  const cloudflared = await ensureCloudflared({ log: silent ? () => {} : console.log })
  let progress

  if (!silent) console.log('\nCreating the Cloudflare Tunnel through Tor…')
  const session = await exitOnSignal(startShareSession(filePath, {
    tor,
    cloudflared,
    sandbox,
    ttlMinutes,
    onProgress: (bytes) => progress?.update(bytes),
  }))
  const onSignal = () => session.stop('signal')
  const stopSignals = isWindows() ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  for (const signal of stopSignals) process.once(signal, onSignal)

  try {
    if (json) {
      console.log(JSON.stringify({
        type: 'link',
        link: session.link,
        file: { name: session.file.name, size: session.file.size, sha256: session.file.sha256 },
        expiresAt: session.expiresAt,
      }))
    } else if (quiet) {
      console.log(session.link)
    } else {
      if (session.metadata?.changed) console.log(`\nMetadata: removed (${session.metadata.format})`)
      console.log(`\nFile:  ${session.file.name} (${formatBytes(session.file.size)})`)
      if (session.file.sha256) console.log(`SHA-256: ${session.file.sha256}`)
      console.log(`Link:  ${session.link}${await copyToClipboard(session.link) ? '  (copied)' : ''}`)
      await notify({ title: 'Link ready', body: `${session.file.name} is ready to share.`, enabled: config.notifications })
      if (!values['no-qr'] && process.stdout.isTTY) console.log(`\n${renderUnicodeCompact(session.link, { border: 1 })}`)
      console.log(`\nLimit: one download · start within ${ttlMinutes} minute${ttlMinutes === 1 ? '' : 's'}`)
      console.log('Press Ctrl+C to stop early.\n')
    }

    session.downloadStarted.then(() => {
      if (json) return console.log(JSON.stringify({ type: 'started' }))
      if (silent) return
      console.log('Download started.')
      notify({ title: 'Download started', body: 'Someone started downloading the file.', enabled: config.notifications })
      progress = createProgress(session.file.size)
    })

    const result = await session.outcome
    if (!silent) {
      progress?.done()
      console.log(`\n${describeOutcome(result)}`)
    }
    if (json) console.log(JSON.stringify({ type: 'result', ...result }))
    if (result.type === 'downloaded' && !result.completed) process.exitCode = 1
    if (result.type === 'signal') process.exitCode = 130
    await session.closed
    if (!silent && result.type === 'downloaded' && result.completed) {
      console.log('Delivered. The tunnel is closed.')
      await notify({ title: 'File delivered', body: 'The recipient downloaded the file.', enabled: config.notifications })
    }
    if (result.type === 'tor') throw new Error('The Tor connection closed unexpectedly.')
    if (result.type === 'tunnel') throw new Error(`The tunnel closed unexpectedly (exit code ${result.code ?? 'unknown'}).`)
  } finally {
    for (const signal of stopSignals) process.off(signal, onSignal)
    await session.stop()
  }
}

function connectTor({ quiet = false } = {}) {
  let announced = false
  return useTor({
    onProgress: ({ percent, bridges }) => {
      if (announced === bridges) return
      announced = bridges
      if (!quiet) console.log(bridges ? 'Tor is blocked on this network. Connecting through Tor bridges…' : 'Connecting to Tor…')
    },
  })
}

function describeOutcome(result) {
  if (result.type === 'timeout') return 'Session expired. Closing the tunnel…'
  if (result.type === 'signal') return 'Stopped. Closing the tunnel…'
  if (result.type === 'tor') return 'The Tor connection closed unexpectedly.'
  if (result.type === 'tunnel') return 'The tunnel closed unexpectedly.'
  return result.completed
    ? 'Sent. Waiting until the last bytes reach the recipient through Tor…'
    : 'Download was interrupted. The link is used up; share the file again.'
}

async function gui(rest) {
  if (rest.length > 1) throw new Error('Expected at most one file path.')
  const electron = await import('electron').then((module) => module.default, () => null)
  if (!electron) throw new Error(isWindows() ? 'The desktop app is not installed. Reinstall Tunnel Share.' : 'The desktop app is not installed. Run ./install.sh again.')

  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key]
  }
  const windows = isWindows()
  const sandbox = !windows && spawnSync('unshare', ['--user', 'true'], { stdio: 'ignore' }).status !== 0 ? ['--no-sandbox'] : []
  const platformFlags = windows ? [] : ['--ozone-platform-hint=auto']
  const appPath = fileURLToPath(new URL('../../gui', import.meta.url))
  const child = spawn(electron, [...sandbox, ...platformFlags, appPath, ...rest.map((path) => resolveFilePath(path))], {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: windows,
  })
  await new Promise((resolve, reject) => {
    let settled = false
    child.once('spawn', () => {
      settled = true
      resolve()
    })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      reject(new Error(error.code === 'ENOENT'
        ? 'The desktop app is not installed. Run ./install.sh again.'
        : `Could not start the desktop app: ${error.message}`))
    })
  })
  child.unref()
}

function parseOptions(args) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true })
  } catch (error) {
    throw new Error(error.message)
  }
}

function parseTtl(value, defaultMinutes = DEFAULT_TTL_MINUTES) {
  if (value === undefined) return defaultMinutes
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error('--ttl must be a whole number of minutes from 1 to 60.')
  return minutes
}

function assertInteractive() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('An interactive terminal is required. For receive, use --yes with --password-file; for decrypt, use --password-file.')
  }
}

async function exitOnSignal(task) {
  const exit = (signal) => process.exit(signal === 'SIGINT' ? 130 : 143)
  const signals = isWindows() ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.once(signal, exit)
  try {
    return await task
  } finally {
    for (const signal of signals) process.off(signal, exit)
  }
}
