// reuse-exempt: Integration coverage for incrementally reading SQLite frame BLOBs.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { BLOB_CHUNK_BYTES, withFrameBlob } from '../src/blob-stream.ts'
import { decodeProjectedFrame, encodeFrame, FRAME_CODEC_UTF8, FRAME_CODEC_ZSTD } from '../src/frame.ts'

const projection = {
  maxLineBytes: 2 * 1024 * 1024,
  lineLimitError: () => new RangeError('line too long'),
  projectUtf8: (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'),
}
const moderate = { maxLineBytes: 1024, lineLimitError: projection.lineLimitError, projectUtf8: projection.projectUtf8 }
const chunked = (payload: Buffer, chunkSize = BLOB_CHUNK_BYTES) => ({
  *[Symbol.iterator]() {
    const scratch = Buffer.allocUnsafe(chunkSize)
    for (let offset = 0; offset < payload.length; offset += chunkSize) {
      const length = payload.copy(scratch, 0, offset, offset + chunkSize)
      yield scratch.subarray(0, length)
    }
  },
})

describe('borrowed projected frame chunks', () => {
  it.each(['none', 'zstd'] as const)('keeps borrowed %s input alive and preserves UTF-8 across chunk boundaries', async compression => {
    const lines = [JSON.stringify('a'.repeat(BLOB_CHUNK_BYTES - 2) + '🔬'), JSON.stringify('末尾'), JSON.stringify('ß')]
    const frame = encodeFrame(lines, compression)
    const codec = compression === 'zstd' ? FRAME_CODEC_ZSTD : FRAME_CODEC_UTF8
    expect(frame.codec).toBe(codec)
    const chunks = chunked(frame.bytes, compression === 'zstd' ? 17 : BLOB_CHUNK_BYTES)
    await expect(decodeProjectedFrame(codec, chunks, frame.bytes.length, lines.length, projection, undefined, true)).resolves.toEqual(lines)
  })

  it('does not overwrite an outer carry during nested raw projection', async () => {
    const outer = Buffer.from(JSON.stringify('outer-🔬'))
    const inner = Buffer.from(JSON.stringify('inner-の'))
    let nested: Promise<readonly string[]> | undefined
    const reentrant = {
      ...projection,
      projectUtf8: (line: Uint8Array) => {
        nested = decodeProjectedFrame(FRAME_CODEC_UTF8, chunked(inner, 3), inner.length, 1, projection, undefined, true)
        return projection.projectUtf8(line)
      },
    }
    const result = await decodeProjectedFrame(FRAME_CODEC_UTF8, chunked(outer, 4), outer.length, 1, reentrant, undefined, true)
    expect(result).toEqual([outer.toString('utf8')])
    await expect(nested).resolves.toEqual([inner.toString('utf8')])
  })

  it('rejects invalid compressed input and shuts down consumption after a line budget failure', async () => {
    const invalid = Buffer.alloc(65, 99)
    await expect(decodeProjectedFrame(FRAME_CODEC_ZSTD, chunked(invalid, 7), invalid.length, 1, moderate,
      undefined, true)).rejects.toThrow()
    const frame = encodeFrame([JSON.stringify('abc'.repeat(300_000))], 'zstd')
    expect(frame.codec).toBe(FRAME_CODEC_ZSTD)
    await expect(decodeProjectedFrame(frame.codec, chunked(frame.bytes, 17), frame.bytes.length, 1, moderate,
      undefined, true)).rejects.toThrow('line too long')
  })
})

describe('native SQLite incremental read', () => {
  it.each(['none', 'zstd'] as const)('streams wide %s BLOB from a pinned WAL view and releases it after abort', async compression => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-blob-stream-'))
    const dbPath = join(root, '档案.sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE frames (segment_uuid TEXT NOT NULL, start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, codec INTEGER NOT NULL,
          payload BLOB NOT NULL, PRIMARY KEY (segment_uuid, start_seq)) STRICT;`)
      const lines = [JSON.stringify('a'.repeat(BLOB_CHUNK_BYTES - 2) + '🔬'),
        JSON.stringify(randomBytes(675_000).toString('base64')), JSON.stringify('last line')]
      const frame = encodeFrame(lines, compression)
      expect(frame.codec).toBe(compression === 'zstd' ? FRAME_CODEC_ZSTD : FRAME_CODEC_UTF8)
      expect(frame.bytes.byteLength).toBeGreaterThan(2 * BLOB_CHUNK_BYTES)
      const insert = db.prepare('INSERT INTO frames VALUES (?, ?, ?, ?, ?)')
      const inserted = insert.run('slice', 0, lines.length, frame.codec, frame.bytes)
      const identity = { rowId: Number(inserted.lastInsertRowid), segment: 'slice', start: 0, count: lines.length,
        codec: frame.codec, payloadSize: frame.bytes.byteLength }
      let called = false
      const decoded = await withFrameBlob(db.location('main'), identity, 2000, chunks => {
        called = true
        const checked = {
          *[Symbol.iterator]() {
            let backing: ArrayBufferLike | undefined
            for (const bytes of chunks) {
              if (backing === undefined) {
                backing = bytes.buffer
                insert.run('slice', lines.length, lines.length + 1, FRAME_CODEC_UTF8, Buffer.from('{}'))
              }
              expect(bytes.buffer).toBe(backing)
              expect(bytes.byteLength).toBeLessThanOrEqual(BLOB_CHUNK_BYTES)
              yield bytes
            }
          },
        }
        return decodeProjectedFrame(frame.codec, checked, frame.bytes.byteLength, lines.length, projection, undefined, true)
      })
      if (process.platform !== 'win32') {
        expect(called).toBe(false)
        expect(decoded).toBeUndefined()
        return
      }
      expect(called).toBe(true)
      expect(decoded).toEqual(lines)
      expect(db.prepare('SELECT count(*) AS count FROM frames').get()?.['count']).toBe(2)
      await expect(withFrameBlob(dbPath, { ...identity, segment: 'stale' }, 2000, async () => {
        throw new Error('mismatched frame consumed')
      })).resolves.toBeUndefined()
      const controller = new AbortController()
      await expect(withFrameBlob(dbPath, identity, 2000, async chunks => {
        for (const bytes of chunks) {
          expect(bytes.byteLength).toBe(BLOB_CHUNK_BYTES)
          controller.abort(new Error('test abort'))
        }
      }, controller.signal)).rejects.toThrow('test abort')
      expect(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.['busy']).toBe(0)
    } finally {
      db.close()
      try { renameSync(dbPath, join(root, 'closed.sqlite')) }
      finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
})
