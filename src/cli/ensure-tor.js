import { findTorBinary } from '../lib/tor-install.js'

export async function ensureTor({ findTor = findTorBinary } = {}) {
  const binary = await findTor()
  if (!binary) throw new Error('Tor is not installed. Install the tor package from your distribution, or run ./install.sh if using the source installer.')
  return binary
}
