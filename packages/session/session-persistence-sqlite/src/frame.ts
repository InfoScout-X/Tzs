/**
 * Frame encoding for stored event batches: one durable write stores one frame
 * holding its events as JSON lines, Zstandard-compressed when the store's
 * compression is `zstd` and the frame shrinks, otherwise as UTF-8 text. Rows
 * compress together, so a frame of many events reaches the ratio of a
 * compressed log file, while a frame of one event costs no more than storing
 * it raw. @module
 */
import { Readable } from 'node:stream'
import { constants, createZstdDecompress, zstdCompressSync, zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import type { SessionReadProjection } from '@tzs/session-persistence'

const decompress = promisify(zstdDecompress)

/** Physical frame encoding selected by the plugin's `compression` config. */
export type FrameCompression = 'zstd' | 'none'

/** Stored `frames.codec` for UTF-8 JSON lines; a format constant, never reinterpreted. */
export const FRAME_CODEC_UTF8 = 0
/** Stored `frames.codec` for one Zstandard frame of UTF-8 JSON lines; a format constant, never reinterpreted. */
export const FRAME_CODEC_ZSTD = 1
/**
 * Zstandard level for stored frames: the format default, chosen for decode
 * speed on the read path; a level change needs no schema change because every
 * frame is self-describing.
 */
const ZSTD_LEVEL = 3
const ZSTD_OPTIONS = { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } }

/** One encoded frame: the stored bytes, their codec, and the number of events they hold. */
export interface EncodedFrame {
  readonly codec: typeof FRAME_CODEC_UTF8 | typeof FRAME_CODEC_ZSTD
  readonly bytes: Buffer
  readonly count: number
}

/**
 * Encode one batch of event JSON texts as a frame. Synchronous: a batch costs
 * milliseconds at most, and callers yield between batches of a long import.
 * @param lines - the batch's events, each serialized as one JSON text without newlines.
 * @param compression - `zstd` compresses when that is smaller; `none` stores the text.
 * @returns the frame to store.
 */
export function encodeFrame(lines: readonly string[], compression: FrameCompression): EncodedFrame {
  const utf8 = Buffer.from(lines.join('\n'), 'utf8')
  if (compression === 'zstd') {
    const frame = zstdCompressSync(utf8, ZSTD_OPTIONS)
    if (frame.length < utf8.length) return { codec: FRAME_CODEC_ZSTD, bytes: frame, count: lines.length }
  }
  return { codec: FRAME_CODEC_UTF8, bytes: utf8, count: lines.length }
}

/**
 * Decode one stored frame back to its event JSON texts. A compressed frame
 * decompresses on the libuv thread pool, so callers may decode several frames
 * concurrently; a text frame decodes inline.
 * @param codec - the frame's stored codec.
 * @param bytes - the frame's stored bytes.
 * @returns the JSON text of each event, in sequence order.
 * @throws {RangeError} for an unknown codec; a corrupt frame rejects with the Zstandard error.
 */
export async function decodeFrame(codec: number, bytes: Uint8Array): Promise<string[]> {
  switch (codec) {
    case FRAME_CODEC_UTF8: return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8').split('\n')
    case FRAME_CODEC_ZSTD: return (await decompress(bytes)).toString('utf8').split('\n')
    default: throw new RangeError(`unknown SQLite frame codec ${String(codec)}`)
  }
}

/** Only Node SQLite's fresh, full-view BLOB is eligible; no source byte view escapes. */
function releaseOwnedBlob(bytes: Uint8Array): void {
  const backing = bytes.buffer
  if (!(backing instanceof ArrayBuffer) || bytes.byteOffset !== 0 || bytes.byteLength !== backing.byteLength) return
  const transferable: ArrayBuffer & { transfer?: (length: number) => ArrayBuffer } = backing
  transferable.transfer?.(0)
}

const MAX_RAW_CARRY_BYTES = 2 * 1024 * 1024
let idleRawCarry: Buffer | undefined

function takeRawCarry(size: number): Buffer {
  if (idleRawCarry !== undefined && idleRawCarry.length >= size) {
    const carry = idleRawCarry
    idleRawCarry = undefined
    return carry
  }
  return Buffer.allocUnsafe(size)
}

