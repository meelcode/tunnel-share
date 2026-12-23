import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CancelledError } from '../lib/cancelled-error.js'
import { localIpcPath } from '../lib/platform.js'
import { trace } from '../lib/trace.js'
import { normalizeTransport } from '../lib/transport.js'
import { sanitizeSharedFile } from '../lib/metadata/index.js'
import { startFileServer } from '../server/file-server.js'
import { startTunnel as startTorTunnel } from '../server/tunnel.js'
import { startHiddenService as openTorHiddenService } from '../server/tor-onion.js'
import { makeRunDirectory } from './tor-session.js'

export const DEFAULT_TTL_MINUTES = 5
const DOWNLOAD_DRAIN_TIMEOUT_MS = 120_000
const TOR_HIDDEN_SERVICE_DRAIN_TIMEOUT_MS = 120_000
const TOR_HIDDEN_SERVICE_DRAIN_MS = 2_000
const TOR_HIDDEN_SERVICE_READY_TIMEOUT_MS = 90_000
const SETUP_DEADLINE_GRACE_MS = 120_000
const never = new Promise(() => {})

export async function startShareSession(filePath, {
  tor,
  cloudflared,
  sandbox,
  transport: requestedTransport = 'cloudflare',
  ttlMinutes = DEFAULT_TTL_MINUTES,
  onStage = () => {},
  onProgress = () => {},
  onPackets = () => {},
  torDrainMs = TOR_HIDDEN_SERVICE_DRAIN_MS,
  torDrainTimeoutMs = TOR_HIDDEN_SERVICE_DRAIN_TIMEOUT_MS,
  verifyHiddenService = waitUntilHiddenServiceReachable,
  sanitize = sanitizeSharedFile,
  startServer = startFileServer,
  startTunnel = startTorTunnel,
  startHiddenService = openTorHiddenService,
  makeDirectory = makeRunDirectory,
  now = Date.now,
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Session cancelled.')
  const transport = normalizeTransport(requestedTransport)
  const runDirectory = await makeDirectory('tunnel-share-session-')
  const originSocket = transport === 'cloudflare' ? localIpcPath(runDirectory, 'origin') : undefined
  let server
  let tunnel
  let metadata
  try {
    const cleaned = await sanitize(filePath, { directory: join(runDirectory, 'shared') })
    metadata = { changed: cleaned.changed, format: cleaned.format, removed: cleaned.removed, ...(cleaned.failed ? { failed: true } : {}) }
    if (signal?.aborted) throw new CancelledError('Session cancelled.')
    server = await startServer(cleaned.path, {
      ...(originSocket ? { socketPath: originSocket } : { keepAlive: true }),
      ttlMinutes,
      deadlineGraceMs: SETUP_DEADLINE_GRACE_MS,
      onProgress,
      onPackets,
    })
    if (transport === 'tor') {
      if (!(Number.isInteger(server.port) && server.port > 0)) {
        throw new Error('Tor-only sharing could not start the local file server.')
      }
      onStage('publish')
      const onion = await startHiddenService({ tor, targetPort: server.port, signal })
      tunnel = {
        url: `http://${onion.hostname}`,
        closed: onion.closed ?? never,
        stop: async () => { await onion.close() },
      }
      onStage('verify')
      await verifyHiddenService({
        tor,
        url: `${tunnel.url}${server.sharePath}`,
        timeoutMs: TOR_HIDDEN_SERVICE_READY_TIMEOUT_MS,
        signal,
      })
    } else {
      tunnel = await startTunnel({ originSocket, runDirectory, tor, cloudflared, sandbox, onStage, drainTimeoutMs: DOWNLOAD_DRAIN_TIMEOUT_MS, signal })
    }
    if (signal?.aborted) throw new CancelledError('Session cancelled.')
  } catch (error) {
    await Promise.allSettled([tunnel?.stop(), server?.stop()])
    await rm(runDirectory, { recursive: true, force: true }).catch(() => {})
    throw error
  }

  const expiresAt = now() + ttlMinutes * 60_000
  server.setDeadline(expiresAt)
  let stopRequestedType
  let requestStop
  const stopRequested = new Promise((resolve) => {
    requestStop = (type = 'stopped') => {
      if (stopRequestedType) return
      stopRequestedType = type
      resolve({ type })
    }
  })
  const outcome = waitForSession({
    tunnelClosed: transport === 'tor' ? never : (tunnel.closed ?? never),
    torClosed: transport === 'tor'
      ? Promise.race([tor?.closed ?? never, tunnel.closed ?? never])
      : tor?.closed,
    downloadStarted: server.downloadStarted,
    downloaded: server.downloaded,
    stopRequested,
    timeoutMs: ttlMinutes * 60_000,
  })
  const closed = outcome.then(async (result) => {
    const delivered = result.type === 'downloaded' && result.completed
    if (delivered && !stopRequestedType) {
      // Wait for the client to close the keep-alive response so the sender
      // knows the last bytes arrived. Real receivers close immediately after
      // the body; pooled browsers get a short bounded fallback.
      const drainTimeout = transport === 'tor' ? torDrainTimeoutMs : DOWNLOAD_DRAIN_TIMEOUT_MS
      await raceWithTimeout(server.drained, drainTimeout, stopRequested)
    }
    // Removing an onion service hides its streams from the rendezvous network
    // immediately; keep it alive briefly so Tor can finish delivering the last
    // bytes that were already flushed to the local HTTP server.
    if (delivered && transport === 'tor' && !stopRequestedType && torDrainMs > 0) {
      await waitFor(torDrainMs, stopRequested)
    }
    try {
      await tunnel.stop({ graceful: delivered })
    } catch {
      // The session outcome is already decided; keep releasing resources.
    }
    try {
      await server.stop()
    } catch {
      // The response and file handle are closed by the server stop itself.
    }
    await rm(runDirectory, { recursive: true, force: true }).catch(() => {})
    return result
  })

  return {
    link: `${tunnel.url}${server.sharePath}`,
    transport,
    file: server.file,
    metadata,
    expiresAt,
    downloadStarted: server.downloadStarted,
    outcome,
    closed,
    stop: (type = 'stopped') => {
      requestStop(type)
      return closed
    },
  }
}

function raceWithTimeout(promise, milliseconds, interrupt) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(finish, milliseconds)
    timer.unref?.()
    Promise.resolve(promise).then(finish, finish)
    if (interrupt) Promise.resolve(interrupt).then(finish, finish)
  })
}

