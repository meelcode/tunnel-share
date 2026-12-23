import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { socksConnect } from '../lib/socks.js'
import { cloudflaredEnv } from './cloudflared-env.js'
import { NOT_ISOLATED_EXIT_CODE } from './sandbox.js'
import { waitForFlush } from './socket-queue.js'

const TOR_FLUSH_MS = 10_000

const config = JSON.parse(await readFile(process.argv[2], 'utf8'))

const windows = process.platform === 'win32'

if (!windows && Object.keys(networkInterfaces()).some((name) => name !== 'lo')) {
  console.error('Network isolation failed: the sandbox can see network interfaces other than loopback.')
  process.exit(NOT_ISOLATED_EXIT_CODE)
}

const sockets = new Set()
const track = (socket) => {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.on('error', () => {})
  return socket
}

const origin = await listen((client) => {
  const upstream = track(connect(config.originSocket))
  track(client)
  client.pipe(upstream).pipe(client)
  upstream.once('close', () => client.destroy())
  client.once('close', () => upstream.destroy())
})

const edge = await listen((client) => {
  track(client)
  client.pause()
  socksConnect({
    socketPath: config.torSocket,
    socksHost: config.torHost,
    socksPort: config.torPort,
    host: config.edgeHost,
    port: config.edgePort,
    isolation: config.isolation,
  }).then((upstream) => {
    track(upstream)
    client.pipe(upstream).pipe(client)
    upstream.resume()
    client.resume()
    upstream.once('close', () => client.destroy())
    client.once('close', () => upstream.destroy())
  }, () => client.destroy())
})

const child = spawn(config.cloudflared, [
  'tunnel',
  '--no-autoupdate',
  '--no-prechecks',
  '--management-diagnostics=false',
  '--protocol', 'http2',
  '--edge-ip-version', '4',
  '--edge', `127.0.0.1:${edge.address().port}`,
  '--metrics', '127.0.0.1:0',
  '--credentials-file', config.credentialsFile,
  '--url', `http://127.0.0.1:${origin.address().port}`,
  'run', config.tunnelId,
], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: windows, env: cloudflaredEnv() })

child.once('error', (error) => {
  console.error(`cloudflared could not be started: ${error.message}`)
  process.exit(1)
})

await writeFile(config.pidFile, String(process.pid))
const parent = process.ppid
setInterval(() => {
  if (process.ppid === parent) return
  child.kill('SIGKILL')
  process.exit(1)
}, 1_000).unref()
const childExit = new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 1)))
childExit.then((code) => process.exit(code))

process.once('SIGINT', () => {
  child.kill('SIGKILL')
  process.exit(130)
})

let stopping = false
const drainAndStop = async () => {
  if (stopping) return
  stopping = true
  const deadline = Date.now() + config.drainTimeoutMs
  await waitForFlush(new Set([edge.address().port]), { timeoutMs: config.drainTimeoutMs })
  while ([...sockets].some((socket) => socket.writableLength > 0) && Date.now() < deadline) await delay(250)
  await delay(TOR_FLUSH_MS)
  child.kill('SIGTERM')
  const forced = setTimeout(() => child.kill('SIGKILL'), 30_000)
  await childExit
  clearTimeout(forced)
}

process.once('SIGTERM', drainAndStop)

if (windows) {
  // Windows TerminateProcess cannot deliver SIGTERM; the parent sends a line on stdin instead.
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    input += chunk
    if (!input.includes('\n')) return
    if (input.includes('drain')) drainAndStop()
    input = ''
  })
  process.stdin.resume()
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}
