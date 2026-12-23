import { Worker } from 'node:worker_threads'
import { CancelledError } from './cancelled-error.js'

const ENTRY = new URL('./argon2-worker.js', import.meta.url)

/**
 * Argon2id with 1 GiB of memory blocks its thread for seconds. Running it in a
 * worker keeps the desktop app responsive and lets Cancel stop it at once.
 */
export function argon2idInWorker(options, { signal, createWorker = (data) => new Worker(ENTRY, { workerData: data }) } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError('Operation cancelled.'))
    const worker = createWorker(options)
    let settled = false
    const finish = (complete, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      worker.terminate()
      complete(value)
    }
    const onAbort = () => finish(reject, new CancelledError('Operation cancelled.'))
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (key) => finish(resolve, key))
    worker.once('error', (error) => finish(reject, error))
    worker.once('exit', (code) => finish(reject, new Error(`Key derivation stopped unexpectedly (exit code ${code}).`)))
  })
}
