import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { executableName, isWindows } from '../lib/platform.js'
import { killChildTree } from '../lib/process-tree.js'
import { trace } from '../lib/trace.js'

const STALL_TIMEOUT_MS = 30_000
const DIRECT_BOOTSTRAP_TIMEOUT_MS = 180_000
const BRIDGE_BOOTSTRAP_TIMEOUT_MS = 300_000
const BOOTSTRAP = /Bootstrapped (\d+)%/g

export async function startTor({
  binary,
  runDirectory,
  dataDirectory,
  bridges = process.env.TUNNEL_SHARE_BRIDGES,
  onProgress = () => {},
  spawnProcess = spawn,
  directTimeoutMs = DIRECT_BOOTSTRAP_TIMEOUT_MS,
  bridgeTimeoutMs = BRIDGE_BOOTSTRAP_TIMEOUT_MS,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  signal,
  platform = process.platform,
  getFreePort = findFreePort,
} = {}) {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  const windows = isWindows(platform)
  const socks = windows
    ? { socksHost: '127.0.0.1', socksPort: await getFreePort() }
    : { socketPath: join(runDirectory, 'tor.sock') }
  let controlPort = await getFreePort()
  for (let attempt = 0; controlPort === socks.socksPort && attempt < 10; attempt += 1) {
    controlPort = await getFreePort()
  }
  if (controlPort === socks.socksPort) throw new Error('Could not allocate a Tor control port.')
  const endpoint = { ...socks, controlPort }
  if (windows) await writeFile(join(runDirectory, 'empty.torrc'), '', { mode: 0o600 })
  const marker = join(dataDirectory, 'tunnel-share-uses-bridges')
  const bridgeConfig = await loadBridges(binary, bridges, { platform })
  let directory = dataDirectory
  const launch = async (useBridges, timeoutMs) => {
    const options = {
      binary, runDirectory, ...endpoint, platform, spawnProcess, timeoutMs, signal,
      stallTimeoutMs: useBridges ? timeoutMs : stallTimeoutMs,
      bridgeConfig: useBridges ? bridgeConfig : null,
      onProgress: (percent) => onProgress({ percent, bridges: useBridges }),
    }
    const start = async (dataDirectory) => {
      const result = await launchTor({ ...options, dataDirectory })
      return { ...result, controlCookieFile: join(dataDirectory, 'control_auth_cookie') }
    }
    try {
      return await start(directory)
    } catch (error) {
      if (error.code !== 'TOR_DATA_LOCKED') throw error
      directory = join(runDirectory, 'tor-data')
      await mkdir(directory, { mode: 0o700 })
      return start(directory)
    }
  }

  if (bridgeConfig && existsSync(marker)) return { ...await launch(true, bridgeTimeoutMs), ...endpoint, bridges: true }
  try {
    return { ...await launch(false, directTimeoutMs), ...endpoint, bridges: false }
  } catch (error) {
    if (!bridgeConfig || error.code === 'TOR_CANCELLED') throw error
    const tor = await launch(true, bridgeTimeoutMs)
    await writeFile(marker, '').catch(() => {})
    return { ...tor, ...endpoint, bridges: true }
  }
}

export async function loadBridges(binary, override, { platform = process.platform } = {}) {
  const overrideLines = override ? splitBridges(override) : []
  const overrideConfig = overrideLines.length ? { plugins: [], lines: overrideLines } : null
  const transports = join(dirname(binary), 'pluggable_transports')
  const lyrebird = join(transports, executableName('lyrebird', platform))
  let config = null
  try {
    config = JSON.parse(await readFile(join(transports, 'pt_config.json'), 'utf8'))
  } catch {}
  if (!config || !existsSync(lyrebird)
    || typeof config.pluggableTransports?.lyrebird !== 'string'
    || typeof config.pluggableTransports?.snowflake !== 'string'
    || !Array.isArray(config.bridges?.snowflake)
    || !Array.isArray(config.bridges?.obfs4)) {
    return overrideConfig
  }

  // Tor's config wants forward slashes on Windows as well; the bundled
  // pt_config.json already names lyrebird.exe there.
  const pluginRoot = `${transports.replaceAll('\\', '/')}/`
  const plugins = ['lyrebird', 'snowflake'].map((name) => config.pluggableTransports[name].replaceAll('${pt_path}', pluginRoot))
  const lines = overrideLines.length ? overrideLines : [...config.bridges.snowflake, ...config.bridges.obfs4]
  if (!lines.length) return null
  return { plugins, lines }
}

function splitBridges(value) {
  return value.split(/\n|;/).map((line) => line.trim().replace(/^Bridge\s+/i, '')).filter(Boolean)
}

