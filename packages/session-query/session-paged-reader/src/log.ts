// 复用形态: F4 | 来源: dsh-synapse-main/session-bodies.js:226 (MIT)
// sync-upstream: no
import { Buffer, isUtf8 } from 'node:buffer'
import { open, type FileHandle } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { constants, createZstdDecompress, zstdDecompressSync } from 'node:zlib'
import { PAGED_SESSION_BUDGET } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { asRecord } from './values.ts'

const MiB = 1024 * 1024
const chunkBytes = 64 * 1024
const zstdChunkBytes = 256 * 1024
// Node only pools requests strictly smaller than half its 8 KiB default slab.
// Exactly 8 KiB bypasses the pool and can retain nearly a full archive's worth
// of independent native output buffers until GC, especially on Linux.
const zstdIndexChunkBytes = 4 * 1024 - 1
// Account for cumulative large output allocations, not just each frame's limit.
// Linux CI retains more of these native buffers; stream the rest through pooled slices.
const zstdIndexFastBudget = (process.platform === 'win32' ? 40 : 24) * MiB
// Retain enough bytes for a 280-unit preview even when every character is escaped.
const indexStringBytes = 2048
const jsonEscapes = [34, 47, 92, 98, 102, 110, 114, 116]
export const SESSION_LOG_LIMITS = Object.freeze({
  compressed: 8 * MiB, frame: 8 * MiB, decoded: 32 * MiB, archiveDecoded: 64 * MiB, line: 2 * MiB,
})

export class SessionLogLimitError extends TzsError {
  constructor(readonly limit: keyof typeof SESSION_LOG_LIMITS) {
    super(`Session log exceeds its ${limit} limit.`, 'SESSION_LOG_LIMIT')
  }
}

function corruptLog(options?: ErrorOptions): TzsError {
  return new TzsError('Session log contains an invalid record or Zstandard frame.', 'CORRUPT_SESSION_LOG', options)
}

/** Read only bytes present in the opened file when the snapshot was taken. */
export async function readPinned(file: FileHandle, size: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await file.read(data, offset, size - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return data.subarray(0, offset)
}

// Magic bytes can appear inside a block, so advance by actual frame lengths.
function* zstdFrames(data: Buffer): Generator<{ data: Buffer; decodedBytes: number | undefined }> {
  let offset = 0
  while (offset + 4 <= data.length) {
    const start = offset
    const magic = data.readUInt32LE(offset)
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (offset + 8 > data.length) return
      offset += 8 + data.readUInt32LE(offset + 4)
      continue
    }
    if (magic !== 0xfd2fb528) throw corruptLog()
    const descriptor = data[offset + 4]
    if (descriptor === undefined) return
    if ((descriptor & 0x18) !== 0) throw corruptLog()
    const singleSegment = (descriptor & 0x20) !== 0
    const sizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6]!
    offset += 5
    if (!singleSegment) {
      const window = data[offset++]
      if (window === undefined) return
      const base = 2 ** (10 + (window >>> 3))
      if (base + (base / 8) * (window & 7) > SESSION_LOG_LIMITS.frame) throw new SessionLogLimitError('frame')
    }
    offset += [0, 1, 2, 4][descriptor & 3]!
    if (offset + sizeBytes > data.length) return
    let decodedBytes: number | undefined
    if (sizeBytes > 0) {
      const size = sizeBytes === 8 ? data.readBigUInt64LE(offset)
        : BigInt(data.readUIntLE(offset, sizeBytes) + (sizeBytes === 2 ? 256 : 0))
      if (size > BigInt(SESSION_LOG_LIMITS.frame)) throw new SessionLogLimitError('frame')
      decodedBytes = Number(size)
    }
    offset += sizeBytes
    for (;;) {
      if (offset + 3 > data.length) return
      const block = data.readUIntLE(offset, 3)
      const type = (block >>> 1) & 3
      if (type === 3) throw corruptLog()
      offset += 3 + (type === 1 ? 1 : block >>> 3)
      if ((block & 1) !== 0) break
    }
    if ((descriptor & 4) !== 0) offset += 4
    if (offset > data.length) return
    yield { data: data.subarray(start, offset), decodedBytes }
  }
}

