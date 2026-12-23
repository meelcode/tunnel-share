import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CancelledError } from './cancelled-error.js'
import { formatBytes } from './format-bytes.js'
import { hashFile } from './hash-file.js'
import { PACKET_SIZE, createPacketCounter, createPacketizer, receiverPackets } from './packet-stats.js'
import { MINIMUM_VOLUME_SIZE } from './picocrypt-format.js'
import { isWindows } from './platform.js'

const MAX_VOLUME_SIZE = 1024 ** 4
const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000
const DISK_RESERVE_BYTES = 512 * 1024 ** 2
const STALE_WORKSPACE_MS = 60 * 60 * 1_000

const WORKSPACE_PREFIX = '.tunnel-share-'
const COMPLETE_MARKER = '.tunnel-share-complete'

export async function downloadVolume(url, {
  fetchImpl,
  downloadDirectory,
  connectTimeoutMs = 90_000,
  idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
  maxVolumeSize = MAX_VOLUME_SIZE,
  diskReserveBytes = DISK_RESERVE_BYTES,
  getAvailableBytes = availableBytes,
  expectEncrypted = true,
  confirm,
  onProgress = () => {},
  onPackets = () => {},
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Download cancelled.')
  const destination = downloadDirectory ?? await getDownloadDirectory()
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const workspace = await mkdtemp(join(destination, WORKSPACE_PREFIX))
  const controller = new AbortController()
  const onSignal = () => controller.abort(new CancelledError('Download cancelled.'))
  const onExternalAbort = () => controller.abort(signal.reason ?? new CancelledError('Download cancelled.'))
  const externalSignal = signal
  let timeout = abortAfter(controller, connectTimeoutMs, 'Download connection timed out.')
  let response

  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const onBreak = process.platform === 'win32' ? onSignal : null
  if (onBreak) process.once('SIGBREAK', onBreak)
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  if (externalSignal?.aborted) controller.abort(externalSignal.reason ?? new CancelledError('Download cancelled.'))
  try {
    if (controller.signal.aborted) throw controller.signal.reason
    if (confirm) {
      const head = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: controller.signal })
      if (head.status !== 200) throw downloadStatusError(head.status)
      const name = parseFileName(head.headers.get('content-disposition'), expectEncrypted)
      const encrypted = name.toLowerCase().endsWith('.pcv')
      const size = parseContentLength(head.headers.get('content-length'), maxVolumeSize, encrypted ? MINIMUM_VOLUME_SIZE : 0)
      await assertAvailableSpace(destination, size, diskReserveBytes, getAvailableBytes, encrypted ? 2 : 1)
      clearTimeout(timeout)
      if (!await confirm({ name, size, encrypted })) {
        throw new CancelledError('Download declined.')
      }
      timeout = abortAfter(controller, connectTimeoutMs, 'Download connection timed out.')
    }

    response = await fetchImpl(url, {
      method: 'POST',
      headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' },
      redirect: 'manual',
      signal: controller.signal,
    })
    clearTimeout(timeout)

    if (response.status !== 200 || !response.body) throw downloadStatusError(response.status)

    timeout = abortAfter(controller, idleTimeoutMs, 'Download stalled because no data was received.')
    const name = parseFileName(response.headers.get('content-disposition'), expectEncrypted)
    const encrypted = name.toLowerCase().endsWith('.pcv')
    const expectedSize = parseContentLength(response.headers.get('content-length'), maxVolumeSize, encrypted ? MINIMUM_VOLUME_SIZE : 0)
    await assertAvailableSpace(destination, expectedSize, diskReserveBytes, getAvailableBytes, encrypted ? 2 : 1)
    const volumePath = join(workspace, name)
    const expectedSha256 = response.headers.get('x-content-sha256')
    if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('The server provided an invalid SHA-256 value.')
    const hash = expectedSha256 ? createHash('sha256') : null
    let receivedSize = 0
    const counter = new Transform({
      transform(chunk, encoding, callback) {
        clearTimeout(timeout)
        timeout = abortAfter(controller, idleTimeoutMs, 'Download stalled because no data was received.')
        receivedSize += chunk.length
        if (receivedSize > expectedSize) return callback(new Error('The download is larger than declared.'))
        hash?.update(chunk)
        onProgress(receivedSize, expectedSize)
        callback(null, chunk)
      },
    })

    const packets = createPacketCounter(expectedSize, {
      onUpdate: (state) => onPackets(receiverPackets(state)),
    })
    const packetizer = createPacketizer(PACKET_SIZE)
    const fileHandle = await open(volumePath, 'wx', 0o600)
    const sink = createDiskSink(fileHandle, packets)
    await pipeline(
      Readable.fromWeb(response.body),
      counter,
      packetizer,
      sink,
      { signal: controller.signal },
    )
    clearTimeout(timeout)
    if (receivedSize !== expectedSize) throw new Error('The download ended before the complete file was received.')
    const sha256 = hash?.digest('hex')
    if (expectedSha256 && sha256 !== expectedSha256) throw new Error('The downloaded file failed its SHA-256 check.')
    await chmod(volumePath, 0o600)
    await writeFile(
      join(workspace, COMPLETE_MARKER),
      JSON.stringify({ name, size: receivedSize, sha256, encrypted }),
      { mode: 0o600 },
    )

    // Our receivers acknowledge a fully verified download. This lets a
    // Tor-only sender release the onion right away without relying on the
    // recipient's HTTP connection teardown reaching the sender through Tor.
    const ackMatch = typeof url === 'string' && url.match(/^(https?:\/\/[^/]+)\/download\/([a-f0-9]{64})(?:[?#].*)?$/i)
    if (ackMatch) {
      const ackUrl = `${ackMatch[1]}/ack/${ackMatch[2]}`
      const ackSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])
      await Promise.resolve()
        .then(() => fetchImpl(ackUrl, { method: 'POST', redirect: 'manual', signal: ackSignal }))
        .then(async (response) => { await response?.body?.cancel?.().catch(() => {}) })
        .catch(() => {})
    }

    return {
      workspace,
      volumePath,
      name,
      size: receivedSize,
      sha256,
      verified: Boolean(expectedSha256),
      encrypted,
      downloadDirectory: destination,
    }
  } catch (error) {
    await response?.body?.cancel().catch(() => {})
    await rm(workspace, { recursive: true, force: true })
    if (controller.signal.aborted) throw controller.signal.reason
    throw error
  } finally {
    clearTimeout(timeout)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (onBreak) process.off('SIGBREAK', onBreak)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

export async function probeDownload(url, {
  fetchImpl,
  downloadDirectory,
  expectEncrypted = true,
  maxVolumeSize = MAX_VOLUME_SIZE,
  diskReserveBytes = DISK_RESERVE_BYTES,
  getAvailableBytes = availableBytes,
  connectTimeoutMs = 90_000,
  signal,
} = {}) {
  if (signal?.aborted) throw new CancelledError('Download cancelled.')
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason ?? new CancelledError('Download cancelled.'))
  const timeout = abortAfter(controller, connectTimeoutMs, 'Download connection timed out.')
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: controller.signal })
    if (response.status !== 200) throw downloadStatusError(response.status)
    const name = parseFileName(response.headers.get('content-disposition'), expectEncrypted)
    const encrypted = name.toLowerCase().endsWith('.pcv')
    const size = parseContentLength(
      response.headers.get('content-length'),
      maxVolumeSize,
      encrypted ? MINIMUM_VOLUME_SIZE : 0,
    )
    const destination = downloadDirectory ?? await getDownloadDirectory()
    await mkdir(destination, { recursive: true, mode: 0o700 })
    await assertAvailableSpace(destination, size, diskReserveBytes, getAvailableBytes, encrypted ? 2 : 1)
    return { name, size, encrypted }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw error
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function publishReceivedFile(sourcePath, name, directory) {
  const source = await lstat(sourcePath)
  if (!source.isFile()) throw new Error('The received file is not a regular file.')
  await chmod(sourcePath, 0o600)
  for (let index = 0; index < 1_000; index += 1) {
    const target = join(directory, numberedName(name, index))
    try {
      await moveWithoutReplacing(sourcePath, target)
      await chmod(target, 0o600)
      return target
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('Could not choose an available file name in the download directory.')
}

export async function removeReceiveWorkspace(workspace) {
  await rm(workspace, { recursive: true, force: true })
}

export async function recoverReceiveWorkspaces({
  downloadDirectory,
  staleAfterMs = STALE_WORKSPACE_MS,
  now = Date.now(),
} = {}) {
  const directory = downloadDirectory ?? await getDownloadDirectory()
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const recovered = []

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(WORKSPACE_PREFIX)) continue
    recovered.push(...await recoverWorkspace(join(directory, entry.name), directory, now - staleAfterMs).catch(() => []))
  }

  return recovered
}

