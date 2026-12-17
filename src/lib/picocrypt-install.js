import { findManagedBinary, installManagedBinary, selectRelease } from './managed-binary.js'

const PICOCRYPT = {
  name: 'picocrypt',
  label: 'Picocrypt',
  version: '1.49',
  baseUrl: 'https://github.com/Picocrypt/CLI/releases/download/1.49',
  assets: {
    x64: { asset: 'picocrypt-linux-amd64', size: 4_313_272, sha256: '9ecd432f96374944ae271b1a40cc21d844f6a6f7d6f115a3777338da3772a3e5' },
    arm64: { asset: 'picocrypt-linux-arm64', size: 4_128_952, sha256: 'bdbdee514a145d11940e6fa4fd1a783df2af02461f1dacc91d7654acdac31d1d' },
  },
}

export function getPicocryptRelease(options) {
  return selectRelease(PICOCRYPT, options)
}

export function findPicocryptBinary({ release = getPicocryptRelease(), ...options } = {}) {
  return findManagedBinary({ name: PICOCRYPT.name, label: PICOCRYPT.label, ...release }, options)
}

export function installPicocrypt(release, options) {
  return installManagedBinary({ name: PICOCRYPT.name, label: PICOCRYPT.label, ...release }, options)
}
