/**
 * Single-file SQLite store for `@tzs/ame-memory`.
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with WAL mode, `synchronous = FULL`,
 * `foreign_keys = ON`, and `PRAGMA user_version` migration = 2. Every memory mutation flows
 * through controlled versioned operations and updates `memory_fts` inside the same
 * transaction. Physical deletion is intentionally absent.
 * @module @tzs/ame-memory/store
 */

import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ApiError,
  newId,
  normalizeText,
  toUtcInstant,
  utcNow,
  type MemoryConsolidationResult,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import {
  consolidateDecayedMemories,
  unconsolidateMemoryEntry,
  type ConsolidateDecayedOptions,
  type UnconsolidateResult,
} from './consolidation-engine.ts'
import {
  DEFAULT_DECAY_THRESHOLD,
  pinMemoryEntry,
  recomputeDecayScores as recomputeDecayScoresFor,
  recordMemoryAccessBatch,
  type RecomputeDecayOptions,
  type RecomputeDecayResult,
} from './decay.ts'
import { selectForContext, type ContextMemorySnippet, type SelectForContextOptions } from './inject.ts'
import {
  EPISODE_OUTCOMES,
  EpisodeInputSchema,
  MEMORY_ENTRY_SELECT,
  MEMORY_OP_TYPES,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  applyMemoryOperation,
  archiveMemoryEntry,
  rollbackMemoryEntry,
  rowToMemoryEntry,
  rowToMemoryOperation,
  type Episode,
  type EpisodeInput,
  type EpisodeOutcome,
  type MemoryDb,
  type MemoryEntry,
  type MemoryEntryRow,
  type MemoryOperation,
  type MemoryOperationInput,
  type MemoryOperationRow,
  type MemorySnapshot,
  type MemoryStats,
  type MemoryStatus,
  type OperationResult,
  type SqlParam,
} from './operations.ts'
import {
  searchMemory,
  searchMemoryWithDiagnostics,
  type MemorySearchDiagnostics,
  type MemorySearchParams,
  type MemorySearchResponse,
} from './search.ts'

/** Current `PRAGMA user_version` schema version of the AME memory database. */
export const AME_SCHEMA_VERSION = 2

/** Error thrown when opening a memory database whose `PRAGMA user_version` exceeds this build. */
export class MemoryDatabaseVersionError extends TzsError {
  declare readonly code: 'db-newer' | 'db-invalid-version'
}

/** Options accepted by {@link AmeMemoryStore}. */
export interface AmeMemoryStoreOptions {
  /** Wall clock returning epoch milliseconds; injected in tests for deterministic timestamps. */
  readonly now?: () => number
}

/** Optional filters for {@link AmeMemoryStore.listEpisodes}. */
export interface ListEpisodesOptions {
  readonly scope?: string
  readonly sessionId?: string
  readonly unconsolidatedOnly?: boolean
  readonly limit?: number
}

/** Optional filters for {@link AmeMemoryStore.listMemories}. */
export interface ListMemoriesOptions {
  readonly scope?: string
  readonly status?: MemoryStatus
  readonly pinned?: boolean
  readonly minDecayScore?: number
  readonly maxDecayScore?: number
  /** `null` selects entries that were never consolidated; a string selects one merged parent. */
  readonly consolidatedInto?: string | null
  readonly limit?: number
}

/** One field that changed between two adjacent snapshots of the same memory entry. */
export interface MemoryTimelineChange {
  readonly field: string
  readonly before: unknown
  readonly after: unknown
}

/** One version-history point of a memory entry: the operation, its snapshot, and the delta. */
export interface MemoryTimelinePoint {
  readonly operation: MemoryOperation
  readonly snapshot: MemorySnapshot
  readonly changes: readonly MemoryTimelineChange[]
}

/** Aggregate memory counters used by the memory inspector (S29). */
export interface MemoryStoreStats {
  readonly scope: string | null
  readonly total: number
  readonly active: number
  readonly conflicted: number
  readonly archived: number
  readonly pinned: number
  /** Active, unpinned entries whose stored `decay_score` is below the default threshold. */
  readonly decayed: number
  readonly consolidated: number
  readonly consolidatedParents: number
}

