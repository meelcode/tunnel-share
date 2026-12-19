import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'

const REPLY_ERRORS = {
  1: 'general failure',
  2: 'connection not allowed',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
}

export function socksConnect({ socketPath, socksHost, socksPort, host, port, isolation = randomBytes(8).toString('hex'), signal, connectSocket = connect }) {
  return new Promise((resolve, reject) => {
    const socket = socketPath ? connectSocket(socketPath) : connectSocket(socksPort, socksHost)
    const user = Buffer.from(isolation)
    const target = Buffer.from(host)
    let stage = 'method'
    let buffer = Buffer.alloc(0)

    const fail = (error) => {
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onAbort = () => fail(signal.reason ?? new Error('The connection was aborted.'))
    const cleanup = () => {
      socket.off('data', onData)
      socket.off('error', fail)
      signal?.removeEventListener('abort', onAbort)
    }
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 'method' && buffer.length >= 2) {
        if (buffer[0] !== 5 || buffer[1] !== 2) return fail(new Error('The Tor SOCKS proxy refused authentication.'))
        buffer = buffer.subarray(2)
        stage = 'auth'
        socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([1, 0x2d])]))
      }
      if (stage === 'auth' && buffer.length >= 2) {
        if (buffer[1] !== 0) return fail(new Error('The Tor SOCKS proxy rejected the stream isolation credentials.'))
        buffer = buffer.subarray(2)
        stage = 'connect'
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, target.length]), target, Buffer.from([port >> 8, port & 255])]))
      }
      if (stage === 'connect' && buffer.length >= 5) {
        const size = buffer[3] === 4 ? 22 : buffer[3] === 3 ? 7 + buffer[4] : 10
        if (buffer.length < size) return
        if (buffer[1] !== 0) return fail(new Error(`Tor could not reach ${host}:${port} (${REPLY_ERRORS[buffer[1]] ?? `code ${buffer[1]}`}).`))
        cleanup()
        socket.pause()
        if (buffer.length > size) socket.unshift(buffer.subarray(size))
        resolve(socket)
      }
    }

    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('error', fail)
    socket.on('data', onData)
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 2])))
  })
}
