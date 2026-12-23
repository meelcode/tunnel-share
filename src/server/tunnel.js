import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { CancelledError } from '../lib/cancelled-error.js'
import { isWindows } from '../lib/platform.js'
import { killChildTree, killTree, killTreeOnExit } from '../lib/process-tree.js'
import { trace } from '../lib/trace.js'
import { registerQuickTunnel } from './quick-tunnel.js'
import { NOT_ISOLATED_EXIT_CODE } from './sandbox.js'

const ENTRY = fileURLToPath(new URL('./sandbox-entry.js', import.meta.url))
const EDGES = [
  { host: 'region1.v2.argotunnel.com', port: 7844 },
  { host: 'region1.v2.argotunnel.com', port: 443 },
  { host: 'region2.v2.argotunnel.com', port: 7844 },
  { host: 'region2.v2.argotunnel.com', port: 443 },
]

export async function startTunnel({
  originSocket,
  runDirectory,
  tor,
  cloudflared,
  sandbox,
  onStage = () => {},
  connectTimeoutMs = 90_000,
  readinessTimeoutMs = 90_000,
  drainTimeoutMs = 120_000,
  register = registerQuickTunnel,
  registerAttempts = 3,
  registerTimeoutMs = 30_000,
  registerRetryDelayMs = 1_000,
  edges = EDGES,
  edgeRetryDelayMs = 750,
  spawnProcess = spawn,
  verify = waitUntilReachable,
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
  await sandbox.verify?.(cloudflared)
  onStage('register')
  let registration
  for (let attempt = 1; attempt <= registerAttempts; attempt += 1) {
    if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
    const registerFetch = tor.fetch('register')
    try {
      registration = await abortable(register({ fetch: registerFetch, signal, timeoutMs: registerTimeoutMs }), signal)
      break
    } catch (error) {
      if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
      if (attempt === registerAttempts || !retryableRegistration(error)) throw error
      await delay(registerRetryDelayMs * attempt, undefined, { signal })
    } finally {
      const closing = registerFetch?.close?.()
      if (closing) await closing.catch(() => {})
    }
  }
  const credentialsFile = join(runDirectory, 'credentials.json')
  const configFile = join(runDirectory, 'sandbox.json')
  const pidFile = join(runDirectory, 'sandbox.pid')
  await writeFile(credentialsFile, JSON.stringify(registration.credentials), { mode: 0o600 })

  onStage('connect')
  let lastError
  for (let index = 0; index < edges.length; index += 1) {
    try {
      return await startEdge({
        edge: edges[index],
        index,
        registration,
        originSocket,
        runDirectory,
        configFile,
        pidFile,
        credentialsFile,
        cloudflared,
        sandbox,
        tor,
        drainTimeoutMs,
        connectTimeoutMs,
        readinessTimeoutMs,
        spawnProcess,
        verify,
        onStage,
        signal,
      })
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
      if (index === edges.length - 1 || !retryableEdge(error)) throw error
      await delay(edgeRetryDelayMs, undefined, { signal })
    }
  }
  throw lastError ?? new Error('No Cloudflare edge was available.')
}

async function startEdge({
  edge,
  index,
  registration,
  originSocket,
  runDirectory,
  configFile,
  pidFile,
  credentialsFile,
  cloudflared,
  sandbox,
  tor,
  drainTimeoutMs,
  connectTimeoutMs,
  readinessTimeoutMs,
  spawnProcess,
  verify,
  onStage,
  signal,
}) {
  if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
  await writeFile(configFile, JSON.stringify({
    originSocket,
    torSocket: tor.socketPath,
    ...(tor.socksHost ? { torHost: tor.socksHost, torPort: tor.socksPort } : {}),
    edgeHost: edge.host,
    edgePort: edge.port,
    isolation: `edge-${registration.id}-${index + 1}`,
    cloudflared,
    tunnelId: registration.id,
    credentialsFile,
    pidFile,
    drainTimeoutMs,
  }), { mode: 0o600 })

  const windows = isWindows()
  const [command, args] = sandbox.wrap(runDirectory, process.execPath, [ENTRY, configFile])
  const child = spawnProcess(command, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: windows,
  })
  child.stderr?.on('data', (chunk) => trace('cloudflared', chunk))
  const killOnExit = windows
    ? () => {
        killTreeOnExit(pidFile)()
        killChildTree(child)
      }
    : () => child.kill('SIGKILL')
  process.once('exit', killOnExit)
  const closed = new Promise((resolve) => {
    const finish = (value) => {
      process.off('exit', killOnExit)
      resolve(value)
    }
    child.once('exit', (code) => finish({ code }))
    child.once('close', (code) => finish({ code }))
    child.once('error', (error) => finish({ code: null, error }))
  })

  const signalChild = async (name) => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''))
    if (!(pid > 0 && sendSignal(pid, name))) child.kill(name === 'SIGTERM' ? 'SIGTERM' : 'SIGKILL')
  }
  const stop = async ({ graceful = false } = {}) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (windows) {
      const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''))
      if (graceful && child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.write('drain\n')
        } catch {}
        const finished = await Promise.race([
          closed.then(() => true),
          delay(drainTimeoutMs + 45_000, false, { ref: false }),
        ])
        if (finished) return
      }
      if (pid > 0) killTree(pid, { platform: 'win32' })
      else killChildTree(child, { platform: 'win32' })
      await closed
      return
    }
    await signalChild(graceful ? 'SIGTERM' : 'SIGINT')
    const forced = setTimeout(() => child.kill('SIGKILL'), graceful ? drainTimeoutMs + 45_000 : 10_000)
    await closed
    clearTimeout(forced)
  }

  try {
    await waitForRegistration(child, closed, connectTimeoutMs, signal)
    onStage('verify')
    const url = `https://${registration.hostname}`
    await verify(url, { tor, timeoutMs: readinessTimeoutMs, signal })
    if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
    return { url, closed, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

function retryableEdge(error) {
  return error.name !== 'CancelledError'
    && error.code !== 'NOT_ISOLATED'
    && error.code !== 'TUNNEL_START'
    && error.code !== 'TUNNEL_DNS'
}

function waitForRegistration(child, closed, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let output = ''
    const onAbort = () => finish(new CancelledError('Tunnel creation cancelled.'))
    const timeout = setTimeout(() => finish(new Error(`cloudflared could not reach Cloudflare through Tor within ${timeoutMs / 1_000} seconds.`)), timeoutMs)
    const finish = (error) => {
      clearTimeout(timeout)
      child.stderr?.off('data', onData)
      signal?.removeEventListener('abort', onAbort)
      if (error) return reject(error)
      child.stderr?.resume()
      resolve()
    }
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-8_192)
      if (output.includes('Registered tunnel connection')) finish()
    }
    child.stderr?.on('data', onData)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    closed.then(({ code, error }) => {
      const failure = error
        ? new Error(`cloudflared could not be started: ${error.message}`)
        : new Error(code === NOT_ISOLATED_EXIT_CODE
          ? 'Network isolation for cloudflared failed, so sharing was stopped to prevent leaks.'
          : `cloudflared stopped unexpectedly (exit code ${code}). ${lastLine(output)}`.trim())
      if (error) failure.code = 'TUNNEL_START'
      if (code === NOT_ISOLATED_EXIT_CODE) failure.code = 'NOT_ISOLATED'
      finish(failure)
    })
  })
}

