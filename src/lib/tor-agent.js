import { randomBytes } from 'node:crypto'
import { connect as connectTls } from 'node:tls'
import { Agent, fetch } from 'undici'
import { socksConnect } from './socks.js'

export function createTorFetch({ socketPath, socksHost, socksPort, isolation = randomBytes(8).toString('hex'), connectSocks = socksConnect }) {
  const dispatcher = new Agent({
    connect: ({ hostname, port, protocol, servername }, callback) => {
      if (protocol !== 'https:') return callback(new Error('Only HTTPS is allowed through Tor.'), null)
      connectSocks({ socketPath, socksHost, socksPort, host: hostname, port: Number(port) || 443, isolation }).then((socket) => {
        const secure = connectTls({ socket, servername: servername || hostname, ALPNProtocols: ['http/1.1'] })
        secure.once('secureConnect', () => callback(null, secure))
        secure.once('error', (error) => callback(error, null))
      }, (error) => callback(error, null))
    },
  })

  const torFetch = (url, init = {}) => {
    if (new URL(url).protocol !== 'https:') return Promise.reject(new Error('Only HTTPS is allowed through Tor.'))
    return fetch(url, { ...init, dispatcher })
  }
  torFetch.close = () => dispatcher.close()
  return torFetch
}
