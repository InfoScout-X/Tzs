/**
 * Chronological trace-chain inspector with mandatory secret redaction
 * (`§7.8`, `§12.4` item 3, T7).
 *
 * Queries `domain_event` for a given `traceId` in chronological order without mutating
 * the store, redacts every field through `@tzs/outbound-guard`, and summarizes the
 * observed aggregate chain (`Trigger -> Decision -> Ticket -> Assignment -> Effect -> Outbox`).
 * @module @tzs/telemetry/trace
 */

import { ApiError } from '@tzs/contracts'
import type { TraceEvent } from '@tzs/core'
import type { Store } from '@tzs/orchestration-store'
import { redactSecrets } from '@tzs/outbound-guard'
import { redactPayload } from './sanitize.ts'

interface DomainEventRow {
  readonly event_id: string
  readonly aggregate_id: string
  readonly aggregate_seq: number
  readonly actor: string
  readonly command_id: string
  readonly causation_id: string
  readonly trace_id: string
  readonly from_state: string | null
  readonly to_state: string
  readonly reason: string | null
  readonly revision: number
  readonly at: string
  readonly value: string
}

/** One redacted domain event in a trace chain inspection result. */
export interface RedactedTraceEvent extends TraceEvent {
  /** Whether any secret was redacted from this event's fields. */
  readonly redacted: boolean
}

/** Full trace inspection summary for one `traceId` (`§12.4` item 3). */
export interface TraceChainInspection {
  /** Trimmed trace identifier queried. */
  readonly traceId: string
  /** Number of domain events matching `traceId`. */
  readonly eventCount: number
  /** Distinct aggregate names in chronological order of first appearance. */
  readonly aggregates: readonly string[]
  /** Chronological, secret-redacted domain events for this trace. */
  readonly events: readonly RedactedTraceEvent[]
  /** `true` if any secret was scrubbed from any event in the chain. */
  readonly anyRedacted: boolean
}

function parseJsonOrRaw(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function redactStringField(value: string): { readonly value: string; readonly redacted: boolean } {
  const clean = redactSecrets(value)
  return { value: clean, redacted: clean !== value }
}

function redactOptionalStringField(value: string | null): {
  readonly value: string | null
  readonly redacted: boolean
} {
  if (value === null) return { value: null, redacted: false }
  const clean = redactSecrets(value)
  return { value: clean, redacted: clean !== value }
}

function toRedactedTraceEvent(row: DomainEventRow): RedactedTraceEvent {
  let redacted = false

  const eventId = redactStringField(row.event_id)
  if (eventId.redacted) redacted = true

  const aggregateId = redactStringField(row.aggregate_id)
  if (aggregateId.redacted) redacted = true

  const commandId = redactStringField(row.command_id)
  if (commandId.redacted) redacted = true

  const causationId = redactStringField(row.causation_id)
  if (causationId.redacted) redacted = true

  const traceId = redactStringField(row.trace_id)
  if (traceId.redacted) redacted = true

  const from = redactOptionalStringField(row.from_state)
  if (from.redacted) redacted = true

  const to = redactStringField(row.to_state)
  if (to.redacted) redacted = true

  const reason = redactOptionalStringField(row.reason)
  if (reason.redacted) redacted = true

  const actorRaw = parseJsonOrRaw(row.actor)
  const actorClean = redactPayload(actorRaw)
  if (actorClean.redacted) redacted = true

  const detailParsed = parseJsonOrRaw(row.value)
  const detailClean = redactPayload(detailParsed)
  if (detailClean.redacted) redacted = true

  const detailRecord: Readonly<Record<string, unknown>> =
    typeof detailClean.value === 'object' && detailClean.value !== null && !Array.isArray(detailClean.value)
      ? (detailClean.value as Record<string, unknown>)
      : { value: detailClean.value }

  const rawAggregate = typeof detailRecord['aggregate'] === 'string' ? detailRecord['aggregate'] : 'unknown'
  const aggregate = redactStringField(rawAggregate)
  if (aggregate.redacted) redacted = true

  return {
    eventId: eventId.value,
    aggregateId: aggregateId.value,
    aggregate: aggregate.value,
    aggregateSeq: row.aggregate_seq,
    actor: actorClean.value,
    commandId: commandId.value,
    causationId: causationId.value,
    traceId: traceId.value,
    from: from.value,
    to: to.value,
    reason: reason.value,
    revision: row.revision,
    at: row.at,
    detail: detailRecord,
    redacted,
  }
}

/**
 * Inspect the full chronological `domain_event` chain for `traceId` with every field
 * redacted via `@tzs/outbound-guard` (`§7.8`, `§12.4` item 3).
 *
 * Performs read-only `SELECT` queries only; never mutates the store.
 * @param store - Orchestration SQLite store.
 * @param traceId - Trace identifier to inspect.
 * @returns Structured trace summary `{ traceId, eventCount, aggregates, events, anyRedacted }`.
 * @throws ApiError `invalid-params` when `traceId` is empty or whitespace-only.
 */
export function inspectTraceChain(store: Store, traceId: string): TraceChainInspection {
  const trimmed = traceId.trim()
  if (trimmed === '') {
    throw new ApiError('invalid-params', 'traceId must not be empty', { field: 'traceId' })
  }

  const rows = store.all<DomainEventRow>(
    `SELECT event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id,
            trace_id, from_state, to_state, reason, revision, at, value
       FROM domain_event
      WHERE trace_id = ?
      ORDER BY at ASC, aggregate_seq ASC, event_id ASC`,
    trimmed,
  )

  const events = rows.map(toRedactedTraceEvent)
  const aggregates: string[] = []
  const seenAggregates = new Set<string>()
  let anyRedacted = false

  for (const event of events) {
    if (event.redacted) anyRedacted = true
    if (!seenAggregates.has(event.aggregate)) {
      seenAggregates.add(event.aggregate)
      aggregates.push(event.aggregate)
    }
  }

  return {
    traceId: trimmed,
    eventCount: events.length,
    aggregates,
    events,
    anyRedacted,
  }
}
