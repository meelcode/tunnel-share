export const DEFAULT_TRANSPORT = 'cloudflare'
export const TRANSPORTS = Object.freeze(['cloudflare', 'tor'])

export function normalizeTransport(value = DEFAULT_TRANSPORT) {
  if (value === undefined || value === null || value === '') return DEFAULT_TRANSPORT
  if (value === 'cloudflare' || value === 'tor') return value
  throw new Error('Transport must be either "cloudflare" or "tor".')
}
