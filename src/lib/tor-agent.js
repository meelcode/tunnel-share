import { randomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { connect as connectTls } from 'node:tls'
import { Agent, fetch } from 'undici'
import { isOnionHost } from './share-url.js'
import { socksConnect } from './socks.js'

const ONLY_TOR_ALLOWED = 'Only HTTPS and .onion HTTP addresses are allowed through Tor.'

function allowsTorUrl(parsed) {
  if (parsed.protocol === 'https:') return true
  return parsed.protocol === 'http:' && isOnionHost(parsed.hostname)
}

export function createTorFetch({
  socketPath,
  socksHost,
  socksPort,
  isolation = randomBytes(8).toString('hex'),
  connectSocks = socksConnect,
  connectTlsImpl = connectTls,
  connectTimeoutMs = 90_000,
  refreshOnion,
  onionRefreshMs = 8_000,
} = {}) {
  const pendingCancels = new Set()
  const openConnection = ({ options, tls = false, servername, callback }) => {
    const controller = new AbortController()
    const gate = new PassThrough()
    let settled = false
    let activeSocket = null
    let timer
    let refreshTimer
    const cleanup = () => {
      pendingCancels.delete(cancel)
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      clearInterval(refreshTimer)
    }
    const cancel = () => {
      if (settled) return
      settled = true
      cleanup()
      const socket = activeSocket
      activeSocket = null
      controller.abort(new Error('Tor connection was cancelled.'))
      socket?.destroy?.()
    }
    pendingCancels.add(cancel)
    const originalDestroy = gate.destroy.bind(gate)
    gate.destroy = (error) => {
      cancel()
      return originalDestroy(error)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      const socket = activeSocket
      activeSocket = null
      socket?.destroy?.()
      callback(error, null)
    }
    const succeed = (socket) => {
      if (settled) {
        socket?.destroy?.()
        return
      }
      settled = true
      cleanup()
      activeSocket = null
      callback(null, socket)
    }
    timer = setTimeout(() => {
      const error = new Error('Tor connection timed out.')
      controller.abort(error)
      fail(error)
    }, connectTimeoutMs)
    timer.unref?.()
    // Tor can lose the circuit of a descriptor lookup without noticing, and then
    // every connection to that onion address waits for it. Asking again helps.
    if (refreshOnion && isOnionHost(options.host)) {
      refreshTimer = setInterval(() => refreshOnion(options.host), onionRefreshMs)
      refreshTimer.unref?.()
    }
    connectSocks({ ...options, signal: controller.signal }).then((socket) => {
      if (settled) {
        socket.destroy()
        return
      }
      activeSocket = socket
      if (!tls) {
        socket.resume?.()
        succeed(socket)
        return
      }
      let secure
      try {
        secure = connectTlsImpl({ socket, servername: servername || options.host, ALPNProtocols: ['http/1.1'] })
      } catch (error) {
        fail(error)
        return
      }
      activeSocket = secure
      secure.once('secureConnect', () => succeed(secure))
      secure.once('error', (error) => fail(error))
    }, (error) => fail(error))
    return gate
  }

  const dispatcher = new Agent({
    connect: ({ hostname, port, protocol, servername }, callback) => {
      const parsed = { protocol, hostname: String(hostname ?? '').toLowerCase() }
      const onion = isOnionHost(parsed.hostname)
      if (protocol === 'http:') {
        if (!onion) return callback(new Error(ONLY_TOR_ALLOWED), null)
        return openConnection({
          options: { socketPath, socksHost, socksPort, host: hostname, port: Number(port) || 80, isolation },
          callback,
        })
      }
      if (protocol !== 'https:') return callback(new Error(ONLY_TOR_ALLOWED), null)
      return openConnection({
        options: { socketPath, socksHost, socksPort, host: hostname, port: Number(port) || 443, isolation },
        tls: true,
        servername,
        callback,
      })
    },
  })

  const cancelPending = () => {
    for (const cancel of [...pendingCancels]) cancel()
  }
  const torFetch = (url, init = {}) => {
    const parsed = new URL(url)
    if (!allowsTorUrl(parsed)) return Promise.reject(new Error(ONLY_TOR_ALLOWED))
    const signal = init.signal
    const onAbort = () => cancelPending()
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    return fetch(url, { ...init, dispatcher }).finally(() => {
      signal?.removeEventListener('abort', onAbort)
    })
  }
  torFetch.close = () => {
    cancelPending()
    return dispatcher.close()
  }
  return torFetch
}
