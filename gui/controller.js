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
import { initialReceiverPackets, initialSenderPackets } from '../src/lib/packet-stats.js'
import { downloadVolume, probeDownload, publishReceivedFile, removeReceiveWorkspace } from '../src/lib/receive-file.js'
import { parseReceiveTarget } from '../src/lib/share-url.js'
import { normalizeTransport } from '../src/lib/transport.js'
import { isWindows } from '../src/lib/platform.js'
import { describeCleaningFailed } from '../src/lib/metadata/report.js'
import { createShareArchive, describeKeptFolders, finalizeEncryptedArchive, inspectShareSelection } from '../src/lib/share-selection.js'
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
  [/Tor-only link did not become reachable/i, 'The Tor-only link did not become reachable through Tor in time. Check your Tor connection and try again.'],
  [/Tor-only sharing is unavailable|Tor control|hidden service/i, 'Could not publish a Tor-only link. Check Tor and try again.'],
  [/Tor could not reach [^\s]*\.onion/i, 'Could not reach the Tor-only share through Tor. The link may have expired or the sender went offline.'],
  [/Tor could not connect|Tor exited|Could not start Tor/, 'Could not connect to the Tor network, even through bridges. Check your internet connection and try again.'],
  [/has not published the new tunnel hostname/, 'Cloudflare is not publishing new links right now. Try again and choose “Tor only”, or wait and retry later.'],
  [/Tor could not reach|did not become reachable through Tor|could not reach Cloudflare through Tor|did not create a tunnel/, 'Cloudflare did not answer through Tor in time. Try again in a minute.'],
  [/downloaded file failed its SHA-256/, 'The received file failed its integrity check and was deleted. Ask the sender for a new link.'],
  [/invalid SHA-256/, 'The server provided an invalid checksum, so the download was stopped.'],
  [/Tor connection timed out/i, 'The connection through Tor timed out. Try again in a minute.'],
  [/wrong password|incorrect password|password is incorrect/i, 'The password is incorrect. The encrypted file was kept; enter the password again to open it, no new link is needed.'],
  [/volume is damaged or modified|volume header is.*damaged|input volume is damaged|irrecoverably damaged/i, 'The encrypted volume is damaged or corrupted. Try Picocrypt recovery options; the encrypted file was kept.'],
  [/SHA-256/, 'A downloaded tool failed its integrity check, so it was not installed. Try again later.'],
  [/download failed with HTTP|fetch failed|ECONNRESET/i, 'Could not complete the download through Tor. Try again in a minute.'],
  [/ENOSPC|no space left|insufficient disk space/i, 'The disk is full. Free up some space and try again.'],
  [/output already exists/, 'An encrypted copy of this file already exists next to it. Remove it and try again.'],
]

const STAGES = { register: 'Registering', connect: 'Connecting', verify: 'Checking the link', publish: 'Publishing Tor service' }

function passwordHash(password, { paranoid, reedSolomon, deniability = false } = { paranoid: true, reedSolomon: true }) {
  return createHash('sha256')
    .update(`${password}\0${paranoid ? 'p' : '-'}${reedSolomon ? 'r' : '-'}${deniability ? 'd' : '-'}`)
    .digest('hex')
}

export function picocryptPreferences(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    paranoid: source.paranoid !== false,
    reedSolomon: source.reedSolomon !== false,
    deniability: source.deniability === true,
  }
}

export function picocryptDecryptPreferences(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    fixCorrupted: source.fixCorrupted === true,
    keepCorrupted: source.keepCorrupted === true,
  }
}