async function recoverWorkspace(workspace, directory, staleBefore) {
  const files = await readdir(workspace)
  const stats = await Promise.all([workspace, ...files.map((name) => join(workspace, name))].map((path) => lstat(path)))
  if (stats.some(({ mtimeMs }) => mtimeMs > staleBefore)) return []

  const markerPath = join(workspace, COMPLETE_MARKER)
  const marker = files.includes(COMPLETE_MARKER) ? await readRecoveryMarker(markerPath) : null
  if (!marker) return []
  if (basename(marker.name) !== marker.name || ['.', '..', COMPLETE_MARKER].includes(marker.name)) return []
  if (!Number.isSafeInteger(marker.size) || marker.size < 0) return []

  const filePath = join(workspace, marker.name)
  const fileStats = await lstat(filePath).catch(() => null)
  if (!fileStats?.isFile() || fileStats.size !== marker.size) return []
  if (marker.sha256) {
    if (!/^[a-f0-9]{64}$/.test(marker.sha256) || await hashFile(filePath) !== marker.sha256) return []
  }

  const recovered = [await publishReceivedFile(filePath, marker.name, directory)]
  await rm(workspace, { recursive: true, force: true })
  return recovered
}

async function readRecoveryMarker(path) {
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile()) return null
  try {
    const marker = JSON.parse(await readFile(path, 'utf8'))
    return marker && typeof marker.name === 'string' ? marker : null
  } catch {
    return null
  }
}

