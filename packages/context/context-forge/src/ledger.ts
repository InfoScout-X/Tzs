/**
 * M1 Selection Ledger — persists every context build's full candidate set, scores,
 * selected IDs, per-dropped-item reasons, and budget grants in SQLite (`STRICT` table
 * `context_selection_ledger`), enabling deterministic replay and audit by `buildId` or
 * `sessionId` (`09 §2`, `§11.1`).
 * @module @tzs/context-forge/ledger
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertTokenCount, resolvePageLimit, toUtcInstant } from '@tzs/contracts'
import type { CategoryGrant } from './budget.ts'
import type { ScoreBreakdown } from './ranker.ts'
import {
  ContextForgeError,
  DROP_REASONS,
  type BudgetCategory,
  type CandidateSource,
  type DropReason,
} from './types.ts'

/** Canonical English ledger note recorded when a build receives zero candidates (`§11.1`). */
export const EMPTY_BUILD_NOTE = 'no-candidates' as const

/** One candidate recorded in the M1 selection ledger. */
export interface LedgerCandidateRecord {
  readonly id: string
  readonly source: CandidateSource
  readonly category: BudgetCategory
  readonly rawTokens: number
  readonly calibratedTokens: number
  readonly score: number
  readonly breakdown: ScoreBreakdown | null
}

/** One excluded candidate recorded in the M1 selection ledger with an English explanation. */
export interface DroppedCandidateRecord {
  readonly id: string
  readonly category: BudgetCategory
  readonly reason: DropReason
  readonly detail: string
  readonly score: number
  readonly calibratedTokens: number
}

/** Complete persisted record for one context build. */
export interface SelectionLedgerEntry {
  readonly buildId: string
  readonly sessionId: string
  readonly at: string
  readonly totalBudget: number
  readonly calibrationFactor: number
  readonly candidates: readonly LedgerCandidateRecord[]
  readonly selectedIds: readonly string[]
  readonly dropped: readonly DroppedCandidateRecord[]
  readonly grants: readonly CategoryGrant[]
  readonly note: string | null
}

/** Replay summary derived from a persisted {@link SelectionLedgerEntry}. */
export interface SelectionLedgerReplay {
  readonly entry: SelectionLedgerEntry
  readonly candidateCount: number
  readonly selectedCount: number
  readonly droppedCount: number
  readonly selectedTokens: number
  readonly budgetUtilization: number
  readonly dropReasonCounts: Readonly<Record<DropReason, number>>
  readonly isEmpty: boolean
}

/** Query options for session ledger lookups. */
export interface LedgerQueryOptions {
  /** Maximum number of entries to return (`1..200`, defaults to `50` per `§7.4`). */
  readonly limit?: number
}

/** Construction options for {@link SelectionLedger}. */
export interface SelectionLedgerOptions {
  /** Existing SQLite handle to share; left open when {@link SelectionLedger.close} is called. */
  readonly db?: DatabaseSync
  /** SQLite file path (or `':memory:'`) owned by this ledger. Defaults to `':memory:'`. */
  readonly dbPath?: string
}

