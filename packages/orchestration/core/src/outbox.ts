/**
 * Durable Outbox state machine and dispatcher (`§7.7`, `§9.3`, `§10.7`).
 *
 * Outbound messages are persisted with `(channel, external_id)` idempotency and dispatched
 * outside SQLite write transactions. Every status change is validated through `OUTBOX`
 * (`assertTransition(OUTBOX, ...)`), retry waits persist deterministic `available_at` via
 * `effectAvailableAt('reply', id, attempts, now)`, and exhausted rows stop at `dead` after
 * `THRESHOLDS.outboxMaxAttempts` (8) attempts.
 * @module @tzs/core/outbox
 */

import { randomUUID } from 'node:crypto'
import {
  ApiError,
  OutboxRecord,
  valueColumn,
  type OutboxRecordValue,
} from '@tzs/contracts'
import type { OutboxStatus, Store } from '@tzs/orchestration-store'
import { effectAvailableAt } from './backoff.ts'
import type { HealthBoard } from './health.ts'
import { THRESHOLDS } from './limits.ts'
import { OUTBOX, assertTransition } from './machines.ts'

/** Outcome reported by {@link OutboxTransport.send}. */
export type OutboxSendResult =
  | { readonly status: 'sent'; readonly externalId?: string }
  | { readonly status: 'outcome_unknown'; readonly reason: string }
  | { readonly status: 'unroutable'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string }

/** Reconciliation verdict for an `outcome_unknown` row (`§10.7`). */
export type OutboxReconcileResult = 'sent' | 'unsent' | 'dead'

/** Pluggable delivery transport backing {@link OutboxService}. */
export interface OutboxTransport {
  /** Deliver one outbound message to its destination channel. */
  send(row: OutboxRecordValue): Promise<OutboxSendResult>
  /** Reconcile a message whose send outcome was left unknown (`§10.7`, `§11.5`). */
  reconcile?(row: OutboxRecordValue): Promise<OutboxReconcileResult>
}

/** Configuration for {@link OutboxService}. */
export interface OutboxServiceOptions {
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Optional health board updated when dead or unroutable messages change. */
  readonly healthBoard?: HealthBoard
}

/** Optional metadata supplied when enqueuing an outbound message. */
export interface OutboxEnqueueOptions {
  /** Owning ticket identifier, when the message belongs to a ticket. */
  readonly ticketId?: string
  /** Trace identifier propagated to `domain_event` (`§7.8`, `§12.4`). */
  readonly traceId?: string
}

/** Optional overrides supplied when manually requeuing a `dead` or `unroutable` message. */
export interface OutboxRequeueOptions {
  /** Destination channel override (useful when rescuing an `unroutable` message). */
  readonly channel?: string
  /** Explicit idempotency key for the new row; defaults to a unique derived key. */
  readonly externalId?: string
  /** Trace identifier propagated to `domain_event`. */
  readonly traceId?: string
}

interface OutboxRow {
  readonly id: string
  readonly status: OutboxStatus
  readonly attempts: number
  readonly available_at: string | null
  readonly value: string
}

const OUTBOX_ACTOR = JSON.stringify({ source: 'system', id: 'outbox' })

/**
 * Durable outbox queue and dispatcher (`§10.7`).
 *
 * Claims and outcomes run in separate SQLite transactions so network I/O never holds the
 * single-writer lock. Every state change goes through `assertTransition(OUTBOX, ...)`.
 */
export class OutboxService {
  /**
   * @param store - Orchestration store.
   * @param transport - Channel delivery transport.
   * @param options - Optional clock and health board.
   */
  constructor(
    private readonly store: Store,
    private readonly transport: OutboxTransport,
    private readonly options: OutboxServiceOptions = {},
  ) {}

