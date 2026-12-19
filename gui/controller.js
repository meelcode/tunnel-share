import { createHash } from 'node:crypto'
import { rm, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { renderSVG } from 'uqr'
import { ensureCloudflared } from '../src/cli/ensure-cloudflared.js'
import { ensurePicocrypt } from '../src/cli/ensure-picocrypt.js'
import { prepareSharedFile } from '../src/cli/prepare-file.js'
import { formatDuration, transferStats } from '../src/cli/progress.js'
import { startShareSession } from '../src/core/share-session.js'
import { stopTor, useTor } from '../src/core/tor-session.js'
import { CancelledError } from '../src/lib/cancelled-error.js'
import { resolveSharedFile } from '../src/lib/file-path.js'
import { estimateTransfer } from '../src/lib/estimate.js'
import { formatBytes } from '../src/lib/format-bytes.js'
import { decryptWithPicocrypt, encryptWithPicocrypt } from '../src/lib/picocrypt.js'
import { downloadVolume, probeDownload, publishReceivedFile, removeReceiveWorkspace } from '../src/lib/receive-file.js'
import { parseReceiveTarget } from '../src/lib/share-url.js'
import { isWindows } from '../src/lib/platform.js'
import { requireSandbox } from '../src/server/sandbox.js'

const SANDBOX_ERROR = isWindows()
  ? 'Sharing needs the Tunnel Share Windows Firewall rule that blocks cloudflared.exe from non-loopback connections. Reinstall Tunnel Share with the Windows installer (it creates the rule), then try again.'
  : 'Sharing needs bubblewrap and unprivileged user namespaces to keep cloudflared off the open internet. On Ubuntu 24.04 AppArmor may block them; install bubblewrap, allow user namespaces for /usr/bin/bwrap, and try again.'
const TOR_MISSING_ERROR = isWindows()
  ? 'Tor is not installed. Reinstall Tunnel Share with the Windows installer.'
  : 'Tor is not installed. Install the tor package from your distribution, or run the installer if using the source installer.'

const ERRORS = [
  [/cannot be isolated from the network/, SANDBOX_ERROR],
  [/Network isolation for cloudflared failed/, 'cloudflared could not be isolated from the network, so sharing was stopped to prevent leaks.'],
  [/Tor is not installed/, TOR_MISSING_ERROR],
  [/Tor could not connect|Tor exited|Could not start Tor/, 'Could not connect to the Tor network, even through bridges. Check your internet connection and try again.'],
  [/Tor could not reach|did not become reachable through Tor|could not reach Cloudflare through Tor|did not create a tunnel/, 'Cloudflare did not answer through Tor in time. Try again in a minute.'],
  [/downloaded file failed its SHA-256/, 'The received file failed its integrity check and was deleted. Ask the sender for a new link.'],
  [/invalid SHA-256/, 'The server provided an invalid checksum, so the download was stopped.'],
  [/wrong password|incorrect password|password is incorrect/i, 'The password is incorrect. The encrypted file was kept; decrypt it later with tunnel-share decrypt.'],
  [/SHA-256/, 'A downloaded tool failed its integrity check, so it was not installed. Try again later.'],
  [/download failed with HTTP|fetch failed|ECONNRESET/i, 'Could not complete the download through Tor. Try again in a minute.'],
  [/output already exists/, 'An encrypted copy of this file already exists next to it. Remove it and try again.'],
]

const STAGES = { register: 'Registering', connect: 'Connecting', verify: 'Checking the link' }

function passwordHash(password) {
  return createHash('sha256').update(password).digest('hex')
}

export function friendlyError(error) {
  const match = ERRORS.find(([pattern]) => pattern.test(error.message))
  return match?.[1] ?? error.message
}

export function describeOutcome(result) {
  if (result.type === 'downloaded') return result.completed ? 'delivered' : 'interrupted'
  if (result.type === 'timeout') return 'expired'
  if (result.type === 'tor') return 'tor'
  if (result.type === 'tunnel') return 'lost'
  return 'stopped'
}

export function createController({
  emit,
  resolvePath = resolveSharedFile,
  statFile = stat,
  sandboxCheck = requireSandbox,
  connectTor = useTor,
  ensureTunnel = ensureCloudflared,
  ensureEncryption = ensurePicocrypt,
  ensureDecryption = ensurePicocrypt,
  prepare = prepareSharedFile,
  encrypt = encryptWithPicocrypt,
  decrypt = decryptWithPicocrypt,
  download = downloadVolume,
  probe = probeDownload,
  publish = publishReceivedFile,
  removeWorkspace = removeReceiveWorkspace,
  parseTarget = parseReceiveTarget,
  startSession = startShareSession,
  stopTorSession = stopTor,
  renderQr = (text) => renderSVG(text, { border: 2, pixelSize: 4 }),
  now = Date.now,
}) {
  let session
  let prepared
  let active
  let activeDone

  const begin = (controller) => {
    active = controller
    let finish
    activeDone = new Promise((resolve) => { finish = resolve })
    return () => {
      if (active === controller) {
        active = undefined
        activeDone = undefined
      }
      finish()
    }
  }
  const step = (name, state, detail) => emit({ type: 'step', step: name, state, ...(detail === undefined ? {} : { detail }) })
  const receiveStep = (name, state, detail) => emit({ type: 'receive-step', step: name, state, ...(detail === undefined ? {} : { detail }) })
  const exists = (file) => statFile(file).then(() => true, () => false)
  const prepareEncrypted = async (path, password, deleteOriginal, picocrypt, signal) => {
    if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
    const hash = passwordHash(password)
    const previous = prepared?.input === path ? prepared : undefined
    if (prepared && !previous) prepared = undefined

    if (previous) {
      const outputExists = await exists(previous.output)
      if (previous.passwordHash === hash) {
        if (outputExists && (previous.deleteOriginal || !await exists(path))) return previous.output
        if (outputExists) await rm(previous.output, { force: true })
      } else {
        if (!await exists(path)) throw new Error('The original file was deleted; the existing encrypted copy uses a different password.')
        if (outputExists) await rm(previous.output, { force: true })
      }
      prepared = undefined
    }

    const output = await prepare(path, {
      useEncryption: true,
      deleteOriginal,
      ensure: async () => picocrypt,
      encrypt: (input, { binary }) => encrypt(input, { binary, password, signal }),
      log: () => {},
      signal,
    })
    prepared = { input: path, output, passwordHash: hash, deleteOriginal }
    return output
  }

  const tool = (ensure, tor, signal, report = step) => {
    let percent = -1
    return ensure({
      tor: async () => tor,
      signal,
      log: () => report('tools', 'active', 'Downloading'),
      onProgress: (bytes, total) => {
        if (Math.floor(bytes / total * 100) === percent) return
        percent = Math.floor(bytes / total * 100)
        report('tools', 'active', `${percent}%`)
      },
    })
  }

  return {
    async inspect(path) {
      const resolved = await resolvePath(path)
      const { size } = await statFile(resolved)
      return { path: resolved, name: basename(resolved), size, sizeText: formatBytes(size), estimateText: estimateTransfer(size) }
    },

    async share({ path, password, deleteOriginal = false, ttlMinutes }) {
      const controller = new AbortController()
      const signal = controller.signal
      const finish = begin(controller)
      try {
        const sandbox = sandboxCheck()
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tor', 'active')
        let torConnecting = true
        const tor = await connectTor({
          onProgress: ({ percent, bridges }) => {
            if (torConnecting) step('tor', 'active', `${bridges ? 'bridges ' : ''}${percent}%`)
          },
        })
        torConnecting = false
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tor', 'done', tor.bridges ? 'via bridges' : '')

        step('tools', 'active')
        const cloudflared = await tool(ensureTunnel, tor, signal)
        const picocrypt = password ? await tool(ensureEncryption, tor, signal) : null
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tools', 'done', '')

        let filePath = path
        if (password && !path.toLowerCase().endsWith('.pcv')) {
          step('encrypt', 'active')
          filePath = await prepareEncrypted(path, password, deleteOriginal, picocrypt, signal)
          step('encrypt', 'done')
        } else if (password) {
          step('encrypt', 'done', 'Already encrypted')
        } else if (prepared?.input === path && prepared.deleteOriginal && await exists(prepared.output)) {
          filePath = prepared.output
        }
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')

        step('connect', 'active')
        let startedAt
        let lastEmit = 0
        session = await startSession(filePath, {
          tor,
          cloudflared,
          sandbox,
          ttlMinutes,
          signal,
          onStage: (stage) => step('connect', 'active', STAGES[stage] ?? ''),
          onProgress: (bytes, total) => {
            if (bytes < total && now() - lastEmit < 100) return
            lastEmit = now()
            const { ratio, rate, eta } = transferStats(bytes, total, (now() - startedAt) / 1_000)
            emit({
              type: 'progress',
              ratio,
              text: `${formatBytes(bytes)} of ${formatBytes(total)} · ${formatBytes(rate)}/s · ${formatDuration(eta)} left`,
            })
          },
        })
        if (signal.aborted) {
          await session.stop()
          throw new CancelledError('Link creation cancelled.')
        }
        step('connect', 'done', '')
        emit({
          type: 'ready',
          link: session.link,
          qr: renderQr(session.link),
          expiresAt: session.expiresAt,
          name: session.file.name,
          encrypted: filePath.toLowerCase().endsWith('.pcv'),
        })
        session.downloadStarted.then(() => {
          startedAt = now()
          emit({ type: 'started' })
        })

        const outcome = describeOutcome(await session.outcome)
        if (outcome === 'delivered') emit({ type: 'progress', ratio: 1, text: 'Sent. Waiting until the last bytes reach the recipient…' })
        await session.closed
        emit({ type: 'finished', outcome })
      } catch (error) {
        if (signal.aborted || error.name === 'CancelledError' || error.code === 'TOR_CANCELLED') {
          emit({ type: 'cancelled' })
        } else {
          emit({ type: 'error', message: friendlyError(error) })
        }
      } finally {
        finish()
        session = undefined
      }
    },

    async receive({ url, password, downloadDirectory }) {
      const controller = new AbortController()
      const signal = controller.signal
      const finish = begin(controller)
      let fetchImpl
      let received
      try {
        const target = parseTarget(url)
        if (signal.aborted) throw new CancelledError('Download cancelled.')

        receiveStep('tor', 'active')
        let torConnecting = true
        const tor = await connectTor({
          onProgress: ({ percent, bridges }) => {
            if (torConnecting) receiveStep('tor', 'active', `${bridges ? 'bridges ' : ''}${percent}%`)
          },
        })
        torConnecting = false
        if (signal.aborted) throw new CancelledError('Download cancelled.')
        receiveStep('tor', 'done', tor.bridges ? 'via bridges' : '')

        fetchImpl = tor.fetch('receive')
        receiveStep('metadata', 'active')
        const metadata = await probe(target.downloadUrl, {
          fetchImpl,
          downloadDirectory,
          expectEncrypted: false,
          signal,
        })
        if (signal.aborted) throw new CancelledError('Download cancelled.')
        receiveStep('metadata', 'done', `${metadata.name} · ${formatBytes(metadata.size)}`)
        emit({
          type: 'receive-file',
          name: metadata.name,
          sizeText: formatBytes(metadata.size),
          encrypted: metadata.encrypted,
        })
        if (metadata.encrypted && !password) {
          emit({ type: 'receive-password', name: metadata.name, sizeText: formatBytes(metadata.size) })
          return
        }

        let picocrypt
        if (metadata.encrypted) {
          receiveStep('tools', 'active')
          picocrypt = await tool(ensureDecryption, tor, signal, receiveStep)
          if (signal.aborted) throw new CancelledError('Download cancelled.')
          receiveStep('tools', 'done', '')
        } else {
          receiveStep('tools', 'done', 'Not needed')
        }

        receiveStep('download', 'active')
        let startedAt
        let lastEmit = 0
        received = await download(target.downloadUrl, {
          fetchImpl,
          downloadDirectory,
          expectEncrypted: false,
          signal,
          onProgress: (bytes, total) => {
            startedAt ??= now()
            if (bytes < total && now() - lastEmit < 100) return
            lastEmit = now()
            const { ratio, rate, eta } = transferStats(bytes, total, (now() - startedAt) / 1_000)
            emit({
              type: 'receive-progress',
              ratio,
              text: `${formatBytes(bytes)} of ${formatBytes(total)} · ${formatBytes(rate)}/s · ${formatDuration(eta)} left`,
            })
          },
        })
        if (signal.aborted) throw new CancelledError('Download cancelled.')
        receiveStep('download', 'done', received.verified ? 'SHA-256 verified' : '')

        let contentPath = received.volumePath
        let name = received.name
        let size = received.size
        if (received.encrypted) {
          if (!picocrypt) {
            receiveStep('tools', 'active')
            picocrypt = await tool(ensureDecryption, tor, signal, receiveStep)
            if (signal.aborted) throw new CancelledError('Download cancelled.')
            receiveStep('tools', 'done', '')
          }
          receiveStep('decrypt', 'active')
          contentPath = await decrypt(received.volumePath, { binary: picocrypt, password, signal })
          size = (await statFile(contentPath)).size
          receiveStep('decrypt', 'done')
          name = received.name.slice(0, -4)
          if (signal.aborted) throw new CancelledError('Download cancelled.')
        } else {
          receiveStep('decrypt', 'done', 'Not encrypted')
        }

        receiveStep('save', 'active')
        const destination = await publish(contentPath, name, received.downloadDirectory ?? downloadDirectory)
        const result = {
          path: destination,
          name,
          sizeText: formatBytes(size),
          sha256: received.sha256,
          verified: received.verified,
          encrypted: received.encrypted,
        }
        await removeWorkspace(received.workspace).catch(() => {})
        received = undefined
        receiveStep('save', 'done')
        emit({ type: 'received', ...result })
      } catch (error) {
        let keptPath
        if (received) {
          try {
            keptPath = await publish(received.volumePath, received.name, received.downloadDirectory ?? downloadDirectory)
            await removeWorkspace(received.workspace).catch(() => {})
          } catch {
            keptPath = received.volumePath
          }
        }
        const kept = received && keptPath !== undefined ? { encrypted: received.encrypted } : {}
        if (signal.aborted || error.name === 'CancelledError' || error.code === 'TOR_CANCELLED') {
          emit({ type: 'receive-cancelled', ...(keptPath === undefined ? {} : { keptPath }), ...kept })
        } else {
          emit({ type: 'receive-error', message: friendlyError(error), ...(keptPath === undefined ? {} : { keptPath }), ...kept })
        }
      } finally {
        if (fetchImpl) await fetchImpl.close().catch(() => {})
        finish()
      }
    },

    async stop() {
      if (session) return session.stop()
      const done = activeDone
      active?.abort(new CancelledError('Cancelled.'))
      await stopTorSession().catch(() => {})
      await done
    },
  }
}
