import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CancelledError } from '../lib/cancelled-error.js'
import { localIpcPath } from '../lib/platform.js'
import { sanitizeSharedFile } from '../lib/metadata/index.js'
import { startFileServer } from '../server/file-server.js'
import { startTunnel as startTorTunnel } from '../server/tunnel.js'
import { makeRunDirectory } from './tor-session.js'

export const DEFAULT_TTL_MINUTES = 5
const DOWNLOAD_DRAIN_TIMEOUT_MS = 120_000

export async function startShareSession(filePath, {
  tor,
  cloudflared,
  sandbox,
  ttlMinutes = DEFAULT_TTL_MINUTES,
  onStage = () => {},
  onProgress = () => {},
  sanitize = sanitizeSharedFile,
  startServer = startFileServer,
  startTunnel = startTorTunnel,
  makeDirectory = makeRunDirectory,
  now = Date.now,
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Session cancelled.')
  const runDirectory = await makeDirectory('tunnel-share-session-')
  const originSocket = localIpcPath(runDirectory, 'origin')
  let server
  let tunnel
  let metadata
  try {
    const cleaned = await sanitize(filePath, { directory: join(runDirectory, 'shared') })
    metadata = { changed: cleaned.changed, format: cleaned.format, removed: cleaned.removed }
    if (signal?.aborted) throw new CancelledError('Session cancelled.')
    server = await startServer(cleaned.path, { socketPath: originSocket, ttlMinutes, onProgress })
    tunnel = await startTunnel({ originSocket, runDirectory, tor, cloudflared, sandbox, onStage, drainTimeoutMs: DOWNLOAD_DRAIN_TIMEOUT_MS, signal })
    if (signal?.aborted) throw new CancelledError('Session cancelled.')
  } catch (error) {
    await tunnel?.stop()
    await server?.stop()
    await rm(runDirectory, { recursive: true, force: true })
    throw error
  }

  const expiresAt = now() + ttlMinutes * 60_000
  server.setDeadline(expiresAt)
  let requestStop
  const stopRequested = new Promise((resolve) => { requestStop = resolve })
  const outcome = waitForSession({
    tunnelClosed: tunnel.closed,
    torClosed: tor?.closed,
    downloadStarted: server.downloadStarted,
    downloaded: server.downloaded,
    stopRequested,
    timeoutMs: ttlMinutes * 60_000,
  })
  const closed = outcome.then(async (result) => {
    const delivered = result.type === 'downloaded' && result.completed
    if (delivered) await within(server.drained, DOWNLOAD_DRAIN_TIMEOUT_MS)
    await tunnel.stop({ graceful: delivered })
    await server.stop()
    await rm(runDirectory, { recursive: true, force: true })
    return result
  })

  return {
    link: `${tunnel.url}${server.sharePath}`,
    file: server.file,
    metadata,
    expiresAt,
    downloadStarted: server.downloadStarted,
    outcome,
    closed,
    stop: (type = 'stopped') => {
      requestStop({ type })
      return closed
    },
  }
}

export function waitForSession({ tunnelClosed, torClosed = new Promise(() => {}), downloadStarted, downloaded, stopRequested = new Promise(() => {}), timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }

    const timeout = setTimeout(() => finish({ type: 'timeout' }), timeoutMs)
    stopRequested.then(finish)
    torClosed.then(() => finish({ type: 'tor' }))
    tunnelClosed.then(({ code }) => finish({ type: 'tunnel', code }))
    downloadStarted.then(() => {
      if (settled) return
      clearTimeout(timeout)
      downloaded.then((result) => finish({ type: 'downloaded', ...result }))
    })
  })
}

function within(promise, milliseconds) {
  let timer
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, milliseconds) })])
    .finally(() => clearTimeout(timer))
}
