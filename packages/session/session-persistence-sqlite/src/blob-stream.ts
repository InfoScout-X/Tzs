// reuse-exempt: Windows SQLite read-only incremental BLOB access.
import { realpath, stat } from 'node:fs/promises'
import { win32 } from 'node:path'

const SQLITE_OPEN_READONLY = 1
const SQLITE_OPEN_NOFOLLOW = 0x01000000
const SQLITE_ROW = 100
export const BLOB_CHUNK_BYTES = 256 * 1024

type Handle = unknown
type HandleOut = [Handle | null]
interface Bindings {
  open: (path: string, out: HandleOut, flags: number, vfs: null) => number
  close: (db: Handle) => number
  busyTimeout: (db: Handle, timeout: number) => number
  readOnly: (db: Handle, name: string) => number
  prepare: (db: Handle, sql: string, length: number, out: HandleOut, tail: null) => number
  bindInt: (stmt: Handle, parameter: number, value: number) => number
  step: (stmt: Handle) => number
  columnString: (stmt: Handle, column: number) => string | null
  columnInt: (stmt: Handle, column: number) => number | bigint
  finalize: (stmt: Handle) => number
  blobOpen: (db: Handle, schema: string, table: string, column: string, rowId: number, write: 0, out: HandleOut) => number
  blobBytes: (blob: Handle) => number
  blobRead: (blob: Handle, output: Buffer, length: number, offset: number) => number
  blobClose: (blob: Handle) => number
}

let apiPromise: Promise<Bindings | undefined> | undefined
async function load(): Promise<Bindings | undefined> {
  try {
    const koffi = (await import('koffi')).default
    const kernel = koffi.load('kernel32.dll')
    const getSystemDirectory = kernel.func('__stdcall', 'GetSystemDirectoryW', 'uint', ['void*', 'uint']) as
      (buffer: Buffer, maxChars: number) => number
    const directory = Buffer.alloc(1024)
    const chars = getSystemDirectory(directory, directory.length / 2)
    if (chars === 0 || chars >= directory.length / 2) return undefined
    const systemPath = directory.toString('utf16le', 0, chars * 2)
    if (!drivePath(systemPath)) return undefined
    const lib = koffi.load(win32.join(systemPath, 'winsqlite3.dll'))
    const version = lib.func('int sqlite3_libversion_number()') as () => number
    if (version() < 3037000) return undefined // STRICT table support.
    const out = koffi.out(koffi.pointer('void', 2))
    return {
      open: lib.func('sqlite3_open_v2', 'int', ['str', out, 'int', 'void*']) as Bindings['open'],
      close: lib.func('int sqlite3_close_v2(void*)') as Bindings['close'],
      busyTimeout: lib.func('int sqlite3_busy_timeout(void*, int)') as Bindings['busyTimeout'],
      readOnly: lib.func('int sqlite3_db_readonly(void*, const char*)') as Bindings['readOnly'],
      prepare: lib.func('sqlite3_prepare_v2', 'int', ['void*', 'str', 'int', out, 'void*']) as Bindings['prepare'],
      bindInt: lib.func('int sqlite3_bind_int64(void*, int, int64)') as Bindings['bindInt'],
      step: lib.func('int sqlite3_step(void*)') as Bindings['step'],
      columnString: lib.func('str sqlite3_column_text(void*, int)') as Bindings['columnString'],
      columnInt: lib.func('int64 sqlite3_column_int64(void*, int)') as Bindings['columnInt'],
      finalize: lib.func('int sqlite3_finalize(void*)') as Bindings['finalize'],
      blobOpen: lib.func('sqlite3_blob_open', 'int', ['void*', 'str', 'str', 'str', 'int64', 'int', out]) as Bindings['blobOpen'],
      blobBytes: lib.func('int sqlite3_blob_bytes(void*)') as Bindings['blobBytes'],
      blobRead: lib.func('int sqlite3_blob_read(void*, void*, int, int)') as Bindings['blobRead'],
      blobClose: lib.func('int sqlite3_blob_close(void*)') as Bindings['blobClose'],
    }
  } catch {
    return undefined
  }
}