interface EpisodeRow {
  readonly id: string
  readonly session_id: string
  readonly seq_start: number
  readonly seq_end: number
  readonly excerpt: string
  readonly scope: string
  readonly source_outcome: string
  readonly created_at: string
}

function sqlIn(values: readonly string[]): string {
  return values.map(value => `'${value}'`).join(', ')
}

const MIGRATION_V1_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS episode (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    seq_start INTEGER NOT NULL CHECK (seq_start >= 0),
    seq_end INTEGER NOT NULL CHECK (seq_end >= seq_start),
    excerpt TEXT NOT NULL,
    scope TEXT NOT NULL,
    source_outcome TEXT NOT NULL CHECK (source_outcome IN (${sqlIn(EPISODE_OUTCOMES)})),
    created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_entry (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN (${sqlIn(MEMORY_TYPES)})),
    scope TEXT NOT NULL,
    entity TEXT,
    attribute TEXT,
    value_text TEXT,
    excerpt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${sqlIn(MEMORY_STATUSES)})),
    version INTEGER NOT NULL CHECK (version >= 1),
    evidence_refs TEXT NOT NULL CHECK (json_valid(evidence_refs) AND json_array_length(evidence_refs) >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_operation (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memory_entry (id),
    version INTEGER NOT NULL CHECK (version >= 1),
    op_type TEXT NOT NULL CHECK (op_type IN (${sqlIn(MEMORY_OP_TYPES)})),
    actor TEXT NOT NULL,
    source_episode_id TEXT REFERENCES episode (id),
    reason TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
    at TEXT NOT NULL,
    UNIQUE (memory_id, version)
  ) STRICT`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    memory_id UNINDEXED,
    scope UNINDEXED,
    content,
    tokenize='trigram'
  )`,
  `CREATE TABLE IF NOT EXISTS memory_consolidation (
    idempotency_key TEXT PRIMARY KEY,
    episode_id TEXT REFERENCES episode (id),
    memory_id TEXT REFERENCES memory_entry (id),
    processed_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS episode_scope_created ON episode (scope, created_at DESC, id ASC)',
  'CREATE INDEX IF NOT EXISTS episode_session ON episode (session_id, seq_start, seq_end)',
  'CREATE INDEX IF NOT EXISTS memory_entry_scope_status ON memory_entry (scope, status, created_at DESC, id ASC)',
  'CREATE INDEX IF NOT EXISTS memory_entry_entity_attr ON memory_entry (scope, entity, attribute) WHERE entity IS NOT NULL AND attribute IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS memory_operation_memory ON memory_operation (memory_id, version ASC)',
  'CREATE INDEX IF NOT EXISTS memory_consolidation_episode ON memory_consolidation (episode_id) WHERE episode_id IS NOT NULL',
]

/**
 * Additive v2 migration: access heat, pin flag, decay score, and the consolidation back-pointer.
 *
 * Applied only when the on-disk `PRAGMA user_version` is below 2, inside the same transaction
 * that stamps the new version. Every column has a default, so existing v1 rows stay valid and
 * no row is rewritten or removed.
 */
const MIGRATION_V2_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['access_count', 'ALTER TABLE memory_entry ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0)'],
  ['last_accessed_at', 'ALTER TABLE memory_entry ADD COLUMN last_accessed_at TEXT'],
  ['pinned', 'ALTER TABLE memory_entry ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))'],
  ['decay_score', 'ALTER TABLE memory_entry ADD COLUMN decay_score REAL NOT NULL DEFAULT 1.0 CHECK (decay_score >= 0.0)'],
  ['consolidated_into', 'ALTER TABLE memory_entry ADD COLUMN consolidated_into TEXT REFERENCES memory_entry (id)'],
]

const MIGRATION_V2_INDEXES: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS memory_entry_decay ON memory_entry (scope, status, pinned, decay_score ASC)',
  'CREATE INDEX IF NOT EXISTS memory_entry_consolidated_into ON memory_entry (consolidated_into) WHERE consolidated_into IS NOT NULL',
]

function rowToEpisode(row: EpisodeRow): Episode {
  return {
    id: row.id,
    sessionId: row.session_id,
    seqRange: [Number(row.seq_start), Number(row.seq_end)],
    excerpt: row.excerpt,
    scope: row.scope,
    sourceOutcome: row.source_outcome as EpisodeOutcome,
    createdAt: row.created_at,
  }
}

/**
 * Diff two adjacent snapshots of the same memory entry.
 * @param before - earlier snapshot.
 * @param after - later snapshot.
 * @returns every field whose value differs, including version-only changes left out.
 */
function diffMemorySnapshots(before: MemorySnapshot, after: MemorySnapshot): MemoryTimelineChange[] {
  const changes: MemoryTimelineChange[] = []
  for (const key of Object.keys(after) as Array<keyof MemorySnapshot>) {
    const previous = before[key]
    const next = after[key]
    if (JSON.stringify(previous) === JSON.stringify(next)) continue
    changes.push({ field: key, before: previous, after: next })
  }
  return changes
}

/**
 * Single-file AME memory store implementing S1–S6 and S9 primitives.
 *
 * Physical deletion of memories or operations is intentionally unsupported; entries may
 * only transition to `archived` via {@link archive} or {@link applyOperation}.
 */
export class AmeMemoryStore implements MemoryDb {
  /** Underlying SQLite connection handle. */
  readonly db: DatabaseSync
  private depth = 0
  private readonly clock: () => number

  /**
   * Open or initialize an AME SQLite memory database.
   * @param path - filesystem path to the SQLite file, or `':memory:'` for an ephemeral in-memory store.
   * @param options - optional injected wall clock.
   * @throws MemoryDatabaseVersionError when the file was created by a newer schema version.
   */
  constructor(path: string, options: AmeMemoryStoreOptions = {}) {
    this.clock = options.now ?? Date.now
    const isMemory = path === ':memory:'
    if (!isMemory) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(path)
    try {
      if (!isMemory) {
        chmodSync(path, 0o600)
      }
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = FULL')
      this.db.exec('PRAGMA foreign_keys = ON')

      const userVersion = this.readUserVersion()
      if (userVersion > AME_SCHEMA_VERSION) {
        throw new MemoryDatabaseVersionError(
          `Memory database schema version ${String(userVersion)} is newer than supported version ${String(AME_SCHEMA_VERSION)}`,
          'db-newer',
        )
      }
      if (userVersion < 0) {
        throw new MemoryDatabaseVersionError(
          `Memory database schema version ${String(userVersion)} is invalid`,
          'db-invalid-version',
        )
      }

      if (userVersion < AME_SCHEMA_VERSION) {
        this.atomic(() => {
          for (const statement of MIGRATION_V1_DDL) {
            this.db.exec(statement)
          }
          const existing = new Set(
            this.all<{ name: string }>('PRAGMA table_info(memory_entry)').map(column => column.name),
          )
          for (const [column, statement] of MIGRATION_V2_COLUMNS) {
            if (existing.has(column)) continue
            this.db.exec(statement)
          }
          for (const statement of MIGRATION_V2_INDEXES) {
            this.db.exec(statement)
          }
          this.db.exec(`PRAGMA user_version = ${String(AME_SCHEMA_VERSION)}`)
        })
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private readUserVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const version = row?.user_version
    if (typeof version !== 'number' || !Number.isInteger(version)) {
      throw new MemoryDatabaseVersionError('Unable to read PRAGMA user_version', 'db-invalid-version')
    }
    return version
  }

  /** Return the current schema `PRAGMA user_version`. */
  schemaVersion(): number {
    return this.readUserVersion()
  }

  /** Current wall-clock time in epoch milliseconds. */
  now(): number {
    return this.clock()
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }

  /**
   * Run `fn` inside a nested SQLite savepoint transaction.
   * @param fn - synchronous transactional callback.
   * @returns return value of `fn`.
   */
  atomic<T>(fn: () => T): T {
    const level = this.depth
    const name = `ame_atomic_${String(level)}`
    this.depth = level + 1
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const value = fn()
      this.db.exec(`RELEASE ${name}`)
      return value
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`)
      this.db.exec(`RELEASE ${name}`)
      throw error
    } finally {
      this.depth = level
    }
  }

  /** Execute a mutating statement and return the affected row count. */
  run(sql: string, ...params: SqlParam[]): number {
    return Number(this.db.prepare(sql).run(...params).changes)
  }

  /** Query at most one row. */
  one<T>(sql: string, ...params: SqlParam[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  /** Query all matching rows. */
  all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  // ------------------------------------------------------------------ S1 Episodes

  /**
   * Record a reference-only episode pointing to a session sequence range (S1).
   *
   * Failures and stopped runs are first-class episode sources alongside completed tasks.
   * Full session transcripts are never duplicated here.
   * @param input - session id, sequence range, excerpt, scope, and outcome.
   * @returns persisted episode record.
   */
  captureEpisode(input: EpisodeInput): Episode {
    const parsed = EpisodeInputSchema.safeParse(input)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path.map(String).join('.') ?? 'episode'
      throw new ApiError('invalid-params', issue?.message ?? 'Invalid episode input', { field })
    }
    const data = parsed.data
    const id = data.id ?? newId()
    let createdAt: string
    if (data.createdAt === undefined) {
      createdAt = utcNow(() => this.now())
    } else {
      try {
        createdAt = toUtcInstant(data.createdAt)
      } catch (error) {
        throw new ApiError(
          'invalid-params',
          error instanceof Error ? error.message : 'createdAt must be a valid ISO 8601 UTC instant',
          { field: 'createdAt' },
        )
      }
    }

    const episode: Episode = {
      id,
      sessionId: data.sessionId,
      seqRange: [data.seqRange[0], data.seqRange[1]],
      excerpt: data.excerpt,
      scope: data.scope,
      sourceOutcome: data.sourceOutcome,
      createdAt,
    }

    this.atomic(() => {
      const existing = this.one<{ id: string }>('SELECT id FROM episode WHERE id = ?', episode.id)
      if (existing !== undefined) {
        throw new ApiError('conflict', `Episode ${episode.id} already exists`, { episodeId: episode.id })
      }
      this.run(
        `INSERT INTO episode (id, session_id, seq_start, seq_end, excerpt, scope, source_outcome, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        episode.id,
        episode.sessionId,
        episode.seqRange[0],
        episode.seqRange[1],
        episode.excerpt,
        episode.scope,
        episode.sourceOutcome,
        episode.createdAt,
      )
    })

    return episode
  }

  /** Fetch a single episode by ID, or `undefined` if absent. */
  getEpisode(episodeId: string): Episode | undefined {
    const row = this.one<EpisodeRow>(
      `SELECT id, session_id, seq_start, seq_end, excerpt, scope, source_outcome, created_at
       FROM episode WHERE id = ?`,
      episodeId,
    )
    return row === undefined ? undefined : rowToEpisode(row)
  }

  /** List episodes ordered by `created_at DESC, id ASC`, optionally filtered by scope/session/consolidation status. */
  listEpisodes(options: ListEpisodesOptions = {}): Episode[] {
    const where: string[] = []
    const params: SqlParam[] = []
    if (options.scope !== undefined) {
      where.push('e.scope = ?')
      params.push(normalizeText(options.scope).trim())
    }
    if (options.sessionId !== undefined) {
      where.push('e.session_id = ?')
      params.push(normalizeText(options.sessionId).trim())
    }
    if (options.unconsolidatedOnly === true) {
      where.push('NOT EXISTS (SELECT 1 FROM memory_consolidation c WHERE c.episode_id = e.id)')
    }
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    const limitSql = options.limit === undefined ? '' : 'LIMIT ?'
    if (options.limit !== undefined) {
      params.push(options.limit)
    }
    const rows = this.all<EpisodeRow>(
      `SELECT e.id, e.session_id, e.seq_start, e.seq_end, e.excerpt, e.scope, e.source_outcome, e.created_at
       FROM episode e
       ${whereSql}
       ORDER BY e.created_at DESC, e.id ASC
       ${limitSql}`,
      ...params,
    )
    return rows.map(rowToEpisode)
  }

  // ------------------------------------------------------------------ S3 / S4 Controlled Operations

  /**
   * Apply a controlled versioned memory operation inside a single SQLite transaction (S3/S4).
   * @param input - discriminated operation payload.
   * @returns updated entry, recorded operation, and any peer IDs marked conflicted.
   */
  applyOperation(input: MemoryOperationInput): OperationResult {
    return applyMemoryOperation(this, input)
  }

  /**
   * Restore a memory entry to a historical snapshot as a new versioned `rollback` operation (S3).
   * @param memoryId - memory identifier.
   * @param targetVersion - historical version number to restore.
   * @param actor - actor authorizing the rollback.
   * @param reason - English audit reason.
   * @param expectedVersion - optional optimistic concurrency check against current version.
   * @returns restored entry and newly recorded rollback operation.
   */
  rollback(
    memoryId: string,
    targetVersion: number,
    actor: string,
    reason: string,
    expectedVersion?: number,
  ): OperationResult {
    return rollbackMemoryEntry(this, memoryId, targetVersion, actor, reason, expectedVersion)
  }

  /**
   * Soft-archive a memory entry (S4). Archived entries are excluded from search but retained in storage.
   * @param memoryId - memory identifier.
   * @param actor - actor authorizing archival.
   * @param reason - English audit reason.
   * @param expectedVersion - optional optimistic concurrency check.
   * @returns archived entry and operation record.
   */
  archive(
    memoryId: string,
    actor: string,
    reason: string,
    expectedVersion?: number,
  ): OperationResult {
    return archiveMemoryEntry(this, memoryId, actor, reason, expectedVersion)
  }

  /** Read a single memory entry by ID, or `undefined` if absent. */
  getMemory(memoryId: string): MemoryEntry | undefined {
    const row = this.one<MemoryEntryRow>(
      `SELECT ${MEMORY_ENTRY_SELECT}
       FROM memory_entry WHERE id = ?`,
      memoryId,
    )
    return row === undefined ? undefined : rowToMemoryEntry(row)
  }

  /** List memory entries ordered by `created_at DESC, id ASC`. */
  listMemories(options: ListMemoriesOptions = {}): MemoryEntry[] {
    const where: string[] = []
    const params: SqlParam[] = []
    if (options.scope !== undefined) {
      where.push('scope = ?')
      params.push(normalizeText(options.scope).trim())
    }
    if (options.status !== undefined) {
      where.push('status = ?')
      params.push(options.status)
    }
    if (options.pinned !== undefined) {
      where.push('pinned = ?')
      params.push(options.pinned ? 1 : 0)
    }
    if (options.minDecayScore !== undefined) {
      where.push('decay_score >= ?')
      params.push(options.minDecayScore)
    }
    if (options.maxDecayScore !== undefined) {
      where.push('decay_score <= ?')
      params.push(options.maxDecayScore)
    }
    if (options.consolidatedInto !== undefined) {
      if (options.consolidatedInto === null) {
        where.push('consolidated_into IS NULL')
      } else {
        where.push('consolidated_into = ?')
        params.push(options.consolidatedInto)
      }
    }
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
    const limitSql = options.limit === undefined ? '' : 'LIMIT ?'
    if (options.limit !== undefined) params.push(options.limit)

    const rows = this.all<MemoryEntryRow>(
      `SELECT ${MEMORY_ENTRY_SELECT}
       FROM memory_entry
       ${whereSql}
       ORDER BY created_at DESC, id ASC
       ${limitSql}`,
      ...params,
    )
    return rows.map(rowToMemoryEntry)
  }

  /**
   * Full version history of one memory entry with adjacent snapshot diffs (S29 inspector support).
   * @param memoryId - memory identifier.
   * @returns timeline points in ascending version order, each carrying the fields that changed.
   */
  getMemoryTimeline(memoryId: string): MemoryTimelinePoint[] {
    const operations = this.listOperations(memoryId)
    const points: MemoryTimelinePoint[] = []
    let previous: MemorySnapshot | undefined
    for (const operation of operations) {
      const snapshot = operation.snapshot
      points.push({
        operation,
        snapshot,
        changes: previous === undefined ? [] : diffMemorySnapshots(previous, snapshot),
      })
      previous = snapshot
    }
    return points
  }

  /**
   * Aggregate memory counters for the inspector (S29), optionally narrowed to one scope.
   *
   * Kept separate from {@link stats} so the `/state` wire shape stays unchanged.
   * @param scope - optional SQL hard scope filter.
   * @returns lifecycle, pin, decay, and consolidation counters.
   */
  getMemoryStats(scope?: string): MemoryStoreStats {
    const where = scope === undefined ? '' : 'WHERE scope = ?'
    const params: SqlParam[] = scope === undefined ? [] : [normalizeText(scope).trim()]
    const row = this.one<{
      total: number | null
      active: number | null
      conflicted: number | null
      archived: number | null
      pinned: number | null
      decayed: number | null
      consolidated: number | null
    }>(
      `SELECT
         count(*) AS total,
         sum(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
         sum(CASE WHEN status = 'conflicted' THEN 1 ELSE 0 END) AS conflicted,
         sum(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived,
         sum(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinned,
         sum(CASE WHEN status = 'active' AND pinned = 0 AND decay_score < ${String(DEFAULT_DECAY_THRESHOLD)}
                  THEN 1 ELSE 0 END) AS decayed,
         sum(CASE WHEN consolidated_into IS NOT NULL THEN 1 ELSE 0 END) AS consolidated
       FROM memory_entry ${where}`,
      ...params,
    )
    const parents = this.one<{ n: number }>(
      `SELECT count(DISTINCT consolidated_into) AS n FROM memory_entry WHERE consolidated_into IS NOT NULL${
        scope === undefined ? '' : ' AND scope = ?'
      }`,
      ...params,
    )
    return {
      scope: scope === undefined ? null : normalizeText(scope).trim(),
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      conflicted: Number(row?.conflicted ?? 0),
      archived: Number(row?.archived ?? 0),
      pinned: Number(row?.pinned ?? 0),
      decayed: Number(row?.decayed ?? 0),
      consolidated: Number(row?.consolidated ?? 0),
      consolidatedParents: Number(parents?.n ?? 0),
    }
  }

  /** List every recorded operation for `memoryId` in ascending version order. */
  listOperations(memoryId: string): MemoryOperation[] {
    const rows = this.all<MemoryOperationRow>(
      `SELECT id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at
       FROM memory_operation
       WHERE memory_id = ?
       ORDER BY version ASC`,
      memoryId,
    )
    return rows.map(rowToMemoryOperation)
  }

  // ------------------------------------------------------------------ S29 Decay & Consolidation

  /**
   * Pin or unpin a memory entry; pinned entries are exempt from decay and consolidation (S29.1).
   * @param memoryId - memory identifier.
   * @param pinned - desired pin state.
   * @param actor - actor authorizing the change.
   * @param reason - English audit reason.
   * @returns updated entry and its audit operation.
   */
  pinMemory(memoryId: string, pinned: boolean, actor: string, reason: string): OperationResult {
    return pinMemoryEntry(this, memoryId, pinned, actor, reason)
  }

  /**
   * Increment access heat for retrieved memories (S29.1).
   * @param memoryIds - entries that were surfaced to the model.
   * @param at - optional UTC instant of the access.
   * @returns number of rows incremented.
   */
  recordMemoryAccess(memoryIds: readonly string[], at?: string): number {
    return recordMemoryAccessBatch(this, memoryIds, at)
  }

  /**
   * Recompute and persist decay scores for non-archived entries (S29.1).
   * @param options - policy, optional scope, and scoring overrides.
   * @returns scanned and updated counts.
   */
  recomputeDecayScores(options: RecomputeDecayOptions): RecomputeDecayResult {
    return recomputeDecayScoresFor(this, options)
  }

  /**
   * Merge decayed, unpinned memories into refined entries inside one transaction (S29.2).
   * @param options - policy, actor, optional scope, group size, summarizer, idempotency key.
   * @returns one result per consolidated group.
   */
  consolidateDecayedMemories(options: ConsolidateDecayedOptions): MemoryConsolidationResult[] {
    return consolidateDecayedMemories(this, options)
  }

  /**
   * Reverse one consolidation, restoring every original entry to `active` (S29.2).
   * @param consolidatedEntryId - merged entry to reverse.
   * @param actor - actor authorizing the reversal.
   * @param reason - English audit reason.
   * @returns archived merged entry and restored original ids.
   */
  unconsolidate(consolidatedEntryId: string, actor: string, reason: string): UnconsolidateResult {
    return unconsolidateMemoryEntry(this, consolidatedEntryId, actor, reason)
  }

  // ------------------------------------------------------------------ S5 Search

  /**
   * Search non-archived memories using FTS5 trigram (`>= 3` chars) or `LIKE` (`<= 2` chars) (`§8.9`).
   * @param params - query, optional SQL hard scope filter, limit, and cursor.
   * @returns exact `§8.9` `{ items, nextCursor }` page.
   */
  search(params: MemorySearchParams): MemorySearchResponse {
    return searchMemory(this, params)
  }

  /**
   * Execute {@link search} and expose which SQL search engine (`'fts5-trigram'` or `'like'`) ran.
   * @param params - query, optional scope, limit, and cursor.
   * @returns wire response paired with the selected engine.
   */
  searchWithDiagnostics(params: MemorySearchParams): MemorySearchDiagnostics {
    return searchMemoryWithDiagnostics(this, params)
  }

  // ------------------------------------------------------------------ S6 Runtime Injection

  /**
   * Select deduplicated active and conflicted memory snippets fitting within `maxTokens` (S6).
   *
   * Every snippet that actually reaches runtime context is a retrieval hit, so access heat is
   * recorded for the returned ids (S29.1). Pass `trackAccess: false` to keep the call read-only.
   * @param options - query, scope, token budget, opt-out toggle, and optional token estimator.
   * @returns budget-bounded runtime context snippets; returns `[]` when `enabled === false`.
   */
  selectForContext(options: SelectForContextOptions): ContextMemorySnippet[] {
    const selected = selectForContext(this, options)
    if (selected.length > 0 && options.trackAccess !== false) {
      this.recordMemoryAccess(selected.map(item => item.memoryId))
    }
    return selected
  }

  // ------------------------------------------------------------------ S9 Stats

  /**
   * Compute memory counts for `/state` (`§8.11`, S9).
   * @returns counts of episodes, operations, and memory entries by lifecycle status.
   */
  stats(): MemoryStats {
    const episodes = this.one<{ n: number }>('SELECT count(*) AS n FROM episode')?.n ?? 0
    const operations = this.one<{ n: number }>('SELECT count(*) AS n FROM memory_operation')?.n ?? 0
    const statusRow = this.one<{
      active: number | null
      conflicted: number | null
      archived: number | null
    }>(
      `SELECT
         sum(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
         sum(CASE WHEN status = 'conflicted' THEN 1 ELSE 0 END) AS conflicted,
         sum(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived
       FROM memory_entry`,
    )
    return {
      episodes: Number(episodes),
      operations: Number(operations),
      active: Number(statusRow?.active ?? 0),
      conflicted: Number(statusRow?.conflicted ?? 0),
      archived: Number(statusRow?.archived ?? 0),
    }
  }
}
