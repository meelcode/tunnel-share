import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, lstat, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureTor } from '../cli/ensure-tor.js'
import { getAppHome } from '../lib/managed-binary.js'
import { isWindows } from '../lib/platform.js'
import { createTorFetch } from '../lib/tor-agent.js'
import { startTor } from '../server/tor.js'
import { refreshOnionDescriptor } from '../server/tor-onion.js'

let current
let cancel
let currentState
const progressListeners = new Set()

export function torStatus() {
  if (!current) return { state: 'stopped' }
  if (!currentState) return { state: 'connecting' }
  return { ...currentState }
}

export function useTor({ onProgress = () => {}, ensure = ensureTor, launch = startTor } = {}) {
  // Several tabs can wait for the same connection; each one shows its progress.
  if (!current || currentState?.state !== 'connected') progressListeners.add(onProgress)
  if (!current) {
    const controller = new AbortController()
    cancel = controller
    const reportProgress = (progress) => {
      for (const listener of progressListeners) listener(progress)
    }
    const promise = open({ onProgress: reportProgress, ensure, launch, signal: controller.signal }).then((tor) => {
      if (current === promise) {
        currentState = {
          state: 'connected',
          bridges: Boolean(tor.bridges),
          socksHost: tor.socksHost ?? null,
          socksPort: tor.socksPort ?? null,
          controlPort: Boolean(tor.control?.port),
        }
      }
      return tor
    })
    const reset = () => {
      if (current !== promise) return
      current = undefined
      cancel = undefined
      currentState = undefined
    }
    current = promise
    currentState = { state: 'connecting' }
    promise.catch(() => {}).then(() => {
      if (!current || current === promise) progressListeners.clear()
    })
    promise.then((tor) => {
      tor.closed?.then(reset, reset)
    }, reset)
  }
  return current
}

export async function stopTor() {
  cancel?.abort()
  const tor = await current?.catch(() => null)
  current = undefined
  cancel = undefined
  await tor?.stop()
}

export async function makeRunDirectory(prefix = 'tunnel-share-', { root } = {}) {
  if (root) return createRunDirectory(root, prefix)
  if (isWindows()) {
    // Tor's Windows build cannot open files below a non-ASCII user profile path
    // (for example C:\Users\Тестер). Keep each user's Tor state in an ASCII
    // ProgramData directory locked to that user's SID so control cookies are
    // not readable by other local users.
    let lastError
    for (const base of windowsTorRoots()) {
      try {
        const userRoot = await prepareWindowsTorRoot(base)
        return await createRunDirectory(join(userRoot, 'run'), prefix)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError ?? new Error('Could not create a Tor runtime directory.')
  }
  return createRunDirectory(process.env.XDG_RUNTIME_DIR || tmpdir(), prefix)
}

export function parseWindowsSid(output) {
  const match = String(output ?? '').match(/\b(S-\d+(?:-\d+)+)\b/)
  return match?.[1] ?? null
}

let windowsIdentityCache

export async function getWindowsTorIdentity({ execFileImpl = execFile } = {}) {
  if (!windowsIdentityCache) {
    windowsIdentityCache = (async () => {
      const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT
      const whoami = systemRoot ? join(systemRoot, 'System32', 'whoami.exe') : 'whoami'
      const output = await execFileText(execFileImpl, whoami, ['/user', '/fo', 'csv', '/nh'])
      const sid = parseWindowsSid(output)
      if (!sid) throw new Error('Could not determine the Windows user SID for Tor data.')
      return { sid, key: `u-${sid}` }
    })().catch((error) => {
      windowsIdentityCache = undefined
      throw error
    })
  }
  return windowsIdentityCache
}

export function resetWindowsTorIdentityCache() {
  windowsIdentityCache = undefined
  preparedWindowsRoots.clear()
}

const preparedWindowsRoots = new Map()

async function prepareWindowsTorRoot(base, { execFileImpl = execFile } = {}) {
  const identity = await getWindowsTorIdentity({ execFileImpl })
  await mkdir(base, { recursive: true })
  const root = join(base, identity.key)
  const cacheKey = `${base}\0${identity.sid}`
  let prepared = preparedWindowsRoots.get(cacheKey)
  if (!prepared) {
    prepared = (async () => {
      await ensureRealDirectory(root)
      await secureWindowsTorDirectory(root, identity.sid, { execFileImpl })
      for (const child of ['run', 'tor-data']) {
        const directory = join(root, child)
        await ensureRealDirectory(directory)
        await secureWindowsTorDirectory(directory, identity.sid, { execFileImpl })
      }
      return root
    })().catch((error) => {
      preparedWindowsRoots.delete(cacheKey)
      throw error
    })
    preparedWindowsRoots.set(cacheKey, prepared)
  }
  return prepared
}

async function ensureRealDirectory(directory) {
  let info = await lstat(directory).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    info = await lstat(directory)
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`The Tor runtime path is not a real private directory: ${directory}`)
  }
}

