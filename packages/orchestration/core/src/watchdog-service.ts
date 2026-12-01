/**
 * Persistent Watchdog service (`§8.12`, `§9.1.5`, `§9.2`, `§10.8`, `§10.9`).
 *
 * Strictly read-only over domain tickets, assignments, deliveries, and effects: this service
 * only writes its own `finding` and `intervention` tables plus `domain_event` audit entries.
 * Every state change passes through the `FINDING` and `INTERVENTION` state machines.
 * @module @tzs/core/watchdog-service
 */

import { randomUUID } from 'node:crypto'
import {
  ApiError,
  FindingRecord,
  InterventionRecord,
  toUtcInstant,
  valueColumn,
  type FindingRecordValue,
  type InterventionRecordValue,
} from '@tzs/contracts'
import type {
  FindingKind,
  FindingStatus,
  InterventionAction,
  Severity,
  Store,
} from '@tzs/orchestration-store'
import type { AssignmentSnapshot } from './executor.ts'
import type { HealthBoard } from './health.ts'
import { FINDING, assertTransition } from './machines.ts'
import {
  fingerprintOf,
  observe as foldObservation,
  stallReached,
  type FindingSnapshot,
} from './stall.ts'
import {
  MAX_DESTRUCTIVE_ATTEMPTS,
  escalate,
  exhaustedStatus,
} from './watchdog.ts'

/** Watchdog liveness enum (`§7.1`). */
export type HeartbeatStatus = 'starting' | 'healthy' | 'degraded' | 'stopping'

/** Watchdog liveness heartbeat (`§7.1`, `§8.11`, `§8.12`). */
export interface WatchdogHeartbeat {
  /** Current watchdog lifecycle state. */
  readonly status: HeartbeatStatus
  /** Instant this heartbeat was recorded, ISO 8601 UTC. */
  readonly at: string
  /** Instant of the most recent completed observation scan, ISO 8601 UTC. */
  readonly lastScanAt?: string
  /** Operator-facing English detail when degraded or stopping. */
  readonly detail?: string
}

/** Optional parameters for {@link Watchdog.requestIntervention}. */
export interface InterventionRequestOptions {
  /** Time-to-live in milliseconds before the request expires; defaults to 5 minutes. */
  readonly expiresInMs?: number
  /** Operator-facing English explanation recorded on the request and audit event. */
  readonly reason?: string
  /** Optional trace identifier propagated to `domain_event`. */
  readonly traceId?: string
}

/** Optional parameters for {@link WatchdogService.markProgress}. */
export interface MarkProgressOptions {
  /** Instant the progress was observed, ISO 8601 UTC; defaults to service clock. */
  readonly at?: string
  /** Optional trace identifier propagated to `domain_event`. */
  readonly traceId?: string
}

/**
 * In-process Watchdog port (`§8.12`).
 *
 * Observes read-only assignment snapshots, records durable findings, and requests
 * interventions for Router review without directly mutating tickets or assignments.
 */
export interface Watchdog {
  /** Evaluate one read-only assignment snapshot and persist resulting findings. */
  observe(snapshot: AssignmentSnapshot): FindingRecordValue[]
  /** Create a durable intervention request for an existing finding. */
  requestIntervention(
    findingId: string,
    action: InterventionAction,
    options?: InterventionRequestOptions,
  ): InterventionRecordValue
  /** Return the watchdog's latest liveness heartbeat. */
  heartbeat(): WatchdogHeartbeat
}

/** Configuration for {@link WatchdogService}. */
export interface WatchdogServiceOptions {
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Default grace period between consecutive intervention requests in milliseconds (default 60 s). */
  readonly graceWindowMs?: number
  /** Default expiration window for newly created intervention requests in milliseconds (default 5 min). */
  readonly defaultInterventionTtlMs?: number
  /** Optional health board updated after each scan. */
  readonly healthBoard?: HealthBoard
}

interface NormalizedObservation {
  readonly kind: FindingKind
  readonly severity: Severity
  readonly evidenceRef: string
  readonly evidenceRecord: Readonly<Record<string, unknown>>
}