async function getDownloadDirectory({
  home = homedir(),
  configHome = process.env.XDG_CONFIG_HOME,
  userProfile = process.env.USERPROFILE,
  platform = process.platform,
} = {}) {
  if (isWindows(platform)) {
    const profile = userProfile && isAbsolute(userProfile) ? userProfile : home
    return join(profile, 'Downloads')
  }
  const configRoot = configHome && isAbsolute(configHome) ? configHome : join(home, '.config')
  try {
    const config = await readFile(join(configRoot, 'user-dirs.dirs'), 'utf8')
    const configured = config.match(/^XDG_DOWNLOAD_DIR="(.+)"$/m)?.[1]?.replace(/^\$HOME(?=\/|$)/, home)
    if (configured && isAbsolute(configured)) return configured
  } catch {
    // The XDG user directories file is optional.
  }
  return join(home, 'Downloads')
}

function parseContentLength(value, maxVolumeSize, minimumSize = MINIMUM_VOLUME_SIZE) {
  if (!/^\d+$/.test(value ?? '')) throw new Error('The server did not provide a valid file size.')
  const size = Number(value)
  if (!Number.isSafeInteger(size) || size < minimumSize) {
    throw new Error(minimumSize > 0
      ? 'The server did not provide a valid Picocrypt volume.'
      : 'The server did not provide a valid file size.')
  }
  if (size > maxVolumeSize) {
    throw new Error(`The file exceeds the ${formatBytes(maxVolumeSize)} receive limit.`)
  }
  return size
}