function waitFor(milliseconds, interrupt) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(finish, milliseconds)
    if (interrupt) Promise.resolve(interrupt).then(finish, finish)
  })
}

export async function waitUntilHiddenServiceReachable({
  tor,
  url,
  timeoutMs = TOR_HIDDEN_SERVICE_READY_TIMEOUT_MS,
  intervalMs = 1_000,
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Session cancelled.')
  const deadline = Date.now() + timeoutMs
  let lastError
  let attempt = 0
  while (Date.now() < deadline) {
    attempt += 1
    const remaining = Math.max(1_000, Math.min(15_000, deadline - Date.now()))
    // A fresh SOCKS isolation per probe avoids pinning every retry to one bad
    // Tor circuit while the hidden service is still publishing its descriptor.
    const fetchImpl = tor.fetch(`onion-verify-${attempt}`, { connectTimeoutMs: remaining })
    try {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(remaining)])
        : AbortSignal.timeout(remaining)
      const response = await fetchImpl(url, { redirect: 'manual', signal: requestSignal })
      await response.body?.cancel().catch(() => {})
      if (response.status === 200) return
      lastError = new Error(`Tor-only link returned HTTP ${response.status}.`)
    } catch (error) {
      if (signal?.aborted) throw new CancelledError('Session cancelled.')
      lastError = error
      trace('onion-check', `attempt ${attempt}: ${error.cause?.message ?? error.message}`)
    } finally {
      fetchImpl.close().catch(() => {})
    }
    if (signal?.aborted) throw new CancelledError('Session cancelled.')
    try {
      await delay(intervalMs, undefined, { signal })
    } catch {
      throw new CancelledError('Session cancelled.')
    }
  }
  const detail = lastError?.cause?.message ?? lastError?.message
  throw new Error(`The Tor-only link did not become reachable through Tor in time${detail ? ` (${detail})` : ''}.`)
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