async function scanDecodedFrames(data: Buffer, consume: (chunk: Buffer) => void, chunkSize: number, previewOnly: boolean): Promise<void> {
  const stream = createZstdDecompress({ chunkSize, params: { [constants.ZSTD_d_windowLogMax]: 23 } })
  let rejectWrite: ((cause: Error) => void) | undefined
  let frameBytes = 0
  let fastBudget = zstdIndexFastBudget
  // The same decoder serves each frame. Consume output directly to avoid an iterator's
  // additional buffering and let only a single write contribute to the frame counter.
  stream.on('error', (cause: Error) => rejectWrite?.(cause))
  stream.on('data', (chunk: Buffer) => {
    try {
      frameBytes += chunk.length
      if (frameBytes > SESSION_LOG_LIMITS.frame) throw new SessionLogLimitError('frame')
      consume(chunk)
    } catch (cause: unknown) {
      stream.destroy(cause instanceof Error ? cause : new Error('Session log scan failed.', { cause }))
    }
  })
  try {
    for (const frame of zstdFrames(data)) {
      // An advertised small frame fits in one bounded output buffer. Avoid scheduling
      // hundreds of native jobs for 4 KiB slices, then yield between frames.
      const size = frame.decodedBytes
      if (previewOnly && size !== undefined && size >= 128 * 1024 && size <= MiB * 2 && size <= fastBudget) {
        fastBudget -= size
        consume(zstdDecompressSync(frame.data, {
          chunkSize: size + 1,
          maxOutputLength: size,
          params: { [constants.ZSTD_d_windowLogMax]: 23 },
        }))
        await setImmediate()
        continue
      }
      frameBytes = 0
      await new Promise<void>((resolve, reject) => {
        rejectWrite = reject
        stream.write(frame.data, (cause) => {
          if (cause) reject(cause)
          else if (!stream.destroyed) resolve()
        })
      })
    }
    if (rejectWrite !== undefined) {
      await new Promise<void>((resolve, reject) => {
        rejectWrite = reject
        stream.end((cause?: Error | null) => cause ? reject(cause) : resolve())
      })
    }
  } catch (cause: unknown) {
    const code = asRecord(cause)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ZSTD_error_checksum_wrong') throw corruptLog({ cause })
    throw cause
  } finally {
    stream.destroy()
  }
}

function hex(byte: number): boolean {
  return (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102)
}

// Find the first byte that needs the JSON string scanner, without copying the body.
function plainStringEnd(line: Buffer, offset: number): number {
  for (; offset < line.length; offset += 1) {
    const byte = line[offset]!
    if (byte < 32 || byte === 34 || byte === 92) break
  }
  return offset
}

/** Shorten overlong JSON strings for index scans without allocating the full decoded body. */
function indexJson(line: Buffer): Buffer {
  if (line.length <= indexStringBytes) return line
  const spans: Buffer[] = []
  let copied = 0
  for (let quote = line.indexOf(34); quote !== -1; quote = line.indexOf(34, quote + 1)) {
    const start = quote + 1
    let end = start
    let cursor = start
    let pastPrefix = false
    for (; cursor < line.length; cursor += 1) {
      if (!pastPrefix && cursor - start >= indexStringBytes) {
        pastPrefix = true
        cursor = plainStringEnd(line, cursor)
      }
      const byte = line[cursor]!
      if (byte === 34) break
      if (byte < 32) return line
      if (byte === 92) {
        const escape = line[++cursor]
        if (escape === 117) {
          for (let digit = 0; digit < 4; digit += 1) if (!hex(line[++cursor] ?? 0)) return line
        } else if (escape === undefined || !jsonEscapes.includes(escape)) {
          return line
        }
      }
      if (cursor - start < indexStringBytes) end = cursor + 1
    }
    if (cursor >= line.length) return line
    if (end !== cursor) {
      while (end > start && (line[end]! & 0xc0) === 0x80) end -= 1
      spans.push(line.subarray(copied, end))
      copied = cursor
    }
    quote = cursor
  }
  return spans.length === 0 ? line : Buffer.concat([...spans, line.subarray(copied)])
}

const pageStringBytes = Math.max(PAGED_SESSION_BUDGET.maxTextBytes, PAGED_SESSION_BUDGET.maxToolFieldBytes) + 16

/** Bound a SQLite JSON.stringify-produced row before converting it into a JS string.
 * The byte prefix still exceeds any displayed field limit, so normal page
 * projection retains its original text and truncation flags. The scanner
 * checks the syntax of the untouched suffix before dropping it.
 */
export function shortenPagedSessionRecord(bytes: Buffer, previewOnly = false): Buffer {
  if (bytes.length > SESSION_LOG_LIMITS.line) throw new SessionLogLimitError('line')
  if (!isUtf8(bytes)) throw corruptLog()
  return projectPageJson(bytes, previewOnly ? PAGED_SESSION_BUDGET.previewChars * 6 + 16 : pageStringBytes)
}

// Only leaf fields whose presentation is already byte-bounded are eligible.
const pageKeys = new Set(['type', 'data', 'message', 'content', 'text', 'arguments'])
const pathsByEventType = new Map([
  ['user/message', new Set(['data.content', 'data.content[].text', 'data.content[].arguments'])],
  ['assistant/message', new Set(['data.message.content', 'data.message.content[].text', 'data.message.content[].arguments'])],
  ['tool/call', new Set(['data.arguments'])],
  ['tool/result', new Set(['data.message.content', 'data.message.content[].text'])],
])
const pageValuePaths = new Set([...pathsByEventType.values()].flatMap(paths => [...paths]))

function jsonSpace(byte: number | undefined): boolean {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13
}

