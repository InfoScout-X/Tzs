import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TzsError } from '@tzs/error'

/** Name of the database file inside the state directory. */
export const DATABASE_FILE = 'orchestrator.sqlite'

/** Suffixes SQLite appends to a database in WAL mode. */
const WAL_SUFFIXES = ['-wal', '-shm'] as const

/** Prefix used by the HTTP idempotency ledger inside the `kv` table. */
const IDEMPOTENCY_KV_PREFIX = 'idempotency:'

/** Domain collections tracked when detecting post-snapshot writes and building reconciliation exports. */
export const RECONCILE_TABLES = [
  'trigger',
  'ticket',
  'assignment',
  'delivery',
  'effect',
  'outbox',
  'domain_event',
  'idempotency',
  'finding',
  'intervention',
] as const

/** One domain collection name tracked by rollback diffing and reconciliation. */
export type ReconcileTable = (typeof RECONCILE_TABLES)[number]

/** Count of new or modified records per tracked domain collection. */
export type ReconcileCounts = Readonly<Record<ReconcileTable, number>>

/** Scalar column value preserved in a deterministic reconciliation row. */
export type ReconcileScalar = string | number | null

/** One live record that is absent from or modified relative to the target snapshot. */
export interface ReconcileRecord {
  /** Domain dedupe key identifying the record across snapshot and live databases. */
  readonly dedupeKey: string
  /** Whether the record was added after the snapshot or updated in place. */
  readonly change: 'added' | 'updated'
  /** Complete row columns from the live database, sorted deterministically by column name. */
  readonly row: Readonly<Record<string, ReconcileScalar>>
}

/** Deterministic JSON reconciliation payload written by {@link reconcileRollback}. */
export interface ReconcileExport {
  /** Format version of the reconciliation export file. */
  readonly formatVersion: 1
  /** Schema version verified on the snapshot. */
  readonly schemaVersion: number
  /** ISO 8601 UTC instant when the reconciliation export was generated. */
  readonly generatedAt: string
  /** Absolute path to the snapshot being reconciled against. */
  readonly snapshotPath: string
  /** Absolute path to the pre-rollback backup of the live database. */
  readonly preRollbackSnapshotPath: string
  /** Per-collection counts of records present in the live database that are absent or newer than the snapshot. */
  readonly counts: ReconcileCounts
  /** Total number of new or modified records across all tracked collections. */
  readonly totalNewRecords: number
  /** Records grouped by tracked collection name, sorted deterministically by `dedupeKey`. */
  readonly records: Readonly<Record<ReconcileTable, readonly ReconcileRecord[]>>
}

/** Error raised when a backup or restore cannot complete. */
export class SnapshotError extends TzsError {
  /** Narrowed so a caller can switch on the reason without re-checking the message. */
  declare readonly code: 'snapshot-failed' | 'restore-failed'
}

/** Result of a completed backup. */
export interface SnapshotResult {
  /** Absolute path of the written snapshot, including its timestamp suffix. */
  readonly path: string
  /** Number of snapshot files retained after the write, counting this one. */
  readonly retained: number
}

/** Options accepted by {@link snapshotDatabase}. */
export interface SnapshotOptions {
  /**
   * Number of snapshots to keep. §7.7 requires one before a migration plus seven daily ones, so the
   * default keeps a week of hourly-safe history without unbounded growth.
   */
  readonly keep?: number
  /** Directory for snapshots; defaults to `<state>/snapshots`. */
  readonly directory?: string
  /** Clock injected for tests; defaults to `Date.now`. */
  readonly now?: () => number
}

/** Options accepted by {@link restoreSnapshot}. */
export interface RestoreOptions {
  /**
   * Override the §11.5 guard when the live database contains writes newer than the snapshot.
   * Defaults to `false`, which refuses to overwrite newer live data.
   */
  readonly force?: boolean
}

/** Result of a completed {@link restoreSnapshot} call. */
export interface RestoreResult {
  /** Path of the live database file that was replaced. */
  readonly restoredPath: string
  /** Number of new or modified domain records detected in the live database before restoring. */
  readonly newerWriteCount: number
  /** `'clean'` when no newer writes existed; `'forced'` when overwritten via `{ force: true }`. */
  readonly mode: 'clean' | 'forced'
}