function drivePath(path: string): boolean {
  return /^[a-z]:[\\/]/iu.test(path)
}

function check(result: number, operation: string): void {
  if (result !== 0) throw new Error(`Read-only SQLite ${operation} failed (${String(result)})`)
}

/** Validated append-only identity obtained from the primary SQLite connection. */
export interface BlobFrame {
  readonly rowId: number
  readonly segment: string
  readonly start: number
  readonly count: number
  readonly codec: number
  readonly payloadSize: number
}

/**
 * Consume borrowed chunks before advancing the iterator. Windows uses handle-scoped
 * file locks; on POSIX another SQLite library in this process could close an fd
 * and inadvertently drop node:sqlite's process-scoped fcntl locks. Keep those
 * systems on the same connection's portable reader.
 */
export async function withFrameBlob<T>(filename: string | null, frame: BlobFrame, timeout: number,
  consume: (chunks: Iterable<Uint8Array>) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (process.platform !== 'win32' || filename === null || !drivePath(filename)) return undefined
  if (!Number.isSafeInteger(frame.rowId) || frame.payloadSize > 0x7fffffff) return undefined
  signal?.throwIfAborted()
  const api = await (apiPromise ??= load())
  if (api === undefined) return undefined
  const path = await realpath(filename)
  if (win32.resolve(path).toLowerCase() !== win32.resolve(filename).toLowerCase()) return undefined
  const before = await stat(path, { bigint: true })
  if (!before.isFile()) return undefined
  signal?.throwIfAborted()
  const db: HandleOut = [null], statement: HandleOut = [null], blob: HandleOut = [null]
  try {
    if (api.open(path, db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, null) !== 0) return undefined
    if (api.readOnly(db[0], 'main') !== 1) return undefined
    check(api.busyTimeout(db[0], timeout), 'busy timeout')
    const after = await stat(path, { bigint: true })
    if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) return undefined
    signal?.throwIfAborted()
    check(api.prepare(db[0], 'SELECT segment_uuid, start_seq, end_seq, codec, length(payload) FROM frames WHERE rowid = ?',
      -1, statement, null), 'prepare')
    check(api.bindInt(statement[0], 1, frame.rowId), 'bind')
    const row = statement[0]
    // Keep this statement positioned on its row until blob_close, pinning the
    // WAL snapshot across metadata validation and the entire BLOB traversal.
    if (api.step(row) !== SQLITE_ROW || api.columnString(row, 0) !== frame.segment ||
      Number(api.columnInt(row, 1)) !== frame.start || Number(api.columnInt(row, 2)) !== frame.start + frame.count ||
      Number(api.columnInt(row, 3)) !== frame.codec || Number(api.columnInt(row, 4)) !== frame.payloadSize) return undefined
    if (api.blobOpen(db[0], 'main', 'frames', 'payload', frame.rowId, 0, blob) !== 0) return undefined
    if (api.blobBytes(blob[0]) !== frame.payloadSize) throw new Error('SQLite frame payload changed')
    function* chunks() {
      const buffer = Buffer.allocUnsafe(BLOB_CHUNK_BYTES)
      for (let offset = 0; offset < frame.payloadSize; offset += buffer.length) {
        signal?.throwIfAborted()
        const length = Math.min(buffer.length, frame.payloadSize - offset)
        check(api!.blobRead(blob[0], buffer, length, offset), 'read blob')
        yield buffer.subarray(0, length)
      }
    }
    // Do not catch decoding/consumption failures and replay from a different snapshot.
    return await consume(chunks())
  } finally {
    try {
      if (blob[0] !== null) check(api.blobClose(blob[0]), 'close blob')
    } finally {
      try {
        if (statement[0] !== null) api.finalize(statement[0])
      } finally {
        if (db[0] !== null) check(api.close(db[0]), 'close database')
      }
    }
  }
}
