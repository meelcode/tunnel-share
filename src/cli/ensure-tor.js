import { findTorBinary } from '../lib/tor-install.js'
import { isWindows } from '../lib/platform.js'

export async function ensureTor({ findTor = findTorBinary } = {}) {
  const binary = await findTor()
  if (!binary) {
    throw new Error(isWindows()
      ? 'Tor is not installed. Reinstall Tunnel Share with the Windows installer.'
      : 'Tor is not installed. Install the tor package from your distribution, or run ./install.sh if using the source installer.')
  }
  return binary
}
