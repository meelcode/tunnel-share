import { formatBytes } from '../lib/format-bytes.js'

const WIDTH = 24

export function createProgress(total, { stream = process.stdout, now = Date.now, intervalMs = 100 } = {}) {
  const started = now()
  let renderedAt
  let rendered = false

  return {
    update(bytes) {
      if (!stream.isTTY || (now() - renderedAt < intervalMs && bytes < total)) return
      renderedAt = now()
      rendered = true
      stream.write(`\r${renderLine(bytes, total, (renderedAt - started) / 1_000)}\x1b[K`)
    },
    done() {
      if (rendered) stream.write('\n')
      rendered = false
    },
  }
}

export function renderLine(bytes, total, elapsedSeconds) {
  const { ratio, rate, eta } = transferStats(bytes, total, elapsedSeconds)
  const filled = Math.round(ratio * WIDTH)
  return `[${'█'.repeat(filled)}${'░'.repeat(WIDTH - filled)}] ${Math.floor(ratio * 100)}%  `
    + `${formatBytes(bytes)} / ${formatBytes(total)}  ${formatBytes(rate)}/s  ETA ${formatDuration(eta)}`
}

export function transferStats(bytes, total, elapsedSeconds) {
  const ratio = total > 0 ? Math.min(bytes / total, 1) : 1
  const rate = elapsedSeconds > 0 ? bytes / elapsedSeconds : 0
  const eta = rate > 0 ? Math.ceil((total - bytes) / rate) : 0
  return { ratio, rate, eta }
}

export function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}