const DEFAULT_GRACE_WINDOW_MS = 60_000
const DEFAULT_INTERVENTION_TTL_MS = 5 * 60_000
const WATCHDOG_ACTOR = JSON.stringify({ source: 'system', id: 'watchdog' })

/**
 * Store-backed Watchdog service (`§8.12`, `§9.1.5`, `§10.8`, `§10.9`).
 *
 * Writes exclusively to `finding`, `intervention`, and `domain_event`. Never mutates
 * `ticket`, `assignment`, `delivery`, or `effect`.
 */
export class WatchdogService implements Watchdog {
  private readonly graceWindowMs: number
  private readonly defaultInterventionTtlMs: number
  private lastScanAt: string | undefined
  private currentHeartbeat: WatchdogHeartbeat

  /**
   * @param store - Orchestration store.
   * @param options - Optional clock, timing windows, and health board.
   */
  constructor(
    private readonly store: Store,
    private readonly options: WatchdogServiceOptions = {},
  ) {
    this.graceWindowMs = options.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS
    this.defaultInterventionTtlMs = options.defaultInterventionTtlMs ?? DEFAULT_INTERVENTION_TTL_MS
    this.currentHeartbeat = { status: 'starting', at: this.iso() }
  }

  /**
   * Evaluate one assignment snapshot against stall thresholds and lease epochs (`§9.1.5`, `§10.8`).
   *
   * - Retires any `open` or `reopened` findings on the same assignment from an older lease epoch as `stale`.
   * - Folds thresholded and immediate observations through `stall.ts` with monotonic `status_revision` and `occurrence_count`.
   * - Reopens `resolved` or `suppressed` findings through the `FINDING` machine when their fingerprint recurs.
   * - Evaluates `escalate()` from `watchdog.ts` to create `InterventionRequest` rows while enforcing `§9.2` limits.
   * @param snapshot - Read-only snapshot of an assignment.
   * @returns Findings created or updated during this scan.
   */
  observe(snapshot: AssignmentSnapshot): FindingRecordValue[] {
    const fallbackAt = this.iso()
    try {
      if (!Number.isInteger(snapshot.leaseEpoch) || snapshot.leaseEpoch < 0) {
        throw new RangeError(`leaseEpoch must be a non-negative integer; got ${String(snapshot.leaseEpoch)}`)
      }
      const at = snapshot.observedAt === undefined ? fallbackAt : toUtcInstant(snapshot.observedAt)
      const traceId = snapshot.traceId ?? randomUUID()
      const observations = collectObservations(snapshot, at)

      const updated = this.store.atomic(() => {
        this.retireOlderLeaseFindings(snapshot.assignmentId, snapshot.leaseEpoch, at, traceId)
        const results: FindingRecordValue[] = []
        for (const obs of observations) {
          const finding = this.recordObservation(snapshot, obs, at, traceId)
          const evaluated = this.evaluateEscalation(finding, snapshot, at, traceId)
          results.push(evaluated)
        }
        return results
      })

      this.lastScanAt = at
      this.currentHeartbeat = { status: 'healthy', at, lastScanAt: at }
      this.options.healthBoard?.report('watchdog', 'ok', undefined, at)
      return updated
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.currentHeartbeat = {
        status: 'degraded',
        at: fallbackAt,
        ...(this.lastScanAt === undefined ? {} : { lastScanAt: this.lastScanAt }),
        detail,
      }
      this.options.healthBoard?.report('watchdog', 'degraded', detail, fallbackAt)
      throw error
    }
  }

