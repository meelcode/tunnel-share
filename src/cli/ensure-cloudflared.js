import { findCloudflaredBinary, getCloudflaredRelease, installCloudflared } from '../lib/cloudflared-install.js'
import { ensureBinary } from './ensure-binary.js'

export function ensureCloudflared({
  findCloudflared = findCloudflaredBinary,
  getRelease = getCloudflaredRelease,
  install = installCloudflared,
  log = console.log,
  onProgress,
  signal,
  tor,
} = {}) {
  return ensureBinary({ getRelease, find: findCloudflared, install, log, onProgress, signal, tor })
}
