import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { CancelledError } from '../lib/cancelled-error.js'
import { connectTorControl } from '../lib/tor-control.js'

export async function startHiddenService({
  tor,
  targetPort,
  virtualPort = 80,
  signal,
  readCookie = readFile,
  connectControl = connectTorControl,
  attempts = 50,
  retryDelayMs = 100,
} = {}) {
  if (!(Number.isInteger(targetPort) && targetPort > 0)) {
    throw new Error('Tor-only sharing needs a local file server port.')
  }
  const controlInfo = tor?.control
  if (!controlInfo?.port || !controlInfo?.cookieFile) {
    throw new Error('Tor-only sharing is unavailable: Tor control port is missing.')
  }

  let cookie
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
    try {
      cookie = await readCookie(controlInfo.cookieFile)
      if (cookie?.length) break
    } catch (error) {
      lastError = error
    }
    try {
      await delay(retryDelayMs, undefined, { signal })
    } catch {
      throw new CancelledError('Link creation cancelled.')
    }
  }
  if (!cookie?.length) {
    throw new Error(`Could not read the Tor control cookie${lastError ? `: ${lastError.message}` : '.'}`)
  }

  let control
  try {
    control = await connectControl({
      host: controlInfo.host ?? '127.0.0.1',
      port: controlInfo.port,
      cookie,
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error.code === 'TOR_CANCELLED') throw new CancelledError('Link creation cancelled.')
    throw new Error(`Tor control connection failed: ${error.message}`)
  }

  try {
    const onion = await control.addOnion({ virtualPort, targetHost: '127.0.0.1', targetPort })
    let closing
    return {
      serviceId: onion.serviceId,
      hostname: onion.hostname,
      ...(control.closed ? { closed: control.closed } : {}),
      close: () => closing ??= (async () => {
        try {
          await control.deleteOnion(onion.serviceId)
        } catch {
          // Closing the control connection also removes the ephemeral service.
        } finally {
          control.close()
        }
      })(),
    }
  } catch (error) {
    control.close()
    if (signal?.aborted || error.code === 'TOR_CANCELLED') throw new CancelledError('Link creation cancelled.')
    if (/Tor control/.test(error.message ?? '')) throw error
    throw new Error(`Tor control: ${error.message}`)
  }
}
