import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureTor } from '../cli/ensure-tor.js'
import { getAppHome } from '../lib/managed-binary.js'
import { isWindows } from '../lib/platform.js'
import { createTorFetch } from '../lib/tor-agent.js'
import { startTor } from '../server/tor.js'

let current
let cancel

export function useTor({ onProgress = () => {}, ensure = ensureTor, launch = startTor } = {}) {
  if (!current) {
    const controller = new AbortController()
    cancel = controller
    const promise = open({ onProgress, ensure, launch, signal: controller.signal })
    const reset = () => {
      if (current !== promise) return
      current = undefined
      cancel = undefined
    }
    current = promise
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
    // (for example C:\Users\Тестер). Keep its config and data in an ASCII path.
    let lastError
    for (const base of windowsTorRoots()) {
      try {
        const runRoot = join(base, 'run')
        await mkdir(runRoot, { recursive: true })
        await mkdir(join(base, 'tor-data'), { recursive: true })
        return await createRunDirectory(runRoot, prefix)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError ?? new Error('Could not create a Tor runtime directory.')
  }
  return createRunDirectory(process.env.XDG_RUNTIME_DIR || tmpdir(), prefix)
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
    const directory = join(root, entry.name)
    const info = await statDirectory(directory).catch(() => null)
    if (!info?.isDirectory()) continue
    if (uid !== undefined && info.uid !== uid) continue
    if (now() - info.mtimeMs < staleMs) continue
    const owner = Number(await readFile(join(directory, 'owner'), 'utf8').catch(() => ''))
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
    return {
      socketPath: tor.socketPath,
      socksHost: tor.socksHost,
      socksPort: tor.socksPort,
      bridges: tor.bridges,
      closed: tor.closed,
      fetch: (isolation) => createTorFetch({
        socketPath: tor.socketPath,
        socksHost: tor.socksHost,
        socksPort: tor.socksPort,
        isolation,
      }),
      stop,
    }
  } catch (error) {
    await rm(runDirectory, { recursive: true, force: true })
    throw error
  }
}