/** Options accepted by {@link reconcileRollback}. */
export interface ReconcileOptions {
  /** Explicit file path for the reconciliation JSON export; defaults to `<state>/reconcile-<timestamp>.json`. */
  readonly outputPath?: string
  /** Clock injected for tests; defaults to `Date.now`. */
  readonly now?: () => number
  /** Snapshot retention count passed to the pre-rollback backup. */
  readonly keep?: number
  /** Directory for the pre-rollback backup; defaults to `<state>/snapshots`. */
  readonly snapshotDirectory?: string
}

/** Result of a completed {@link reconcileRollback} call. */
export interface ReconcileResult {
  /** Pre-rollback backup of the live database taken before reconciliation. */
  readonly preRollbackSnapshot: SnapshotResult
  /** Path to the deterministic JSON reconciliation export file. */
  readonly exportPath: string
  /** Per-collection counts of new or modified records exported. */
  readonly counts: ReconcileCounts
  /** Sum of all counts in {@link counts}. */
  readonly totalNewRecords: number
}

/**
 * Copies the orchestration database into `<directory>/<timestamp>.sqlite` using SQLite's online
 * backup, so the snapshot is consistent even while another connection has the file open.
 *
 * Copying the file byte-wise would capture a torn WAL; the backup API reads through it.
 *
 * @param stateDirectory - State directory holding `orchestrator.sqlite`.
 * @param options - Retention count, snapshot directory and clock.
 * @returns The written path and how many snapshots survive retention.
 * @throws SnapshotError when the database is missing or the backup fails.
 */
export function snapshotDatabase(stateDirectory: string, options: SnapshotOptions = {}): SnapshotResult {
  return writeSnapshot(stateDirectory, options, undefined)
}

/**
 * Internal snapshot implementation that optionally protects a snapshot path from retention pruning.
 * @param stateDirectory - State directory holding `orchestrator.sqlite`.
 * @param options - Retention count, snapshot directory and clock.
 * @param protectedPath - Resolved path that must not be pruned during retention cleanup.
 * @returns The written path and how many snapshots survive retention.
 */
function writeSnapshot(
  stateDirectory: string,
  options: SnapshotOptions,
  protectedPath: string | undefined,
): SnapshotResult {
  const source = join(stateDirectory, DATABASE_FILE)
  const directory = options.directory ?? join(stateDirectory, 'snapshots')
  const keep = options.keep ?? 8
  const now = options.now ?? Date.now
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const target = uniqueFilePath(directory, formatStamp(now()), '.sqlite')
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
    } finally {
      db.close()
    }
  } catch (error) {
    throw new SnapshotError(
      `Could not snapshot ${source}: ${error instanceof Error ? error.message : String(error)}`,
      'snapshot-failed',
      { cause: error },
    )
  }
  return { path: target, retained: prune(directory, keep, protectedPath) }
}

/**
 * Formats an epoch millisecond timestamp into a filesystem-safe UTC stamp.
 * @param epochMs - Instant in epoch milliseconds.
 * @returns Stamp such as `2026-11-26T15-00-00Z`.
 */
function formatStamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/u, 'Z')
}

/**
 * Picks a non-colliding file path in `directory`, appending `-1`, `-2`, ... if the base path exists.
 * @param directory - Target directory.
 * @param baseName - Filename stem without extension.
 * @param extension - Filename suffix including leading dot.
 * @returns A path that does not currently exist on disk.
 */
function uniqueFilePath(directory: string, baseName: string, extension: string): string {
  let candidate = join(directory, `${baseName}${extension}`)
  let suffix = 1
  while (existsSync(candidate)) {
    candidate = join(directory, `${baseName}-${String(suffix)}${extension}`)
    suffix += 1
  }
  return candidate
}

/**
 * Deterministic code-unit string comparison, independent of OS locale.
 * @param left - First string.
 * @param right - Second string.
 * @returns Negative, zero, or positive integer.
 */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Deletes the oldest snapshots beyond `keep`, never deleting `protectedPath`.
 * @param directory - Snapshot directory to prune.
 * @param keep - Number of newest snapshots to retain.
 * @param protectedPath - Optional resolved path excluded from deletion.
 * @returns How many snapshots remain.
 */
function prune(directory: string, keep: number, protectedPath?: string): number {
  const limit = Math.max(1, keep)
  const files = readdirSync(directory)
    .filter(name => name.endsWith('.sqlite'))
    .map(name => {
      const fullPath = join(directory, name)
      return { name, fullPath, resolved: resolve(fullPath), at: statSync(fullPath).mtimeMs }
    })
    .sort((left, right) => right.at - left.at || compareStrings(right.name, left.name))
  let kept = 0
  for (const file of files) {
    if (kept < limit) {
      kept += 1
      continue
    }
    if (protectedPath !== undefined && file.resolved === protectedPath) {
      kept += 1
      continue
    }
    removeDatabase(file.fullPath)
  }
  return kept
}

