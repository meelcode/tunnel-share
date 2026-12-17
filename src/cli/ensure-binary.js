import { useTor } from '../core/tor-session.js'
import { CancelledError } from '../lib/cancelled-error.js'
import { formatBytes } from '../lib/format-bytes.js'

export async function ensureBinary({ getRelease, find, install, log = console.log, onProgress, signal, tor = useTor }) {
  if (signal?.aborted) throw new CancelledError('Download cancelled.')
  const release = getRelease()
  const existing = await find({ release })
  if (existing) return existing

  log(`\nDownloading ${release.label} ${release.version} (${formatBytes(release.size)}) through Tor…`)
  const fetchImpl = (await tor()).fetch('downloads')
  try {
    const downloadSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(600_000)]) : undefined
    const binary = await install(release, { onProgress, fetchImpl, signal: downloadSignal })
    log(`${release.label} installed and verified.`)
    return binary
  } finally {
    fetchImpl.close()
  }
}