  /**
   * Create a durable `requested` intervention for a finding (`§8.12`, `§9.2`, `§10.9`).
   * @param findingId - Target finding identifier.
   * @param action - Intervention action to request.
   * @param options - Optional TTL, reason, and trace identifier.
   * @returns The persisted {@link InterventionRecordValue}.
   * @throws ApiError `not-found` if the finding does not exist.
   * @throws ApiError `conflict` if an open `requested` intervention already exists or destructive attempts are exhausted.
   */
  requestIntervention(
    findingId: string,
    action: InterventionAction,
    options: InterventionRequestOptions = {},
  ): InterventionRecordValue {
    return this.store.atomic(() => {
      const finding = this.readFinding(findingId)
      if (finding === undefined) {
        throw new ApiError('not-found', `No finding ${findingId}`)
      }
      const existingOpen = this.store.one<{ request_id: string }>(
        `SELECT request_id FROM intervention WHERE finding_id = ? AND state = 'requested' LIMIT 1`,
        findingId,
      )
      if (existingOpen !== undefined) {
        throw new ApiError('conflict', `Finding ${findingId} already has an open intervention request`)
      }
      if (isDestructiveAction(action)) {
        const destructive = this.destructiveCount(findingId)
        if (destructive >= MAX_DESTRUCTIVE_ATTEMPTS) {
          throw new ApiError(
            'conflict',
            `Finding ${findingId} has reached the maximum destructive intervention limit (${String(MAX_DESTRUCTIVE_ATTEMPTS)}); request quarantine instead`,
          )
        }
      }
      return this.insertIntervention(finding, action, options, this.now())
    })
  }

  /**
   * Resolve all `mitigating` findings on an assignment once real business progress arrives (`§10.8`).
   * @param assignmentId - Assignment that produced verifiable business progress.
   * @param options - Optional timestamp and trace identifier.
   * @returns The findings transitioned to `resolved`.
   */
  markProgress(assignmentId: string, options: MarkProgressOptions = {}): FindingRecordValue[] {
    const at = options.at === undefined ? this.iso() : toUtcInstant(options.at)
    const traceId = options.traceId ?? randomUUID()
    return this.store.atomic(() => {
      const rows = this.store.all<{ value: string }>(
        `SELECT value FROM finding WHERE assignment_id = ? AND status = 'mitigating' ORDER BY opened_at ASC, id ASC`,
        assignmentId,
      )
      const resolved: FindingRecordValue[] = []
      for (const row of rows) {
        const current = parseFinding(row.value)
        const edge = assertTransition(FINDING, current.status, 'resolved')
        const next: FindingRecordValue = {
          ...current,
          status: 'resolved',
          statusRevision: current.statusRevision + 1,
          updatedAt: at,
        }
        this.updateFindingRow(next)
        this.appendEvent({
          aggregateId: next.id,
          aggregate: 'finding',
          from: current.status,
          to: 'resolved',
          reason: edge.on,
          revision: next.statusRevision,
          at,
          traceId,
        })
        resolved.push(next)
      }
      return resolved
    })
  }

  /**
   * Return the latest watchdog liveness heartbeat (`§7.1`, `§8.12`).
   * @returns Snapshot of the watchdog's heartbeat state.
   */
  heartbeat(): WatchdogHeartbeat {
    return { ...this.currentHeartbeat }
  }

  /**
   * Mark the watchdog heartbeat as stopping during graceful host shutdown (`§7.1`).
   * @param detail - Optional English shutdown note.
   */
  stop(detail?: string): void {
    const at = this.iso()
    this.currentHeartbeat = {
      status: 'stopping',
      at,
      ...(this.lastScanAt === undefined ? {} : { lastScanAt: this.lastScanAt }),
      ...(detail === undefined ? {} : { detail }),
    }
  }

  // --------------------------------------------------------------- internals

  private retireOlderLeaseFindings(assignmentId: string, currentLeaseEpoch: number, at: string, traceId: string): void {
    const rows = this.store.all<{ value: string }>(
      `SELECT value FROM finding
        WHERE assignment_id = ? AND lease_epoch < ? AND status IN ('open', 'reopened')
        ORDER BY opened_at ASC, id ASC`,
      assignmentId,
      currentLeaseEpoch,
    )
    for (const row of rows) {
      const current = parseFinding(row.value)
      const edge = assertTransition(FINDING, current.status, 'stale')
      const next: FindingRecordValue = {
        ...current,
        status: 'stale',
        statusRevision: current.statusRevision + 1,
        updatedAt: at,
      }
      this.updateFindingRow(next)
      this.appendEvent({
        aggregateId: next.id,
        aggregate: 'finding',
        from: current.status,
        to: 'stale',
        reason: edge.on,
        revision: next.statusRevision,
        at,
        traceId,
      })
    }
  }

