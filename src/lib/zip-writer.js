import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createDeflateRaw } from 'node:zlib'

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const EOCD = 0x06054b50
const ZIP64_EOCD = 0x06064b50
const ZIP64_LOCATOR = 0x07064b50
const ZIP64_EXTRA = 0x0001
const MAX_UINT16 = 0xffff
const MAX_UINT32 = 0xffffffff
const ZIP64_SIZE_THRESHOLD = 0xf0000000
const UTF8_FLAG = 0x0800

async function writeAllAt(handle, buffer, position) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesWritten) throw new Error('Could not write the ZIP archive.')
    offset += bytesWritten
  }
  return position + buffer.length
}

function dosDateTime(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now())
  const year = Math.max(1980, Math.min(2107, date.getFullYear()))
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

function nameBuffer(name) {
  const buffer = Buffer.from(name, 'utf8')
  if (!buffer.length || buffer.length > MAX_UINT16) throw new Error('A ZIP entry name is too long.')
  return buffer
}

function makeLocalHeader({ version, flags, method, time, day, name, extraLength }) {
  const header = Buffer.alloc(30 + name.length + extraLength)
  header.writeUInt32LE(LOCAL_HEADER, 0)
  header.writeUInt16LE(version, 4)
  header.writeUInt16LE(flags, 6)
  header.writeUInt16LE(method, 8)
  header.writeUInt16LE(time, 10)
  header.writeUInt16LE(day, 12)
  header.writeUInt16LE(name.length, 26)
  header.writeUInt16LE(extraLength, 28)
  name.copy(header, 30)
  return header
}

export class ZipWriter {
  static async open(path, { forceZip64 = false } = {}) {
    const handle = await open(path, 'wx', 0o600)
    return new ZipWriter(handle, { forceZip64 })
  }

  constructor(handle, { forceZip64 = false } = {}) {
    this.handle = handle
    this.forceZip64 = forceZip64
    this.position = 0
    this.entries = []
    this.closed = false
  }

  async append(buffer) {
    this.position = await writeAllAt(this.handle, buffer, this.position)
  }

  async addDirectory(entryName, { mtime = new Date(), mode = 0o755 } = {}) {
    if (this.closed) throw new Error('The ZIP archive is already closed.')
    const name = entryName.endsWith('/') ? entryName : `${entryName}/`
    const encodedName = nameBuffer(name)
    const { time, day } = dosDateTime(mtime)
    const offset = this.position
    await this.append(makeLocalHeader({
      version: 20,
      flags: UTF8_FLAG,
      method: 0,
      time,
      day,
      name: encodedName,
      extraLength: 0,
    }))
    this.entries.push({
      name: encodedName,
      method: 0,
      flags: UTF8_FLAG,
      time,
      day,
      crc: 0,
      compressed: 0,
      uncompressed: 0,
      offset,
      mode,
      isDir: true,
      zip64: false,
    })
  }