  /**
   * Idempotently enqueue an outbound message keyed by `(channel, externalId)` (`§7.7`).
   *
   * If a row with the same `(channel, externalId)` already exists, returns that row without
   * duplicating or modifying its delivery state.
   * @param channel - Destination channel identifier.
   * @param externalId - Idempotency key unique within `channel`.
   * @param payload - Structured outbound message body.
   * @param options - Optional ticket and trace metadata.
   * @returns The existing or newly created {@link OutboxRecordValue}.
   */
  enqueue(
    channel: string,
    externalId: string,
    payload: Readonly<Record<string, unknown>>,
    options: OutboxEnqueueOptions = {},
  ): OutboxRecordValue {
    const trimmedChannel = channel.trim()
    const trimmedExternalId = externalId.trim()
    if (trimmedChannel === '') {
      throw new ApiError('invalid-params', 'Outbox channel must not be empty', { field: 'channel' })
    }
    if (trimmedExternalId === '') {
      throw new ApiError('invalid-params', 'Outbox externalId must not be empty', { field: 'externalId' })
    }
    return this.store.atomic(() => {
      const existing = this.store.one<{ value: string }>(
        'SELECT value FROM outbox WHERE channel = ? AND external_id = ?',
        trimmedChannel,
        trimmedExternalId,
      )
      if (existing !== undefined) {
        return parseOutbox(existing.value)
      }
      const nowIso = this.iso()
      const record: OutboxRecordValue = {
        id: randomUUID(),
        channel: trimmedChannel,
        externalId: trimmedExternalId,
        ...(options.ticketId === undefined ? {} : { ticketId: options.ticketId }),
        status: 'pending',
        attempts: 0,
        availableAt: nowIso,
        createdAt: nowIso,
        body: { ...payload },
      }
      this.insertOutboxRow(record)
      this.appendEvent({
        aggregateId: record.id,
        from: 'pending',
        to: 'pending',
        reason: 'enqueued',
        revision: 1,
        at: nowIso,
        traceId: options.traceId ?? traceOfPayload(payload),
        detail: { channel: record.channel, externalId: record.externalId },
      })
      return record
    })
  }

  /**
   * Look up one outbox row by id.
   * @param id - Outbox row identifier.
   * @returns The parsed record, or `undefined` when absent.
   */
  get(id: string): OutboxRecordValue | undefined {
    const row = this.store.one<{ value: string }>('SELECT value FROM outbox WHERE id = ?', id)
    return row === undefined ? undefined : parseOutbox(row.value)
  }

  /**
   * List outbox rows, optionally filtered by status, oldest first.
   * @param status - Optional status filter.
   * @returns Matching records.
   */
  list(status?: OutboxStatus): OutboxRecordValue[] {
    const rows =
      status === undefined
        ? this.store.all<{ value: string }>('SELECT value FROM outbox ORDER BY created_at ASC, id ASC')
        : this.store.all<{ value: string }>(
            'SELECT value FROM outbox WHERE status = ? ORDER BY created_at ASC, id ASC',
            status,
          )
    return rows.map(row => parseOutbox(row.value))
  }

  /**
   * Promote due `retry_wait` rows back to `pending`, or to `dead` when attempts are exhausted (`§10.7`).
   * @returns Number of rows transitioned.
   */
  promoteDueRetries(): number {
    const nowIso = this.iso()
    const changed = this.store.atomic(() => {
      const rows = this.store.all<OutboxRow>(
        `SELECT id, status, attempts, available_at, value
           FROM outbox
          WHERE status = 'retry_wait' AND (available_at IS NULL OR available_at <= ?)
          ORDER BY created_at ASC, id ASC`,
        nowIso,
      )
      let promoted = 0
      for (const row of rows) {
        const record = parseOutbox(row.value)
        if (row.attempts >= THRESHOLDS.outboxMaxAttempts) {
          const edge = assertTransition(OUTBOX, row.status, 'dead')
          const next: OutboxRecordValue = { ...record, status: 'dead' }
          this.updateOutboxRow(next)
          this.appendEvent({
            aggregateId: next.id,
            from: row.status,
            to: 'dead',
            reason: edge.on,
            revision: next.attempts + 1,
            at: nowIso,
            traceId: traceOfPayload(next.body),
          })
        } else {
          const edge = assertTransition(OUTBOX, row.status, 'pending')
          const next: OutboxRecordValue = {
            ...record,
            status: 'pending',
            availableAt: record.availableAt ?? nowIso,
          }
          this.updateOutboxRow(next)
          this.appendEvent({
            aggregateId: next.id,
            from: row.status,
            to: 'pending',
            reason: edge.on,
            revision: next.attempts + 1,
            at: nowIso,
            traceId: traceOfPayload(next.body),
          })
        }
        promoted += 1
      }
      return promoted
    })
    this.syncHealth()
    return changed
  }