  private recordObservation(
    snapshot: AssignmentSnapshot,
    obs: NormalizedObservation,
    at: string,
    traceId: string,
  ): FindingRecordValue {
    const fingerprint = fingerprintOf(obs.kind, snapshot.assignmentId)
    const existingRow = this.store.one<{ value: string }>(
      `SELECT value FROM finding
        WHERE fingerprint = ?
        ORDER BY lease_epoch DESC, updated_at DESC, id DESC
        LIMIT 1`,
      fingerprint,
    )
    const previous = existingRow === undefined ? undefined : parseFinding(existingRow.value)
    const previousSnapshot = previous === undefined ? undefined : toFindingSnapshot(previous, snapshot.assignmentId)
    const outcome = foldObservation(previousSnapshot, {
      kind: obs.kind,
      assignmentId: snapshot.assignmentId,
      leaseEpoch: snapshot.leaseEpoch,
      severity: obs.severity,
      evidence: obs.evidenceRef,
      at,
    })

    if (outcome.action === 'opened') {
      return this.insertNewFinding(snapshot, obs, outcome.finding, at, traceId)
    }

    if (outcome.action === 'superseded') {
      if (previous !== undefined && (previous.status === 'open' || previous.status === 'reopened')) {
        const edge = assertTransition(FINDING, previous.status, 'stale')
        const retired: FindingRecordValue = {
          ...previous,
          status: 'stale',
          statusRevision: previous.statusRevision + 1,
          updatedAt: at,
        }
        this.updateFindingRow(retired)
        this.appendEvent({
          aggregateId: retired.id,
          aggregate: 'finding',
          from: previous.status,
          to: 'stale',
          reason: edge.on,
          revision: retired.statusRevision,
          at,
          traceId,
        })
      }
      return this.insertNewFinding(snapshot, obs, outcome.finding, at, traceId)
    }

    // `repeated`: same fingerprint and same lease epoch.
    if (previous === undefined || previous.status === 'stale') {
      return this.insertNewFinding(snapshot, obs, outcome.finding, at, traceId)
    }

    let nextStatus: FindingStatus = previous.status
    let reason = 'finding-repeated'
    if (previous.status === 'resolved' || previous.status === 'suppressed') {
      const edge = assertTransition(FINDING, previous.status, 'reopened')
      nextStatus = 'reopened'
      reason = edge.on
    }

    const mergedEvidence = appendEvidence(previous.evidence, obs.evidenceRef, obs.evidenceRecord)
    const updated: FindingRecordValue = {
      ...previous,
      severity: outcome.finding.severity,
      status: nextStatus,
      statusRevision: outcome.finding.statusRevision,
      occurrenceCount: outcome.finding.occurrenceCount,
      updatedAt: at,
      evidence: mergedEvidence,
    }
    this.updateFindingRow(updated)
    this.appendEvent({
      aggregateId: updated.id,
      aggregate: 'finding',
      from: previous.status,
      to: updated.status,
      reason,
      revision: updated.statusRevision,
      at,
      traceId,
    })
    return updated
  }

