import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { hashFileHandle } from '../lib/hash-file.js'
import { PACKET_SIZE, createPacketCounter, createPacketizer, senderPackets } from '../lib/packet-stats.js'
import { isWindows } from '../lib/platform.js'
import { renderDownloadPage, renderUnavailablePage } from './download-page.js'

const TRANSFER_IDLE_TIMEOUT_MS = 60_000
const MAX_TRANSFER_MS = 6 * 60 * 60 * 1_000

export async function startFileServer(filePath, {
  socketPath,
  transferIdleTimeoutMs = TRANSFER_IDLE_TIMEOUT_MS,
  maxTransferMs = MAX_TRANSFER_MS,
  ttlMinutes = 5,
  deadlineGraceMs = 0,
  keepAlive = false,
  onProgress = () => {},
  onPackets = () => {},
  now = Date.now,
} = {}) {
  const fileHandle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK)
  let file
  try {
    file = await fileHandle.stat()
  } catch (error) {
    await fileHandle.close()
    throw error
  }
  if (!file.isFile()) {
    await fileHandle.close()
    throw new Error('The selected path is not a file.')
  }

  let sha256
  try {
    sha256 = await hashFileHandle(fileHandle)
  } catch (error) {
    await fileHandle.close()
    throw error
  }
  if (fileChanged(file, await fileHandle.stat())) {
    await fileHandle.close()
    throw new Error('The shared file changed before it could be shared.')
  }

  const name = basename(filePath)
  const downloadToken = randomBytes(32).toString('hex')
  const sharePath = `/share/${downloadToken}`
  const downloadPath = `/download/${downloadToken}`
  const ackPath = `/ack/${downloadToken}`
  let downloadClaimed = false
  let downloadCompleted = false
  let deadline = now() + ttlMinutes * 60_000 + deadlineGraceMs
  const expired = () => now() >= deadline
  let resolveDownloadStarted
  let resolveDownload
  let resolveDrained
  const downloadStarted = new Promise((resolve) => { resolveDownloadStarted = resolve })
  const downloaded = new Promise((resolve) => { resolveDownload = resolve })
  const drained = new Promise((resolve) => { resolveDrained = resolve })
  const server = createServer((request, response) => {
    request.socket.setNoDelay?.(true)
    const path = request.url.split('?')[0].replace(/(.)\/$/, '$1')

    if (path === sharePath) {
      if (request.method !== 'GET') return sendMethodNotAllowed(response, 'GET')
      if (downloadClaimed || expired()) return sendUnavailable(response)
      const nonce = randomBytes(16).toString('base64')
      return sendPage(response, renderDownloadPage({
        name,
        size: file.size,
        downloadPath,
        encrypted: name.toLowerCase().endsWith('.pcv'),
        secondsLeft: (deadline - now()) / 1_000,
        nonce,
      }), nonce)
    }

    if (path === ackPath) {
      if (request.method !== 'POST') return sendMethodNotAllowed(response, 'POST')
      if (!downloadCompleted) return sendNotFound(response)
      resolveDrained()
      response.writeHead(204, { 'Cache-Control': 'no-store', 'Connection': 'close' })
      return response.end()
    }

    if (path === downloadPath) {
      if (!['HEAD', 'POST'].includes(request.method)) return sendMethodNotAllowed(response, 'HEAD, POST')
      if (downloadClaimed || expired()) return sendUnavailable(response)
      if (request.method === 'HEAD') {
        return sendFile({ response, fileHandle, file, name, sha256, headOnly: true }).catch(() => response.destroy())
      }
      downloadClaimed = true
      resolveDownloadStarted()
      request.socket.once('close', resolveDrained)
      sendFile({ response, fileHandle, file, name, sha256, idleTimeoutMs: transferIdleTimeoutMs, maxTransferMs, keepAlive, onProgress, onPackets }).then(
        () => {
          downloadCompleted = response.statusCode === 200
          resolveDownload({ completed: downloadCompleted })
        },
        () => {
          response.destroy()
          resolveDownload({ completed: false })
        },
      )
      return
    }

    sendNotFound(response)
  })

  let port = null
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        port = server.address().port
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      if (socketPath) server.listen(socketPath)
      else server.listen(0, '127.0.0.1')
    })
  } catch (error) {
    await fileHandle.close()
    throw error
  }
  // In Tor-only mode the response stays keep-alive until the client closes
  // the stream after receiving the whole file. That gives the sender a real
  // end-to-end delivery signal before the ephemeral onion service is removed.
  if (keepAlive) server.keepAliveTimeout = 300_000

  let stopPromise
  return {
    socketPath: socketPath ?? null,
    port,
    sharePath,
    downloadPath,
    file: { path: filePath, name, size: file.size, sha256 },
    downloadStarted,
    downloaded,
    drained,
    setDeadline: (timestamp) => { deadline = timestamp },
    stop: () => stopPromise ??= closeServer(server, fileHandle).then(() => (socketPath && !isWindows() ? rm(socketPath, { force: true }) : undefined)),
  }
}

