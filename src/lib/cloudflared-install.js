import { findManagedBinary, installManagedBinary, selectRelease } from './managed-binary.js'

const CLOUDFLARED = {
  name: 'cloudflared',
  label: 'cloudflared',
  version: '2026.10.0',
  baseUrl: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.0',
  assets: {
    linux: {
      x64: { asset: 'cloudflared-linux-amd64', size: 40_129_756, sha256: 'd33ff2d14475178d2012c2c56beba87389ac5ded27649519f198a7d3134a99db' },
      arm64: { asset: 'cloudflared-linux-arm64', size: 37_687_584, sha256: 'e6422b9d4f72d3194bc5a38676f13667c06666523217b842a877d72a80b5ac08' },
      arm: { asset: 'cloudflared-linux-armhf', size: 36_517_176, sha256: '236afbc341625f5af0a8c461577d9da8aa66e3fd123a5b34e801d18a8a5a4d95' },
      ia32: { asset: 'cloudflared-linux-386', size: 37_429_396, sha256: 'f6fbd789e6ce9c824d4d560cbbfad2753d55ce398ece16b4c9fbf17271dceab3' },
    },
    win32: {
      x64: { asset: 'cloudflared-windows-amd64.exe', size: 55_365_048, sha256: '86aee4017b26625cee8484c113558f48effa4cd47f7aa05fcf425604e5d2b23c' },
    },
  },
}

export function getCloudflaredRelease(options) {
  return selectRelease(CLOUDFLARED, options)
}

export function findCloudflaredBinary({ release = getCloudflaredRelease(), ...options } = {}) {
  return findManagedBinary(release, options)
}

export function installCloudflared(release, options) {
  return installManagedBinary(release, options)
}
