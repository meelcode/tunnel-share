const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export function formatBytes(bytes) {
  if (!(bytes > 0)) return `0 ${UNITS[0]}`

  let unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1)
  if (unit < UNITS.length - 1 && Math.round(bytes / 1024 ** unit * 10) >= 10_240) unit += 1
  const value = bytes / 1024 ** unit

  return `${value.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${UNITS[unit]}`
}