async function launchTor({ binary, runDirectory, dataDirectory, socketPath, socksHost, socksPort, controlPort, platform = process.platform, spawnProcess, timeoutMs, stallTimeoutMs, bridgeConfig, onProgress, signal }) {
  const cancelled = () => Object.assign(new Error('Connecting to Tor was cancelled.'), { code: 'TOR_CANCELLED' })
  if (signal?.aborted) throw cancelled()
  if (socketPath) await rm(socketPath, { force: true })
  if (signal?.aborted) throw cancelled()
  const windows = isWindows(platform)
  const torrcPath = (value) => (windows ? value.replaceAll('\\', '/') : value)
  const torrc = join(runDirectory, 'torrc')
  const geoip = join(dirname(binary), '..', 'data', 'geoip')
  const geoip6 = join(dirname(binary), '..', 'data', 'geoip6')
  await writeFile(torrc, [
    windows ? `SocksPort ${socksHost}:${socksPort} IsolateSOCKSAuth` : `SocksPort unix:"${socketPath}" IsolateSOCKSAuth`,
    `ControlPort 127.0.0.1:${controlPort}`,
    'CookieAuthentication 1',
    `DataDirectory "${torrcPath(dataDirectory)}"`,
    ...(windows && existsSync(geoip) ? [`GeoIPFile "${torrcPath(geoip)}"`, `GeoIPv6File "${torrcPath(geoip6)}"`] : []),
    'ClientOnly 1',
    'SafeSocks 1',
    'AvoidDiskWrites 1',
    'Log notice stdout',
    ...(windows ? [] : [`__OwningControllerProcess ${process.pid}`]),
    ...(bridgeConfig ? ['UseBridges 1', ...bridgeConfig.plugins, ...bridgeConfig.lines.map((line) => `Bridge ${line}`)] : []),
  ].join('\n'), { mode: 0o600 })

  if (signal?.aborted) throw cancelled()
  const libraries = dirname(binary)
  const env = !windows && existsSync(join(libraries, 'libevent-2.1.so.7')) ? { ...process.env, LD_LIBRARY_PATH: libraries } : process.env
  const defaultsTorrc = windows ? join(runDirectory, 'empty.torrc') : '/dev/null'

  return new Promise((resolve, reject) => {
    const child = spawnProcess(binary, ['-f', torrc, '--defaults-torrc', defaultsTorrc], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      windowsHide: windows,
    })
    const killOnExit = () => (windows ? killChildTree(child, { platform }) : child.kill('SIGKILL'))
    process.once('exit', killOnExit)
    const closed = new Promise((resolveClosed) => {
      const finish = () => {
        process.off('exit', killOnExit)
        resolveClosed()
      }
      child.once('exit', finish)
      child.once('close', finish)
      child.once('error', finish)
    })
    const stop = async () => {
      if (windows) {
        killChildTree(child, { platform })
        await closed
        return
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
      await closed
      clearTimeout(timer)
    }

    let output = ''
    let settled = false
    let percent = -1
    let progressedAt = Date.now()
    const fail = async (message) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      clearInterval(watchdog)
      signal?.removeEventListener('abort', onAbort)
      await stop()
      const error = new Error(message)
      if (/another Tor process is running|Couldn't lock|lock file/i.test(output)) error.code = 'TOR_DATA_LOCKED'
      if (signal?.aborted) error.code = 'TOR_CANCELLED'
      reject(error)
    }
    const onAbort = () => fail('Connecting to Tor was cancelled.')
    const timeout = setTimeout(() => fail(`Tor could not connect within ${timeoutMs / 1_000} seconds.`), timeoutMs)
    const watchdog = setInterval(() => {
      if (Date.now() - progressedAt >= stallTimeoutMs) fail(`Tor stopped making progress at ${Math.max(percent, 0)}%.`)
    }, Math.min(1_000, stallTimeoutMs))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    child.on('error', (error) => fail(`Could not start Tor: ${error.message}`))
    child.once('close', (code) => fail(`Tor exited with code ${code}.`))
    child.stdout.on('data', (chunk) => {
      output = `${output}${chunk}`.slice(-8_192)
      trace('tor', chunk)
      const current = Math.max(0, ...[...output.matchAll(BOOTSTRAP)].map((match) => Number(match[1])))
      if (current > percent) {
        percent = current
        progressedAt = Date.now()
        onProgress(percent)
      }
      if (settled || percent < 100) return
      settled = true
      clearTimeout(timeout)
      clearInterval(watchdog)
      signal?.removeEventListener('abort', onAbort)
      resolve({ stop, closed })
    })
  })
}

function findFreePort({ create = createServer } = {}) {
  return new Promise((resolve, reject) => {
    const server = create()
    server.unref?.()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}
