const DEFAULT_RATE = 1_000_000

export function estimateTransfer(bytes, { bytesPerSecond = DEFAULT_RATE } = {}) {
  if (!(bytes > 0) || !(bytesPerSecond > 0)) return 'under a minute'
  const seconds = Math.ceil(bytes / bytesPerSecond)
  if (seconds < 60) return 'under a minute'

  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? '' : 's'}`

  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  if (!remainder) return `about ${hours} hour${hours === 1 ? '' : 's'}`
  return `about ${hours} hour${hours === 1 ? '' : 's'} ${remainder} minute${remainder === 1 ? '' : 's'}`
}
