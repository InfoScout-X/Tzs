/**
 * AME memory schemas, candidate validation (S2), controlled versioned operations (S3),
 * and conflict / soft-archive governance (S4).
 *
 * No physical delete operation exists anywhere in this module: entries transition to
 * `archived` via a versioned operation while retaining all historical snapshots.
 * @module @tzs/ame-memory/operations
 */

import type { SQLInputValue } from 'node:sqlite'
import { ApiError, newId, normalizeText, utcNow } from '@tzs/contracts'
import { z } from 'zod'

/** Allowed memory entry categories, including CF M4 merged entity-attribute-value entries. */
export const MEMORY_TYPES = [
  'fact',
  'entity_attribute',
  'lesson',
  'preference',
  'procedure',
] as const

/** One value of {@link MEMORY_TYPES}. */
export type MemoryType = (typeof MEMORY_TYPES)[number]

/** Memory lifecycle statuses (`§7.1`, AME S4). Physical deletion is prohibited. */
export const MEMORY_STATUSES = ['active', 'conflicted', 'archived'] as const

/** One value of {@link MEMORY_STATUSES}. */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number]

/** Controlled write operation kinds recorded in `memory_operation` (AME S3). */
export const MEMORY_OP_TYPES = [
  'create',
  'update',
  'conflict',
  'resolve',
  'archive',
  'rollback',
] as const

/** One value of {@link MEMORY_OP_TYPES}. */
export type MemoryOpType = (typeof MEMORY_OP_TYPES)[number]

/** Source outcome vocabulary captured on episodes (S1); failures and stops are memory sources too. */
export const EPISODE_OUTCOMES = [
  'completed',
  'merged',
  'closed',
  'dropped',
  'stopped',
  'ready',
  'blocked',
  'failed',
  'waiting',
  'progress',
] as const

/** One value of {@link EPISODE_OUTCOMES}. */
export type EpisodeOutcome = (typeof EPISODE_OUTCOMES)[number]

/** Maximum excerpt character length to enforce reference-only episodes (never full session transcripts). */
export const MAX_EXCERPT_LENGTH = 4_000

/** SQLite parameter value alias matching `node:sqlite`. */
export type SqlParam = SQLInputValue

/** Narrow transactional database handle implemented by {@link AmeMemoryStore}. */
export interface MemoryDb {
  /** Execute `fn` inside a SQLite savepoint transaction. */
  atomic<T>(fn: () => T): T
  /** Execute a mutating SQL statement and return affected row count. */
  run(sql: string, ...params: SqlParam[]): number
  /** Query a single row or `undefined`. */
  one<T>(sql: string, ...params: SqlParam[]): T | undefined
  /** Query all matching rows. */
  all<T>(sql: string, ...params: SqlParam[]): T[]
  /** Wall clock returning epoch milliseconds. */
  now(): number
}

const nonEmptyText = (field: string, maxLength = MAX_EXCERPT_LENGTH) =>
  z
    .string()
    .max(maxLength, `${field} must not exceed ${String(maxLength)} characters`)
    .transform(normalizeText)
    .refine(value => value.trim().length > 0, `${field} must not be empty`)

const optionalNullableText = (field: string, maxLength = 500) =>
  z
    .string()
    .max(maxLength, `${field} must not exceed ${String(maxLength)} characters`)
    .transform(normalizeText)
    .refine(value => value.trim().length > 0, `${field} must not be empty`)
    .nullable()
    .optional()

/** Session reference pointing to a range of sequence numbers without duplicating session bodies. */
export const EvidenceRefSchema = z.strictObject({
  sessionId: nonEmptyText('sessionId', 500),
  seqRange: z
    .tuple([z.number().int().min(0), z.number().int().min(0)])
    .refine(([start, end]) => end >= start, 'seqRange end must be greater than or equal to start'),
})

/** Reference to a session segment supporting a memory entry. */
export interface EvidenceRef {
  readonly sessionId: string
  readonly seqRange: [number, number]
}

/** S1 reference-only episode capture schema; rejects full session bodies via `strictObject`. */
export const EpisodeInputSchema = z.strictObject({
  id: nonEmptyText('id', 200).optional(),
  sessionId: nonEmptyText('sessionId', 500),
  seqRange: z
    .tuple([z.number().int().min(0), z.number().int().min(0)])
    .refine(([start, end]) => end >= start, 'seqRange end must be greater than or equal to start'),
  excerpt: nonEmptyText('excerpt', MAX_EXCERPT_LENGTH),
  scope: nonEmptyText('scope', 200),
  sourceOutcome: z.enum(EPISODE_OUTCOMES),
  createdAt: nonEmptyText('createdAt', 64).optional(),
})

/** Input accepted by S1 `captureEpisode`. */
export type EpisodeInput = z.input<typeof EpisodeInputSchema>