function retryableRegistration(error) {
  return error.name !== 'CancelledError'
    && error.code !== 'TOR_CANCELLED'
    && error.code !== 'QUICK_TUNNEL_REJECTED'
    && error.code !== 'QUICK_TUNNEL_INVALID'
}

function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new CancelledError('Tunnel creation cancelled.'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new CancelledError('Tunnel creation cancelled.'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

export async function waitUntilReachable(url, { tor, timeoutMs, intervalMs = 2_000, signal }) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
    const fetch = tor.fetch()
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
    const response = await fetch(url, { redirect: 'manual', signal: requestSignal }).catch((error) => {
      lastError = error
      return null
    })
    const reachable = response?.status === 404 && await response.text().catch(() => '') === 'Not found'
    if (response) lastError = undefined
    fetch.close()
    if (reachable) return
    if (signal?.aborted) throw new CancelledError('Tunnel creation cancelled.')
    await delay(intervalMs)
  }
  const detail = lastError?.cause?.message ?? lastError?.message ?? ''
  if (/host unreachable|ENOTFOUND|not found|name or service not known/i.test(detail)) {
    const error = new Error('Cloudflare has not published the new tunnel hostname yet. Wait a bit and try again.')
    error.code = 'TUNNEL_DNS'
    throw error
  }
  throw new Error('The Cloudflare link did not become reachable through Tor in time.')
}

function sendSignal(pid, name) {
  try {
    process.kill(pid, name)
    return true
  } catch {
    return false
  }
}

function lastLine(output) {
  return output.split('\n').map((line) => line.trim()).filter(Boolean).at(-1) ?? ''
}
