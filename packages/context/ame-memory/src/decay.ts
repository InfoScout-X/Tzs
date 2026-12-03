/**
 * Access heat, pin exemption, and exponential half-life decay scoring for AME memory (S29.1).
 *
 * 复用形态: F5 | 来源: Tzs/feasibility-study/handbook-v03/05-SLICES-S27-TO-S30.md:110-150（规格重写，代码全新）
 * @module @tzs/ame-memory/decay
 */

import { ApiError, utcNow, type MemoryDecayPolicy } from '@tzs/contracts'
import {
  MEMORY_ENTRY_SELECT,
  loadEntryOrThrow,
  recordOperation,
  rowToMemoryEntry,
  rowToMemoryOperation,
  type MemoryDb,
  type MemoryEntry,
  type MemoryEntryRow,
  type MemoryOperationRow,
  type OperationResult,
} from './operations.ts'

/** Milliseconds in one day, used to express decay defaults readably. */
export const DAY_MS = 86_400_000

/** Default half-life: after 30 idle days an unaccessed memory scores `1 / e`. */
export const DEFAULT_HALF_LIFE_MS = 30 * DAY_MS

/** Entries touched within this window are protected from consolidation. */
export const DEFAULT_RECENT_PROTECTION_MS = 7 * DAY_MS

/** Access-count weight (`α`) in the decay formula. */
export const DEFAULT_ACCESS_WEIGHT = 0.5

/** Score below which an unpinned entry becomes consolidation-eligible. */
export const DEFAULT_DECAY_THRESHOLD = 0.25

/** Optional tuning knobs for {@link computeDecayScore}. */
export interface DecayScoringOptions {
  readonly recentProtectionMs?: number
  readonly accessWeight?: number
}

/** Result of a batch decay-score refresh. */
export interface RecomputeDecayResult {
  readonly scanned: number
  readonly updated: number
}

/** Options for {@link recomputeDecayScores}. */
export interface RecomputeDecayOptions extends DecayScoringOptions {
  readonly policy: MemoryDecayPolicy
  readonly scope?: string
}

function assertPositiveMs(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ApiError('invalid-params', `${field} must be a positive number`, { field })
  }
  return value
}

/**
 * Validate a decay policy, filling omitted fields with {@link DEFAULT_HALF_LIFE_MS}
 * and {@link DEFAULT_DECAY_THRESHOLD}.
 * @param policy - partially specified policy from the caller.
 * @returns complete, validated policy.
 */
export function resolveDecayPolicy(policy: Partial<MemoryDecayPolicy> = {}): MemoryDecayPolicy {
  const halfLifeMs = assertPositiveMs(policy.halfLifeMs ?? DEFAULT_HALF_LIFE_MS, 'halfLifeMs')
  const threshold = policy.threshold ?? DEFAULT_DECAY_THRESHOLD
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new ApiError('invalid-params', 'threshold must be within [0, 1]', { field: 'threshold' })
  }
  return { halfLifeMs, threshold }
}

/**
 * Freshness reference instant: the later of the last access and the creation time.
 * @param entry - memory entry.
 * @returns epoch milliseconds of the most recent touch.
 */
export function lastActivityMs(entry: MemoryEntry): number {
  const stamp = entry.lastAccessedAt ?? entry.createdAt
  const parsed = Date.parse(stamp)
  if (Number.isFinite(parsed)) return parsed
  const created = Date.parse(entry.createdAt)
  return Number.isFinite(created) ? created : 0
}

/**
 * Whether an entry still sits inside the recent-protection window (pinned entries always do).
 * @param entry - memory entry.
 * @param nowMs - current epoch milliseconds.
 * @param recentProtectionMs - window length, defaults to seven days.
 * @returns `true` when the entry must not be consolidated.
 */
export function isWithinRecentProtection(
  entry: MemoryEntry,
  nowMs: number,
  recentProtectionMs: number = DEFAULT_RECENT_PROTECTION_MS,
): boolean {
  if (entry.pinned) return true
  const ageMs = Math.max(0, nowMs - lastActivityMs(entry))
  return ageMs <= recentProtectionMs
}

/**
 * Deterministic decay score in `[0, 1]`.
 *
 * `score = min(1, e^(-age/halfLife) * (1 + α * ln(1 + accessCount)))`, where `age` grows from the
 * last access (or creation) instant. Pinned entries are always `1.0`; entries inside the recent
 * protection window are floored at `policy.threshold` so they never become merge candidates.
 * @param entry - memory entry.
 * @param policy - half-life and consolidation threshold.
 * @param nowMs - current epoch milliseconds.
 * @param options - optional window and access-weight overrides.
 * @returns decay score clamped to `[0, 1]`.
 */
export function computeDecayScore(
  entry: MemoryEntry,
  policy: MemoryDecayPolicy,
  nowMs: number,
  options: DecayScoringOptions = {},
): number {
  if (entry.pinned) return 1
  const halfLifeMs = assertPositiveMs(policy.halfLifeMs, 'halfLifeMs')
  const ageMs = Math.max(0, nowMs - lastActivityMs(entry))
  const accessWeight = options.accessWeight ?? DEFAULT_ACCESS_WEIGHT
  const accessCount = Math.max(0, entry.accessCount)
  const raw = Math.exp(-ageMs / halfLifeMs) * (1 + accessWeight * Math.log(1 + accessCount))
  const score = Math.min(1, Math.max(0, raw))
  const recentProtectionMs = options.recentProtectionMs ?? DEFAULT_RECENT_PROTECTION_MS
  return ageMs <= recentProtectionMs ? Math.max(score, policy.threshold) : score
}