function sendPage(response, html, nonce, status = 200) {
  const script = nonce ? `script-src 'nonce-${nonce}'; ` : ''
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${script}base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  })
  response.end(html)
}

async function sendFile({ response, fileHandle, file, name, sha256, idleTimeoutMs, maxTransferMs, keepAlive = false, headOnly = false, onProgress = () => {}, onPackets = () => {} }) {
  if (fileChanged(file, await fileHandle.stat())) return sendSourceChanged(response)
  if (response.destroyed) throw new Error('The client disconnected.')

  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': file.size,
    'Content-Disposition': contentDisposition(name),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Content-SHA256': sha256,
    'Accept-Ranges': 'none',
    ...(headOnly ? {} : { 'Connection': keepAlive ? 'keep-alive' : 'close' }),
  }

  response.writeHead(200, headers)
  if (headOnly || file.size === 0) return response.end()

  const stream = fileHandle.createReadStream({ autoClose: false, start: 0, end: file.size - 1 })
  let idleTimeout
  const maxTimeout = setTimeout(() => stream.destroy(new Error('Transfer time limit exceeded.')), maxTransferMs)
  maxTimeout.unref?.()
  const resetIdleTimeout = () => {
    clearTimeout(idleTimeout)
    idleTimeout = setTimeout(() => stream.destroy(new Error('File transfer stalled.')), idleTimeoutMs)
  }

  let read = 0
  const verifier = verifyUnchanged(fileHandle, file, (chunk) => {
    resetIdleTimeout()
    read += chunk.length
  })
  const packets = createPacketCounter(file.size, {
    onUpdate: (state) => onPackets(senderPackets(state)),
  })
  const packetizer = createPacketizer(PACKET_SIZE)
  let sent = 0
  const sink = createResponseSink(response, packets, (bytes) => {
    sent += bytes
    onProgress(sent, file.size)
  })
  resetIdleTimeout()
  response.once('close', () => {
    clearTimeout(idleTimeout)
    clearTimeout(maxTimeout)
    stream.destroy()
  })
  try {
    await pipeline(stream, verifier, packetizer, sink)
  } catch (error) {
    // A premature close is only harmless when every input byte was also
    // flushed to the HTTP response; otherwise the transfer was truncated.
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' || read !== file.size || sent !== file.size) throw error
  } finally {
    clearTimeout(maxTimeout)
  }
}

function createResponseSink(response, packets, onFlushed) {
  const sink = new Writable({
    write(chunk, encoding, callback) {
      packets.queued()
      let accepted
      try {
        accepted = response.write(chunk, (error) => {
          if (error) {
            sink.destroy(error)
            return
          }
          packets.completed()
          onFlushed(chunk.length)
        })
      } catch (error) {
        callback(error)
        return
      }
      if (accepted) callback()
      else response.once('drain', callback)
    },
    final(callback) {
      response.end(callback)
    },
  })
  return sink
}

function verifyUnchanged(fileHandle, original, onChunk) {
  return new Transform({
    transform(chunk, encoding, callback) {
      onChunk(chunk)
      callback(null, chunk)
    },
    flush(callback) {
      fileHandle.stat().then((current) => {
        callback(fileChanged(original, current) ? new Error('The shared file changed during transfer.') : null)
      }, callback)
    },
  })
}

function fileChanged(original, current) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some((field) => original[field] !== current[field])
}

function sendSourceChanged(response) {
  response.writeHead(409, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end('The shared file changed and cannot be downloaded.')
}

function sendUnavailable(response) {
  sendPage(response, renderUnavailablePage(), '', 410)
}

function sendMethodNotAllowed(response, allow = 'HEAD, POST') {
  response.writeHead(405, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Allow': allow,
  }).end('Use the download button on the share page.')
}

function sendNotFound(response) {
  response.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end('Not found')
}

function contentDisposition(name) {
  const fallback = name.replaceAll(/["\\]/g, '_').replaceAll(/[^\x20-\x7E]/g, '_')
  const encoded = encodeURIComponent(name).replaceAll(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

async function closeServer(server, fileHandle) {
  if (server.listening) {
    await new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    })
  }
  await fileHandle.close()
}
