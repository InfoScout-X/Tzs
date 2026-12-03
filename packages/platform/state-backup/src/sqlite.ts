/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:13-81 (MIT)
 * sync-upstream: no —— 只读参考快照，本仓不跟随其后续改动
 * Online SQLite copy, integrity snapshot, and exclusive-probe for the state databases.
 *
 * `VACUUM INTO` rebuilds indexes and needs the application's own SQL functions, and a raw
 * `copyFile` of a live WAL database loses committed pages still sitting in `-wal`. The
 * `node:sqlite` page copy reads through one open connection and restarts when another
 * writer commits, so a running Host can be backed up without stopping it.
 * @module @tzs/state-backup/sqlite
 */

import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { backup as copyPages, DatabaseSync } from 'node:sqlite'
import { StateBackupError } from './errors.ts'

/** Private file mode for anything that holds user state. */
export const STATE_FILE_MODE = 0o600

/** What an integrity snapshot reports about one database. */
export interface DatabaseHealth {
  /** `'ok'` when `PRAGMA quick_check` found nothing to report. */
  readonly quickCheck: string
  /** `PRAGMA user_version`, the schema generation the manifest records. */
  readonly schemaVersion: number
  /** Number of objects in `sqlite_master`; 0 means the file holds no schema at all. */
  readonly tableCount: number
}

function firstValue(row: Record<string, unknown> | undefined): unknown {
  return row === undefined ? undefined : Object.values(row)[0]
}

/**
 * Read the schema generation a database records.
 *
 * Two conventions are in use: `PRAGMA user_version` (memory, runs, sessions, autoloop) and a
 * row in the `kv` table under `store.schema` (the orchestration store, which never sets
 * `user_version`). Reading only the pragma would record `0` for `orchestrator.sqlite` and turn
 * the restore's schema comparison into a no-op for the one database it matters most for.
 */
function readRecordedSchema(database: DatabaseSync): unknown {
  const pragma = firstValue(database.prepare('PRAGMA user_version').get())
  if (pragma !== 0) return pragma
  try {
    const row = database.prepare("SELECT value FROM kv WHERE key = 'store.schema'").get()
    const value = firstValue(row)
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    // No `kv` table, or a value that is not JSON: not this convention, keep the pragma answer.
    return pragma
  }
}

/**
 * Copy one database through the SQLite online-backup API.
 * @param sourcePath - database being backed up; it may be open and live.
 * @param targetPath - destination file, replaced if present.
 * @throws StateBackupError when the source cannot be opened or the page copy fails.
 */
export async function copyDatabaseOnline(sourcePath: string, targetPath: string): Promise<void> {
  let source: DatabaseSync | undefined
  try {
    source = new DatabaseSync(sourcePath)
    await copyPages(source, targetPath)
  } catch (error) {
    await rm(targetPath, { force: true })
    throw new StateBackupError(`could not copy ${sourcePath}`, { cause: error })
  } finally {
    source?.close()
  }
  await chmod(targetPath, STATE_FILE_MODE)
}

/**
 * Read a database's integrity verdict, schema version and object count.
 * @param path - database file to inspect; it must not be live, the staging copies never are.
 * @throws StateBackupError when the file is not a readable database or fails `quick_check`.
 */
export function readDatabaseHealth(path: string): DatabaseHealth {
  let database: DatabaseSync | undefined
  let quickCheck: unknown
  let schemaVersion: unknown
  let tableCount: unknown
  try {
    database = new DatabaseSync(path)
    quickCheck = firstValue(database.prepare('PRAGMA quick_check').get())
    schemaVersion = readRecordedSchema(database)
    tableCount = firstValue(database.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").get())
  } catch (error) {
    throw new StateBackupError(`could not read ${path}`, { cause: error })
  } finally {
    database?.close()
  }
  if (quickCheck !== 'ok') {
    throw new StateBackupError(`integrity check failed for ${path}: ${String(quickCheck)}`)
  }
  // A file with no tables still passes quick_check, so an empty snapshot would otherwise be
  // accepted and overwrite a real database with nothing.
  if (tableCount === undefined || Number(tableCount) === 0) {
    throw new StateBackupError(`integrity check failed for ${path}: the database holds no tables`)
  }
  return {
    quickCheck,
    schemaVersion: typeof schemaVersion === 'number' ? schemaVersion : 0,
    tableCount: Number(tableCount),
  }
}

/**
 * Read the schema generation of a database that belongs to the user, without touching it.
 *
 * Opening and closing a WAL database checkpoints it: `-wal` disappears, the main file is
 * rewritten, and committed rows move. The restore compares versions against the user's live
 * state directory, so the comparison reads a copy instead — and the copy has to carry `-wal`
 * and `-shm`, because the orchestration store keeps its schema generation in the `kv` table
 * and a freshly written row can still be sitting in the log rather than in the database.
 * @param path - database file that may or may not exist.
 * @returns the stored version, or undefined when the file cannot be read at all.
 */
export async function readSchemaVersion(path: string): Promise<number | undefined> {
  if (!existsSync(path)) return undefined
  let scratch: string | undefined
  let version: unknown
  try {
    scratch = await mkdtemp(join(tmpdir(), 'tzs-schema-probe-'))
    const copy = join(scratch, basename(path))
    await copyFile(path, copy)
    for (const suffix of ['-wal', '-shm'] as const) {
      if (existsSync(`${path}${suffix}`)) await copyFile(`${path}${suffix}`, `${copy}${suffix}`)
    }
    const database = new DatabaseSync(copy)
    try {
      version = readRecordedSchema(database)
    } finally {
      database.close()
    }
  } catch (error) {
    // Returning undefined here would read as "this machine holds no such database" and let a
    // stale archive through the version gate unjudged; the file exists, so say so.
    throw new StateBackupError(`could not read the schema of ${path}`, { cause: error })
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
  }
  return typeof version === 'number' ? version : 0
}

/**
 * Rename a file aside and straight back.
 *
 * Windows refuses to rename a file any process holds open, which makes this the only occupancy
 * test that opens nothing and writes nothing: an earlier probe took `BEGIN EXCLUSIVE` on the
 * database and put the bytes back afterwards, which left a window where the process could die
 * between the checkpoint and the restore and silently delete `-wal`.
 * shortcut: the rename can fail for reasons other than a lock (ACL denial, a share without
 * delete access), and then the restore refuses a database nobody holds. That errs towards the
 * safe side, and it keeps the one invariant that matters: the probe never writes.
 * @returns true when the rename succeeded, i.e. nothing held the file.
 */
function renameProbe(file: string): boolean {
  const aside = `${file}.tzs-probe`
  try {
    renameSync(file, aside)
  } catch {
    return false
  }
  try {
    renameSync(aside, file)
    return true
  } catch {
    // The file is now named `<file>.tzs-probe`; leaving it there loses the user's data, and
    // reporting an occupied database is the only answer the caller can act on.
    return false
  }
}

/**
 * Probe whether anything else holds the database: an open Host, or a second connection.
 *
 * A WAL database keeps a `-shm` file open for as long as any connection exists, so that is the
 * file to test first; a rollback-journal database has no sidecar and only the main file can
 * answer. A read-only connection cannot answer the question at all — it either fails outright
 * or misses a writer — which is why the probe tests handles instead of taking a lock.
 * @param path - database path that may or may not exist.
 * @returns true when another connection holds the file open.
 */
export function isDatabaseInUse(path: string): boolean {
  const sidecar = `${path}-shm`
  if (existsSync(sidecar)) return !renameProbe(sidecar)
  return existsSync(path) ? !renameProbe(path) : false
}
