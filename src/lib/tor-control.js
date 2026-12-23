import { connect } from 'node:net'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000

export async function connectTorControl({
  host = '127.0.0.1',
  port,
  cookie,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  connectSocket = connect,
} = {}) {
  if (!(Number.isInteger(port) && port > 0)) throw new Error('Tor control port is not available.')
  if (!cookie?.length) throw new Error('Tor control authentication cookie is missing.')

  const socket = connectSocket(port, host)
  let buffer = ''
  let current
  const queue = []
  let closedError
  let authenticated = false
  let commandTimer
  let abort
  let resolveClosed
  const closed = new Promise((resolve) => { resolveClosed = resolve })

  const clearCommandTimer = () => {
    if (commandTimer) {
      clearTimeout(commandTimer)
      commandTimer = undefined
    }
  }
  const removeAbort = () => {
    if (abort) signal?.removeEventListener('abort', abort)
  }
  const rejectPending = (error) => {
    if (current) {
      current.reject(error)
      current = undefined
    }
    while (queue.length) queue.shift().reject(error)
  }
  const fail = (error) => {
    if (closedError) return
    closedError = error
    clearCommandTimer()
    removeAbort()
    rejectPending(error)
    resolveClosed?.({ code: error.code ?? 'TOR_CONTROL_CLOSED', message: error.message })
    socket.destroy()
  }
  abort = () => fail(Object.assign(new Error('Connecting to Tor was cancelled.'), { code: 'TOR_CANCELLED' }))

  const startCommandTimer = () => {
    clearCommandTimer()
    commandTimer = setTimeout(() => {
      fail(new Error('Tor control command timed out.'))
    }, commandTimeoutMs)
    commandTimer.unref?.()
  }

  const dispatch = () => {
    if (current || !authenticated) return
    current = queue.shift()
    if (!current) return
    try {
      socket.write(`${current.command}\r\n`)
    } catch (error) {
      fail(error)
      return
    }
    startCommandTimer()
  }

  const send = (command) => new Promise((resolve, reject) => {
    if (closedError) return reject(closedError)
    queue.push({ command, resolve, reject, lines: [] })
    dispatch()
  })

  const finishResponse = () => {
    clearCommandTimer()
    const response = current
    current = undefined
    const first = response.lines[0] ?? ''
    const code = Number(first.slice(0, 3))
    if (code !== 250) {
      const message = response.lines.map((line) => line.slice(4)).filter(Boolean).join(' ') || first || 'Tor control command failed.'
      response.reject(new Error(`Tor control: ${message}`))
    } else {
      const fields = {}
      for (const line of response.lines) {
        const body = line.slice(4)
        if (!body || body === 'OK') continue
        const separator = body.indexOf('=')
        if (separator > 0) fields[body.slice(0, separator)] = body.slice(separator + 1)
      }
      response.resolve({ code, lines: response.lines, fields })
    }
    dispatch()
  }

  const onLine = (line) => {
    // Async event notifications (we do not subscribe, but Tor may send them).
    // Multi-line 650 continuations also use the 650- prefix.
    if (line.startsWith('650 ') || line.startsWith('650-')) return
    if (!current) {
      fail(new Error('Tor control sent an unexpected response.'))
      return
    }
    current.lines.push(line)
    if (line.length >= 4 && line[3] === ' ') finishResponse()
  }

  const onData = (chunk) => {
    buffer += chunk.toString('utf8')
    while (true) {
      const index = buffer.indexOf('\n')
      if (index < 0) return
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      onLine(line)
    }
  }

  socket.on('data', onData)
  socket.once('error', (error) => fail(error))
  socket.once('close', () => {
    if (!closedError) fail(new Error('Tor control connection closed.'))
  })
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()

  try {
    if (closedError) throw closedError
    await new Promise((resolve, reject) => {
      let settled = false
      let timer
      const done = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('connect', onConnect)
        socket.off('error', onError)
        socket.off('close', onClose)
        if (error) reject(error)
        else resolve()
      }
      const onConnect = () => done()
      const onError = (error) => done(error)
      const onClose = () => done(closedError ?? new Error('Tor control connection closed.'))
      if (socket.readyState === 'open') return done()
      if (socket.readyState === 'closed') return done(closedError ?? new Error('Tor control connection closed.'))
      socket.once('connect', onConnect)
      socket.once('error', onError)
      socket.once('close', onClose)
      timer = setTimeout(() => done(new Error('Tor control connection timed out.')), timeoutMs)
      timer.unref?.()
    })
    if (closedError) throw closedError
    const cookieHex = Buffer.from(cookie).toString('hex')
    await new Promise((resolve, reject) => {
      queue.push({
        command: `AUTHENTICATE ${cookieHex}`,
        resolve,
        reject,
        lines: [],
      })
      // The control connection only dispatches commands after authentication.
      current = queue.shift()
      socket.write(`${current.command}\r\n`)
      startCommandTimer()
    })
    if (closedError) throw closedError
    authenticated = true
    dispatch()
  } catch (error) {
    fail(error)
    throw error
  }

  let apiClosed = false
  const close = () => {
    if (apiClosed) return
    apiClosed = true
    fail(new Error('Tor control connection closed.'))
    socket.destroy()
  }

  const validPort = (value) => Number.isInteger(value) && value > 0 && value <= 65535
  return {
    closed,
    async addOnion({ virtualPort = 80, targetHost = '127.0.0.1', targetPort } = {}) {
      if (!validPort(targetPort)) throw new Error('Tor hidden service target port is invalid.')
      if (!validPort(virtualPort)) throw new Error('Tor hidden service virtual port is invalid.')
      const host = typeof targetHost === 'string' ? targetHost : ''
      if (!/^[A-Za-z0-9.-]{1,253}$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
        throw new Error('Tor hidden service target host is invalid.')
      }
      const response = await send(`ADD_ONION NEW:ED25519-V3 Port=${virtualPort},${host}:${targetPort}`)
      const serviceId = response.fields.ServiceID?.toLowerCase()
      if (!serviceId) throw new Error('Tor control did not return a hidden service ID.')
      if (!/^[a-z2-7]{56}$/.test(serviceId)) throw new Error('Tor control returned an invalid hidden service ID.')
      return {
        serviceId,
        hostname: `${serviceId}.onion`,
        privateKey: response.fields.PrivateKey,
      }
    },
    async deleteOnion(serviceId) {
      if (!serviceId) return
      if (typeof serviceId !== 'string' || !/^[a-z2-7]{56}$/.test(serviceId)) {
        throw new Error('Tor hidden service ID is invalid.')
      }
      await send(`DEL_ONION ${serviceId}`)
    },
    async fetchDescriptor(serviceId) {
      if (typeof serviceId !== 'string' || !/^[a-z2-7]{56}$/.test(serviceId)) {
        throw new Error('Tor hidden service ID is invalid.')
      }
      await send(`HSFETCH ${serviceId}`)
    },
    close,
  }
}
