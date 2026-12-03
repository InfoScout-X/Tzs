/**
 * Minimal ZIP writer: deflate + CRC32 on `node:zlib`, no third-party archiver.
 *
 * The output is a plain ZIP (single disk, no comments, no encryption) that every
 * OS extractor accepts. Sizes are declared up front because each entry is built
 * in memory before the central directory is appended.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— session-log-export 的 archive.ts 依赖 fflate 的流式 API，签名与依赖都不同
 * Q2 依赖方向合法吗 —— doctor 不得引用 session-query，只能自己实现零依赖写入
 * Q3 实例必须唯一吗 —— 纯函数式归档，不存在写入器单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

/** One file to place in the archive. */
export interface ZipEntry {
  /** Path inside the archive; always forward-slashed. */
  readonly path: string
  readonly data: Buffer
  /** Last-modified epoch milliseconds; defaults to `Date.now()`. */
  readonly modifiedAt?: number
}

const LOCAL_HEADER_SIGNATURE = 0x04034b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
const VERSION_NEEDED = 20
const METHOD_DEFLATE = 8
const METHOD_STORE = 0
const FLAG_UTF8 = 0x800

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

/** Standard CRC-32 over the given bytes. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function toDosTime(epochMs: number): { readonly time: number; readonly date: number } {
  const instant = new Date(epochMs)
  // MS-DOS timestamps carry no zone; UTC keeps the archive byte-identical no
  // matter which timezone the reporting host sits in.
  const year = Math.max(instant.getUTCFullYear(), 1980)
  return {
    time: (instant.getUTCHours() << 11) | (instant.getUTCMinutes() << 5) | Math.floor(instant.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((instant.getUTCMonth() + 1) << 5) | instant.getUTCDate(),
  }
}

interface PreparedEntry {
  readonly name: Buffer
  readonly payload: Buffer
  readonly method: number
  readonly crc: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly time: number
  readonly date: number
  readonly offset: number
}

/**
 * Build a ZIP archive from in-memory entries.
 *
 * Entries whose deflate output is not smaller are stored uncompressed, which
 * keeps already-compressed payloads from growing.
 */
export function buildZip(entries: readonly ZipEntry[], now: () => number = Date.now): Buffer {
  const chunks: Buffer[] = []
  const prepared: PreparedEntry[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const deflated = deflateRawSync(entry.data, { level: 9 })
    const useDeflate = deflated.length < entry.data.length
    const payload = useDeflate ? deflated : entry.data
    const { time, date } = toDosTime(entry.modifiedAt ?? now())

    const header = Buffer.alloc(30)
    header.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0)
    header.writeUInt16LE(VERSION_NEEDED, 4)
    header.writeUInt16LE(FLAG_UTF8, 6)
    header.writeUInt16LE(useDeflate ? METHOD_DEFLATE : METHOD_STORE, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(date, 12)
    header.writeUInt32LE(crc32(entry.data), 14)
    header.writeUInt32LE(payload.length, 18)
    header.writeUInt32LE(entry.data.length, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(0, 28)

    chunks.push(header, name, payload)
    prepared.push({
      name,
      payload,
      method: useDeflate ? METHOD_DEFLATE : METHOD_STORE,
      crc: crc32(entry.data),
      compressedSize: payload.length,
      uncompressedSize: entry.data.length,
      time,
      date,
      offset,
    })
    offset += header.length + name.length + payload.length
  }

  const centralStart = offset
  for (const entry of prepared) {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0)
    header.writeUInt16LE(VERSION_NEEDED, 4)
    header.writeUInt16LE(VERSION_NEEDED, 6)
    header.writeUInt16LE(FLAG_UTF8, 8)
    header.writeUInt16LE(entry.method, 10)
    header.writeUInt16LE(entry.time, 12)
    header.writeUInt16LE(entry.date, 14)
    header.writeUInt32LE(entry.crc, 16)
    header.writeUInt32LE(entry.compressedSize, 20)
    header.writeUInt32LE(entry.uncompressedSize, 24)
    header.writeUInt16LE(entry.name.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(entry.offset, 42)
    chunks.push(header, entry.name)
    offset += header.length + entry.name.length
  }

  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(prepared.length, 8)
  end.writeUInt16LE(prepared.length, 10)
  end.writeUInt32LE(offset - centralStart, 12)
  end.writeUInt32LE(centralStart, 16)
  end.writeUInt16LE(0, 20)
  chunks.push(end)

  return Buffer.concat(chunks)
}

/** One entry recovered from an archive, used by tests and by the manifest check. */
export interface ReadZipEntry {
  readonly path: string
  readonly data: Buffer
}

/**
 * Extract every entry from a ZIP produced by {@link buildZip}.
 *
 * Only stored and deflated entries are supported: that is exactly what this
 * writer emits, and anything else means the archive was tampered with.
 */
export function readZip(archive: Buffer): readonly ReadZipEntry[] {
  const endOffset = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (endOffset < 0) throw new Error('not a zip archive: missing end of central directory')

  const count = archive.readUInt16LE(endOffset + 10)
  const directoryOffset = archive.readUInt32LE(endOffset + 16)
  const entries: ReadZipEntry[] = []
  let cursor = directoryOffset

  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(cursor) !== CENTRAL_HEADER_SIGNATURE) {
      throw new Error('corrupt zip: bad central directory entry')
    }
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const path = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    if (archive.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error('corrupt zip: bad local header')
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = archive.subarray(dataStart, dataStart + compressedSize)

    if (method === METHOD_STORE) entries.push({ path, data: Buffer.from(raw) })
    else if (method === METHOD_DEFLATE) entries.push({ path, data: inflateRawSync(raw) })
    else throw new Error(`unsupported zip compression method ${String(method)} for ${path}`)
  }

  return entries
}
