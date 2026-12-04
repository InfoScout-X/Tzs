/**
 * Idempotent decay-driven consolidation merge and one-click reverse rollback (S29.2).
 *
 * Consolidation never deletes rows: merged originals move to `archived` with a
 * `consolidated_into` pointer, and {@link unconsolidateMemoryEntry} restores them.
 *
 * 复用形态: F5 | 来源: Tzs/feasibility-study/handbook-v03/05-SLICES-S27-TO-S30.md:110-150（规格重写，代码全新）
 * @module @tzs/ame-memory/consolidation-engine
 */

import {
  ApiError,
  V03_ERROR_CODES,
  newId,
  normalizeText,
  utcNow,
  type MemoryConsolidationResult,
  type MemoryDecayPolicy,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import {
  type DecayScoringOptions,
  isDecayEligible,
  resolveDecayPolicy,
} from './decay.ts'
import {
  MAX_EXCERPT_LENGTH,
  MEMORY_ENTRY_SELECT,
  loadEntryOrThrow,
  recordOperation,
  rowToMemoryEntry,
  syncMemoryFts,
  type EvidenceRef,
  type MemoryDb,
  type MemoryEntry,
  type MemoryEntryRow,
} from './operations.ts'

/** Raised when a consolidation target changed underneath the merge transaction (E27). */
export class MemoryConsolidationConflictError extends TzsError {
  declare readonly code: typeof V03_ERROR_CODES.E27
}

/** Deterministic merge summary produced for one consolidation group. */
export interface ConsolidationSummary {
  readonly excerpt: string
  readonly valueText?: string
}

/** Pluggable summarizer; the default is a pure function with no model call. */
export type MemorySummarizer = (entries: readonly MemoryEntry[]) => ConsolidationSummary

/** Options for {@link consolidateDecayedMemories}. */
export interface ConsolidateDecayedOptions extends DecayScoringOptions {
  readonly scope?: string
  readonly policy: Partial<MemoryDecayPolicy>
  /** Minimum entries in one `(scope, type, entity, attribute)` group; defaults to 2. */
  readonly minGroupSize?: number
  readonly actor: string
  readonly reason?: string
  readonly idempotencyKey?: string
  readonly summarize?: MemorySummarizer
}

/** Outcome of {@link unconsolidateMemoryEntry}. */
export interface UnconsolidateResult {
  readonly archivedEntryId: string
  readonly restoredEntryIds: readonly string[]
}

function requireText(value: string, field: string): string {
  const normalized = normalizeText(value).trim()
  if (normalized.length === 0) {
    throw new ApiError('invalid-params', `${field} must not be empty`, { field })
  }
  return normalized
}

function compareText(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function mergeRefs(entries: readonly MemoryEntry[]): EvidenceRef[] {
  const seen = new Set<string>()
  const merged: EvidenceRef[] = []
  for (const entry of entries) {
    for (const ref of entry.evidenceRefs) {
      const start = ref.seqRange[0]
      const end = ref.seqRange[1]
      const key = `${ref.sessionId}:${String(start)}-${String(end)}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push({ sessionId: ref.sessionId, seqRange: [start, end] })
    }
  }
  return merged
}

function latestAccess(entries: readonly MemoryEntry[]): string | null {
  let best: string | null = null
  let bestMs = Number.NEGATIVE_INFINITY
  for (const entry of entries) {
    if (entry.lastAccessedAt === null) continue
    const parsed = Date.parse(entry.lastAccessedAt)
    if (!Number.isFinite(parsed) || parsed <= bestMs) continue
    bestMs = parsed
    best = entry.lastAccessedAt
  }
  return best
}

const sentenceSegments = new Intl.Segmenter('und', { granularity: 'sentence' })
const wordSegments = new Intl.Segmenter('und', { granularity: 'word' })
const SUMMARY_LENGTH = 480
const SUMMARY_SENTENCES = 4

function extractSummary(excerpts: readonly string[]): string {
  const sentences = dedupe(excerpts.flatMap(excerpt =>
    [...sentenceSegments.segment(excerpt)].map(({ segment }) => segment.trim()).filter(Boolean),
  ))
  const frequency = new Map<string, number>()
  const candidates = sentences.map((text, index) => {
    // Group equivalent batch annotations without discarding punctuation or comparison signs.
    const topic = text.toLowerCase().replace(/(\bbatch\s+|批次\s*)\p{Nd}+(?![\p{L}\p{N}]|[.,]\p{Nd})/gu, '$1#')
    const terms = new Set([...wordSegments.segment(topic)].filter(word => word.isWordLike).map(word => word.segment))
    for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1)
    return { index, text, terms, topic }
  })
  const score = (terms: ReadonlySet<string>): number =>
    [...terms].reduce((sum, term) => sum + Math.log1p(frequency.get(term) ?? 0), 0) / Math.max(terms.size, 1)
  const ranked = candidates.map(candidate => ({ ...candidate, score: score(candidate.terms) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
  const topics = new Set<string>()
  const selected: typeof ranked = []
  let length = 0
  for (const candidate of ranked) {
    const nextLength = length + (selected.length === 0 ? 0 : 1) + candidate.text.length
    if (nextLength > SUMMARY_LENGTH || topics.has(candidate.topic)) continue
    selected.push(candidate)
    topics.add(candidate.topic)
    length = nextLength
    if (selected.length === SUMMARY_SENTENCES) break
  }
  // A single long sentence may carry an exception or a negation at the end.
  if (selected.length === 0) return ranked[0]?.text ?? ''
  return selected.sort((a, b) => a.index - b.index).map(({ text }) => text).join(' ')
}

/**
 * Extract representative sentences about recurring topics while retaining the original evidence.
 * @param entries - decayed entries inside one consolidation group.
 * @returns refined excerpt plus an optional merged value.
 */
export function defaultConsolidationSummary(entries: readonly MemoryEntry[]): ConsolidationSummary {
  const ordered = [...entries].sort((left, right) => {
    const byTime = compareText(left.createdAt, right.createdAt)
    return byTime === 0 ? compareText(left.id, right.id) : byTime
  })
  const excerpt = extractSummary(ordered.map(entry => entry.excerpt))
  const values = dedupe(
    ordered.map(entry => (entry.valueText === null ? '' : entry.valueText.trim())).filter(value => value.length > 0),
  )
  return values.length === 0 ? { excerpt } : { excerpt, valueText: values.join('; ') }
}

interface DecayGroup {
  readonly key: string
  readonly entries: readonly MemoryEntry[]
}

function collectDecayGroups(
  db: MemoryDb,
  scope: string | undefined,
  policy: MemoryDecayPolicy,
  nowMs: number,
  scoring: DecayScoringOptions,
): DecayGroup[] {
  const where = ["status = 'active'", 'pinned = 0', 'consolidated_into IS NULL', 'decay_score < ?']
  const params: Array<string | number> = [policy.threshold]
  if (scope !== undefined) {
    where.push('scope = ?')
    params.push(scope)
  }
  const rows = db.all<MemoryEntryRow>(
    `SELECT ${MEMORY_ENTRY_SELECT} FROM memory_entry WHERE ${where.join(' AND ')} ORDER BY id ASC`,
    ...params,
  )
  const buckets = new Map<string, MemoryEntry[]>()
  for (const row of rows) {
    const entry = rowToMemoryEntry(row)
    if (!isDecayEligible(entry, policy, nowMs, scoring)) continue
    const key = [entry.scope, entry.type, entry.entity ?? '', entry.attribute ?? ''].join('\u0000')
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [entry])
    else bucket.push(entry)
  }
  return [...buckets.entries()]
    .sort((left, right) => compareText(left[0], right[0]))
    .map(([key, entries]) => ({ key, entries }))
}

function replayConsolidation(db: MemoryDb, idempotencyKey: string): MemoryConsolidationResult[] {
  const prefix = `${idempotencyKey}#g`
  const pattern = `${idempotencyKey.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}#%`
  const candidates = db.all<{ idempotency_key: string; memory_id: string | null }>(
    `SELECT idempotency_key, memory_id FROM memory_consolidation
     WHERE idempotency_key LIKE ? ESCAPE '\\' AND memory_id IS NOT NULL`,
    pattern,
  )
  // Precise suffix match: LIKE alone would also accept a longer key sharing this prefix, and
  // ordering must be numeric so group >= 10 does not sort before group 2.
  const rows = candidates
    .filter(row => row.memory_id !== null && row.idempotency_key.startsWith(prefix))
    .map(row => ({ row, group: row.idempotency_key.slice(prefix.length) }))
    .filter(item => /^\d+$/.test(item.group))
    .sort((left, right) => Number(left.group) - Number(right.group))
    .map(item => item.row)
  if (rows.length === 0) return []
  return rows.map(row => {
    const consolidatedEntryId = row.memory_id as string
    const createOp = db.one<{ id: string }>(
      `SELECT id FROM memory_operation WHERE memory_id = ? AND version = 1`,
      consolidatedEntryId,
    )
    if (createOp === undefined) {
      throw new MemoryConsolidationConflictError(
        `Consolidation ledger references memory ${consolidatedEntryId} without a create operation`,
        V03_ERROR_CODES.E27,
      )
    }
    const archived = db.all<{ id: string }>(
      `SELECT id FROM memory_entry WHERE consolidated_into = ? ORDER BY created_at ASC, id ASC`,
      consolidatedEntryId,
    )
    return {
      operationId: createOp.id,
      consolidatedEntryId,
      archivedEntryIds: archived.map(entry => entry.id),
    }
  })
}

/**
 * Fold low-decay unpinned memories into refined entries inside one transaction (S29.2).
 *
 * Groups by `(scope, type, entity, attribute)`; every group of at least `minGroupSize` decayed
 * entries yields one new active entry, and all originals move to `archived` with
 * `consolidated_into` set. No `memory_entry` or `memory_operation` row is ever deleted.
 * Replaying the same `idempotencyKey` returns the original results without creating anything.
 * @param db - database handle.
 * @param options - policy, actor, optional scope, group size, summarizer, and idempotency key.
 * @returns one result per consolidated group.
 * @throws MemoryConsolidationConflictError (E27) when a target changed concurrently.
 */
export function consolidateDecayedMemories(
  db: MemoryDb,
  options: ConsolidateDecayedOptions,
): MemoryConsolidationResult[] {
  const actor = requireText(options.actor, 'actor')
  const policy = resolveDecayPolicy(options.policy)
  const minGroupSize = options.minGroupSize ?? 2
  if (!Number.isInteger(minGroupSize) || minGroupSize < 2) {
    throw new ApiError('invalid-params', 'minGroupSize must be an integer >= 2', { field: 'minGroupSize' })
  }
  const summarize = options.summarize ?? defaultConsolidationSummary
  const scoring: DecayScoringOptions = {
    ...(options.recentProtectionMs === undefined ? {} : { recentProtectionMs: options.recentProtectionMs }),
    ...(options.accessWeight === undefined ? {} : { accessWeight: options.accessWeight }),
  }
  const reason = options.reason ?? `Consolidated decayed memories below threshold ${String(policy.threshold)}`

  return db.atomic(() => {
    if (options.idempotencyKey !== undefined) {
      const replay = replayConsolidation(db, options.idempotencyKey)
      if (replay.length > 0) return replay
    }

    const at = utcNow(() => db.now())
    const groups = collectDecayGroups(db, options.scope, policy, db.now(), scoring)
    const results: MemoryConsolidationResult[] = []
    let groupIndex = 0

    for (const group of groups) {
      if (group.entries.length < minGroupSize) continue
      const consolidatedEntryId = newId()
      const clash = db.one<{ id: string }>('SELECT id FROM memory_entry WHERE id = ?', consolidatedEntryId)
      if (clash !== undefined) {
        throw new MemoryConsolidationConflictError(
          `Consolidated target ${consolidatedEntryId} already exists`,
          V03_ERROR_CODES.E27,
        )
      }

      const summary = summarize(group.entries)
      const excerpt = requireText(summary.excerpt, 'summary.excerpt')
      if (excerpt.length > MAX_EXCERPT_LENGTH) {
        throw new ApiError('invalid-params', `summary.excerpt must be <= ${String(MAX_EXCERPT_LENGTH)} characters`, {
          field: 'summary.excerpt',
        })
      }
      const first = group.entries[0]
      if (first === undefined) continue

      const merged: MemoryEntry = {
        id: consolidatedEntryId,
        type: first.type,
        scope: first.scope,
        entity: first.entity,
        attribute: first.attribute,
        valueText: summary.valueText === undefined ? null : requireText(summary.valueText, 'summary.valueText'),
        excerpt,
        status: 'active',
        version: 1,
        evidenceRefs: mergeRefs(group.entries),
        createdAt: at,
        updatedAt: at,
        accessCount: group.entries.reduce((total, entry) => total + entry.accessCount, 0),
        lastAccessedAt: latestAccess(group.entries),
        pinned: false,
        decayScore: 1,
        consolidatedInto: null,
      }

      db.run(
        `INSERT INTO memory_entry
           (id, type, scope, entity, attribute, value_text, excerpt, status, version, evidence_refs, created_at, updated_at,
            access_count, last_accessed_at, pinned, decay_score, consolidated_into)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        merged.id,
        merged.type,
        merged.scope,
        merged.entity,
        merged.attribute,
        merged.valueText,
        merged.excerpt,
        merged.status,
        merged.version,
        JSON.stringify(merged.evidenceRefs),
        merged.createdAt,
        merged.updatedAt,
        merged.accessCount,
        merged.lastAccessedAt,
        merged.pinned ? 1 : 0,
        merged.decayScore,
        merged.consolidatedInto,
      )
      const createOperation = recordOperation(db, merged, 'create', actor, null, reason, at)
      syncMemoryFts(db, merged)

      const archivedEntryIds: string[] = []
      for (const original of group.entries) {
        const archived: MemoryEntry = {
          ...original,
          status: 'archived',
          consolidatedInto: consolidatedEntryId,
          version: original.version + 1,
          updatedAt: at,
        }
        const changed = db.run(
          `UPDATE memory_entry
           SET status = ?, consolidated_into = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ? AND status = 'active' AND consolidated_into IS NULL`,
          archived.status,
          consolidatedEntryId,
          archived.version,
          archived.updatedAt,
          original.id,
          original.version,
        )
        if (changed !== 1) {
          throw new MemoryConsolidationConflictError(
            `Memory ${original.id} changed concurrently during consolidation`,
            V03_ERROR_CODES.E27,
          )
        }
        db.run('DELETE FROM memory_fts WHERE memory_id = ?', original.id)
        recordOperation(db, archived, 'archive', actor, null, reason, at)
        archivedEntryIds.push(archived.id)
      }

      if (options.idempotencyKey !== undefined) {
        db.run(
          `INSERT INTO memory_consolidation (idempotency_key, episode_id, memory_id, processed_at)
           VALUES (?, NULL, ?, ?)`,
          `${options.idempotencyKey}#g${String(groupIndex)}`,
          consolidatedEntryId,
          at,
        )
      }

      results.push({
        operationId: createOperation.id,
        consolidatedEntryId,
        archivedEntryIds,
      })
      groupIndex += 1
    }

    return results
  })
}

/**
 * Reverse one consolidation: archive the merged entry and restore every original to `active`.
 *
 * Original rows keep their version history; each restoration is recorded as a `rollback`
 * operation, and `memory_fts` rows are rebuilt so search sees the originals again.
 * @param db - database handle.
 * @param consolidatedEntryId - merged entry produced by {@link consolidateDecayedMemories}.
 * @param actor - actor authorizing the reversal.
 * @param reason - English audit reason.
 * @returns archived merged entry id and restored original ids.
 * @throws MemoryConsolidationConflictError (E27) when an original changed concurrently.
 */
export function unconsolidateMemoryEntry(
  db: MemoryDb,
  consolidatedEntryId: string,
  actor: string,
  reason: string,
): UnconsolidateResult {
  const actorText = requireText(actor, 'actor')
  const reasonText = requireText(reason, 'reason')

  return db.atomic(() => {
    const at = utcNow(() => db.now())
    const consolidated = loadEntryOrThrow(db, consolidatedEntryId)
    if (consolidated.consolidatedInto !== null) {
      throw new ApiError(
        'conflict',
        `Memory ${consolidated.id} is itself consolidated into ${consolidated.consolidatedInto}`,
        { memoryId: consolidated.id },
      )
    }

    const rows = db.all<MemoryEntryRow>(
      `SELECT ${MEMORY_ENTRY_SELECT} FROM memory_entry
       WHERE consolidated_into = ?
       ORDER BY created_at ASC, id ASC`,
      consolidatedEntryId,
    )
    const originals = rows.map(rowToMemoryEntry)
    if (originals.length === 0) {
      throw new ApiError('not-found', `No consolidated originals found for memory ${consolidated.id}`, {
        memoryId: consolidated.id,
      })
    }

    if (consolidated.status !== 'archived') {
      const archived: MemoryEntry = {
        ...consolidated,
        status: 'archived',
        version: consolidated.version + 1,
        updatedAt: at,
      }
      const changed = db.run(
        `UPDATE memory_entry SET status = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?`,
        archived.status,
        archived.version,
        archived.updatedAt,
        consolidated.id,
        consolidated.version,
      )
      if (changed !== 1) {
        throw new MemoryConsolidationConflictError(
          `Memory ${consolidated.id} changed concurrently during unconsolidation`,
          V03_ERROR_CODES.E27,
        )
      }
      db.run('DELETE FROM memory_fts WHERE memory_id = ?', consolidated.id)
      recordOperation(db, archived, 'archive', actorText, null, reasonText, at)
    }

    const restoredEntryIds: string[] = []
    for (const original of originals) {
      const restored: MemoryEntry = {
        ...original,
        status: 'active',
        consolidatedInto: null,
        version: original.version + 1,
        updatedAt: at,
      }
      const changed = db.run(
        `UPDATE memory_entry
         SET status = ?, consolidated_into = ?, version = ?, updated_at = ?
         WHERE id = ? AND version = ? AND consolidated_into = ?`,
        restored.status,
        null,
        restored.version,
        restored.updatedAt,
        original.id,
        original.version,
        consolidatedEntryId,
      )
      if (changed !== 1) {
        throw new MemoryConsolidationConflictError(
          `Memory ${original.id} changed concurrently during unconsolidation`,
          V03_ERROR_CODES.E27,
        )
      }
      recordOperation(db, restored, 'rollback', actorText, null, reasonText, at)
      syncMemoryFts(db, restored)
      restoredEntryIds.push(restored.id)
    }

    // Drop the run ledger so a replayed idempotency key cannot resurrect a reversed merge.
    db.run('DELETE FROM memory_consolidation WHERE memory_id = ?', consolidatedEntryId)

    return { archivedEntryId: consolidated.id, restoredEntryIds }
  })
}