  private evaluateEscalation(
    finding: FindingRecordValue,
    snapshot: AssignmentSnapshot,
    at: string,
    traceId: string,
  ): FindingRecordValue {
    if (finding.status !== 'open' && finding.status !== 'reopened' && finding.status !== 'acknowledged') {
      return finding
    }
    const existingOpen = this.store.one<{ request_id: string }>(
      `SELECT request_id FROM intervention WHERE finding_id = ? AND state = 'requested' LIMIT 1`,
      finding.id,
    )
    if (existingOpen !== undefined) return finding

    const destructive = this.destructiveCount(finding.id)
    const quarantined = this.quarantineCount(finding.id)
    const ladderAttempts = quarantined > 0 ? MAX_DESTRUCTIVE_ATTEMPTS + 1 : destructive
    const graceElapsed = snapshot.graceElapsed ?? this.hasGraceElapsed(finding.id, at)
    const decision = escalate({
      occurrenceCount: finding.occurrenceCount,
      destructiveAttempts: ladderAttempts,
      userActive: snapshot.userActive ?? false,
      graceElapsed,
    })

    if (decision.action !== undefined) {
      this.insertIntervention(finding, decision.action, { traceId }, Date.parse(at))
      return finding
    }

    if (
      decision.reason === 'exhausted'
      && exhaustedStatus(ladderAttempts) === 'suppressed'
      && (finding.status === 'open' || finding.status === 'reopened')
    ) {
      const edge = assertTransition(FINDING, finding.status, 'suppressed')
      const suppressed: FindingRecordValue = {
        ...finding,
        status: 'suppressed',
        statusRevision: finding.statusRevision + 1,
        updatedAt: at,
      }
      this.updateFindingRow(suppressed)
      this.appendEvent({
        aggregateId: suppressed.id,
        aggregate: 'finding',
        from: finding.status,
        to: 'suppressed',
        reason: edge.on,
        revision: suppressed.statusRevision,
        at,
        traceId,
      })
      return suppressed
    }

    return finding
  }

  private insertNewFinding(
    snapshot: AssignmentSnapshot,
    obs: NormalizedObservation,
    folded: FindingSnapshot,
    at: string,
    traceId: string,
  ): FindingRecordValue {
    const record: FindingRecordValue = {
      id: randomUUID(),
      fingerprint: folded.fingerprint,
      kind: folded.kind,
      status: 'open',
      severity: folded.severity,
      assignmentId: snapshot.assignmentId,
      leaseEpoch: snapshot.leaseEpoch,
      statusRevision: 1,
      occurrenceCount: 1,
      openedAt: at,
      updatedAt: at,
      evidence: [{ ...obs.evidenceRecord }],
    }
    this.store.run(
      `INSERT INTO finding
         (id, fingerprint, kind, status, severity, assignment_id, lease_epoch,
          status_revision, occurrence_count, opened_at, updated_at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.fingerprint,
      record.kind,
      record.status,
      record.severity,
      snapshot.assignmentId,
      record.leaseEpoch,
      record.statusRevision,
      record.occurrenceCount,
      record.openedAt,
      record.updatedAt,
      valueColumn(FindingRecord, 'finding', record),
    )
    this.appendEvent({
      aggregateId: record.id,
      aggregate: 'finding',
      from: 'open',
      to: 'open',
      reason: 'finding-opened',
      revision: 1,
      at,
      traceId,
      detail: {
        ticketId: snapshot.ticketId,
        assignmentId: snapshot.assignmentId,
        leaseEpoch: snapshot.leaseEpoch,
        kind: record.kind,
      },
    })
    return record
  }

  private updateFindingRow(record: FindingRecordValue): void {
    this.store.run(
      `UPDATE finding
          SET status = ?, severity = ?, status_revision = ?, occurrence_count = ?, updated_at = ?, value = ?
        WHERE id = ?`,
      record.status,
      record.severity,
      record.statusRevision,
      record.occurrenceCount,
      record.updatedAt,
      valueColumn(FindingRecord, 'finding', record),
      record.id,
    )
  }

  private insertIntervention(
    finding: FindingRecordValue,
    action: InterventionAction,
    options: InterventionRequestOptions,
    nowMs: number,
  ): InterventionRecordValue {
    const expiresInMs = options.expiresInMs ?? this.defaultInterventionTtlMs
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
      throw new RangeError(`expiresInMs must be a positive finite number; got ${String(expiresInMs)}`)
    }
    const createdAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + expiresInMs).toISOString()
    const reason =
      options.reason ?? `Requested ${action} for finding ${finding.kind} at leaseEpoch ${String(finding.leaseEpoch)}`
    const record: InterventionRecordValue = {
      requestId: randomUUID(),
      findingId: finding.id,
      action,
      state: 'requested',
      createdAt,
      expiresAt,
      reason,
    }
    this.store.run(
      `INSERT INTO intervention (request_id, finding_id, action, state, created_at, expires_at, decided_at, value)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      record.requestId,
      record.findingId,
      record.action,
      record.state,
      record.createdAt,
      record.expiresAt,
      valueColumn(InterventionRecord, 'intervention', record),
    )
    this.appendEvent({
      aggregateId: record.requestId,
      aggregate: 'intervention',
      from: 'requested',
      to: 'requested',
      reason: record.reason,
      revision: 1,
      at: createdAt,
      traceId: options.traceId ?? randomUUID(),
      detail: {
        findingId: finding.id,
        action: record.action,
        expectedLeaseEpoch: finding.leaseEpoch,
        expiresAt: record.expiresAt,
      },
    })
    return record
  }