/**
 * Verifies that `snapshotPath` is readable and carries `expectedVersion`.
 * @param snapshotPath - Snapshot file to validate.
 * @param expectedVersion - Schema version required by the caller.
 * @throws SnapshotError when the snapshot is missing, unreadable, or carries another schema version.
 */
function verifySnapshotVersion(snapshotPath: string, expectedVersion: number): void {
  let version: number | undefined
  try {
    const db = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const row = db.prepare("SELECT value FROM kv WHERE key = 'store.schema'").get()
      if (row !== undefined) version = Number(JSON.parse(String(row.value)))
    } finally {
      db.close()
    }
  } catch (error) {
    throw new SnapshotError(
      `Could not read the snapshot ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`,
      'restore-failed',
      { cause: error },
    )
  }
  if (version !== expectedVersion) {
    throw new SnapshotError(
      `The snapshot ${snapshotPath} carries schema ${String(version)}; this build opens schema ${String(expectedVersion)}. `
        + 'Restore it with the matching build, or start a new state directory.',
      'restore-failed',
    )
  }
}

/**
 * Reports whether `table` exists in `db`.
 * @param db - Open SQLite handle.
 * @param table - Table name to check.
 */
function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined
}

/**
 * Converts a SQLite driver value into a deterministic JSON-safe scalar.
 * @param value - Raw column value returned by `node:sqlite`.
 */
function normalizeScalar(value: unknown): ReconcileScalar {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  return JSON.stringify(value)
}

/**
 * Normalizes a SQLite row into a plain object with keys sorted in deterministic code-unit order.
 * @param raw - Raw row returned by `StatementSync.all()`.
 */
function normalizeRow(raw: Record<string, unknown>): Record<string, ReconcileScalar> {
  const normalized: Record<string, ReconcileScalar> = {}
  for (const key of Object.keys(raw).sort(compareStrings)) normalized[key] = normalizeScalar(raw[key])
  return normalized
}

/**
 * Extracts a string column value from a normalized row, returning `''` when absent or null.
 * @param row - Normalized row.
 * @param column - Column name.
 */
function stringColumn(row: Readonly<Record<string, ReconcileScalar>>, column: string): string {
  const value = row[column]
  return value === null || value === undefined ? '' : String(value)
}

/**
 * Computes the domain dedupe key for one normalized row of `table`.
 * @param table - Tracked domain collection.
 * @param row - Normalized row from SQLite.
 */
function dedupeKeyFor(table: ReconcileTable, row: Readonly<Record<string, ReconcileScalar>>): string {
  switch (table) {
    case 'trigger':
      return JSON.stringify([stringColumn(row, 'source'), stringColumn(row, 'thread'), stringColumn(row, 'external_id')])
    case 'ticket':
    case 'assignment':
    case 'delivery':
    case 'finding':
      return stringColumn(row, 'id')
    case 'effect':
      return JSON.stringify([stringColumn(row, 'kind'), stringColumn(row, 'key')])
    case 'outbox': {
      const channel = stringColumn(row, 'channel')
      const externalId = stringColumn(row, 'external_id')
      return channel !== '' && externalId !== '' ? JSON.stringify([channel, externalId]) : stringColumn(row, 'id')
    }
    case 'domain_event':
      return stringColumn(row, 'event_id')
    case 'idempotency': {
      const key = stringColumn(row, 'key')
      return key.startsWith(IDEMPOTENCY_KV_PREFIX) ? key.slice(IDEMPOTENCY_KV_PREFIX.length) : key
    }
    case 'intervention': {
      const requestId = stringColumn(row, 'request_id')
      return requestId !== '' ? requestId : stringColumn(row, 'id')
    }
  }
}

/**
 * Reads all rows of a tracked domain collection from `db`, indexed by domain dedupe key.
 * @param db - Open read-only SQLite handle.
 * @param table - Tracked domain collection.
 */
