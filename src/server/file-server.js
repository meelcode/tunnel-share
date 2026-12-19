import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { hashFileHandle } from '../lib/hash-file.js'
import { isWindows } from '../lib/platform.js'
import { renderDownloadPage, renderUnavailablePage } from './download-page.js'

const TRANSFER_IDLE_TIMEOUT_MS = 60_000
const MAX_TRANSFER_MS = 6 * 60 * 60 * 1_000

export async function startFileServer(filePath, {
  socketPath,
  transferIdleTimeoutMs = TRANSFER_IDLE_TIMEOUT_MS,
  maxTransferMs = MAX_TRANSFER_MS,
  ttlMinutes = 5,
  onProgress = () => {},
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
  let downloadClaimed = false
  let deadline = now() + ttlMinutes * 60_000
  const expired = () => now() >= deadline
  let resolveDownloadStarted
  let resolveDownload
  let resolveDrained
  const downloadStarted = new Promise((resolve) => { resolveDownloadStarted = resolve })
  const downloaded = new Promise((resolve) => { resolveDownload = resolve })
  const drained = new Promise((resolve) => { resolveDrained = resolve })
  const server = createServer((request, response) => {
    const path = request.url.split('?')[0].replace(/(.)\/$/, '$1')

    if (path === sharePath && request.method === 'GET') {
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

    if (path === downloadPath) {
      if (!['HEAD', 'POST'].includes(request.method)) return sendMethodNotAllowed(response)
      if (downloadClaimed || expired()) return sendUnavailable(response)
      if (request.method === 'HEAD') {
        return sendFile({ response, fileHandle, file, name, sha256, headOnly: true }).catch(() => response.destroy())
      }
      downloadClaimed = true
      resolveDownloadStarted()
      request.socket.once('close', resolveDrained)
      sendFile({ response, fileHandle, file, name, sha256, idleTimeoutMs: transferIdleTimeoutMs, maxTransferMs, onProgress }).then(
        () => resolveDownload({ completed: response.statusCode === 200 }),
        () => {
          response.destroy()
          resolveDownload({ completed: false })
        },
      )
      return
    }

    sendNotFound(response)
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
  } catch (error) {
    await fileHandle.close()
    throw error
  }

  let stopPromise
  return {
    socketPath,
    sharePath,
    downloadPath,
    file: { path: filePath, name, size: file.size, sha256 },
    downloadStarted,
    downloaded,
    drained,
    setDeadline: (timestamp) => { deadline = timestamp },
    stop: () => stopPromise ??= closeServer(server, fileHandle).then(() => (isWindows() ? undefined : rm(socketPath, { force: true }))),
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

async function sendFile({ response, fileHandle, file, name, sha256, idleTimeoutMs, maxTransferMs, headOnly = false, onProgress = () => {} }) {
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
    ...(headOnly ? {} : { 'Connection': 'close' }),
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

  let sent = 0
  const verifier = verifyUnchanged(fileHandle, file, (chunk) => {
    resetIdleTimeout()
    sent += chunk.length
    onProgress(sent, file.size)
  })
  resetIdleTimeout()
  response.once('close', () => {
    clearTimeout(idleTimeout)
    clearTimeout(maxTimeout)
    stream.destroy()
  })
  try {
    await pipeline(stream, verifier, response)
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' || sent !== file.size) throw error
  } finally {
    clearTimeout(maxTimeout)
  }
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

function sendMethodNotAllowed(response) {
  response.writeHead(405, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Allow': 'HEAD, POST',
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