/** Clip display fields from canonical SQLite JSON without changing keys, IDs or metadata. */
function projectPageJson(line: Buffer, stringBytes: number): Buffer {
  if (line.length <= stringBytes) return line
  const spans: Buffer[] = []
  const containers: { path: string; array: boolean; key: string }[] = []
  const candidates: { path: string; from: number; to: number }[] = []
  let eventType = ''
  for (let cursor = 0; cursor < line.length; cursor += 1) {
    const byte = line[cursor]
    const parent = containers.at(-1)
    const path = parent === undefined ? '' : parent.array
      ? parent.path + '[]' : (parent.path === '' ? '' : parent.path + '.') + parent.key
    if (byte === 123 || byte === 91) {
      if (containers.length === 32) return line
      containers.push({ path, array: byte === 91, key: '' })
      continue
    }
    if (byte === 125 || byte === 93) {
      containers.pop()
      continue
    }
    if (byte !== 34) continue
    const start = cursor + 1
    let end = start
    let pastPrefix = false
    for (cursor = start; cursor < line.length; cursor += 1) {
      if (!pastPrefix && cursor - start >= stringBytes) {
        pastPrefix = true
        cursor = plainStringEnd(line, cursor)
      }
      const stringByte = line[cursor]!
      if (stringByte === 34) break
      if (stringByte < 32) return line
      if (stringByte === 92) {
        const escape = line[++cursor]
        if (escape === 117) {
          for (let digit = 0; digit < 4; digit += 1) if (!hex(line[++cursor] ?? 0)) return line
        } else if (escape === undefined || !jsonEscapes.includes(escape)) return line
      }
      if (cursor - start < stringBytes) end = cursor + 1
    }
    if (cursor >= line.length) return line
    let following = cursor + 1
    while (jsonSpace(line[following])) following += 1
    if (line[following] === 58 && parent !== undefined && !parent.array) {
      const key = cursor - start <= 16 ? line.toString('ascii', start, cursor) : '?'
      parent.key = pageKeys.has(key) ? key : '?'
      continue
    }
    if (path === 'type' && cursor - start < 32) eventType = line.toString('ascii', start, cursor)
    if (end !== cursor && pageValuePaths.has(path)) {
      while (end > start && (line[end]! & 0xc0) === 0x80) end -= 1
      candidates.push({ path, from: end, to: cursor })
    }
  }
  const eligible = pathsByEventType.get(eventType)
  if (eligible === undefined) return line
  let copied = 0
  for (const candidate of candidates) {
    if (!eligible.has(candidate.path)) continue
    spans.push(line.subarray(copied, candidate.from))
    copied = candidate.to
  }
  return spans.length === 0 ? line : Buffer.concat([...spans, line.subarray(copied)])
}

/** Visit one decoded record at a time. Raw JSON lines never leave the scan. */
export async function scanSessionLog(path: string, visit: (event: unknown) => void, previewOnly: boolean): Promise<void> {
  const compressed = /\.jsonl\.zst[d]?$/u.test(path)
  const file = await open(path, 'r')
  try {
    const snapshot = await file.stat()
    if (!snapshot.isFile()) throw corruptLog()
    if (compressed && snapshot.size > SESSION_LOG_LIMITS.compressed) throw new SessionLogLimitError('compressed')
    // The archive scan retains at most one decoded line. Its total is a work bound, not a buffer size.
    const decodedLimit = compressed ? SESSION_LOG_LIMITS.archiveDecoded : SESSION_LOG_LIMITS.decoded
    if (!compressed && snapshot.size > decodedLimit) throw new SessionLogLimitError('decoded')
    if (snapshot.size === 0) return
    let decoded = 0
    let carry: Buffer | undefined
    let pending = 0
    function consume(line: Buffer, tail: boolean): void {
      if (line.length === 0 || (line.length === 1 && line[0] === 13)) return
      let value: unknown
      try {
        value = JSON.parse((previewOnly ? indexJson(line) : line).toString('utf8'))
      } catch {
        if (tail) return
        throw corruptLog()
      }
      visit(value)
    }
    function consumeChunk(chunk: Buffer): void {
      decoded += chunk.length
      if (decoded > decodedLimit) throw new SessionLogLimitError('decoded')
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const end = newline === -1 ? chunk.length : newline
        const length = end - start
        if (pending + length > SESSION_LOG_LIMITS.line) throw new SessionLogLimitError('line')
        if (pending === 0 && newline !== -1) {
          consume(chunk.subarray(start, end), false)
        } else {
          carry ??= Buffer.allocUnsafe(SESSION_LOG_LIMITS.line)
          chunk.copy(carry, pending, start, end)
          pending += length
          if (newline !== -1) {
            consume(carry.subarray(0, pending), false)
            pending = 0
          }
        }
        start = end + 1
      }
    }
    if (compressed) {
      await scanDecodedFrames(await readPinned(file, snapshot.size), consumeChunk, previewOnly ? zstdIndexChunkBytes : zstdChunkBytes, previewOnly)
    } else {
      const chunks = file.createReadStream({ end: snapshot.size - 1, highWaterMark: chunkBytes, autoClose: false })
      for await (const chunk of chunks) consumeChunk(chunk as Buffer)
    }
    if (carry !== undefined && pending > 0) consume(carry.subarray(0, pending), true)
  } finally {
    await file.close()
  }
}
