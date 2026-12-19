import { findManagedBinary, installManagedBinary, selectRelease } from './managed-binary.js'

const PICOCRYPT = {
  name: 'picocrypt',
  label: 'Picocrypt',
  version: '1.49',
  baseUrl: 'https://github.com/Picocrypt/CLI/releases/download/1.49',
  assets: {
    linux: {
      x64: { asset: 'picocrypt-linux-amd64', size: 4_313_272, sha256: '9ecd432f96374944ae271b1a40cc21d844f6a6f7d6f115a3777338da3772a3e5' },
      arm64: { asset: 'picocrypt-linux-arm64', size: 4_128_952, sha256: 'bdbdee514a145d11940e6fa4fd1a783df2af02461f1dacc91d7654acdac31d1d' },
    },
    win32: {
      x64: { asset: 'picocrypt-windows-amd64.exe', size: 4_540_928, sha256: 'f4849510fb7250582f5060c1b629a46477fad6794ba95607721109f75aff5665' },
      arm64: { asset: 'picocrypt-windows-arm64.exe', size: 4_178_944, sha256: '913a10a3722bb9129dc694d7276693fa9d6272aec9e168aa5e2a34fb70401c3a' },
    },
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