  private readFinding(findingId: string): FindingRecordValue | undefined {
    const row = this.store.one<{ value: string }>('SELECT value FROM finding WHERE id = ?', findingId)
    return row === undefined ? undefined : parseFinding(row.value)
  }

  private destructiveCount(findingId: string): number {
    const row = this.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM intervention WHERE finding_id = ? AND action IN ('pause', 'interrupt')`,
      findingId,
    )
    return row?.n ?? 0
  }

  private quarantineCount(findingId: string): number {
    const row = this.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM intervention WHERE finding_id = ? AND action = 'quarantine'`,
      findingId,
    )
    return row?.n ?? 0
  }

  private hasGraceElapsed(findingId: string, at: string): boolean {
    const latest = this.store.one<{ created_at: string }>(
      `SELECT created_at FROM intervention WHERE finding_id = ? ORDER BY created_at DESC, request_id DESC LIMIT 1`,
      findingId,
    )
    if (latest === undefined) return true
    return Date.parse(at) - Date.parse(latest.created_at) >= this.graceWindowMs
  }

  private appendEvent(event: {
    aggregateId: string
    aggregate: 'finding' | 'intervention'
    from: string
    to: string
    reason: string
    revision: number
    at: string
    traceId: string
    detail?: Readonly<Record<string, unknown>>
  }): void {
    const row = this.store.one<{ seq: number | null }>(
      'SELECT max(aggregate_seq) AS seq FROM domain_event WHERE aggregate_id = ?',
      event.aggregateId,
    )
    const seq = (row?.seq ?? 0) + 1
    const commandId = randomUUID()
    this.store.run(
      `INSERT INTO domain_event
         (event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id, trace_id,
          from_state, to_state, reason, revision, at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      event.aggregateId,
      seq,
      WATCHDOG_ACTOR,
      commandId,
      commandId,
      event.traceId,
      event.from,
      event.to,
      event.reason,
      event.revision,
      event.at,
      JSON.stringify({ aggregate: event.aggregate, ...event.detail }),
    )
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }
}

function collectObservations(snapshot: AssignmentSnapshot, at: string): NormalizedObservation[] {
  const list: NormalizedObservation[] = []
  const cpuHot = snapshot.cpuSampleReadable === false

  if (!cpuHot && snapshot.noHeartbeatMs !== undefined && stallReached({ kind: 'no_heartbeat', sinceMs: snapshot.noHeartbeatMs })) {
    const ref = `heartbeat:gap/${String(snapshot.noHeartbeatMs)}ms`
    list.push({
      kind: 'no_heartbeat',
      severity: 'warning',
      evidenceRef: ref,
      evidenceRecord: { ref, sinceMs: snapshot.noHeartbeatMs, at },
    })
  }

  if (!cpuHot && snapshot.noProgressMs !== undefined && stallReached({ kind: 'no_progress', sinceMs: snapshot.noProgressMs })) {
    const ref = `progress:gap/${String(snapshot.noProgressMs)}ms`
    list.push({
      kind: 'no_progress',
      severity: 'warning',
      evidenceRef: ref,
      evidenceRecord: { ref, sinceMs: snapshot.noProgressMs, at },
    })
  }

  if (
    snapshot.repeatedTool !== undefined
    && stallReached({
      kind: 'repeated_tool',
      sinceMs: snapshot.repeatedTool.windowMs,
      count: snapshot.repeatedTool.count,
    })
  ) {
    const ref = snapshot.repeatedTool.evidence ?? `repeated_tool:count/${String(snapshot.repeatedTool.count)}`
    list.push({
      kind: 'repeated_tool',
      severity: 'warning',
      evidenceRef: ref,
      evidenceRecord: {
        ref,
        count: snapshot.repeatedTool.count,
        windowMs: snapshot.repeatedTool.windowMs,
        at,
      },
    })
  }

  if (
    snapshot.repeatedError !== undefined
    && stallReached({
      kind: 'repeated_error',
      sinceMs: snapshot.repeatedError.windowMs,
      count: snapshot.repeatedError.count,
    })
  ) {
    const ref = snapshot.repeatedError.evidence ?? `repeated_error:count/${String(snapshot.repeatedError.count)}`
    list.push({
      kind: 'repeated_error',
      severity: 'warning',
      evidenceRef: ref,
      evidenceRecord: {
        ref,
        count: snapshot.repeatedError.count,
        windowMs: snapshot.repeatedError.windowMs,
        at,
      },
    })
  }

  for (const signal of snapshot.signals ?? []) {
    const evidenceRecord: Record<string, unknown> =
      typeof signal.evidence === 'string'
        ? { ref: signal.evidence, at }
        : { ...signal.evidence, ...(typeof signal.evidence.at === 'string' ? {} : { at }) }
    const evidenceRef =
      typeof signal.evidence === 'string'
        ? signal.evidence
        : typeof signal.evidence.ref === 'string'
          ? signal.evidence.ref
          : JSON.stringify(signal.evidence)
    list.push({
      kind: signal.kind,
      severity: signal.severity ?? defaultSeverity(signal.kind),
      evidenceRef,
      evidenceRecord,
    })
  }

  return list
}

function defaultSeverity(kind: FindingKind): Severity {
  switch (kind) {
    case 'budget_exceeded':
    case 'scope_deviation':
    case 'orphaned_tree':
    case 'restart_inconsistent':
      return 'critical'
    case 'no_heartbeat':
    case 'no_progress':
    case 'repeated_error':
    case 'repeated_tool':
      return 'warning'
  }
}

function isDestructiveAction(action: InterventionAction): boolean {
  return action === 'pause' || action === 'interrupt'
}

function parseFinding(raw: string): FindingRecordValue {
  return FindingRecord.parse(JSON.parse(raw)) as FindingRecordValue
}

function evidenceRefOf(entry: Readonly<Record<string, unknown>>): string {
  return typeof entry.ref === 'string' ? entry.ref : JSON.stringify(entry)
}

function toFindingSnapshot(record: FindingRecordValue, fallbackAssignmentId: string): FindingSnapshot {
  return {
    fingerprint: record.fingerprint,
    kind: record.kind,
    assignmentId: record.assignmentId ?? fallbackAssignmentId,
    leaseEpoch: record.leaseEpoch,
    severity: record.severity,
    status: record.status,
    statusRevision: record.statusRevision,
    occurrenceCount: record.occurrenceCount,
    firstObservedAt: record.openedAt,
    lastObservedAt: record.updatedAt,
    evidence: record.evidence.map(evidenceRefOf),
  }
}

function appendEvidence(
  existing: readonly Record<string, unknown>[],
  additionRef: string,
  additionRecord: Readonly<Record<string, unknown>>,
): Record<string, unknown>[] {
  const alreadyPresent = existing.some(entry => evidenceRefOf(entry) === additionRef)
  return alreadyPresent ? [...existing] : [...existing, { ...additionRecord }]
}