/** Stored S1 episode record referencing a session sequence interval. */
export interface Episode {
  readonly id: string
  readonly sessionId: string
  readonly seqRange: [number, number]
  readonly excerpt: string
  readonly scope: string
  readonly sourceOutcome: EpisodeOutcome
  readonly createdAt: string
}

/**
 * S2 structured memory candidate schema.
 *
 * Extraction stages emit validated candidates only; candidates cannot write directly to
 * storage and must pass through controlled {@link applyMemoryOperation}.
 */
export const MemoryCandidateSchema = z
  .strictObject({
    type: z.enum(MEMORY_TYPES),
    scope: nonEmptyText('scope', 200),
    entity: optionalNullableText('entity', 300),
    attribute: optionalNullableText('attribute', 300),
    valueText: optionalNullableText('valueText', MAX_EXCERPT_LENGTH),
    excerpt: nonEmptyText('excerpt', MAX_EXCERPT_LENGTH),
    evidenceRefs: z
      .array(EvidenceRefSchema)
      .min(1, 'evidenceRefs must contain at least one session reference'),
    sourceEpisodeId: nonEmptyText('sourceEpisodeId', 200).optional(),
  })
  .superRefine((candidate, ctx) => {
    if (candidate.type === 'entity_attribute') {
      if (candidate.entity === undefined || candidate.entity === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['entity'],
          message: 'entity_attribute candidates require a non-empty entity',
        })
      }
      if (candidate.attribute === undefined || candidate.attribute === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['attribute'],
          message: 'entity_attribute candidates require a non-empty attribute',
        })
      }
      if (candidate.valueText === undefined || candidate.valueText === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['valueText'],
          message: 'entity_attribute candidates require a non-empty valueText',
        })
      }
    }
  })

/** Validated S2 candidate payload. */
export type MemoryCandidate = z.infer<typeof MemoryCandidateSchema>

/** Stored memory entry with CF M4 merged entity-attribute-value fields. */
export interface MemoryEntry {
  readonly id: string
  readonly type: MemoryType
  readonly scope: string
  readonly entity: string | null
  readonly attribute: string | null
  readonly valueText: string | null
  readonly excerpt: string
  readonly status: MemoryStatus
  readonly version: number
  readonly evidenceRefs: readonly EvidenceRef[]
  readonly createdAt: string
  readonly updatedAt: string
  /** Number of retrieval hits recorded for this entry (schema v2). */
  readonly accessCount: number
  /** UTC instant of the most recent recorded access, or `null` when never accessed. */
  readonly lastAccessedAt: string | null
  /** Pinned entries are permanently exempt from decay scoring and consolidation merging. */
  readonly pinned: boolean
  /** Persisted exponential half-life decay score in `[0, 1]`; 1.0 means fully fresh. */
  readonly decayScore: number
  /** ID of the consolidated entry that absorbed this one, or `null` when never consolidated. */
  readonly consolidatedInto: string | null
}

/** Point-in-time snapshot persisted on every `memory_operation` row for lossless rollback. */
export type MemorySnapshot = MemoryEntry

/** Immutable versioned audit record of one controlled memory mutation (S3). */
export interface MemoryOperation {
  readonly id: string
  readonly memoryId: string
  readonly version: number
  readonly opType: MemoryOpType
  readonly actor: string
  readonly sourceEpisodeId: string | null
  readonly reason: string
  readonly snapshot: MemorySnapshot
  readonly at: string
}

/** Memory count summary exposed for `/state` (`§8.11`, AME S9). */
export interface MemoryStats {
  readonly episodes: number
  readonly operations: number
  readonly active: number
  readonly conflicted: number
  readonly archived: number
}

/** Input for creating a new memory entry from a validated candidate. */
export interface CreateOperationInput {
  readonly opType: 'create'
  readonly candidate: MemoryCandidate
  readonly actor: string
  readonly reason: string
  readonly memoryId?: string
  readonly sourceEpisodeId?: string
}

/** Input for updating an existing memory entry with optimistic version checking. */
export interface UpdateOperationInput {
  readonly opType: 'update'
  readonly memoryId: string
  readonly expectedVersion: number
  readonly actor: string
  readonly reason: string
  readonly type?: MemoryType
  readonly entity?: string | null
  readonly attribute?: string | null
  readonly valueText?: string | null
  readonly excerpt?: string
  readonly evidenceRefs?: readonly EvidenceRef[]
  readonly sourceEpisodeId?: string
}

/** Input for explicitly marking a memory entry as `conflicted` (S4). */
export interface ConflictOperationInput {
  readonly opType: 'conflict'
  readonly memoryId: string
  readonly expectedVersion: number
  readonly actor: string
  readonly reason: string
  readonly evidenceRefs?: readonly EvidenceRef[]
  readonly sourceEpisodeId?: string
}