  /**
   * Dispatch up to `limit` due outbox rows serially through the configured transport (`§10.7`).
   * @param limit - Maximum rows to attempt in this drain pass.
   * @returns Number of rows claimed and attempted.
   */
  async drain(limit = 50): Promise<number> {
    this.promoteDueRetries()
    let processed = 0
    for (let index = 0; index < limit; index += 1) {
      const claimed = this.claimNext()
      if (claimed === undefined) break
      processed += 1
      let result: OutboxSendResult
      try {
        result = await this.transport.send(claimed)
      } catch (error) {
        result = { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
      }
      this.recordSendResult(claimed, result)
    }
    this.syncHealth()
    return processed
  }

  /**
   * Reconcile rows stuck in `outcome_unknown` through `transport.reconcile` (`§10.7`, `§11.5`).
   * @param limit - Maximum rows to reconcile in one call.
   * @returns Number of rows reconciled.
   */
  async reconcileUnknown(limit = 50): Promise<number> {
    const reconcile = this.transport.reconcile
    if (reconcile === undefined) return 0
    const candidates = this.store
      .all<{ value: string }>(
        `SELECT value FROM outbox WHERE status = 'outcome_unknown' ORDER BY created_at ASC, id ASC LIMIT ?`,
        limit,
      )
      .map(row => parseOutbox(row.value))

    let reconciled = 0
    for (const candidate of candidates) {
      const verdict = await reconcile(candidate)
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const applied = this.store.atomic(() => {
        const current = this.store.one<OutboxRow>(
          'SELECT id, status, attempts, available_at, value FROM outbox WHERE id = ?',
          candidate.id,
        )
        if (current === undefined || current.status !== 'outcome_unknown') return false
        const record = parseOutbox(current.value)
        if (verdict === 'sent') {
          const edge = assertTransition(OUTBOX, 'outcome_unknown', 'sent')
          const next: OutboxRecordValue = { ...record, status: 'sent' }
          this.updateOutboxRow(next)
          this.appendEvent({
            aggregateId: next.id,
            from: 'outcome_unknown',
            to: 'sent',
            reason: edge.on,
            revision: next.attempts + 1,
            at: nowIso,
            traceId: traceOfPayload(next.body),
          })
          return true
        }
        if (verdict === 'dead' || current.attempts >= THRESHOLDS.outboxMaxAttempts) {
          const edge = assertTransition(OUTBOX, 'outcome_unknown', 'dead')
          const next: OutboxRecordValue = { ...record, status: 'dead' }
          this.updateOutboxRow(next)
          this.appendEvent({
            aggregateId: next.id,
            from: 'outcome_unknown',
            to: 'dead',
            reason: edge.on,
            revision: next.attempts + 1,
            at: nowIso,
            traceId: traceOfPayload(next.body),
          })
          return true
        }
        const edge = assertTransition(OUTBOX, 'outcome_unknown', 'retry_wait')
        const availableAt = new Date(
          effectAvailableAt('reply', record.id, Math.max(1, current.attempts), nowMs),
        ).toISOString()
        const next: OutboxRecordValue = { ...record, status: 'retry_wait', availableAt }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: 'outcome_unknown',
          to: 'retry_wait',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
          detail: { availableAt },
        })
        return true
      })
      if (applied) reconciled += 1
    }
    this.syncHealth()
    return reconciled
  }

  /**
   * Move rows left in `sending` by a crashed process into `outcome_unknown` (`§10.7`, `§11.5`).
   * @returns Number of rows transitioned to `outcome_unknown`.
   */
  reclaimStale(): number {
    const nowIso = this.iso()
    const count = this.store.atomic(() => {
      const rows = this.store.all<OutboxRow>(
        `SELECT id, status, attempts, available_at, value FROM outbox WHERE status = 'sending'`,
      )
      for (const row of rows) {
        const edge = assertTransition(OUTBOX, row.status, 'outcome_unknown')
        const record = parseOutbox(row.value)
        const next: OutboxRecordValue = {
          ...record,
          status: 'outcome_unknown',
          body: {
            ...record.body,
            lastError: 'Interrupted while sending: process stopped before delivery confirmation',
          },
        }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: row.status,
          to: 'outcome_unknown',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
        })
      }
      return rows.length
    })
    this.syncHealth()
    return count
  }

  /**
   * Manually requeue a `dead` or `unroutable` message by inserting a new row on a new key (`§10.7`).
   *
   * Leaves the original terminal row intact and never repeats the originating business effect.
   * @param outboxId - Identifier of the `dead` or `unroutable` outbox row.
   * @param options - Optional destination channel, explicit externalId, and traceId.
   * @returns The newly inserted `pending` outbox row.
   * @throws ApiError `not-found` when `outboxId` does not exist.
   * @throws ApiError `not-terminal` when the row is neither `dead` nor `unroutable`.
   */
  requeueDead(outboxId: string, options: OutboxRequeueOptions = {}): OutboxRecordValue {
    return this.store.atomic(() => {
      const row = this.store.one<{ value: string }>('SELECT value FROM outbox WHERE id = ?', outboxId)
      if (row === undefined) {
        throw new ApiError('not-found', `No outbox row ${outboxId}`)
      }
      const original = parseOutbox(row.value)
      if (original.status !== 'dead' && original.status !== 'unroutable') {
        throw new ApiError(
          'not-terminal',
          `Outbox row ${outboxId} is in state ${original.status}; only dead or unroutable rows may be requeued`,
        )
      }
      const id = randomUUID()
      const nowIso = this.iso()
      const channel = (options.channel ?? original.channel).trim()
      if (channel === '') {
        throw new ApiError('invalid-params', 'Outbox channel must not be empty', { field: 'channel' })
      }
      const externalId = (options.externalId ?? `${original.externalId}:requeue:${id}`).trim()
      if (externalId === '') {
        throw new ApiError('invalid-params', 'Outbox externalId must not be empty', { field: 'externalId' })
      }
      const next: OutboxRecordValue = {
        id,
        channel,
        externalId,
        ...(original.ticketId === undefined ? {} : { ticketId: original.ticketId }),
        status: 'pending',
        attempts: 0,
        availableAt: nowIso,
        createdAt: nowIso,
        body: { ...original.body, requeuedFrom: original.id },
      }
      this.insertOutboxRow(next)
      this.appendEvent({
        aggregateId: next.id,
        from: 'pending',
        to: 'pending',
        reason: `requeued-from:${original.id}`,
        revision: 1,
        at: nowIso,
        traceId: options.traceId ?? traceOfPayload(next.body),
        detail: { originalOutboxId: original.id, channel: next.channel, externalId: next.externalId },
      })
      return next
    })
  }

  // --------------------------------------------------------------- internals

  private claimNext(): OutboxRecordValue | undefined {
    const nowIso = this.iso()
    return this.store.atomic(() => {
      const row = this.store.one<OutboxRow>(
        `SELECT id, status, attempts, available_at, value
           FROM outbox
          WHERE status = 'pending' AND available_at <= ?
          ORDER BY created_at ASC, id ASC
          LIMIT 1`,
        nowIso,
      )
      if (row === undefined) return undefined
      const edge = assertTransition(OUTBOX, row.status, 'sending')
      const record = parseOutbox(row.value)
      const attempts = row.attempts + 1
      const next: OutboxRecordValue = {
        ...record,
        status: 'sending',
        attempts,
      }
      this.updateOutboxRow(next)
      this.appendEvent({
        aggregateId: next.id,
        from: row.status,
        to: 'sending',
        reason: edge.on,
        revision: attempts,
        at: nowIso,
        traceId: traceOfPayload(next.body),
      })
      return next
    })
  }

  private recordSendResult(claimed: OutboxRecordValue, result: OutboxSendResult): void {
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    this.store.atomic(() => {
      const current = this.store.one<OutboxRow>(
        'SELECT id, status, attempts, available_at, value FROM outbox WHERE id = ?',
        claimed.id,
      )
      if (current === undefined || current.status !== 'sending') return
      const record = parseOutbox(current.value)

      if (result.status === 'sent') {
        const edge = assertTransition(OUTBOX, 'sending', 'sent')
        const next: OutboxRecordValue = {
          ...record,
          status: 'sent',
          body:
            result.externalId === undefined
              ? record.body
              : { ...record.body, receiptExternalId: result.externalId },
        }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: 'sending',
          to: 'sent',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
        })
        return
      }

      if (result.status === 'unroutable') {
        const edge = assertTransition(OUTBOX, 'sending', 'unroutable')
        const next: OutboxRecordValue = {
          ...record,
          status: 'unroutable',
          body: { ...record.body, lastError: result.reason },
        }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: 'sending',
          to: 'unroutable',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
          detail: { error: result.reason },
        })
        return
      }

      if (result.status === 'outcome_unknown') {
        const edge = assertTransition(OUTBOX, 'sending', 'outcome_unknown')
        const next: OutboxRecordValue = {
          ...record,
          status: 'outcome_unknown',
          body: { ...record.body, lastError: result.reason },
        }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: 'sending',
          to: 'outcome_unknown',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
          detail: { error: result.reason },
        })
        return
      }

      // `failed`: exhaust to `dead` at `outboxMaxAttempts`, otherwise persist backoff `availableAt`.
      if (current.attempts >= THRESHOLDS.outboxMaxAttempts) {
        const edge = assertTransition(OUTBOX, 'sending', 'dead')
        const next: OutboxRecordValue = {
          ...record,
          status: 'dead',
          body: { ...record.body, lastError: result.reason },
        }
        this.updateOutboxRow(next)
        this.appendEvent({
          aggregateId: next.id,
          from: 'sending',
          to: 'dead',
          reason: edge.on,
          revision: next.attempts + 1,
          at: nowIso,
          traceId: traceOfPayload(next.body),
          detail: { error: result.reason },
        })
        return
      }

      const edge = assertTransition(OUTBOX, 'sending', 'retry_wait')
      const availableAt = new Date(
        effectAvailableAt('reply', record.id, current.attempts, nowMs),
      ).toISOString()
      const next: OutboxRecordValue = {
        ...record,
        status: 'retry_wait',
        availableAt,
        body: { ...record.body, lastError: result.reason },
      }
      this.updateOutboxRow(next)
      this.appendEvent({
        aggregateId: next.id,
        from: 'sending',
        to: 'retry_wait',
        reason: edge.on,
        revision: next.attempts + 1,
        at: nowIso,
        traceId: traceOfPayload(next.body),
        detail: { availableAt, error: result.reason },
      })
    })
  }

  private insertOutboxRow(record: OutboxRecordValue): void {
    this.store.run(
      `INSERT INTO outbox (id, channel, external_id, ticket_id, status, attempts, available_at, created_at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.channel,
      record.externalId,
      record.ticketId ?? null,
      record.status,
      record.attempts,
      record.availableAt ?? null,
      record.createdAt,
      valueColumn(OutboxRecord, 'outbox', record),
    )
  }

  private updateOutboxRow(record: OutboxRecordValue): void {
    this.store.run(
      `UPDATE outbox SET status = ?, attempts = ?, available_at = ?, value = ? WHERE id = ?`,
      record.status,
      record.attempts,
      record.availableAt ?? null,
      valueColumn(OutboxRecord, 'outbox', record),
      record.id,
    )
  }

  private syncHealth(): void {
    if (this.options.healthBoard === undefined) return
    const row = this.store.one<{ n: number }>(`SELECT count(*) AS n FROM outbox WHERE status = 'dead'`)
    const dead = row?.n ?? 0
    if (dead > 0) {
      this.options.healthBoard.report(
        'outbox',
        'degraded',
        `${String(dead)} message(s) could not be delivered`,
        this.iso(),
      )
    } else {
      this.options.healthBoard.report('outbox', 'ok', undefined, this.iso())
    }
  }

  private appendEvent(event: {
    aggregateId: string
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
      OUTBOX_ACTOR,
      commandId,
      commandId,
      event.traceId,
      event.from,
      event.to,
      event.reason,
      event.revision,
      event.at,
      JSON.stringify({ aggregate: 'outbox', ...event.detail }),
    )
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }
}

function parseOutbox(raw: string): OutboxRecordValue {
  return OutboxRecord.parse(JSON.parse(raw)) as OutboxRecordValue
}

function traceOfPayload(payload: Readonly<Record<string, unknown>>): string {
  return typeof payload.traceId === 'string' && payload.traceId.trim() !== ''
    ? payload.traceId
    : randomUUID()
}
