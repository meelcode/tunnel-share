import { totalmem } from 'node:os'
import { ensureCloudflared } from '../src/cli/ensure-cloudflared.js'
import { ensurePicocrypt } from '../src/cli/ensure-picocrypt.js'
import { CancelledError } from '../src/lib/cancelled-error.js'
import { decryptWithPicocrypt, encryptWithPicocrypt } from '../src/lib/picocrypt.js'
import { createController } from './controller.js'

/** Picocrypt needs about 1 GB of memory per run, so parallel tabs take turns. */
export function picocryptLimit(memory = totalmem()) {
  return Math.min(3, Math.max(1, Math.floor(memory / 4e9)))
}

/** Runs at most `limit` tasks at once; the others wait in order and can be cancelled. */
export function createQueue(limit) {
  let running = 0
  const waiting = []
  const acquire = (signal, onWait) => {
    if (signal?.aborted) return Promise.reject(new CancelledError('Cancelled.'))
    if (running < limit) {
      running += 1
      return Promise.resolve(false)
    }
    onWait?.()
    return new Promise((resolve, reject) => {
      const cancel = () => {
        waiting.splice(waiting.indexOf(start), 1)
        reject(new CancelledError('Cancelled.'))
      }
      const start = () => {
        signal?.removeEventListener('abort', cancel)
        resolve(true)
      }
      signal?.addEventListener('abort', cancel, { once: true })
      waiting.push(start)
    })
  }
  return async (task, { signal, onWait, onStart } = {}) => {
    if (await acquire(signal, onWait)) onStart?.()
    try {
      return await task()
    } finally {
      // A finished task hands its slot to the next one in line.
      const next = waiting.shift()
      if (next) next()
      else running -= 1
    }
  }
}

/** One controller per tab. Tabs run independently but share a single Tor process. */
export function createTabs({
  emit,
  onError = () => {},
  torStatus,
  stopTor,
  create = createController,
  encrypt = encryptWithPicocrypt,
  decrypt = decryptWithPicocrypt,
  ensureTunnel = ensureCloudflared,
  ensurePassword = ensurePicocrypt,
  limit = picocryptLimit(),
}) {
  const tabs = new Map()
  const queue = createQueue(limit)
  // The second tab finds the tool that the first one has just downloaded.
  const downloads = createQueue(1)
  const oneAtATime = (ensure) => (options) => downloads(() => ensure(options), { signal: options.signal })

  const open = (id) => {
    // A closed tab can still be finishing its cleanup; nobody listens to it.
    const report = (event) => {
      if (tabs.get(id) === controller) emit(id, event)
    }
    const queued = (run, step) => (path, options) => queue(() => run(path, options), {
      signal: options.signal,
      onWait: () => report({ ...step, state: 'active', detail: 'Waiting for another tab' }),
      onStart: () => report({ ...step, state: 'active' }),
    })
    const controller = create({
      emit: report,
      onError: (context, error) => onError(id, context, error),
      ensureTunnel: oneAtATime(ensureTunnel),
      ensureEncryption: oneAtATime(ensurePassword),
      ensureDecryption: oneAtATime(ensurePassword),
      encrypt: queued(encrypt, { type: 'step', step: 'encrypt' }),
      decrypt: queued(decrypt, { type: 'receive-step', step: 'decrypt' }),
      // A cancelled tab may only interrupt Tor while it is still connecting and
      // no other tab is waiting for it.
      stopTorSession: async () => {
        const shared = [...tabs].some(([other, tab]) => other !== id && tab.isBusy())
        if (!shared && torStatus().state === 'connecting') await stopTor()
      },
    })
    tabs.set(id, controller)
    return controller
  }

  return {
    get(id) {
      if (typeof id !== 'string' || !id) throw new Error('Unknown tab.')
      return tabs.get(id) ?? open(id)
    },
    async stop(id) {
      await tabs.get(id)?.stop()
    },
    async close(id) {
      await tabs.get(id)?.stop()
      tabs.delete(id)
    },
    list: () => [...tabs].map(([id, tab]) => ({ id, busy: tab.isBusy() })),
    async stopAll() {
      await Promise.allSettled([...tabs.values()].map((tab) => tab.stop()))
    },
  }
}
