import { findPicocryptBinary, getPicocryptRelease, installPicocrypt } from '../lib/picocrypt-install.js'
import { ensureBinary } from './ensure-binary.js'

export function ensurePicocrypt({
  findPicocrypt = findPicocryptBinary,
  getRelease = getPicocryptRelease,
  install = installPicocrypt,
  log = console.log,
  onProgress,
  signal,
  tor,
} = {}) {
  return ensureBinary({ getRelease, find: findPicocrypt, install, log, onProgress, signal, tor })
}
