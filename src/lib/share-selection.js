import { constants } from 'node:fs'
import { access, chmod, copyFile, lstat, open, readdir, realpath, rm, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, win32 } from 'node:path'
import { CancelledError } from './cancelled-error.js'
import { estimateTransfer } from './estimate.js'
import { formatBytes } from './format-bytes.js'
import { MAX_SANITIZE_BYTES, sanitizeSharedFile } from './metadata/index.js'
import { createMetadataReport } from './metadata/report.js'
import { isWindows } from './platform.js'
import { createWorkspace } from './workspace.js'
import { ZipWriter } from './zip-writer.js'

export const MAX_ARCHIVE_ENTRIES = 200_000
const ARCHIVE_NAME_LIMIT = 180

export function pluralize(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

export function archiveEntryMode(entry, platform = process.platform) {
  const fallback = entry.type === 'directory' ? 0o755 : 0o644
  const mode = entry.stat.mode & 0o777
  // Windows reports synthetic modes such as 0666 for folders. Using those in
  // ZIP external attributes produces non-traversable folders when extracted
  // on Linux or macOS, so normalize Windows entries to portable modes.
  if (isWindows(platform) || !mode) return fallback
  if (entry.type === 'directory' && !(mode & 0o111)) return fallback
  return mode
}

function isInside(parent, child, platform = process.platform) {
  const path = platform === 'win32' ? win32 : { relative, isAbsolute }
  let rel = path.relative(parent, child)
  if (platform === 'win32') rel = rel.toLowerCase()
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${platform === 'win32' ? '\\' : '/'}`) && !path.isAbsolute(rel)
}

export async function resolveShareInputs(input, {
  realpathImpl = realpath,
  lstatImpl = lstat,
  accessImpl = access,
  platform = process.platform,
} = {}) {
  const rawList = Array.isArray(input) ? input : [input]
  if (!rawList.length) throw new Error('Select at least one file or folder.')
  const resolved = []
  const seen = new Set()
  for (const raw of rawList) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Select at least one file or folder.')
    let target
    try {
      target = await realpathImpl(raw)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error(`File not found: ${raw}`)
      if (error.code === 'EACCES' || error.code === 'EPERM') throw new Error(`Cannot read: ${raw}`)
      throw error
    }
    if (seen.has(target)) continue
    const info = await lstatImpl(target)
    if (!info.isFile() && !info.isDirectory()) throw new Error(`Not a file or folder: ${raw}`)
    try {
      await accessImpl(target, constants.R_OK)
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM') throw new Error(`Cannot read: ${raw}`)
      throw error
    }
    seen.add(target)
    resolved.push({
      path: target,
      kind: info.isDirectory() ? 'directory' : 'file',
      name: basename(target) || 'files',
    })
  }
  const folders = resolved.filter((item) => item.kind === 'directory')
  return resolved.filter((item) => !folders.some((folder) =>
    folder.path !== item.path && isInside(folder.path, item.path, platform)))
}

function uniqueName(base, used, isDirectory = false) {
  const key = (value) => value.toLowerCase()
  let candidate = base || (isDirectory ? 'folder' : 'file')
  if (!used.has(key(candidate))) {
    used.add(key(candidate))
    return candidate
  }
  const ext = isDirectory ? '' : extname(candidate)
  const stem = ext && candidate.length > ext.length ? candidate.slice(0, -ext.length) : candidate
  for (let index = 2; ; index += 1) {
    candidate = `${stem} (${index})${ext}`
    if (!used.has(key(candidate))) {
      used.add(key(candidate))
      return candidate
    }
  }
}

function entryComponent(name) {
  return String(name).replaceAll('\\', '_')
}

function snapshotFor(entry) {
  const snapshot = {
    path: entry.path,
    kind: entry.type === 'directory' ? 'directory' : 'file',
  }
  for (const field of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) {
    if (entry.stat[field] !== undefined) snapshot[field] = entry.stat[field]
  }
  return snapshot
}

function snapshotChanged(snapshot, current) {
  if (!current) return true
  if (snapshot.kind === 'directory' ? !current.isDirectory() : !current.isFile()) return true
  const fields = snapshot.kind === 'directory'
    ? ['dev', 'ino', 'mtimeMs', 'ctimeMs']
    : ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']
  return fields.some((field) => snapshot[field] !== undefined && current[field] !== snapshot[field])
}

async function assertSnapshotsUnchanged(snapshots, lstatImpl, message) {
  for (const snapshot of snapshots) {
    let current
    try {
      current = await lstatImpl(snapshot.path)
    } catch {
      current = null
    }
    if (snapshotChanged(snapshot, current)) throw new Error(message)
  }
}

async function* walkDirectory(dirPath, prefix, state) {
  const { signal, lstatImpl, readdirImpl, maxEntries } = state
  if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
  const info = await lstatImpl(dirPath)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Not a folder: ${dirPath}`)
  state.count += 1
  if (state.count > maxEntries) throw new Error('Too many files or folders to include in one archive.')
  yield { type: 'directory', path: dirPath, entryName: prefix, stat: info }
  const entries = await readdirImpl(dirPath, { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
    const childPath = join(dirPath, entry.name)
    let child
    try {
      child = await lstatImpl(childPath)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (child.isSymbolicLink()) continue
    const childName = `${prefix}${entryComponent(entry.name)}`
    if (child.isDirectory()) {
      yield* walkDirectory(childPath, `${childName}/`, state)
    } else if (child.isFile()) {
      state.count += 1
      if (state.count > maxEntries) throw new Error('Too many files or folders to include in one archive.')
      yield { type: 'file', path: childPath, entryName: childName, stat: child }
    }
  }
}

export async function* walkShareSelection(selection, {
  signal,
  lstatImpl = lstat,
  readdirImpl = readdir,
  maxEntries = MAX_ARCHIVE_ENTRIES,
} = {}) {
  const used = new Set()
  const state = { signal, lstatImpl, readdirImpl, maxEntries, count: 0 }
  for (const item of selection.topLevel ?? []) {
    if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
    const name = uniqueName(entryComponent(item.name), used, item.kind === 'directory')
    if (item.kind === 'directory') {
      yield* walkDirectory(item.path, `${name}/`, state)
    } else {
      const info = await lstatImpl(item.path)
      if (!info.isFile()) throw new Error(`Not a regular file: ${item.path}`)
      state.count += 1
      if (state.count > maxEntries) throw new Error('Too many files or folders to include in one archive.')
      yield { type: 'file', path: item.path, entryName: name, stat: info }
    }
  }
}

function sanitizeFileName(value, fallback = 'files') {
  let name = String(value ?? '')
    .replaceAll(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replaceAll(/[. ]+$/g, '')
    .trim()
  if (!name || name === '.' || name === '..') name = fallback
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`
  return name
}

function truncateUtf8(value, maxBytes) {
  let output = ''
  let bytes = 0
  for (const character of value) {
    const size = Buffer.byteLength(character)
    if (bytes + size > maxBytes) break
    output += character
    bytes += size
  }
  return output || 'files'
}

function archiveNameFor(topLevel) {
  if (topLevel.length === 1 && topLevel[0].kind === 'directory') {
    const base = sanitizeFileName(topLevel[0].name, 'folder')
    return `${truncateUtf8(base, ARCHIVE_NAME_LIMIT)}.zip`
  }
  return 'shared-files.zip'
}

function selectionSummary({ topFileCount, topFolderCount, fileCount, totalBytes }) {
  const size = formatBytes(totalBytes)
  if (topFileCount && topFolderCount) {
    return `${pluralize(topFileCount, 'file')} + ${pluralize(topFolderCount, 'folder')} · ${pluralize(fileCount, 'file')} total · ${size}`
  }
  if (topFolderCount) {
    return `${pluralize(topFolderCount, 'folder')}${fileCount ? ` · ${pluralize(fileCount, 'file')}` : ''} · ${size}`
  }
  return `${pluralize(topFileCount || fileCount, 'file')} · ${size}`
}

export async function inspectShareSelection(input, deps = {}) {
  const topLevel = await resolveShareInputs(input, deps)
  const lstatImpl = deps.lstatImpl ?? lstat
  if (topLevel.length === 1 && topLevel[0].kind === 'file') {
    const info = await lstatImpl(topLevel[0].path)
    const size = info.size
    const metadata = createMetadataReport()
    await metadata.add(topLevel[0].path, size)
    const metadataKept = metadata.result()
    return {
      kind: 'file',
      path: topLevel[0].path,
      paths: [topLevel[0].path],
      topLevel,
      name: topLevel[0].name,
      size,
      sizeText: formatBytes(size),
      estimateText: estimateTransfer(size),
      fileCount: 1,
      folderCount: 0,
      ...(metadataKept ? { metadataKept } : {}),
    }
  }
  const topFileCount = topLevel.filter((item) => item.kind === 'file').length
  const topFolderCount = topLevel.length - topFileCount
  let fileCount = 0
  let directoryCount = 0
  let totalBytes = 0
  const metadata = createMetadataReport()
  for await (const entry of walkShareSelection({ topLevel }, {
    signal: deps.signal,
    lstatImpl,
    readdirImpl: deps.readdirImpl ?? readdir,
    maxEntries: deps.maxEntries ?? MAX_ARCHIVE_ENTRIES,
  })) {
    if (entry.type === 'directory') directoryCount += 1
    else {
      fileCount += 1
      totalBytes += entry.stat.size
      await metadata.add(entry.path, entry.stat.size)
    }
  }
  const name = archiveNameFor(topLevel)
  const metadataKept = metadata.result()
  return {
    kind: 'bundle',
    paths: topLevel.map((item) => item.path),
    topLevel,
    name,
    size: totalBytes,
    sizeText: formatBytes(totalBytes),
    estimateText: estimateTransfer(totalBytes),
    selectionText: selectionSummary({ topFileCount, topFolderCount, fileCount, totalBytes }),
    fileCount,
    folderCount: topFolderCount,
    topFileCount,
    topFolderCount,
    directoryCount,
    ...(metadataKept ? { metadataKept } : {}),
  }
}

/** Peak size of the workspace: the ZIP, one cleaned copy, and each encrypted copy. */
export function archiveSpaceNeeded(entries, { encrypted = false, deniability = false } = {}) {
  let zip = 1024
  let cleaned = 0
  for (const entry of entries) {
    zip += 2 * Buffer.byteLength(entry.entryName) + 256
    if (entry.type !== 'file') continue
    zip += entry.stat.size
    if (/\.(jpe?g|png|webp|gif|mp3)$/i.test(entry.path) && entry.stat.size <= MAX_SANITIZE_BYTES) {
      cleaned = Math.max(cleaned, entry.stat.size)
    }
  }
  // Reed-Solomon stores 136 bytes for every 128; Deniability rewrites the volume into a second file.
  const volume = Math.ceil(zip * 1.07) + 4096
  return zip + Math.max(cleaned, encrypted ? volume * (deniability ? 2 : 1) : 0)
}

export async function createShareArchive(selection, {
  compress = false,
  encrypted = false,
  deniability = false,
  signal,
  zipOptions = {},
  sanitize = sanitizeSharedFile,
  lstatImpl = lstat,
  readdirImpl = readdir,
  maxEntries = MAX_ARCHIVE_ENTRIES,
  makeWorkspace = createWorkspace,
} = {}) {
  if (selection?.kind !== 'bundle') throw new Error('Only multiple files or a folder need a ZIP archive.')
  if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
  const entries = []
  const snapshots = []
  for await (const entry of walkShareSelection(selection, {
    signal,
    lstatImpl,
    readdirImpl,
    maxEntries,
  })) {
    entries.push(entry)
    snapshots.push(snapshotFor(entry))
  }
  const workspace = await makeWorkspace(archiveSpaceNeeded(entries, { encrypted, deniability }))
  const archivePath = join(workspace, selection.name)
  let writer
  try {
    let cleanedCount = 0
    const cleaningFailed = []
    writer = await ZipWriter.open(archivePath, { forceZip64: Boolean(zipOptions.forceZip64) })
    for (const [index, entry] of entries.entries()) {
      if (signal?.aborted) throw new CancelledError('Link creation cancelled.')
      const mode = archiveEntryMode(entry)
      if (entry.type === 'directory') {
        await writer.addDirectory(entry.entryName, { mtime: entry.stat.mtime, mode })
      } else {
        // Clean one file at a time so the workspace never holds a second copy of everything.
        const cleanDirectory = join(workspace, 'clean', String(index))
        const cleaned = await sanitize(entry.path, { directory: cleanDirectory })
        if (cleaned.changed) cleanedCount += 1
        if (cleaned.failed) cleaningFailed.push(basename(entry.path))
        await writer.addFile(cleaned.changed ? cleaned.path : entry.path, entry.entryName, {
          compress: Boolean(compress),
          mtime: entry.stat.mtime,
          mode,
          signal,
        })
        if (cleaned.changed) await rm(cleanDirectory, { recursive: true, force: true })
      }
    }
    await assertSnapshotsUnchanged(snapshots, lstatImpl, 'The selected files changed while they were being archived.')
    await writer.close()
    writer = undefined
    await chmod(archivePath, 0o600)
    return {
      path: archivePath,
      name: selection.name,
      workspace,
      selection,
      snapshots,
      fileCount: selection.fileCount,
      totalBytes: selection.size,
      cleanedCount,
      cleaningFailed,
      // The plain ZIP is not needed once an encrypted copy exists.
      discardPlain: () => rm(archivePath, { force: true }),
      cleanup: () => rm(workspace, { recursive: true, force: true }),
    }
  } catch (error) {
    if (writer) await writer.abort().catch(() => {})
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw new CancelledError('Link creation cancelled.')
    }
    throw error
  }
}

export async function persistEncryptedArchive(archive, encryptedPath, {
  copyFileImpl = copyFile,
  chmodImpl = chmod,
  lstatImpl = lstat,
  unlinkImpl = unlink,
} = {}) {
  const first = archive.selection?.topLevel?.[0]
  if (!first) throw new Error('No selected files or folders to preserve the archive next to.')
  const target = join(dirname(first.path), `${archive.name}.pcv`)
  try {
    await lstatImpl(target)
    throw new Error(`Picocrypt output already exists: ${target}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let copied = false
  try {
    await copyFileImpl(encryptedPath, target, constants.COPYFILE_EXCL)
    copied = true
    await chmodImpl(target, 0o600)
    return target
  } catch (error) {
    if (copied) await unlinkImpl(target).catch(() => {})
    if (error.code === 'EEXIST') throw new Error(`Picocrypt output already exists: ${target}`)
    throw error
  }
}

export async function removeShareSelection(archive, encryptedPath, {
  openImpl = open,
  lstatImpl = lstat,
  unlinkImpl = unlink,
  rmImpl = rm,
  rmdirImpl = rmdir,
} = {}) {
  if (openImpl) {
    // Windows rejects FlushFileBuffers on a read-only handle; keep write access for fsync.
    const encrypted = await openImpl(encryptedPath, 'r+')
    try {
      await encrypted.sync()
    } finally {
      await encrypted.close()
    }
  }
  for (const snapshot of archive.snapshots ?? []) {
    let current
    try {
      current = await lstatImpl(snapshot.path)
    } catch {
      current = null
    }
    if (snapshotChanged(snapshot, current)) {
      throw Object.assign(
        new Error('The selected files changed during encryption and were not deleted.'),
        { code: 'SELECTION_CHANGED' },
      )
    }
  }
  // Delete exactly what went into the archive. Symbolic links and other skipped
  // items are not in it, so a folder that still holds them has to stay.
  const topLevelFiles = new Set(archive.selection.topLevel.filter((item) => item.kind !== 'directory').map((item) => item.path))
  const folders = []
  for (const snapshot of archive.snapshots ?? []) {
    if (snapshot.kind === 'directory') folders.push(snapshot.path)
    else if (!topLevelFiles.has(snapshot.path)) await rmImpl(snapshot.path, { force: true })
  }
  for (const path of topLevelFiles) await unlinkImpl(path)
  const kept = new Set()
  for (const path of folders.reverse()) {
    try {
      await rmdirImpl(path)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
      kept.add(path)
    }
  }
  return { keptFolders: archive.selection.topLevel.filter((item) => kept.has(item.path)).map((item) => basename(item.path)) }
}

export function describeKeptFolders(names) {
  return `${names.join(', ')} was not removed completely: it still holds symbolic links or other items that were not sent.`
}

export async function finalizeEncryptedArchive(archive, encryptedPath, {
  deleteOriginal = false,
  persist = persistEncryptedArchive,
  remove = removeShareSelection,
  unlinkImpl = unlink,
} = {}) {
  if (!deleteOriginal) return { filePath: encryptedPath, persisted: false }
  const target = await persist(archive, encryptedPath)
  let removed
  try {
    removed = await remove(archive, target)
  } catch (error) {
    const message = `${error.message} The encrypted archive was kept at ${target}.`
    throw Object.assign(new Error(message), { code: error.code, keptPath: target, cause: error })
  }
  return { filePath: target, persisted: true, ...(removed?.keptFolders?.length ? { keptFolders: removed.keptFolders } : {}) }
}