  async addFile(sourcePath, entryName, {
    compress = false,
    mtime,
    mode,
    signal,
    statImpl = stat,
    createReadStreamImpl = createReadStream,
    deflateImpl = createDeflateRaw,
  } = {}) {
    if (this.closed) throw new Error('The ZIP archive is already closed.')
    const encodedName = nameBuffer(entryName)
    const before = await statImpl(sourcePath)
    if (!before.isFile()) throw new Error(`Not a regular file: ${sourcePath}`)
    const entryTime = mtime ?? before.mtime
    const entryMode = mode ?? (before.mode & 0o777)
    const zip64 = this.forceZip64 || before.size >= ZIP64_SIZE_THRESHOLD
    const method = compress ? 8 : 0
    const { time, day } = dosDateTime(entryTime)
    const extraLength = zip64 ? 20 : 0
    const header = makeLocalHeader({
      version: zip64 ? 45 : 20,
      flags: UTF8_FLAG,
      method,
      time,
      day,
      name: encodedName,
      extraLength,
    })
    const extraOffset = 30 + encodedName.length
    if (zip64) {
      header.writeUInt16LE(ZIP64_EXTRA, extraOffset)
      header.writeUInt16LE(16, extraOffset + 2)
      header.writeUInt32LE(MAX_UINT32, 18)
      header.writeUInt32LE(MAX_UINT32, 22)
    }
    const offset = this.position
    await this.append(header)

    let crc = 0
    let uncompressed = 0
    let compressed = 0
    let writePosition = this.position
    const tracker = new Transform({
      transform(chunk, encoding, callback) {
        try {
          crc = crc32(chunk, crc) >>> 0
          uncompressed += chunk.length
          callback(null, chunk)
        } catch (error) {
          callback(error)
        }
      },
    })
    const handle = this.handle
    const sink = new Writable({
      write(chunk, encoding, callback) {
        writeAllAt(handle, chunk, writePosition).then((next) => {
          compressed += chunk.length
          writePosition = next
          callback()
        }, callback)
      },
    })
    const producer = createReadStreamImpl(sourcePath, { highWaterMark: 256 * 1024 })
    if (compress) {
      await pipeline(producer, tracker, deflateImpl({ level: 6 }), sink, { signal })
    } else {
      await pipeline(producer, tracker, sink, { signal })
    }
    this.position = writePosition
    const after = await statImpl(sourcePath)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || uncompressed !== before.size) {
      throw new Error('The selected file changed while it was being archived.')
    }
    if (crc > MAX_UINT32) crc >>>= 0
    if (uncompressed > Number.MAX_SAFE_INTEGER || compressed > Number.MAX_SAFE_INTEGER) {
      throw new Error('The selected file is too large for this archive.')
    }
    if (zip64) {
      const extra = Buffer.alloc(20)
      extra.writeUInt16LE(ZIP64_EXTRA, 0)
      extra.writeUInt16LE(16, 2)
      extra.writeBigUInt64LE(BigInt(uncompressed), 4)
      extra.writeBigUInt64LE(BigInt(compressed), 12)
      await writeAllAt(this.handle, extra, offset + extraOffset)
    } else {
      if (compressed > MAX_UINT32 || uncompressed > MAX_UINT32) {
        throw new Error('The archive requires ZIP64 support.')
      }
      const sizes = Buffer.alloc(12)
      sizes.writeUInt32LE(crc, 0)
      sizes.writeUInt32LE(compressed, 4)
      sizes.writeUInt32LE(uncompressed, 8)
      await writeAllAt(this.handle, sizes, offset + 14)
    }
    if (zip64) {
      const crcBuffer = Buffer.alloc(4)
      crcBuffer.writeUInt32LE(crc, 0)
      await writeAllAt(this.handle, crcBuffer, offset + 14)
    }
    this.entries.push({
      name: encodedName,
      method,
      flags: UTF8_FLAG,
      time,
      day,
      crc,
      compressed,
      uncompressed,
      offset,
      mode: entryMode,
      isDir: false,
      zip64,
    })
  }

  async close() {
    if (this.closed) return
    const centralOffset = this.position
    for (const entry of this.entries) {
      const zip64Sizes = entry.zip64 || entry.compressed >= MAX_UINT32 || entry.uncompressed >= MAX_UINT32
      const zip64Offset = entry.offset >= MAX_UINT32
      const extraData = Buffer.alloc((zip64Sizes ? 16 : 0) + (zip64Offset ? 8 : 0))
      let cursor = 0
      if (zip64Sizes) {
        extraData.writeBigUInt64LE(BigInt(entry.uncompressed), cursor)
        extraData.writeBigUInt64LE(BigInt(entry.compressed), cursor + 8)
        cursor += 16
      }
      if (zip64Offset) extraData.writeBigUInt64LE(BigInt(entry.offset), cursor)
      const extra = extraData.length ? Buffer.alloc(4 + extraData.length) : Buffer.alloc(0)
      if (extra.length) {
        extra.writeUInt16LE(ZIP64_EXTRA, 0)
        extra.writeUInt16LE(extraData.length, 2)
        extraData.copy(extra, 4)
      }
      const neededVersion = zip64Sizes || zip64Offset || this.forceZip64 ? 45 : 20
      const madeBy = this.forceZip64 || zip64Sizes || zip64Offset ? 0x032d : 0x031e
      const record = Buffer.alloc(46 + entry.name.length + extra.length)
      const fileType = entry.isDir ? 0o040000 : 0o100000
      const externalAttributes = ((((fileType | (entry.mode & 0o777)) << 16) >>> 0) | (entry.isDir ? 0x10 : 0)) >>> 0
      record.writeUInt32LE(CENTRAL_HEADER, 0)
      record.writeUInt16LE(madeBy, 4)
      record.writeUInt16LE(neededVersion, 6)
      record.writeUInt16LE(entry.flags, 8)
      record.writeUInt16LE(entry.method, 10)
      record.writeUInt16LE(entry.time, 12)
      record.writeUInt16LE(entry.day, 14)
      record.writeUInt32LE(entry.crc >>> 0, 16)
      record.writeUInt32LE(zip64Sizes ? MAX_UINT32 : entry.compressed, 20)
      record.writeUInt32LE(zip64Sizes ? MAX_UINT32 : entry.uncompressed, 24)
      record.writeUInt16LE(entry.name.length, 28)
      record.writeUInt16LE(extra.length, 30)
      record.writeUInt32LE(externalAttributes, 38)
      record.writeUInt32LE(zip64Offset ? MAX_UINT32 : entry.offset, 42)
      entry.name.copy(record, 46)
      extra.copy(record, 46 + entry.name.length)
      await this.append(record)
    }
    const centralSize = this.position - centralOffset
    const count = this.entries.length
    const needZip64 = this.forceZip64 || count >= MAX_UINT16 || centralOffset >= MAX_UINT32 || centralSize >= MAX_UINT32
    if (needZip64) {
      const eocd64Offset = this.position
      const record = Buffer.alloc(56)
      record.writeUInt32LE(ZIP64_EOCD, 0)
      record.writeBigUInt64LE(44n, 4)
      record.writeUInt16LE(0x032d, 12)
      record.writeUInt16LE(45, 14)
      record.writeBigUInt64LE(BigInt(count), 24)
      record.writeBigUInt64LE(BigInt(count), 32)
      record.writeBigUInt64LE(BigInt(centralSize), 40)
      record.writeBigUInt64LE(BigInt(centralOffset), 48)
      await this.append(record)
      const locator = Buffer.alloc(20)
      locator.writeUInt32LE(ZIP64_LOCATOR, 0)
      locator.writeBigUInt64LE(BigInt(eocd64Offset), 8)
      locator.writeUInt32LE(1, 16)
      await this.append(locator)
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(EOCD, 0)
    end.writeUInt16LE(count >= MAX_UINT16 ? MAX_UINT16 : count, 8)
    end.writeUInt16LE(count >= MAX_UINT16 ? MAX_UINT16 : count, 10)
    end.writeUInt32LE(centralSize >= MAX_UINT32 ? MAX_UINT32 : centralSize, 12)
    end.writeUInt32LE(centralOffset >= MAX_UINT32 ? MAX_UINT32 : centralOffset, 16)
    await this.append(end)
    await this.handle.sync()
    await this.handle.close()
    this.closed = true
  }

  async abort() {
    if (this.closed) return
    this.closed = true
    await this.handle.close().catch(() => {})
  }
}