/**
 * Whether an entry is eligible to be folded into a consolidated entry.
 * @param entry - memory entry.
 * @param policy - half-life and consolidation threshold.
 * @param nowMs - current epoch milliseconds.
 * @param options - optional window and access-weight overrides.
 * @returns `true` when the entry is active, unpinned, aged out, and below threshold.
 */
export function isDecayEligible(
  entry: MemoryEntry,
  policy: MemoryDecayPolicy,
  nowMs: number,
  options: DecayScoringOptions = {},
): boolean {
  if (entry.pinned) return false
  if (entry.status !== 'active') return false
  if (entry.consolidatedInto !== null) return false
  const recentProtectionMs = options.recentProtectionMs ?? DEFAULT_RECENT_PROTECTION_MS
  if (isWithinRecentProtection(entry, nowMs, recentProtectionMs)) return false
  return entry.decayScore < policy.threshold
}

/**
 * Pin or unpin a memory entry, recording an audit operation (S29.1).
 *
 * Pinned entries are permanently exempt from decay scoring and consolidation merging.
 * @param db - database handle.
 * @param memoryId - memory entry identifier.
 * @param pinned - desired pin state.
 * @param actor - actor authorizing the change.
 * @param reason - English audit reason.
 * @returns updated entry and its audit operation.
 */
export function pinMemoryEntry(
  db: MemoryDb,
  memoryId: string,
  pinned: boolean,
  actor: string,
  reason: string,
): OperationResult {
  return db.atomic(() => {
    const current = loadEntryOrThrow(db, memoryId)
    if (current.status === 'archived') {
      throw new ApiError('conflict', `Archived memory ${current.id} cannot be pinned; rollback first`, {
        memoryId: current.id,
      })
    }
    if (current.pinned === pinned) {
      // Idempotent no-op: reuse the operation already recorded at this version. Inserting a second
      // row at the same version would violate UNIQUE (memory_id, version).
      const existing = db.one<MemoryOperationRow>(
        `SELECT id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at
         FROM memory_operation WHERE memory_id = ? AND version = ?`,
        current.id,
        current.version,
      )
      const operation =
        existing === undefined
          ? recordOperation(db, current, 'update', actor, null, reason, utcNow(() => db.now()))
          : rowToMemoryOperation(existing)
      return { entry: current, operation, conflictedPeerIds: [] }
    }

    const at = utcNow(() => db.now())
    const entry: MemoryEntry = {
      ...current,
      pinned,
      // Pinning restores full freshness; unpinning restarts the decay clock from now.
      decayScore: pinned ? 1 : current.decayScore,
      lastAccessedAt: pinned ? current.lastAccessedAt : at,
      version: current.version + 1,
      updatedAt: at,
    }
    const changed = db.run(
      `UPDATE memory_entry
       SET pinned = ?, decay_score = ?, last_accessed_at = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ?`,
      entry.pinned ? 1 : 0,
      entry.decayScore,
      entry.lastAccessedAt,
      entry.version,
      entry.updatedAt,
      current.id,
      current.version,
    )
    if (changed !== 1) {
      throw new ApiError('conflict', `Concurrent modification detected on memory ${current.id}`, {
        memoryId: current.id,
      })
    }
    const operation = recordOperation(db, entry, 'update', actor, null, reason, at)
    return { entry, operation, conflictedPeerIds: [] }
  })
}

/**
 * Record retrieval hits for a batch of memory entries (S29.1).
 *
 * Archived entries are skipped: their heat is frozen at archival time.
 * @param db - database handle.
 * @param memoryIds - entry identifiers that were surfaced to the model.
 * @param at - optional UTC instant of the access, defaults to the store clock.
 * @returns number of rows actually incremented.
 */
export function recordMemoryAccessBatch(db: MemoryDb, memoryIds: readonly string[], at?: string): number {
  const stamp = at ?? utcNow(() => db.now())
  return db.atomic(() => {
    let touched = 0
    for (const memoryId of memoryIds) {
      touched += db.run(
        `UPDATE memory_entry
         SET access_count = access_count + 1, last_accessed_at = ?
         WHERE id = ? AND status != 'archived'`,
        stamp,
        memoryId,
      )
    }
    return touched
  })
}

/**
 * Recompute and persist decay scores for every non-archived entry (S29.1).
 * @param db - database handle.
 * @param options - policy, optional scope filter, and scoring overrides.
 * @returns scanned and updated row counts.
 */
export function recomputeDecayScores(db: MemoryDb, options: RecomputeDecayOptions): RecomputeDecayResult {
  const policy = resolveDecayPolicy(options.policy)
  const nowMs = db.now()
  const where = ["status != 'archived'"]
  const params: string[] = []
  if (options.scope !== undefined) {
    where.push('scope = ?')
    params.push(options.scope)
  }
  const rows = db.all<MemoryEntryRow>(
    `SELECT ${MEMORY_ENTRY_SELECT} FROM memory_entry WHERE ${where.join(' AND ')}`,
    ...params,
  )
  return db.atomic(() => {
    let updated = 0
    for (const row of rows) {
      const entry = rowToMemoryEntry(row)
      const score = computeDecayScore(entry, policy, nowMs, {
        ...(options.recentProtectionMs === undefined ? {} : { recentProtectionMs: options.recentProtectionMs }),
        ...(options.accessWeight === undefined ? {} : { accessWeight: options.accessWeight }),
      })
      if (Math.abs(score - entry.decayScore) < 1e-9) continue
      db.run('UPDATE memory_entry SET decay_score = ? WHERE id = ?', score, entry.id)
      updated += 1
    }
    return { scanned: rows.length, updated }
  })
}
