import { parentPort, workerData } from 'node:worker_threads'
import { argon2id } from 'hash-wasm'

const key = Uint8Array.from(await argon2id(workerData))
parentPort.postMessage(key, [key.buffer])
