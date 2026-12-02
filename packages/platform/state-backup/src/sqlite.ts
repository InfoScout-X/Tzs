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
 * Read a database's integrity verdict and schema version.
 * @param path - database file to inspect.
 * @returns `'ok'` plus the recorded `PRAGMA user_version`.
 * @throws StateBackupError when the file is not a readable database or fails `quick_check`.
 */
export function readDatabaseHealth(path: string): { readonly quickCheck: string; readonly schemaVersion: number } {
  let database: DatabaseSync | undefined
  let quickCheck: unknown
  let schemaVersion: unknown
  try {
    database = new DatabaseSync(path)
    quickCheck = firstValue(database.prepare('PRAGMA quick_check').get())
    schemaVersion = firstValue(database.prepare('PRAGMA user_version').get())
  } catch (error) {
    throw new StateBackupError(`could not read ${path}`, { cause: error })
  } finally {
    database?.close()
  }
  if (quickCheck !== 'ok') {
    throw new StateBackupError(`integrity check failed for ${path}: ${String(quickCheck)}`)
  }
  // A file with no tables still passes quick_check, so an empty snapshot must be caught by
  // the caller comparing table counts; here the version is what the manifest records.
  const version = typeof schemaVersion === 'number' ? schemaVersion : 0
  return { quickCheck, schemaVersion: version }
}

/**
 * Probe whether anything else holds the database: an open Host, or a second connection.
 *
 * `BEGIN EXCLUSIVE` is the only portable answer, because a WAL reader still permits writes
 * and a shared lock proves nothing. The probe takes the lock only for the instant it needs
 * and rolls back, so it leaves no trace in the file.
 * @param path - database path that may or may not exist.
 * @returns true when another connection holds a write lock.
 */
export function isDatabaseInUse(path: string): boolean {
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path)
    database.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;')
    return false
  } catch (error) {
    // A database SQLite cannot read at all is not "in use"; the restore may be exactly the
    // repair it needs, so only a lock verdict refuses.
    return /locked|busy/i.test(String(error))
  } finally {
    database?.close()
  }
}
