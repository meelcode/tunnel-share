import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureTor } from '../cli/ensure-tor.js'
import { getAppHome } from '../lib/managed-binary.js'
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

export async function makeRunDirectory(prefix = 'tunnel-share-', { root = process.env.XDG_RUNTIME_DIR || tmpdir() } = {}) {
  await sweepRunDirectories(root)
  const directory = await mkdtemp(join(root, prefix))
  await writeFile(join(directory, 'owner'), String(process.pid), { mode: 0o600 })
  return directory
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
    const tor = await launch({ binary, runDirectory, dataDirectory: join(getAppHome(), 'tor-data'), onProgress, signal })
    let stopping
    const stop = () => stopping ??= (async () => {
      await tor.stop()
      await rm(runDirectory, { recursive: true, force: true })
    })()
    tor.closed?.then(stop, stop).catch(() => {})
    return {
      socketPath: tor.socketPath,
      bridges: tor.bridges,
      closed: tor.closed,
      fetch: (isolation) => createTorFetch({ socketPath: tor.socketPath, isolation }),
      stop,
    }
  } catch (error) {
    await rm(runDirectory, { recursive: true, force: true })
    throw error
  }
}
