import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export async function queuedBytes(ports, { read = readFile } = {}) {
  let total = 0
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const table = await read(file, 'utf8').catch(() => '')
    for (const line of table.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (fields.length < 5) continue
      const local = parseInt(fields[1].split(':')[1], 16)
      const remote = parseInt(fields[2].split(':')[1], 16)
      if (!ports.has(local) && !ports.has(remote)) continue
      const [transmit, receive] = fields[4].split(':').map((value) => parseInt(value, 16))
      total += transmit + receive
    }
  }
  return total
}

export async function waitForFlush(ports, {
  quietMs = 3_000,
  timeoutMs = 120_000,
  intervalMs = 500,
  measure = queuedBytes,
  now = Date.now,
} = {}) {
  const deadline = now() + timeoutMs
  let emptySince
  while (now() < deadline) {
    if (await measure(ports) === 0) {
      emptySince ??= now()
      if (now() - emptySince >= quietMs) return true
    } else {
      emptySince = undefined
    }
    await delay(intervalMs)
  }
  return false
}
