import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { TzsError } from '@tzs/error'
import { DDL, OLDEST_SCHEMA, SCHEMA_VERSION, normalizeDdl } from './schema.ts'

/**
 * Error raised when a database cannot be opened by this build.
 *
 * `code` is stable so callers can branch on the reason without matching message text:
 * `db-newer` (written by a later build), `db-too-old` (predates the oldest migratable schema), and
 * `db-migration-failed` (an upgrade aborted inside its transaction, leaving the file unchanged).
 */
export class DatabaseVersionError extends TzsError {
  /** Narrowed so a caller can switch on the reason without re-checking the message. */
  declare readonly code: 'db-newer' | 'db-too-old' | 'db-migration-failed'
}

/** Names of the `kv` keys the store owns itself. Domain keys live in their own namespaces. */
export const KV = {
  schema: 'store.schema',
} as const

/**
 * A parameter accepted by the statement wrappers.
 * Kept as an alias so call sites read as intent rather than as a driver type.
 */
export type SqlValue = SQLInputValue

/** Summary of one schema upgrade applied to a database. */
export interface MigrationRecord {
  /** Schema version reached by the step. */
  readonly version: number
  /** ISO 8601 UTC instant the step committed. */
  readonly appliedAt: string
  /** Digest of the DDL this build installed. */
  readonly fingerprint: string
}

/**
 * Reads the schema version a database file records, without opening it for writing.
 *
 * A missing file, a file with no `kv` table, or a recorded value that is not a non-negative
 * integer all return undefined rather than throwing: {@link Store} opens the same file moments
 * later and reports the real problem, and raising here as well would give one condition two
 * different messages.
 * @param path - Database file.
 * @returns the recorded schema version, or undefined when the file is absent or records none.
 */
export function readSchemaVersion(path: string): number | undefined {
  if (!existsSync(path)) return undefined
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const present = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get()
    if (present === undefined) return undefined
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.schema)
    if (row === undefined) return undefined
    const parsed: unknown = JSON.parse(String(row.value))
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0) return undefined
    return parsed
  } finally {
    db.close()
  }
}

/**
 * Opens the orchestration database and applies the schema.
 *
 * The whole DDL list runs on every open. Every statement is `IF NOT EXISTS`, so an existing file
 * converges on the current layout without a version-specific code path, and a file left behind by a
 * failed upgrade is repaired by the next open rather than requiring manual intervention.
 *
 * @param path - Database file. Parent directories are created with owner-only permissions.
 * @param report - Receives errors from post-commit callbacks; they never fail the committed write.
 * @throws DatabaseVersionError when the file is newer than `SCHEMA_VERSION` or older than `OLDEST_SCHEMA`.
 */
export class Store {
  /** Underlying SQLite handle, exposed for read queries that stay inside a transaction. */
  readonly db: DatabaseSync

  /** Post-commit callbacks queued by the open transaction, one list per nesting level. */
  private readonly committed: (() => void)[][] = []
  /** Current savepoint nesting depth; zero means no transaction is open. */
  private depth = 0