/** Input for resolving a `conflicted` memory entry back to `active` (S4). */
export interface ResolveOperationInput {
  readonly opType: 'resolve'
  readonly memoryId: string
  readonly expectedVersion: number
  readonly actor: string
  readonly reason: string
  readonly valueText?: string | null
  readonly excerpt?: string
  readonly evidenceRefs?: readonly EvidenceRef[]
  readonly sourceEpisodeId?: string
}

/** Input for soft-archiving a memory entry (S4; never physically deleted). */
export interface ArchiveOperationInput {
  readonly opType: 'archive'
  readonly memoryId: string
  readonly expectedVersion: number
  readonly actor: string
  readonly reason: string
  readonly sourceEpisodeId?: string
}

/** Input for rolling back a memory entry to a historical snapshot as a new version (S3). */
export interface RollbackOperationInput {
  readonly opType: 'rollback'
  readonly memoryId: string
  readonly targetVersion: number
  readonly expectedVersion?: number
  readonly actor: string
  readonly reason: string
  readonly sourceEpisodeId?: string
}

/** Discriminated union of all controlled write operations accepted by {@link applyMemoryOperation}. */
export type MemoryOperationInput =
  | CreateOperationInput
  | UpdateOperationInput
  | ConflictOperationInput
  | ResolveOperationInput
  | ArchiveOperationInput
  | RollbackOperationInput

/** Outcome returned by {@link applyMemoryOperation}. */
export interface OperationResult {
  readonly entry: MemoryEntry
  readonly operation: MemoryOperation
  /** IDs of peer memory entries transitioned to `conflicted` due to contradictory entity+attribute values. */
  readonly conflictedPeerIds: readonly string[]
}

/** Raw SQLite row shape for `memory_entry`. */
export interface MemoryEntryRow {
  readonly id: string
  readonly type: string
  readonly scope: string
  readonly entity: string | null
  readonly attribute: string | null
  readonly value_text: string | null
  readonly excerpt: string
  readonly status: string
  readonly version: number
  readonly evidence_refs: string
  readonly created_at: string
  readonly updated_at: string
  readonly access_count: number
  readonly last_accessed_at: string | null
  readonly pinned: number
  readonly decay_score: number
  readonly consolidated_into: string | null
}

/**
 * Shared `memory_entry` projection so every SELECT stays column-complete after the v2 migration.
 * Omitting a column here silently truncates {@link rowToMemoryEntry} output.
 */
export const MEMORY_ENTRY_SELECT =
  'id, type, scope, entity, attribute, value_text, excerpt, status, version, evidence_refs, created_at, updated_at, access_count, last_accessed_at, pinned, decay_score, consolidated_into'

/** Raw SQLite row shape for `memory_operation`. */
export interface MemoryOperationRow {
  readonly id: string
  readonly memory_id: string
  readonly version: number
  readonly op_type: string
  readonly actor: string
  readonly source_episode_id: string | null
  readonly reason: string
  readonly snapshot: string
  readonly at: string
}

const EvidenceRefsArraySchema = z.array(EvidenceRefSchema).min(1)

const MemorySnapshotSchema = z.strictObject({
  id: z.string().min(1),
  type: z.enum(MEMORY_TYPES),
  scope: z.string().min(1),
  entity: z.string().nullable(),
  attribute: z.string().nullable(),
  valueText: z.string().nullable(),
  excerpt: z.string().min(1),
  status: z.enum(MEMORY_STATUSES),
  version: z.number().int().min(1),
  evidenceRefs: EvidenceRefsArraySchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  // Optional so pre-v2 snapshots (persisted before the decay columns existed) still parse.
  accessCount: z.number().int().min(0).optional(),
  lastAccessedAt: z.string().nullable().optional(),
  pinned: z.boolean().optional(),
  decayScore: z.number().min(0).optional(),
  consolidatedInto: z.string().nullable().optional(),
})

/**
 * Validate an unknown value against {@link MemoryCandidateSchema}.
 * @param input - candidate payload produced by an extractor or tool caller.
 * @returns normalized and validated candidate.
 * @throws ApiError `invalid-params` when any required field or evidence ref is invalid.
 */
export function parseMemoryCandidate(input: unknown): MemoryCandidate {
  const result = MemoryCandidateSchema.safeParse(input)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const field = issue?.path.map(String).join('.') ?? 'candidate'
  throw new ApiError('invalid-params', issue?.message ?? 'Invalid memory candidate', { field })
}

/**
 * Parse and validate `evidence_refs` JSON stored in SQLite.
 * @param raw - JSON array text from `memory_entry.evidence_refs`.
 * @returns validated evidence references.
 */
