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

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, rm } from 'node:fs/promises'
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
 * @param path - database file to inspect.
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
 * Read just `PRAGMA user_version`, without the table-count check {@link readDatabaseHealth}
 * runs: the restore compares the archive's version against a host database that may be
 * older, empty, or damaged, and every one of those outcomes is a comparison, not a failure.
 * @param path - database file that may or may not exist.
 * @returns the stored version, or undefined when the file cannot be read at all.
 */
export function readSchemaVersion(path: string): number | undefined {
  // Opening and closing a WAL database checkpoints it, which deletes `-wal` and rewrites the
  // database; the restore compares versions against the user's live state directory, so the
  // bytes are put back exactly as they were found.
  const snapshot = snapshotProbeFiles(path)
  let database: DatabaseSync | undefined
  let version: unknown
  try {
    database = new DatabaseSync(path)
    version = readRecordedSchema(database)
  } catch {
    return undefined
  } finally {
    database?.close()
    if (snapshot !== undefined) restoreProbeFiles(path, snapshot)
  }
  return typeof version === 'number' ? version : 0
}

/**
 * The three files a read-only look may disturb: the database and its WAL sidecars.
 *
 * Opening a WAL database read-write and closing it lets SQLite checkpoint and delete `-wal`,
 * which drops committed pages the caller was only supposed to look at. `ROLLBACK` avoids the
 * commit that triggers a checkpoint but not the checkpoint on close, and even a reader rewrites
 * `-shm`, so every probe puts back the bytes it found instead of assuming it left them alone.
 */
const PROBE_FILES = ['', '-wal', '-shm'] as const

/** Bytes of one database and its sidecars, taken before a probe is allowed to open it. */
type ProbeSnapshot = ReadonlyMap<string, Buffer>

/**
 * Capture the bytes a probe is about to disturb.
 * @returns the snapshot, or undefined when a live writer holds a sidecar: rewriting bytes under
 * an open writer would corrupt it, so the probe leaves the files alone instead.
 */
function snapshotProbeFiles(path: string): ProbeSnapshot | undefined {
  const snapshot = new Map<string, Buffer>()
  try {
    for (const suffix of PROBE_FILES) {
      const file = `${path}${suffix}`
      snapshot.set(suffix, existsSync(file) ? readFileSync(file) : Buffer.alloc(0))
    }
  } catch {
    return undefined
  }
  return snapshot
}

function restoreProbeFiles(path: string, snapshot: ProbeSnapshot): void {
  for (const suffix of PROBE_FILES) {
    const file = `${path}${suffix}`
    const before = snapshot.get(suffix) ?? Buffer.alloc(0)
    if (before.length === 0) {
      rmSync(file, { force: true })
      continue
    }
    if (existsSync(file) && readFileSync(file).equals(before)) continue
    writeFileSync(file, before)
  }
}

/**
 * Probe whether anything else holds the database: an open Host, or a second connection.
 *
 * `BEGIN EXCLUSIVE` is the only portable answer, because a WAL reader still permits writes
 * and a shared lock proves nothing. A read-only connection cannot answer it at all: it either
 * fails outright or misses a writer, so the probe needs write access and must therefore put
 * back what it found.
 * @param path - database path that may or may not exist.
 * @returns true when another connection holds a write lock.
 */
export function isDatabaseInUse(path: string): boolean {
  const snapshot = snapshotProbeFiles(path)
  let database: DatabaseSync | undefined
  let busy: boolean
  try {
    database = new DatabaseSync(path)
    database.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK;')
    busy = false
  } catch (error) {
    // A database SQLite cannot read at all is not "in use"; the restore may be exactly the
    // repair it needs, so only a lock verdict refuses.
    busy = /locked|busy/i.test(String(error))
  } finally {
    // A failed ROLLBACK leaves the transaction open; closing releases the lock either way.
    database?.close()
  }
  // Only an idle verdict can have checkpointed anything; a refused `BEGIN EXCLUSIVE` wrote
  // nothing, and the snapshot is absent when a live writer held a sidecar.
  if (!busy && snapshot !== undefined) restoreProbeFiles(path, snapshot)
  return busy
}
