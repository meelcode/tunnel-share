import { mkdir, mkdtemp, readdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { formatBytes } from './format-bytes.js'
import { isWindows } from './platform.js'

export const ARCHIVE_WORKSPACE_PREFIX = 'tunnel-share-archive-'
const TMPFS_MAGIC = 0x01021994
const DISK_RESERVE_BYTES = 64 * 1024 ** 2
const STALE_WORKSPACE_MS = 60_000

/** Folders that may hold a temporary archive, in order of preference. */
export function workspaceRoots({
  env = process.env,
  home = homedir(),
  temporary = tmpdir(),
  platform = process.platform,
} = {}) {
  const roots = []
  if (env.TUNNEL_SHARE_TMPDIR && isAbsolute(env.TUNNEL_SHARE_TMPDIR)) roots.push(env.TUNNEL_SHARE_TMPDIR)
  roots.push(temporary)
  if (!isWindows(platform)) {
    const cache = env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(home, '.cache')
    roots.push(join(cache, 'tunnel-share'), '/var/tmp')
  }
  return [...new Set(roots)]
}

/**
 * Creates a private folder on a filesystem that can hold `requiredBytes`.
 * /tmp is often a small RAM disk, so it is only used when the archive takes at
 * most half of what is free there; larger archives go to a real disk.
 */
export async function createWorkspace(requiredBytes, {
  roots = workspaceRoots(),
  prefix = ARCHIVE_WORKSPACE_PREFIX,
  statfsImpl = statfs,
  reserveBytes = DISK_RESERVE_BYTES,
} = {}) {
  let best = 0
  let measured = false
  let lastError
  for (const root of roots) {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      const filesystem = await statfsImpl(root)
      const free = filesystem.bavail * filesystem.bsize
      const usable = filesystem.type === TMPFS_MAGIC ? Math.floor(free / 2) : Math.max(0, free - reserveBytes)
      measured = true
      best = Math.max(best, usable)
      if (usable < requiredBytes) continue
      await sweepWorkspaces(root, { prefix })
      const directory = await mkdtemp(join(root, prefix))
      await writeFile(join(directory, 'owner'), String(process.pid), { mode: 0o600 })
      return directory
    } catch (error) {
      lastError = error
    }
  }
  if (!measured || best >= requiredBytes) throw lastError ?? new Error('Could not create a temporary folder for the archive.')
  throw Object.assign(
    new Error(`Not enough free disk space to prepare the archive. It needs ${formatBytes(requiredBytes)}, and ${formatBytes(best)} is available. Free up space or send fewer files.`),
    { code: 'ARCHIVE_NO_SPACE' },
  )
}

/** Removes archives left behind by a crash. Only folders with a dead owner are touched. */
export async function sweepWorkspaces(root, {
  prefix = ARCHIVE_WORKSPACE_PREFIX,
  isAlive = processExists,
  now = Date.now,
  staleMs = STALE_WORKSPACE_MS,
  uid = process.getuid?.(),
} = {}) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const directory = join(root, entry.name)
    const info = await stat(directory).catch(() => null)
    if (!info || (uid !== undefined && info.uid !== uid) || now() - info.mtimeMs < staleMs) continue
    const owner = Number(await readFile(join(directory, 'owner'), 'utf8').catch(() => ''))
    if (!(owner > 0) || isAlive(owner)) continue
    await rm(directory, { recursive: true, force: true }).catch(() => {})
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