export function parseEvidenceRefsJson(raw: string): EvidenceRef[] {
  const parsed: unknown = JSON.parse(raw)
  const result = EvidenceRefsArraySchema.safeParse(parsed)
  if (!result.success) {
    throw new ApiError('internal', 'Stored memory evidence_refs failed schema validation')
  }
  return result.data.map(ref => ({
    sessionId: ref.sessionId,
    seqRange: [ref.seqRange[0], ref.seqRange[1]],
  }))
}

/**
 * Parse and validate a historical operation snapshot from `memory_operation.snapshot`.
 * @param raw - JSON object text stored on an operation row.
 * @returns validated snapshot.
 */
export function parseSnapshotJson(raw: string): MemorySnapshot {
  const parsed: unknown = JSON.parse(raw)
  const result = MemorySnapshotSchema.safeParse(parsed)
  if (!result.success) {
    throw new ApiError('internal', 'Stored memory operation snapshot failed schema validation')
  }
  return {
    ...result.data,
    evidenceRefs: result.data.evidenceRefs.map(ref => ({
      sessionId: ref.sessionId,
      seqRange: [ref.seqRange[0], ref.seqRange[1]],
    })),
    accessCount: result.data.accessCount ?? 0,
    lastAccessedAt: result.data.lastAccessedAt ?? null,
    pinned: result.data.pinned ?? false,
    decayScore: result.data.decayScore ?? 1,
    consolidatedInto: result.data.consolidatedInto ?? null,
  }
}

/**
 * Convert a raw `memory_entry` SQLite row into a typed {@link MemoryEntry}.
 * @param row - database row.
 * @returns domain memory entry.
 */
export function rowToMemoryEntry(row: MemoryEntryRow): MemoryEntry {
  return {
    id: row.id,
    type: row.type as MemoryType,
    scope: row.scope,
    entity: row.entity,
    attribute: row.attribute,
    valueText: row.value_text,
    excerpt: row.excerpt,
    status: row.status as MemoryStatus,
    version: Number(row.version),
    evidenceRefs: parseEvidenceRefsJson(row.evidence_refs),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    accessCount: Number(row.access_count),
    lastAccessedAt: row.last_accessed_at,
    pinned: Number(row.pinned) === 1,
    decayScore: Number(row.decay_score),
    consolidatedInto: row.consolidated_into,
  }
}

/**
 * Convert a raw `memory_operation` SQLite row into a typed {@link MemoryOperation}.
 * @param row - database row.
 * @returns domain operation record.
 */
export function rowToMemoryOperation(row: MemoryOperationRow): MemoryOperation {
  return {
    id: row.id,
    memoryId: row.memory_id,
    version: Number(row.version),
    opType: row.op_type as MemoryOpType,
    actor: row.actor,
    sourceEpisodeId: row.source_episode_id,
    reason: row.reason,
    snapshot: parseSnapshotJson(row.snapshot),
    at: row.at,
  }
}

/**
 * Build the normalized searchable text stored in `memory_fts.content`.
 * @param entry - fields of a memory entry.
 * @returns concatenated searchable content for FTS5 trigram indexing.
 */
export function buildFtsContent(entry: Pick<MemoryEntry, 'excerpt' | 'entity' | 'attribute' | 'valueText'>): string {
  const parts: string[] = [entry.excerpt]
  if (entry.entity !== null) parts.push(entry.entity)
  if (entry.attribute !== null) parts.push(entry.attribute)
  if (entry.valueText !== null) parts.push(entry.valueText)
  return normalizeText(parts.join('\n'))
}

/**
 * Keep `memory_fts` synchronized inside the same SQLite transaction as a memory write.
 * @param db - active transactional database handle.
 * @param entry - newly written memory entry.
 */
export function syncMemoryFts(db: MemoryDb, entry: MemoryEntry): void {
  db.run('DELETE FROM memory_fts WHERE memory_id = ?', entry.id)
  db.run(
    'INSERT INTO memory_fts (memory_id, scope, content) VALUES (?, ?, ?)',
    entry.id,
    entry.scope,
    buildFtsContent(entry),
  )
}

function requireNonEmptyString(value: string, field: string): string {
  const normalized = normalizeText(value).trim()
  if (normalized.length === 0) {
    throw new ApiError('invalid-params', `${field} must not be empty`, { field })
  }
  return normalized
}

function normalizeOptionalNullable(value: string | null | undefined, field: string): string | null | undefined {
  if (value === undefined || value === null) return value
  const normalized = normalizeText(value).trim()
  if (normalized.length === 0) {
    throw new ApiError('invalid-params', `${field} must not be empty`, { field })
  }
  return normalized
}