/** DDL for the `STRICT` M1 selection ledger table and its session lookup index. */
export const SELECTION_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS context_selection_ledger (
  build_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  at TEXT NOT NULL,
  total_budget INTEGER NOT NULL,
  calibration_factor REAL NOT NULL,
  candidates_json TEXT NOT NULL,
  selected_ids_json TEXT NOT NULL,
  dropped_json TEXT NOT NULL,
  grants_json TEXT NOT NULL,
  note TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_context_selection_ledger_session
  ON context_selection_ledger (session_id, at DESC, build_id ASC);
`

function emptyDropCounts(): Record<DropReason, number> {
  return {
    'budget-exceeded': 0,
    duplicate: 0,
    'low-score': 0,
    invalid: 0,
  }
}

function parseJsonArray<T>(raw: string, field: string): readonly T[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) {
    throw new ContextForgeError(
      `Corrupted selection ledger row: "${field}" is not a JSON array.`,
      'LEDGER_ERROR',
    )
  }
  return parsed as readonly T[]
}

function hydrateEntry(row: Record<string, unknown>): SelectionLedgerEntry {
  return {
    buildId: String(row.build_id),
    sessionId: String(row.session_id),
    at: String(row.at),
    totalBudget: Number(row.total_budget),
    calibrationFactor: Number(row.calibration_factor),
    candidates: parseJsonArray<LedgerCandidateRecord>(String(row.candidates_json), 'candidates_json'),
    selectedIds: parseJsonArray<string>(String(row.selected_ids_json), 'selected_ids_json'),
    dropped: parseJsonArray<DroppedCandidateRecord>(String(row.dropped_json), 'dropped_json'),
    grants: parseJsonArray<CategoryGrant>(String(row.grants_json), 'grants_json'),
    note: row.note === null || row.note === undefined ? null : String(row.note),
  }
}

function buildReplay(entry: SelectionLedgerEntry): SelectionLedgerReplay {
  const dropReasonCounts = emptyDropCounts()
  for (const dropped of entry.dropped) {
    if ((DROP_REASONS as readonly string[]).includes(dropped.reason)) {
      dropReasonCounts[dropped.reason] += 1
    }
  }

  const selectedSet = new Set(entry.selectedIds)
  let selectedTokens = 0
  for (const candidate of entry.candidates) {
    if (selectedSet.has(candidate.id)) {
      selectedTokens += candidate.calibratedTokens
    }
  }

  const budgetUtilization = entry.totalBudget > 0 ? selectedTokens / entry.totalBudget : 0

  return {
    entry,
    candidateCount: entry.candidates.length,
    selectedCount: entry.selectedIds.length,
    droppedCount: entry.dropped.length,
    selectedTokens,
    budgetUtilization,
    dropReasonCounts,
    isEmpty: entry.candidates.length === 0,
  }
}

/**
 * SQLite-backed M1 Selection Ledger (`context_selection_ledger`, `STRICT`).
 *
 * Records every context build atomically without mutating memory or creating session events,
 * and supports querying and replaying builds by `buildId` or `sessionId`.
 */
export class SelectionLedger {
  private readonly db: DatabaseSync
  private readonly ownsDb: boolean

  constructor(options: SelectionLedgerOptions = {}) {
    if (options.db !== undefined && options.dbPath !== undefined) {
      throw new ContextForgeError(
        'Provide either db or dbPath to SelectionLedger, not both.',
        'LEDGER_ERROR',
      )
    }

    if (options.db !== undefined) {
      this.db = options.db
      this.ownsDb = false
      this.db.exec(SELECTION_LEDGER_DDL)
    } else {
      const targetPath = options.dbPath ?? ':memory:'
      if (targetPath !== ':memory:') {
        mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
      }
      this.db = new DatabaseSync(targetPath)
      this.ownsDb = true
      try {
        if (targetPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA busy_timeout = 5000')
        this.db.exec(SELECTION_LEDGER_DDL)
      } catch (error) {
        this.db.close()
        throw error
      }
    }
  }

  /**
   * Persist one context build selection ledger entry.
   * @param entry - Complete build ledger entry to write.
   * @returns The normalized persisted entry.
   */
  record(entry: SelectionLedgerEntry): SelectionLedgerEntry {
    if (entry.buildId.trim().length === 0) {
      throw new ContextForgeError('Selection ledger entry buildId must not be empty.', 'LEDGER_ERROR')
    }
    if (entry.sessionId.trim().length === 0) {
      throw new ContextForgeError('Selection ledger entry sessionId must not be empty.', 'LEDGER_ERROR')
    }

    let normalizedAt: string
    try {
      normalizedAt = toUtcInstant(entry.at)
      assertTokenCount(entry.totalBudget, 'totalBudget')
    } catch (error) {
      throw new ContextForgeError(
        error instanceof Error ? error.message : 'Invalid selection ledger entry metadata.',
        'LEDGER_ERROR',
        { cause: error },
      )
    }

    if (!Number.isFinite(entry.calibrationFactor) || entry.calibrationFactor <= 0) {
      throw new ContextForgeError(
        `calibrationFactor must be a positive finite number; got ${String(entry.calibrationFactor)}.`,
        'LEDGER_ERROR',
      )
    }

    const normalized: SelectionLedgerEntry = {
      ...entry,
      at: normalizedAt,
    }

    try {
      this.db
        .prepare(
          'INSERT INTO context_selection_ledger '
            + '(build_id, session_id, at, total_budget, calibration_factor, candidates_json, selected_ids_json, dropped_json, grants_json, note) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          normalized.buildId,
          normalized.sessionId,
          normalized.at,
          normalized.totalBudget,
          normalized.calibrationFactor,
          JSON.stringify(normalized.candidates),
          JSON.stringify(normalized.selectedIds),
          JSON.stringify(normalized.dropped),
          JSON.stringify(normalized.grants),
          normalized.note,
        )
    } catch (error) {
      throw new ContextForgeError(
        `Failed to persist selection ledger entry "${normalized.buildId}": ${error instanceof Error ? error.message : String(error)}`,
        'LEDGER_ERROR',
        { cause: error },
      )
    }

    return normalized
  }

  /**
   * Look up a single selection ledger entry by its `buildId`.
   * @param buildId - Unique build identifier.
   * @returns The persisted entry, or `undefined` when not found.
   */
  getByBuildId(buildId: string): SelectionLedgerEntry | undefined {
    const row = this.db
      .prepare(
        'SELECT build_id, session_id, at, total_budget, calibration_factor, candidates_json, '
          + 'selected_ids_json, dropped_json, grants_json, note '
          + 'FROM context_selection_ledger WHERE build_id = ?',
      )
      .get(buildId)
    return row === undefined ? undefined : hydrateEntry(row)
  }

  /**
   * Query selection ledger entries for one session, newest first (`at DESC, build_id ASC`, `§7.4`).
   * @param sessionId - Session identifier to query.
   * @param options - Optional page limit (`1..200`, default `50`).
   * @returns Persisted entries for the session.
   */
  queryBySession(sessionId: string, options: LedgerQueryOptions = {}): readonly SelectionLedgerEntry[] {
    let limit: number
    try {
      limit = resolvePageLimit(options.limit)
    } catch (error) {
      throw new ContextForgeError(
        error instanceof Error ? error.message : 'Invalid ledger query limit.',
        'LEDGER_ERROR',
        { cause: error },
      )
    }
    const rows = this.db
      .prepare(
        'SELECT build_id, session_id, at, total_budget, calibration_factor, candidates_json, '
          + 'selected_ids_json, dropped_json, grants_json, note '
          + 'FROM context_selection_ledger WHERE session_id = ? '
          + 'ORDER BY at DESC, build_id ASC LIMIT ?',
      )
      .all(sessionId, limit)
    return rows.map(hydrateEntry)
  }

  /**
   * Replay a single build by `buildId`, returning the persisted entry along with derived audit
   * metrics (drop-reason breakdown, selected token count, and budget utilization).
   * @param buildId - Unique build identifier.
   * @returns Replay view, or `undefined` when not found.
   */
  replay(buildId: string): SelectionLedgerReplay | undefined {
    const entry = this.getByBuildId(buildId)
    return entry === undefined ? undefined : buildReplay(entry)
  }

  /**
   * Replay all recorded builds for a session in chronological order (`at ASC, build_id ASC`).
   * @param sessionId - Session identifier to replay.
   * @param options - Optional page limit (`1..200`, default `50`).
   * @returns Chronological replay entries for the session.
   */
  replaySession(sessionId: string, options: LedgerQueryOptions = {}): readonly SelectionLedgerReplay[] {
    let limit: number
    try {
      limit = resolvePageLimit(options.limit)
    } catch (error) {
      throw new ContextForgeError(
        error instanceof Error ? error.message : 'Invalid ledger query limit.',
        'LEDGER_ERROR',
        { cause: error },
      )
    }
    const rows = this.db
      .prepare(
        'SELECT build_id, session_id, at, total_budget, calibration_factor, candidates_json, '
          + 'selected_ids_json, dropped_json, grants_json, note '
          + 'FROM context_selection_ledger WHERE session_id = ? '
          + 'ORDER BY at ASC, build_id ASC LIMIT ?',
      )
      .all(sessionId, limit)
    return rows.map(row => buildReplay(hydrateEntry(row)))
  }

  /**
   * Count total recorded builds, optionally scoped to one session.
   * @param sessionId - Optional session identifier filter.
   * @returns Non-negative integer count of ledger rows.
   */
  count(sessionId?: string): number {
    const row = sessionId !== undefined
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM context_selection_ledger WHERE session_id = ?').get(sessionId)
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM context_selection_ledger').get()
    return Number(row?.cnt ?? 0)
  }

  /**
   * Count builds whose session id starts with one prefix.
   *
   * Mode ownership is encoded in the session id itself (`dc-` for Direct Chat, `worker-` for a
   * SuperAgent ticket), so a prefix count is enough to split the ledger without storing a
   * second dimension — and it keeps working for rows written before a restart.
   * @param prefix - Literal session id prefix to match.
   * @returns Non-negative integer count of matching ledger rows.
   */
  countBySessionPrefix(prefix: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM context_selection_ledger WHERE substr(session_id, 1, ?) = ?')
      .get(prefix.length, prefix)
    return Number(row?.cnt ?? 0)
  }

  /**
   * Close the underlying SQLite handle if opened by this ledger instance.
   * Shared handles supplied via `options.db` remain open for their owner.
   */  close(): void {
    if (this.ownsDb) {
      this.db.close()
    }
  }
}
