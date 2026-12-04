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

import { chmod, rm } from 'node:fs/promises'
import { backup as copyPages, DatabaseSync } from 'node:sqlite'
import { StateBackupError } from './errors.ts'

/** Private file mode for anything that holds user state. */
export const STATE_FILE_MODE = 0o600

/**
 * `kv` row the orchestration store writes its schema generation to.
 *
 * Mirrors `KV.schema` in `@tzs/orchestration-store`; duplicated so this package keeps its
 * three-dependency surface instead of importing the store it snapshots.
 */
const STORE_SCHEMA_KEY = 'store.schema'

/** What an integrity snapshot reports about one database. */
export interface DatabaseHealth {
  /** `'ok'` when `PRAGMA quick_check` found nothing to report. */
  readonly quickCheck: string
  /** The schema generation the database declares, from `kv` or `PRAGMA user_version`. */
  readonly schemaVersion: number
  /** Number of objects in `sqlite_master`; 0 means the file holds no schema at all. */
  readonly tableCount: number
}

function firstValue(row: Record<string, unknown> | undefined): unknown {
  return row === undefined ? undefined : Object.values(row)[0]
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
  let schemaVersion = 0
  let tableCount: unknown
  try {
    database = new DatabaseSync(path)
    quickCheck = firstValue(database.prepare('PRAGMA quick_check').get())
    schemaVersion = declaredSchemaVersion(database, firstValue(database.prepare('PRAGMA user_version').get()))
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
  return { quickCheck, schemaVersion, tableCount: Number(tableCount) }
}

/**
 * The schema generation a database actually declares, from whichever source owns it.
 *
 * The orchestration store keeps its version in `kv` under `store.schema` and leaves
 * `PRAGMA user_version` at 0, so the pragma alone reports 0 for a database that is really
 * at {@link storeSchemaVersion}. Any database without that row keeps the pragma value.
 * @param database - open connection to the database being read.
 * @param pragmaVersion - value already read from `PRAGMA user_version`.
 * @returns the declared generation, never negative.
 */
function declaredSchemaVersion(database: DatabaseSync, pragmaVersion: unknown): number {
  try {
    const hasKv = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get()
    if (hasKv !== undefined) {
      const row = database.prepare('SELECT value FROM kv WHERE key = ?').get(STORE_SCHEMA_KEY)
      const stored: unknown = row === undefined ? undefined : JSON.parse(String((row as Record<string, unknown>)['value']))
      if (typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0) return stored
    }
  } catch {
    // A kv table this probe cannot read is not a version claim; fall through to the pragma.
  }
  return typeof pragmaVersion === 'number' ? pragmaVersion : 0
}

/**
 * Try a real SQLite exclusive lock on the private hard link only. Never give this
 * connection a copy of the live WAL or rollback journal: the link shares main pages
 * but has its own sidecar namespace. No SQL changes are issued.
 */
export function isRestoreProbeIdle(alias: string): boolean {
  return !probeDatabaseForRestore(alias, false).busy
}

/** Result of the exclusive restore probe, including optional schema read under the same lock. */
type RestoreProbe = { readonly busy: true } | { readonly busy: false; readonly schemaVersion?: number }

/**
 * Start a real write transaction, with no application writes. In rollback-journal mode
 * an exclusive-locking SELECT still coexists with BEGIN IMMEDIATE (a RESERVED lock).
 * In WAL mode exclusive locking also detects connections using the shared WAL index.
 * @param path - a private schema copy or sidecar-isolated lock alias.
 * @param readSchema - read the actual schema; false for the lock-only alias.
 * @returns Busy, or the schema read while holding the exclusive transaction.
 */
export function probeDatabaseForRestore(path: string, readSchema = true): RestoreProbe {
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path)
    database.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;')
    const schemaVersion = readSchema
      ? declaredSchemaVersion(database, firstValue(database.prepare('PRAGMA user_version').get()))
      : undefined
    database.exec('ROLLBACK')
    return schemaVersion === undefined ? { busy: false } : { busy: false, schemaVersion }
  } catch (error) {
    // Node exposes SQLite's extended result code. Use the base code so variants such as
    // SQLITE_BUSY_RECOVERY are treated the same and do not depend on message wording.
    const code = (error as { errcode?: number }).errcode
    const primary = code === undefined ? undefined : code & 0xff
    if (primary === 5 || primary === 6) return { busy: true }
    // A genuinely unreadable SQLite format can still be repaired from a valid archive.
    if (primary === 11 || primary === 26) return { busy: false }
    throw new StateBackupError(`could not safely probe ${path}`, { cause: error })
  } finally {
    // Close can checkpoint only sidecars in the private probe directory.
    database?.close()
  }
}