  constructor(path: string, private readonly report: (error: unknown) => void = () => {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = FULL')
      this.db.exec('PRAGMA foreign_keys = ON')
      this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      const version = this.getVersion()
      if (version !== undefined && version > SCHEMA_VERSION) {
        throw new DatabaseVersionError(
          `This database was written by a newer build (schema ${version}); this build opens schema ${SCHEMA_VERSION}. `
            + 'Open it with the newer build, or start a new state directory.',
          'db-newer',
        )
      }
      if (version !== undefined && version < OLDEST_SCHEMA) {
        throw new DatabaseVersionError(
          `This database uses schema ${version}, older than schema ${OLDEST_SCHEMA} which this build cannot migrate; `
            + 'start with a new state directory.',
          'db-too-old',
        )
      }
      const install = version === undefined ? SCHEMA_VERSION : Math.max(version, OLDEST_SCHEMA)
      this.atomic(() => {
        for (const statement of DDL) this.db.exec(statement)
        if (version !== SCHEMA_VERSION) this.recordMigration(install)
        this.set(KV.schema, SCHEMA_VERSION)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** Reads the stored schema version, or undefined for a database that has never been initialized. */
  private getVersion(): number | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.schema)
    if (row === undefined) return undefined
    const parsed: unknown = JSON.parse(String(row.value))
    if (typeof parsed !== 'number' || !Number.isInteger(parsed)) {
      throw new DatabaseVersionError(`The stored schema version ${String(row.value)} is not an integer`, 'db-newer')
    }
    return parsed
  }

  /** Records the schema this build installed, so an operator can see when a file was last reopened by a new build. */
  private recordMigration(version: number): void {
    const fingerprint = createHash('sha256').update(normalizeDdl(DDL)).digest('hex').slice(0, 32)
    this.db
      .prepare('INSERT INTO migration (version, applied_at, fingerprint) VALUES (?, ?, ?) ON CONFLICT (version) DO NOTHING')
      .run(version, new Date().toISOString(), fingerprint)
  }

  /** Closes the SQLite handle. Safe to call once; a second call throws from the driver. */
  close(): void {
    this.db.close()
  }

  /**
   * Runs `operation` inside a savepoint, nested inside any open transaction.
   *
   * A failure rolls back only this level. Post-commit callbacks queued inside a level that rolls
   * back are discarded, and callbacks from a committed nested level are handed to its parent so they
   * run only once the outermost transaction commits. A callback that throws is reported rather than
   * failing work that already committed.
   * @param operation - Synchronous body whose writes belong to this savepoint.
   * @returns Whatever `operation` returns.
   */
  atomic<T>(operation: () => T): T {
    const level = this.depth
    const name = `tzs_atomic_${String(level)}`
    this.depth = level + 1
    this.committed[level] = []
    this.db.exec(`SAVEPOINT ${name}`)
    let value: T
    try {
      value = operation()
      this.db.exec(`RELEASE ${name}`)
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`)
      this.db.exec(`RELEASE ${name}`)
      throw error
    } finally {
      this.depth = level
    }
    const actions = this.committed.splice(level)[0] ?? []
    if (level > 0) this.committed[level - 1]?.push(...actions)
    else {
      for (const action of actions) {
        try {
          action()
        } catch (error) {
          this.report(error)
        }
      }
    }
    return value
  }

  /**
   * Schedules `action` for the outermost commit, or runs it immediately when no transaction is open.
   *
   * Use this for in-memory follow-ups that must not run for rolled-back work and need not survive a
   * restart, such as cancelling a live turn. Durable work belongs in the `effect` queue instead.
   * @param action - Callback to run after the write becomes visible.
   */
  afterCommit(action: () => void): void {
    if (this.depth > 0) this.committed[this.depth - 1]?.push(action)
    else action()
  }

  /** Reads and JSON-parses the `value` column of `name`, or returns undefined when absent. */
  get<V>(name: string): V | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(name)
    return row === undefined ? undefined : (JSON.parse(String(row.value)) as V)
  }

  /** Writes `value` under `name`, replacing any previous value in the same transaction. */
  set<V>(name: string, value: V): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(name, JSON.stringify(value))
  }

  /** Deletes the record at `name` if present. */
  delete(name: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(name)
  }

  /**
   * Lists keys under a prefix, in key order.
   * @param prefix - Literal prefix; `%` and `_` are escaped, so a prefix containing them still means itself.
   */
  keys(prefix: string): string[] {
    const pattern = `${prefix.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
    return this.db
      .prepare("SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key")
      .all(pattern)
      .map(row => String(row.key))
  }

  /**
   * Reads the schema upgrades applied to this file, oldest first.
   * @returns One record per migration this file has seen, in version order.
   */
  migrations(): MigrationRecord[] {
    return this.db
      .prepare('SELECT version, applied_at, fingerprint FROM migration ORDER BY version')
      .all()
      .map(row => ({ version: Number(row.version), appliedAt: String(row.applied_at), fingerprint: String(row.fingerprint) }))
  }

  /**
   * Reports whether a table carries a generated column named `name`.
   * Used by the schema assertions so a build cannot quietly drop the indexes the query planner needs.
   * @param table - Table to inspect; passed as a bound parameter, never interpolated.
   * @param name - Column name to look for.
   */
  hasGeneratedColumn(table: string, name: string): boolean {
    const rows = this.db.prepare('SELECT name, hidden FROM pragma_table_xinfo(?)').all(table)
    return rows.some(row => String(row.name) === name && Number(row.hidden) === 2)
  }

  /**
   * Runs a statement and returns the number of rows it changed.
   * @param sql - Statement text with `?` placeholders.
   * @param parameters - Values bound positionally.
   */
  run(sql: string, ...parameters: SqlValue[]): number {
    return Number(this.db.prepare(sql).run(...parameters).changes)
  }

  /**
   * Runs a statement and returns its first row, or undefined.
   * @param sql - Statement text with `?` placeholders.
   * @param parameters - Values bound positionally.
   */
  one<T>(sql: string, ...parameters: SqlValue[]): T | undefined {
    return this.db.prepare(sql).get(...parameters) as T | undefined
  }

  /**
   * Runs a statement and returns every row.
   * @param sql - Statement text with `?` placeholders.
   * @param parameters - Values bound positionally.
   */
  all<T>(sql: string, ...parameters: SqlValue[]): T[] {
    return this.db.prepare(sql).all(...parameters) as T[]
  }
}