function validateEvidenceRefs(refs: readonly EvidenceRef[]): EvidenceRef[] {
  const result = EvidenceRefsArraySchema.safeParse(refs)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new ApiError('invalid-params', issue?.message ?? 'evidenceRefs must contain at least one reference', {
      field: 'evidenceRefs',
    })
  }
  return result.data.map(ref => ({
    sessionId: ref.sessionId,
    seqRange: [ref.seqRange[0], ref.seqRange[1]],
  }))
}

function mergeEvidenceRefs(existing: readonly EvidenceRef[], additions: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>()
  const merged: EvidenceRef[] = []
  for (const ref of [...existing, ...additions]) {
    const key = `${ref.sessionId}:${String(ref.seqRange[0])}-${String(ref.seqRange[1])}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push({ sessionId: ref.sessionId, seqRange: [ref.seqRange[0], ref.seqRange[1]] })
    }
  }
  return merged
}

function assertSourceEpisodeExists(db: MemoryDb, sourceEpisodeId: string | undefined): string | null {
  if (sourceEpisodeId === undefined) return null
  const normalized = requireNonEmptyString(sourceEpisodeId, 'sourceEpisodeId')
  const row = db.one<{ id: string }>('SELECT id FROM episode WHERE id = ?', normalized)
  if (row === undefined) {
    throw new ApiError('not-found', `Source episode ${normalized} does not exist`, {
      sourceEpisodeId: normalized,
    })
  }
  return normalized
}

export function loadEntryOrThrow(db: MemoryDb, memoryId: string): MemoryEntry {
  const row = db.one<MemoryEntryRow>(
    `SELECT ${MEMORY_ENTRY_SELECT} FROM memory_entry WHERE id = ?`,
    memoryId,
  )
  if (row === undefined) {
    throw new ApiError('not-found', `Memory entry ${memoryId} not found`, { memoryId })
  }
  return rowToMemoryEntry(row)
}

function assertExpectedVersion(entry: MemoryEntry, expectedVersion: number): void {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new ApiError('invalid-params', 'expectedVersion must be a positive integer', {
      field: 'expectedVersion',
    })
  }
  if (entry.version !== expectedVersion) {
    throw new ApiError(
      'conflict',
      `Version conflict on memory ${entry.id}: expected version ${String(expectedVersion)}, current version ${String(entry.version)}`,
      { memoryId: entry.id, expectedVersion, currentVersion: entry.version },
    )
  }
}

export function recordOperation(
  db: MemoryDb,
  entry: MemoryEntry,
  opType: MemoryOpType,
  actor: string,
  sourceEpisodeId: string | null,
  reason: string,
  at: string,
): MemoryOperation {
  const opId = newId()
  db.run(
    `INSERT INTO memory_operation (id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    opId,
    entry.id,
    entry.version,
    opType,
    actor,
    sourceEpisodeId,
    reason,
    JSON.stringify(entry),
    at,
  )
  return {
    id: opId,
    memoryId: entry.id,
    version: entry.version,
    opType,
    actor,
    sourceEpisodeId,
    reason,
    snapshot: entry,
    at,
  }
}

function findContradictingPeers(
  db: MemoryDb,
  scope: string,
  entity: string | null,
  attribute: string | null,
  valueText: string | null,
  excludeMemoryId: string,
): MemoryEntry[] {
  if (entity === null || attribute === null || valueText === null) return []
  const rows = db.all<MemoryEntryRow>(
    `SELECT ${MEMORY_ENTRY_SELECT}
     FROM memory_entry
     WHERE scope = ?
       AND entity = ?
       AND attribute = ?
       AND status IN ('active', 'conflicted')
       AND id != ?
       AND value_text IS NOT NULL
       AND value_text != ?`,
    scope,
    entity,
    attribute,
    excludeMemoryId,
    valueText,
  )
  return rows.map(rowToMemoryEntry)
}

function markPeersConflicted(
  db: MemoryDb,
  peers: readonly MemoryEntry[],
  triggeringMemoryId: string,
  actor: string,
  sourceEpisodeId: string | null,
  at: string,
): string[] {
  const conflictedIds: string[] = []
  for (const peer of peers) {
    conflictedIds.push(peer.id)
    if (peer.status === 'conflicted') continue
    const updatedPeer: MemoryEntry = {
      ...peer,
      status: 'conflicted',
      version: peer.version + 1,
      updatedAt: at,
    }
    db.run(
      `UPDATE memory_entry
       SET status = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ?`,
      updatedPeer.status,
      updatedPeer.version,
      updatedPeer.updatedAt,
      peer.id,
      peer.version,
    )
    recordOperation(
      db,
      updatedPeer,
      'conflict',
      actor,
      sourceEpisodeId,
      `Contradicting value introduced by memory ${triggeringMemoryId}`,
      at,
    )
    syncMemoryFts(db, updatedPeer)
  }
  return conflictedIds
}

/**
 * Execute a controlled, versioned memory write inside a single SQLite transaction (S3/S4).
 *
 * Guarantees:
 * - Optimistic version checks (`expectedVersion`) throw `ApiError('conflict')` rather than
 *   silently overwriting concurrent changes.
 * - Contradictory `(scope, entity, attribute, valueText)` entries transition to `conflicted`
 *   without overwriting existing values.
 * - `memory_operation` records every mutation with `UNIQUE (memory_id, version)` and full snapshot.
 * - `memory_fts` is updated inside the exact same transaction.
 *
 * @param db - database handle.
 * @param input - discriminated operation request.
 * @returns updated memory entry, recorded operation, and any peer IDs marked conflicted.
 */
export function applyMemoryOperation(db: MemoryDb, input: MemoryOperationInput): OperationResult {
  const actor = requireNonEmptyString(input.actor, 'actor')
  const reason = requireNonEmptyString(input.reason, 'reason')

  return db.atomic(() => {
    const at = utcNow(() => db.now())

    switch (input.opType) {
      case 'create': {
        const candidate = parseMemoryCandidate(input.candidate)
        const sourceEpisodeId = assertSourceEpisodeExists(
          db,
          input.sourceEpisodeId ?? candidate.sourceEpisodeId,
        )
        const memoryId = input.memoryId === undefined ? newId() : requireNonEmptyString(input.memoryId, 'memoryId')
        const existing = db.one<{ id: string }>('SELECT id FROM memory_entry WHERE id = ?', memoryId)
        if (existing !== undefined) {
          throw new ApiError('conflict', `Memory entry ${memoryId} already exists`, { memoryId })
        }

        const entity = candidate.entity ?? null
        const attribute = candidate.attribute ?? null
        const valueText = candidate.valueText ?? null
        const peers = findContradictingPeers(db, candidate.scope, entity, attribute, valueText, memoryId)
        const status: MemoryStatus = peers.length > 0 ? 'conflicted' : 'active'

        const entry: MemoryEntry = {
          id: memoryId,
          type: candidate.type,
          scope: candidate.scope,
          entity,
          attribute,
          valueText,
          excerpt: candidate.excerpt,
          status,
          version: 1,
          evidenceRefs: candidate.evidenceRefs.map(ref => ({
            sessionId: ref.sessionId,
            seqRange: [ref.seqRange[0], ref.seqRange[1]],
          })),
          createdAt: at,
          updatedAt: at,
          accessCount: 0,
          lastAccessedAt: null,
          pinned: false,
          decayScore: 1,
          consolidatedInto: null,
        }

        db.run(
          `INSERT INTO memory_entry
             (id, type, scope, entity, attribute, value_text, excerpt, status, version, evidence_refs, created_at, updated_at,
              access_count, last_accessed_at, pinned, decay_score, consolidated_into)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          entry.id,
          entry.type,
          entry.scope,
          entry.entity,
          entry.attribute,
          entry.valueText,
          entry.excerpt,
          entry.status,
          entry.version,
          JSON.stringify(entry.evidenceRefs),
          entry.createdAt,
          entry.updatedAt,
          entry.accessCount,
          entry.lastAccessedAt,
          entry.pinned ? 1 : 0,
          entry.decayScore,
          entry.consolidatedInto,
        )

        const operation = recordOperation(db, entry, 'create', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        const conflictedPeerIds = markPeersConflicted(db, peers, entry.id, actor, sourceEpisodeId, at)
        return { entry, operation, conflictedPeerIds }
      }

      case 'update': {
        const sourceEpisodeId = assertSourceEpisodeExists(db, input.sourceEpisodeId)
        const current = loadEntryOrThrow(db, input.memoryId)
        assertExpectedVersion(current, input.expectedVersion)
        if (current.status === 'archived') {
          throw new ApiError('conflict', `Archived memory ${current.id} cannot be updated; rollback first`, {
            memoryId: current.id,
          })
        }

        const nextType = input.type ?? current.type
        const nextEntity = input.entity === undefined ? current.entity : (normalizeOptionalNullable(input.entity, 'entity') ?? null)
        const nextAttribute =
          input.attribute === undefined ? current.attribute : (normalizeOptionalNullable(input.attribute, 'attribute') ?? null)
        const nextValueText =
          input.valueText === undefined ? current.valueText : (normalizeOptionalNullable(input.valueText, 'valueText') ?? null)
        const nextExcerpt = input.excerpt === undefined ? current.excerpt : requireNonEmptyString(input.excerpt, 'excerpt')
        const nextEvidenceRefs =
          input.evidenceRefs === undefined ? current.evidenceRefs : validateEvidenceRefs(input.evidenceRefs)

        if (nextType === 'entity_attribute' && (nextEntity === null || nextAttribute === null || nextValueText === null)) {
          throw new ApiError(
            'invalid-params',
            'entity_attribute entries require non-empty entity, attribute, and valueText',
            { field: 'type' },
          )
        }

        const peers = findContradictingPeers(db, current.scope, nextEntity, nextAttribute, nextValueText, current.id)
        const nextStatus: MemoryStatus = peers.length > 0 ? 'conflicted' : current.status

        const entry: MemoryEntry = {
          ...current,
          type: nextType,
          entity: nextEntity,
          attribute: nextAttribute,
          valueText: nextValueText,
          excerpt: nextExcerpt,
          status: nextStatus,
          version: current.version + 1,
          evidenceRefs: nextEvidenceRefs,
          updatedAt: at,
        }

        const changed = db.run(
          `UPDATE memory_entry
           SET type = ?, entity = ?, attribute = ?, value_text = ?, excerpt = ?, status = ?, version = ?, evidence_refs = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          entry.type,
          entry.entity,
          entry.attribute,
          entry.valueText,
          entry.excerpt,
          entry.status,
          entry.version,
          JSON.stringify(entry.evidenceRefs),
          entry.updatedAt,
          current.id,
          current.version,
        )
        if (changed !== 1) {
          throw new ApiError('conflict', `Concurrent modification detected on memory ${current.id}`, {
            memoryId: current.id,
          })
        }

        const operation = recordOperation(db, entry, 'update', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        const conflictedPeerIds = markPeersConflicted(db, peers, entry.id, actor, sourceEpisodeId, at)
        return { entry, operation, conflictedPeerIds }
      }

      case 'conflict': {
        const sourceEpisodeId = assertSourceEpisodeExists(db, input.sourceEpisodeId)
        const current = loadEntryOrThrow(db, input.memoryId)
        assertExpectedVersion(current, input.expectedVersion)
        if (current.status === 'archived') {
          throw new ApiError('conflict', `Archived memory ${current.id} cannot be marked conflicted`, {
            memoryId: current.id,
          })
        }

        const nextEvidenceRefs =
          input.evidenceRefs === undefined
            ? current.evidenceRefs
            : mergeEvidenceRefs(current.evidenceRefs, validateEvidenceRefs(input.evidenceRefs))

        const entry: MemoryEntry = {
          ...current,
          status: 'conflicted',
          version: current.version + 1,
          evidenceRefs: nextEvidenceRefs,
          updatedAt: at,
        }

        db.run(
          `UPDATE memory_entry
           SET status = ?, version = ?, evidence_refs = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          entry.status,
          entry.version,
          JSON.stringify(entry.evidenceRefs),
          entry.updatedAt,
          current.id,
          current.version,
        )

        const operation = recordOperation(db, entry, 'conflict', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        return { entry, operation, conflictedPeerIds: [] }
      }

      case 'resolve': {
        const sourceEpisodeId = assertSourceEpisodeExists(db, input.sourceEpisodeId)
        const current = loadEntryOrThrow(db, input.memoryId)
        assertExpectedVersion(current, input.expectedVersion)
        if (current.status === 'archived') {
          throw new ApiError('conflict', `Archived memory ${current.id} cannot be resolved; rollback first`, {
            memoryId: current.id,
          })
        }
        if (current.status !== 'conflicted') {
          throw new ApiError('conflict', `Memory ${current.id} is not in conflicted status`, {
            memoryId: current.id,
            status: current.status,
          })
        }

        const nextValueText =
          input.valueText === undefined ? current.valueText : (normalizeOptionalNullable(input.valueText, 'valueText') ?? null)
        const nextExcerpt = input.excerpt === undefined ? current.excerpt : requireNonEmptyString(input.excerpt, 'excerpt')
        const nextEvidenceRefs =
          input.evidenceRefs === undefined
            ? current.evidenceRefs
            : mergeEvidenceRefs(current.evidenceRefs, validateEvidenceRefs(input.evidenceRefs))

        const entry: MemoryEntry = {
          ...current,
          valueText: nextValueText,
          excerpt: nextExcerpt,
          status: 'active',
          version: current.version + 1,
          evidenceRefs: nextEvidenceRefs,
          updatedAt: at,
        }

        db.run(
          `UPDATE memory_entry
           SET value_text = ?, excerpt = ?, status = ?, version = ?, evidence_refs = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          entry.valueText,
          entry.excerpt,
          entry.status,
          entry.version,
          JSON.stringify(entry.evidenceRefs),
          entry.updatedAt,
          current.id,
          current.version,
        )

        const operation = recordOperation(db, entry, 'resolve', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        return { entry, operation, conflictedPeerIds: [] }
      }

      case 'archive': {
        const sourceEpisodeId = assertSourceEpisodeExists(db, input.sourceEpisodeId)
        const current = loadEntryOrThrow(db, input.memoryId)
        assertExpectedVersion(current, input.expectedVersion)

        const entry: MemoryEntry = {
          ...current,
          status: 'archived',
          version: current.version + 1,
          updatedAt: at,
        }

        db.run(
          `UPDATE memory_entry
           SET status = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          entry.status,
          entry.version,
          entry.updatedAt,
          current.id,
          current.version,
        )

        const operation = recordOperation(db, entry, 'archive', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        return { entry, operation, conflictedPeerIds: [] }
      }

      case 'rollback': {
        const sourceEpisodeId = assertSourceEpisodeExists(db, input.sourceEpisodeId)
        const current = loadEntryOrThrow(db, input.memoryId)
        if (input.expectedVersion !== undefined) {
          assertExpectedVersion(current, input.expectedVersion)
        }
        if (!Number.isInteger(input.targetVersion) || input.targetVersion < 1) {
          throw new ApiError('invalid-params', 'targetVersion must be a positive integer', {
            field: 'targetVersion',
          })
        }

        const targetOpRow = db.one<MemoryOperationRow>(
          `SELECT id, memory_id, version, op_type, actor, source_episode_id, reason, snapshot, at
           FROM memory_operation
           WHERE memory_id = ? AND version = ?`,
          current.id,
          input.targetVersion,
        )
        if (targetOpRow === undefined) {
          throw new ApiError(
            'not-found',
            `Version ${String(input.targetVersion)} not found for memory ${current.id}`,
            { memoryId: current.id, targetVersion: input.targetVersion },
          )
        }

        const targetSnapshot = parseSnapshotJson(targetOpRow.snapshot)
        const entry: MemoryEntry = {
          id: current.id,
          type: targetSnapshot.type,
          scope: targetSnapshot.scope,
          entity: targetSnapshot.entity,
          attribute: targetSnapshot.attribute,
          valueText: targetSnapshot.valueText,
          excerpt: targetSnapshot.excerpt,
          status: targetSnapshot.status,
          version: current.version + 1,
          evidenceRefs: targetSnapshot.evidenceRefs,
          createdAt: current.createdAt,
          updatedAt: at,
          // Decay bookkeeping is not versioned: it belongs to the row, not to the snapshot.
          accessCount: current.accessCount,
          lastAccessedAt: current.lastAccessedAt,
          pinned: current.pinned,
          decayScore: current.decayScore,
          consolidatedInto: current.consolidatedInto,
        }

        db.run(
          `UPDATE memory_entry
           SET type = ?, scope = ?, entity = ?, attribute = ?, value_text = ?, excerpt = ?, status = ?, version = ?, evidence_refs = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          entry.type,
          entry.scope,
          entry.entity,
          entry.attribute,
          entry.valueText,
          entry.excerpt,
          entry.status,
          entry.version,
          JSON.stringify(entry.evidenceRefs),
          entry.updatedAt,
          current.id,
          current.version,
        )

        const operation = recordOperation(db, entry, 'rollback', actor, sourceEpisodeId, reason, at)
        syncMemoryFts(db, entry)
        return { entry, operation, conflictedPeerIds: [] }
      }
    }
  })
}

/**
 * Restore a historical version of a memory entry as a new versioned `rollback` operation (S3).
 * @param db - database handle.
 * @param memoryId - memory entry identifier.
 * @param targetVersion - historical version number to restore.
 * @param actor - actor authorizing the rollback.
 * @param reason - English audit reason explaining why the rollback occurred.
 * @param expectedVersion - optional optimistic lock against the current version.
 * @returns restored memory entry and newly recorded rollback operation.
 */
export function rollbackMemoryEntry(
  db: MemoryDb,
  memoryId: string,
  targetVersion: number,
  actor: string,
  reason: string,
  expectedVersion?: number,
): OperationResult {
  return applyMemoryOperation(db, {
    opType: 'rollback',
    memoryId,
    targetVersion,
    actor,
    reason,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  })
}

/**
 * Soft-archive a memory entry (S4). Archived entries are excluded from search but retained forever.
 * @param db - database handle.
 * @param memoryId - memory entry identifier.
 * @param actor - actor authorizing archival.
 * @param reason - English audit reason.
 * @param expectedVersion - optional optimistic lock; defaults to the entry's current version inside the transaction.
 * @returns archived memory entry and operation record.
 */
export function archiveMemoryEntry(
  db: MemoryDb,
  memoryId: string,
  actor: string,
  reason: string,
  expectedVersion?: number,
): OperationResult {
  return db.atomic(() => {
    const versionToExpect = expectedVersion ?? loadEntryOrThrow(db, memoryId).version
    return applyMemoryOperation(db, {
      opType: 'archive',
      memoryId,
      expectedVersion: versionToExpect,
      actor,
      reason,
    })
  })
}