async function secureWindowsTorDirectory(directory, sid, { execFileImpl = execFile } = {}) {
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT
  const powershell = systemRoot
    ? join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell'
  const icacls = systemRoot ? join(systemRoot, 'System32', 'icacls.exe') : 'icacls'
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`
  const reader = [
    "$ErrorActionPreference='Stop'",
    `$acl=Get-Acl -LiteralPath ${quote(directory)}`,
    '"OWNER=" + $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    'foreach($r in $acl.Access){ try {$s=$r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value} catch {$s=$r.IdentityReference.Value}; "ACE=" + $s }',
  ].join(';')
  const output = await execFileText(execFileImpl, powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', reader,
  ])
  let owner
  const aces = new Set()
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('OWNER=')) owner = line.slice(6).trim()
    else if (line.startsWith('ACE=')) aces.add(line.slice(4).trim())
  }
  const allowed = [sid, 'S-1-5-18', 'S-1-5-32-544']
  if (!allowed.includes(owner)) {
    throw new Error(`The Tor runtime directory is not owned by the current user: ${directory}`)
  }
  const args = [directory, '/inheritance:r']
  for (const identity of aces) args.push('/remove:g', `*${identity}`, '/remove:d', `*${identity}`)
  for (const identity of allowed) args.push('/grant:r', `*${identity}:(OI)(CI)F`)
  args.push('/Q')
  await execFileText(execFileImpl, icacls, args)
}

function execFileText(execFileImpl, file, args) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, { windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr ?? '').trim() || error.message
        reject(new Error(`${file} failed: ${detail}`))
        return
      }
      resolve(String(stdout ?? ''))
    })
  })
}

async function createRunDirectory(root, prefix) {
  await sweepRunDirectories(root)
  const directory = await mkdtemp(join(root, prefix))
  await writeFile(join(directory, 'owner'), String(process.pid), { mode: 0o600 })
  return directory
}

export function windowsTorRoots({ env = process.env } = {}) {
  const programData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData'
  const publicRoot = env.PUBLIC || 'C:\\Users\\Public'
  return [join(programData, 'Tunnel Share'), join(publicRoot, 'Tunnel Share')]
}

const STALE_RUN_DIRECTORY_MS = 60_000

export async function sweepRunDirectories(root, {
  isAlive = processExists,
  now = Date.now,
  staleMs = STALE_RUN_DIRECTORY_MS,
  uid = process.getuid?.(),
  statDirectory = stat,
  remove = rm,
} = {}) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('tunnel-share-')) continue
    // Sanitized metadata copies live in the same temp root when XDG_RUNTIME_DIR
    // is unset and must never be swept as Tor run directories.
    if (entry.name.startsWith('tunnel-share-clean-')) continue
    const directory = join(root, entry.name)
    const info = await statDirectory(directory).catch(() => null)
    if (!info?.isDirectory()) continue
    if (uid !== undefined && info.uid !== uid) continue
    if (now() - info.mtimeMs < staleMs) continue
    let ownerText
    try {
      ownerText = await readFile(join(directory, 'owner'), 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') continue
      ownerText = ''
    }
    const owner = Number(ownerText)
    if (owner > 0 && isAlive(owner)) continue
    try {
      await remove(directory, { recursive: true, force: true })
    } catch {}
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function open({ onProgress, ensure, launch, signal }) {
  const binary = await ensure()
  const runDirectory = await makeRunDirectory()
  try {
    const dataDirectory = isWindows()
      ? join(dirname(dirname(runDirectory)), 'tor-data')
      : join(getAppHome(), 'tor-data')
    const tor = await launch({ binary, runDirectory, dataDirectory, onProgress, signal })
    let stopping
    const stop = () => stopping ??= (async () => {
      await tor.stop()
      await rm(runDirectory, { recursive: true, force: true })
    })()
    tor.closed?.then(stop, stop).catch(() => {})
    const control = tor.controlPort && tor.controlCookieFile
      ? { host: '127.0.0.1', port: tor.controlPort, cookieFile: tor.controlCookieFile }
      : null
    return {
      socketPath: tor.socketPath,
      socksHost: tor.socksHost,
      socksPort: tor.socksPort,
      bridges: tor.bridges,
      closed: tor.closed,
      ...(control ? { control } : {}),
      fetch: (isolation, options = {}) => createTorFetch({
        socketPath: tor.socketPath,
        socksHost: tor.socksHost,
        socksPort: tor.socksPort,
        isolation,
        ...(control ? { refreshOnion: (hostname) => refreshOnionDescriptor({ control, hostname }) } : {}),
        ...options,
      }),
      stop,
    }
  } catch (error) {
    await rm(runDirectory, { recursive: true, force: true })
    throw error
  }
}