async function assertAvailableSpace(directory, fileSize, reserveBytes, getAvailableBytes, copies = 2) {
  const available = BigInt(await getAvailableBytes(directory))
  const required = BigInt(fileSize) * BigInt(copies) + BigInt(reserveBytes)
  if (available < required) {
    throw new Error(
      `Not enough free disk space. ${formatBytes(Number(required))} is required to ${copies > 1 ? 'download and decrypt' : 'save'} this file.`,
    )
  }
}

function createDiskSink(fileHandle, packets) {
  let position = 0
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await fileHandle.close().catch(() => {})
  }
  return new Writable({
    write(chunk, encoding, callback) {
      packets.queued()
      writeAll(fileHandle, chunk, position).then((written) => {
        position += written
        packets.completed()
        callback()
      }, callback)
    },
    final(callback) {
      close().then(() => callback(), callback)
    },
    destroy(error, callback) {
      close().then(() => callback(error), () => callback(error))
    },
  })
}

async function writeAll(fileHandle, buffer, position) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await fileHandle.write(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesWritten) throw new Error('Could not write the downloaded file.')
    offset += bytesWritten
  }
  return buffer.length
}

async function availableBytes(path) {
  const filesystem = await statfs(path, { bigint: true })
  return filesystem.bavail * filesystem.bsize
}

function abortAfter(controller, milliseconds, message) {
  return setTimeout(() => controller.abort(new Error(message)), milliseconds)
}

function parseFileName(value, encryptedOnly) {
  let name
  const encoded = value?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  try {
    if (encoded) name = decodeURIComponent(encoded)
  } catch {
    // Fall back to the ASCII filename.
  }
  name ??= value?.match(/filename="([^"]+)"/i)?.[1]
  name = basename((name ?? (encryptedOnly ? 'shared-file.pcv' : 'shared-file')).replaceAll('\\', '/'))
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, '_')
  if (isWindows()) name = sanitizeWindowsFileName(name)
  if (!name || name === '.' || name === '..') name = encryptedOnly ? 'shared-file.pcv' : 'shared-file'

  const lower = name.toLowerCase()
  if (['.pcv', '..pcv', COMPLETE_MARKER].includes(lower)) {
    throw new Error(lower.endsWith('.pcv') && encryptedOnly
      ? 'The shared file is not a Picocrypt .pcv volume.'
      : 'The shared file has an invalid name.')
  }
  if (encryptedOnly && !lower.endsWith('.pcv')) {
    throw new Error('The shared file is not a Picocrypt .pcv volume.')
  }
  return name
}

function sanitizeWindowsFileName(name) {
  let out = name.replaceAll(/[<>:"|?*]/g, '_').replaceAll(/[. ]+$/g, '')
  if (!out) out = 'shared-file'
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(out)) out = `_${out}`
  return out
}

function downloadStatusError(status) {
  if (status === 404 || status === 405) return new Error('The share link is invalid.')
  if (status === 410) return new Error('The share has expired or its download was already used.')
  if (status >= 300 && status < 400) return new Error('The download redirected unexpectedly and was refused.')
  return new Error(`The download failed with HTTP ${status}.`)
}

function numberedName(name, index) {
  if (index === 0) return name
  const volumeSuffix = name.toLowerCase().endsWith('.pcv') ? name.slice(-4) : ''
  const stem = volumeSuffix ? name.slice(0, -4) : name
  const extension = extname(stem)
  const base = extension ? stem.slice(0, -extension.length) : stem
  return `${base} (${index})${extension}${volumeSuffix}`
}

async function moveWithoutReplacing(source, target) {
  try {
    await link(source, target)
    await unlink(source)
  } catch (error) {
    if (!['EPERM', 'EOPNOTSUPP', 'EXDEV', 'EACCES', 'ENOTSUP', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error
    await copyFile(source, target, constants.COPYFILE_EXCL)
    await unlink(source)
  }
}