function readCollection(db: DatabaseSync, table: ReconcileTable): Map<string, Record<string, ReconcileScalar>> {
  const map = new Map<string, Record<string, ReconcileScalar>>()
  if (table === 'idempotency') {
    if (tableExists(db, 'kv')) {
      const kvRows = db
        .prepare("SELECT key, value FROM kv WHERE key LIKE 'idempotency:%' ORDER BY key")
        .all() as Record<string, unknown>[]
      for (const raw of kvRows) {
        const row = normalizeRow(raw)
        map.set(dedupeKeyFor('idempotency', row), row)
      }
    }
    if (tableExists(db, 'idempotency')) {
      const tableRows = db.prepare('SELECT * FROM idempotency').all() as Record<string, unknown>[]
      for (const raw of tableRows) {
        const row = normalizeRow(raw)
        map.set(dedupeKeyFor('idempotency', row), row)
      }
    }
    return map
  }
  if (!tableExists(db, table)) return map
  const rows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
  for (const raw of rows) {
    const row = normalizeRow(raw)
    map.set(dedupeKeyFor(table, row), row)
  }
  return map
}

interface DatabaseDiff {
  readonly counts: ReconcileCounts
  readonly totalNewRecords: number
  readonly records: Readonly<Record<ReconcileTable, readonly ReconcileRecord[]>>
}

/**
 * Compares all tracked domain collections in `livePath` against `snapshotPath`.
 * Every record present in `livePath` that is absent from `snapshotPath` or modified relative to it
 * is returned, sorted deterministically by domain dedupe key.
 * @param snapshotPath - Baseline snapshot database.
 * @param livePath - Live database (or pre-rollback copy of it).
 */
function diffDatabases(snapshotPath: string, livePath: string): DatabaseDiff {
  const snapshotDb = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    const liveDb = new DatabaseSync(livePath, { readOnly: true })
    try {
      const counts = {} as Record<ReconcileTable, number>
      const records = {} as Record<ReconcileTable, readonly ReconcileRecord[]>
      let totalNewRecords = 0
      for (const table of RECONCILE_TABLES) {
        const baseline = readCollection(snapshotDb, table)
        const current = readCollection(liveDb, table)
        const diffs: ReconcileRecord[] = []
        for (const [dedupeKey, row] of current.entries()) {
          const previous = baseline.get(dedupeKey)
          if (previous === undefined) {
            diffs.push({ dedupeKey, change: 'added', row })
          } else if (JSON.stringify(row) !== JSON.stringify(previous)) {
            diffs.push({ dedupeKey, change: 'updated', row })
          }
        }
        diffs.sort((left, right) => compareStrings(left.dedupeKey, right.dedupeKey))
        counts[table] = diffs.length
        records[table] = diffs
        totalNewRecords += diffs.length
      }
      return { counts, totalNewRecords, records }
    } finally {
      liveDb.close()
    }
  } finally {
    snapshotDb.close()
  }
}

/**
 * Restores a snapshot over the live database (clean rollback mode of §11.5).
 *
 * The caller must have stopped writing: the store is closed, the lock is held, and the Host is not
 * running. §11.5 separates two rollback cases: with no new writes since the snapshot the file is
 * cleanly replaced; when the live database already contains newer domain writes, this function
 * refuses to overwrite it by default so post-snapshot data is never silently discarded. Use
 * {@link reconcileRollback} to preserve and export newer writes, or pass `{ force: true }` to
 * explicitly discard them.
 *
 * @param snapshotPath - Snapshot written by {@link snapshotDatabase}.
 * @param stateDirectory - State directory receiving the snapshot.
 * @param expectedVersion - Schema version the running build can open; a snapshot from another schema is refused.
 * @param options - Set `{ force: true }` to overwrite a live database that has newer domain writes.
 * @returns Details of the restored file, newer write count, and mode (`'clean'` or `'forced'`).
 * @throws SnapshotError when the snapshot is missing/unreadable/wrong schema, or when newer writes exist without `force`.
 */