/** Read one projected frame without allocating its full raw/decoded payload in JS. */
export async function decodeProjectedFrame(codec: number, chunks: Iterable<Uint8Array>,
  physicalBytes: number, count: number, projection: SessionReadProjection, signal?: AbortSignal, borrowedChunks = false): Promise<readonly string[]> {
  const lines: string[] = []
  const maxLine = projection.maxLineBytes
  const maxDecoded = count * (maxLine + 1)
  let decoded = 0
  let carry: Buffer | undefined
  const reuseCarry = codec === FRAME_CODEC_UTF8 && maxLine <= MAX_RAW_CARRY_BYTES
  let pending = 0
  const push = (line: Buffer) => {
    if (lines.length >= count) throw new RangeError('SQLite frame contains too many physical lines')
    lines.push(projection.projectUtf8(line))
  }
  const consume = (bytes: Uint8Array, final = false) => {
    signal?.throwIfAborted()
    decoded += bytes.byteLength
    if (decoded > maxDecoded) throw projection.lineLimitError()
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const length = end - start
      if (pending + length > maxLine) throw projection.lineLimitError()
      if (pending === 0 && (newline !== -1 || final)) push(chunk.subarray(start, end))
      else {
        carry ??= reuseCarry ? takeRawCarry(maxLine) : Buffer.allocUnsafe(maxLine)
        chunk.copy(carry, pending, start, end)
        pending += length
        if (newline !== -1 || final) { push(carry.subarray(0, pending)); pending = 0 }
      }
      start = end + 1
    }
  }
  const finish = () => {
    if (pending > 0 && carry !== undefined) push(carry.subarray(0, pending))
    if (lines.length !== count) throw new RangeError('SQLite frame does not match its physical line count')
    return lines
  }
  if (codec === FRAME_CODEC_UTF8) {
    try {
      for (const chunk of chunks) {
        try { consume(chunk, decoded + chunk.byteLength === physicalBytes) } finally {
          if (!borrowedChunks) releaseOwnedBlob(chunk)
        }
      }
      if (decoded !== physicalBytes) throw new RangeError('SQLite frame payload length changed')
      return finish()
    } finally {
      // Raw decode completes synchronously. A nested projection takes a distinct
      // buffer while this one is checked out; asynchronous Zstd never borrows it.
      if (reuseCarry && carry !== undefined && (idleRawCarry === undefined || idleRawCarry.length < carry.length)) {
        idleRawCarry = carry
      }
    }
  }
  if (codec === FRAME_CODEC_ZSTD) {
    const decoder = createZstdDecompress({ chunkSize: 64 * 1024 })
    const input = borrowedChunks ? undefined : Readable.from(chunks, { objectMode: false })
    let feeding: Promise<void> | undefined
    try {
      if (input === undefined) {
        // Await the transform's per-write callback before reusing the backing buffer.
        feeding = feedBorrowedZstd(decoder, chunks).catch((error: Error) => { decoder.destroy(error) })
      } else {
        input.on('error', error => decoder.destroy(error))
        input.pipe(decoder)
      }
      for await (const chunk of decoder) consume(chunk as Buffer)
    } finally {
      input?.destroy()
      decoder.destroy()
      await feeding
    }
  } else {
    throw new RangeError('unknown SQLite frame codec ' + String(codec))
  }
  return finish()
}

/** Feed borrowed Zstd input only after the transform no longer references it. */
async function feedBorrowedZstd(decoder: ReturnType<typeof createZstdDecompress>, chunks: Iterable<Uint8Array>): Promise<void> {
  for (const bytes of chunks) {
    if (decoder.destroyed) return
    await new Promise<void>((resolve, reject) => {
      // A zlib Transform destroyed during a native write may emit 'close'
      // without invoking that write's callback. Stop without reusing the view.
      const closed = () => resolve()
      decoder.once('close', closed)
      decoder.write(bytes, error => {
        decoder.off('close', closed)
        if (error == null) resolve()
        else reject(error)
      })
    })
    if (decoder.destroyed) return
  }
  decoder.end()
}