export function friendlyError(error) {
  const message = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.trim()
  const match = ERRORS.find(([pattern]) => pattern.test(message))
  return match?.[1] ?? error?.message ?? 'Something went wrong.'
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
  onError = () => {},
  resolvePath = resolveSharedFile,
  statFile = stat,
  sandboxCheck = requireSandbox,
  connectTor = useTor,
  ensureTunnel = ensureCloudflared,
  ensureEncryption = ensurePicocrypt,
  ensureDecryption = ensurePicocrypt,
  prepare = prepareSharedFile,
  inspectSelection = inspectShareSelection,
  makeArchive = createShareArchive,
  finalizeArchive = finalizeEncryptedArchive,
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
  let preparedBundle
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
  // Tor is shared with other tabs, so a cancelled transfer stops waiting for it
  // instead of relying on the connection being torn down.
  const connect = (options, signal) => new Promise((resolve, reject) => {
    const cancel = () => reject(new CancelledError('Cancelled.'))
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    Promise.resolve(connectTor(options)).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel))
  })
  const step = (name, state, detail) => emit({ type: 'step', step: name, state, ...(detail === undefined ? {} : { detail }) })
  const receiveStep = (name, state, detail) => emit({ type: 'receive-step', step: name, state, ...(detail === undefined ? {} : { detail }) })
  const exists = (file) => statFile(file).then(() => true, () => false)
  const samePreferences = (left, right) => left.paranoid === right.paranoid
    && left.reedSolomon === right.reedSolomon
    && left.deniability === right.deniability
  // A folder can outlive "Delete files" when it still holds symbolic links, so
  // check the packed files themselves before replacing their only copy.
  const originalsExist = async (bundle) => {
    for (const path of bundle.files ?? (bundle.selection.topLevel ?? []).map((item) => item.path)) {
      if (!await exists(path)) return false
    }
    return true
  }
  const prepareEncrypted = async (path, password, deleteOriginal, picocrypt, signal, preferences, onCleaningFailed) => {
    if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
    const hash = passwordHash(password, preferences)
    const previous = prepared?.input === path ? prepared : undefined
    if (prepared && !previous) prepared = undefined

    if (previous) {
      const outputExists = await exists(previous.output)
      if (previous.passwordHash === hash) {
        if (outputExists && (previous.deleteOriginal || !await exists(path))) return previous.output
        if (outputExists) await rm(previous.output, { force: true })
      } else {
        if (!await exists(path)) throw new Error('The original file was deleted; the existing encrypted copy uses a different password or Picocrypt options.')
        if (outputExists) await rm(previous.output, { force: true })
      }
      prepared = undefined
    }

    const output = await prepare(path, {
      useEncryption: true,
      deleteOriginal,
      ensure: async () => picocrypt,
      encrypt: (input, { binary }) => encrypt(input, {
        binary,
        password,
        signal,
        paranoid: preferences.paranoid,
        reedSolomon: preferences.reedSolomon,
        deniability: preferences.deniability,
      }),
      log: () => {},
      onCleaningFailed,
      signal,
      paranoid: preferences.paranoid,
      reedSolomon: preferences.reedSolomon,
      deniability: preferences.deniability,
    })
    prepared = { input: path, output, passwordHash: hash, deleteOriginal }
    return output
  }

  const tool = (ensure, tor, signal, report = step) => {
    let percent = -1
    return ensure({
      tor: typeof tor === 'function' ? tor : async () => tor,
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
    async inspect(input) {
      if (Array.isArray(input)) return inspectSelection(input)
      const resolved = await resolvePath(input)
      const { size } = await statFile(resolved)
      return { path: resolved, name: basename(resolved), size, sizeText: formatBytes(size), estimateText: estimateTransfer(size) }
    },

    async share({ path, paths, archive, password, deleteOriginal = false, ttlMinutes, transport: transportValue = 'cloudflare', picocrypt: picocryptValue }) {
      if (active) {
        emit({ type: 'error', message: 'Another transfer is already in progress.' })
        return
      }
      const controller = new AbortController()
      const signal = controller.signal
      const finish = begin(controller)
      let archiveWorkspace
      const warnings = []
      const warnCleaningFailed = (names) => {
        if (names?.length) warnings.push(describeCleaningFailed(names))
      }
      try {
        const transport = normalizeTransport(transportValue)
        const preferences = picocryptPreferences(picocryptValue)
        const compress = archive?.compress === true
        const inputKey = paths === undefined ? null : JSON.stringify(paths)
        let singlePath = path
        let bundle
        let reusedBundle
        if (inputKey !== null && preparedBundle?.inputKey === inputKey) {
          if (!await exists(preparedBundle.output)) {
            preparedBundle = undefined
          } else if (password && passwordHash(password, preferences) === preparedBundle.passwordHash && samePreferences(preferences, preparedBundle.preferences)) {
            reusedBundle = preparedBundle
            bundle = preparedBundle.selection
          } else if (!await originalsExist(preparedBundle)) {
            throw new Error('The original files were deleted; the existing encrypted archive uses a different password or Picocrypt options.')
          } else {
            await rm(preparedBundle.output, { force: true })
            preparedBundle = undefined
          }
        }
        if (!bundle && paths !== undefined) {
          const selection = await inspectSelection(paths)
          if (selection.kind === 'bundle') bundle = selection
          else singlePath = selection.path
        }
        if (!bundle && singlePath === undefined) throw new Error('Select at least one file or folder.')
        const sandbox = transport === 'cloudflare' ? sandboxCheck() : null
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tor', 'active')
        let torConnecting = true
        const tor = await connect({
          onProgress: ({ percent, bridges }) => {
            if (torConnecting) step('tor', 'active', `${bridges ? 'bridges ' : ''}${percent}%`)
          },
        }, signal)
        torConnecting = false
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tor', 'done', tor.bridges ? 'via bridges' : '')

        step('tools', 'active')
        const cloudflared = transport === 'cloudflare' ? await tool(ensureTunnel, tor, signal) : null
        const needsEncryption = Boolean(password) && (Boolean(bundle) || !singlePath.toLowerCase().endsWith('.pcv'))
        const picocrypt = needsEncryption ? await tool(ensureEncryption, tor, signal) : null
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')
        step('tools', 'done', transport === 'tor' ? 'Tor only' : '')

        let filePath
        if (bundle) {
          step('pack', 'active')
          let preparedArchive
          if (reusedBundle) {
            step('pack', 'done', reusedBundle.name)
            step('encrypt', 'active')
            step('encrypt', 'done', 'Already encrypted')
            filePath = reusedBundle.output
          } else {
            preparedArchive = await makeArchive(bundle, { compress, signal, encrypted: Boolean(password), deniability: Boolean(password) && preferences.deniability })
            archiveWorkspace = preparedArchive
            warnCleaningFailed(preparedArchive.cleaningFailed)
            step('pack', 'done', preparedArchive.name)
            if (signal.aborted) throw new CancelledError('Link creation cancelled.')
            if (password) {
              step('encrypt', 'active')
              const encryptedPath = await encrypt(preparedArchive.path, {
                binary: picocrypt,
                password,
                signal,
                paranoid: preferences.paranoid,
                reedSolomon: preferences.reedSolomon,
                deniability: preferences.deniability,
              })
              if (signal.aborted) throw new CancelledError('Link creation cancelled.')
              await preparedArchive.discardPlain?.().catch(() => {})
              if (deleteOriginal) {
                const saved = await finalizeArchive(preparedArchive, encryptedPath, { deleteOriginal: true })
                filePath = saved.filePath
                if (saved.keptFolders?.length) warnings.push(describeKeptFolders(saved.keptFolders))
                preparedBundle = {
                  inputKey,
                  selection: bundle,
                  files: preparedArchive.snapshots?.filter(({ kind }) => kind === 'file').map(({ path }) => path),
                  name: preparedArchive.name,
                  output: filePath,
                  passwordHash: passwordHash(password, preferences),
                  preferences,
                }
              } else {
                filePath = encryptedPath
              }
              step('encrypt', 'done')
            } else {
              filePath = preparedArchive.path
            }
          }
        } else if (password && !singlePath.toLowerCase().endsWith('.pcv')) {
          step('encrypt', 'active')
          filePath = await prepareEncrypted(singlePath, password, deleteOriginal, picocrypt, signal, preferences, warnCleaningFailed)
          step('encrypt', 'done')
        } else if (password) {
          filePath = singlePath
          step('encrypt', 'done', 'Already encrypted')
        } else {
          filePath = singlePath
          if (prepared?.input === singlePath && prepared.deleteOriginal && await exists(prepared.output)) {
            filePath = prepared.output
          }
        }
        if (signal.aborted) throw new CancelledError('Link creation cancelled.')

        step('connect', 'active')
        let startedAt
        let lastEmit = 0
        session = await startSession(filePath, {
          tor,
          cloudflared,
          sandbox,
          transport,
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
          onPackets: (packets) => emit({ type: 'packets', ...packets }),
        })
        if (signal.aborted) {
          await session.stop()
          throw new CancelledError('Link creation cancelled.')
        }
        step('connect', 'done', '')
        if (session.metadata?.failed) warnCleaningFailed([session.file.name])
        emit({
          type: 'ready',
          link: session.link,
          qr: renderQr(session.link),
          expiresAt: session.expiresAt,
          name: session.file.name,
          encrypted: filePath.toLowerCase().endsWith('.pcv'),
          transport,
          ...(warnings.length ? { warning: warnings.join(' ') } : {}),
        })
        session.downloadStarted.then(() => {
          startedAt = now()
          emit({ type: 'started', packets: initialSenderPackets(session.file.size) })
        })

        const outcome = describeOutcome(await session.outcome)
        if (outcome === 'delivered') emit({ type: 'progress', ratio: 1, text: 'Sent. Waiting until the last bytes reach the recipient…' })
        await session.closed
        emit({ type: 'finished', outcome })
      } catch (error) {
        if (session) await Promise.resolve(session.stop?.()).catch(() => {})
        if (signal.aborted || error.name === 'CancelledError' || error.code === 'TOR_CANCELLED') {
          emit({ type: 'cancelled' })
        } else {
          onError('share', error)
          emit({ type: 'error', message: friendlyError(error) })
        }
      } finally {
        try {
          await archiveWorkspace?.cleanup().catch((error) => onError('archive cleanup', error))
        } finally {
          finish()
          session = undefined
        }
      }
    },

    async receive({ url, password, downloadDirectory, picocrypt: picocryptValue }) {
      if (active) {
        emit({ type: 'receive-error', message: 'Another transfer is already in progress.' })
        return
      }
      const controller = new AbortController()
      const signal = controller.signal
      const finish = begin(controller)
      const decryptPreferences = picocryptDecryptPreferences(picocryptValue)
      const decryptOptions = {
        ...(decryptPreferences.fixCorrupted ? { fixCorrupted: true } : {}),
        ...(decryptPreferences.keepCorrupted ? { keepCorrupted: true } : {}),
      }
      let fetchImpl
      let received
      let decryptionComplete = false
      try {
        const target = parseTarget(url)
        if (signal.aborted) throw new CancelledError('Download cancelled.')

        receiveStep('tor', 'active')
        let torConnecting = true
        const tor = await connect({
          onProgress: ({ percent, bridges }) => {
            if (torConnecting) receiveStep('tor', 'active', `${bridges ? 'bridges ' : ''}${percent}%`)
          },
        }, signal)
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
        emit({ type: 'receive-packets', ...initialReceiverPackets(metadata.size) })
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
        try {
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
            onPackets: (packets) => emit({ type: 'receive-packets', ...packets }),
          })
        } finally {
          // Close the Tor HTTP connection as soon as the body is written so a
          // Tor-only sender can finish before decryption and publishing.
          if (fetchImpl) {
            await fetchImpl.close().catch(() => {})
            fetchImpl = undefined
          }
        }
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
          contentPath = await decrypt(received.volumePath, { binary: picocrypt, password, signal, ...decryptOptions })
          decryptionComplete = true
          size = (await statFile(contentPath)).size
          receiveStep('decrypt', 'done')
          name = received.name.slice(0, -4)
          if (signal.aborted) throw new CancelledError('Download cancelled.')
        } else {
          decryptionComplete = true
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
          onError('receive', error)
          const phase = decryptionComplete ? 'save' : 'decrypt'
          emit({
            type: 'receive-error',
            message: friendlyError(error),
            ...(keptPath === undefined ? {} : { keptPath }),
            ...kept,
            ...(received ? { phase } : {}),
          })
        }
      } finally {
        if (fetchImpl) await fetchImpl.close().catch(() => {})
        finish()
      }
    },

    async inspectVolume(input) {
      const path = await resolvePath(input)
      if (!path.toLowerCase().endsWith('.pcv')) throw new Error('Choose an encrypted file that ends with .pcv.')
      const { size } = await statFile(path)
      return { path, name: basename(path), sizeText: formatBytes(size) }
    },

    async decryptLocal({ path, password, picocrypt: picocryptValue }) {
      if (active) {
        emit({ type: 'decrypt-error', message: 'Another transfer is already in progress.' })
        return
      }
      const controller = new AbortController()
      const signal = controller.signal
      const finish = begin(controller)
      const { fixCorrupted, keepCorrupted } = picocryptDecryptPreferences(picocryptValue)
      try {
        const volume = await resolvePath(path)
        if (!volume.toLowerCase().endsWith('.pcv')) throw new Error('Choose an encrypted file that ends with .pcv.')
        if (!password) throw new Error('Enter the Picocrypt password.')
        if (signal.aborted) throw new CancelledError('Decryption cancelled.')
        receiveStep('tools', 'active')
        // Tor is needed only when Picocrypt still has to be downloaded.
        const picocrypt = await tool(ensureDecryption, () => connect({}, signal), signal, receiveStep)
        if (signal.aborted) throw new CancelledError('Decryption cancelled.')
        receiveStep('tools', 'done', '')
        receiveStep('decrypt', 'active')
        const output = await decrypt(volume, {
          binary: picocrypt,
          password,
          signal,
          ...(fixCorrupted ? { fixCorrupted: true } : {}),
          ...(keepCorrupted ? { keepCorrupted: true } : {}),
        })
        receiveStep('decrypt', 'done')
        emit({ type: 'decrypted', path: output, name: basename(output), sizeText: formatBytes((await statFile(output)).size) })
      } catch (error) {
        if (signal.aborted || error.name === 'CancelledError' || error.code === 'TOR_CANCELLED') emit({ type: 'decrypt-cancelled' })
        else {
          onError('decrypt', error)
          const message = /output already exists/.test(error.message)
            ? `${basename(path).slice(0, -4)} already exists in this folder. Move or rename it, then try again.`
            : friendlyError(error)
          emit({ type: 'decrypt-error', message })
        }
      } finally {
        finish()
      }
    },

    isBusy: () => Boolean(active),

    async stop() {
      if (session) return session.stop()
      const done = activeDone
      active?.abort(new CancelledError('Cancelled.'))
      await stopTorSession().catch(() => {})
      await done
    },
  }
}