export function restoreSnapshot(
  snapshotPath: string,
  stateDirectory: string,
  expectedVersion: number,
  options: RestoreOptions = {},
): RestoreResult {
  verifySnapshotVersion(snapshotPath, expectedVersion)
  const target = join(stateDirectory, DATABASE_FILE)
  if (resolve(snapshotPath) === resolve(target)) {
    throw new SnapshotError(
      `Refusing to restore ${snapshotPath} onto itself; pass a snapshot stored outside the live database path.`,
      'restore-failed',
    )
  }
  let newerWriteCount = 0
  let inspectionFailed = false
  if (existsSync(target)) {
    try {
      newerWriteCount = diffDatabases(snapshotPath, target).totalNewRecords
    } catch (error) {
      if (options.force !== true) {
        throw new SnapshotError(
          `Could not inspect the live database ${target} for post-snapshot writes: ${error instanceof Error ? error.message : String(error)}`,
          'restore-failed',
          { cause: error },
        )
      }
      inspectionFailed = true
    }
  }
  if (newerWriteCount > 0 && options.force !== true) {
    throw new SnapshotError(
      `Refusing to overwrite ${target} with ${snapshotPath}: the live database contains ${String(newerWriteCount)} `
        + 'new or modified domain record(s) written since the snapshot. '
        + 'Use reconcileRollback to snapshot the live database and export post-snapshot records without overwriting it, '
        + 'or pass { force: true } to discard newer writes.',
      'restore-failed',
    )
  }
  try {
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
    removeDatabase(target)
    copyFileSync(snapshotPath, target)
  } catch (error) {
    throw new SnapshotError(
      `Could not restore ${snapshotPath} over ${target}: ${error instanceof Error ? error.message : String(error)}`,
      'restore-failed',
      { cause: error },
    )
  }
  return {
    restoredPath: target,
    newerWriteCount,
    mode: newerWriteCount > 0 || inspectionFailed ? 'forced' : 'clean',
  }
}

/**
 * Reconciles a live database that has received new writes against an earlier snapshot (§11.5).
 *
 * Unlike {@link restoreSnapshot}, this function never overwrites the live database with the older
 * backup. Instead it validates the snapshot schema version, takes a pre-rollback snapshot of the
 * live database so nothing is lost, diffs all tracked domain collections by their domain dedupe
 * keys, and writes a deterministic JSON reconciliation export containing every record present in
 * the live database that is absent from or modified relative to the snapshot.
 *
 * @param snapshotPath - Baseline snapshot written by {@link snapshotDatabase}.
 * @param stateDirectory - State directory holding the live `orchestrator.sqlite`.
 * @param expectedVersion - Schema version the running build can open; a snapshot from another schema is refused.
 * @param options - Optional output path, clock, and pre-rollback snapshot settings.
 * @returns The pre-rollback backup, export file path, per-collection counts, and total new records.
 * @throws SnapshotError when the snapshot is invalid, the live backup fails, or the export cannot be written.
 */
export function reconcileRollback(
  snapshotPath: string,
  stateDirectory: string,
  expectedVersion: number,
  options: ReconcileOptions = {},
): ReconcileResult {
  verifySnapshotVersion(snapshotPath, expectedVersion)
  const timestamp = (options.now ?? Date.now)()
  const snapshotOptions: SnapshotOptions = {
    now: () => timestamp,
    ...(options.keep === undefined ? {} : { keep: options.keep }),
    ...(options.snapshotDirectory === undefined ? {} : { directory: options.snapshotDirectory }),
  }
  const preRollbackSnapshot = writeSnapshot(stateDirectory, snapshotOptions, resolve(snapshotPath))
  let diff: DatabaseDiff
  try {
    diff = diffDatabases(snapshotPath, preRollbackSnapshot.path)
  } catch (error) {
    throw new SnapshotError(
      `Could not diff live snapshot ${preRollbackSnapshot.path} against ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`,
      'restore-failed',
      { cause: error },
    )
  }
  const exportPath = options.outputPath ?? uniqueFilePath(stateDirectory, `reconcile-${formatStamp(timestamp)}`, '.json')
  const payload: ReconcileExport = {
    formatVersion: 1,
    schemaVersion: expectedVersion,
    generatedAt: new Date(timestamp).toISOString(),
    snapshotPath: resolve(snapshotPath),
    preRollbackSnapshotPath: resolve(preRollbackSnapshot.path),
    counts: diff.counts,
    totalNewRecords: diff.totalNewRecords,
    records: diff.records,
  }
  try {
    mkdirSync(dirname(exportPath), { recursive: true, mode: 0o700 })
    writeFileSync(exportPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  } catch (error) {
    throw new SnapshotError(
      `Could not write reconciliation export ${exportPath}: ${error instanceof Error ? error.message : String(error)}`,
      'restore-failed',
      { cause: error },
    )
  }
  return {
    preRollbackSnapshot,
    exportPath,
    counts: diff.counts,
    totalNewRecords: diff.totalNewRecords,
  }
}

/**
 * Removes a database file together with its WAL sidecars.
 *
 * Leaving `-wal` behind would replay pre-restore writes into the restored file on the next open.
 * @param path - Database path, with or without the sidecar suffixes.
 */
function removeDatabase(path: string): void {
  for (const suffix of ['', ...WAL_SUFFIXES]) rmSync(`${path}${suffix}`, { force: true })
}
