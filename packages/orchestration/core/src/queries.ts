/**
 * Read models behind the management API (`§8.2`, `§8.3`, `§8.11`).
 *
 * Kept apart from `Engine` because reads and writes carry different obligations. The
 * Engine's duty is that every mutation happens once, in one transaction, through one writer;
 * a projection has no such duty and may scan, join and reshape as it likes. Putting queries
 * inside the Engine would drag them into the single-writer rule for no gain, and putting SQL
 * in the HTTP layer would let a handler invent a shape no record supports.
 *
 * The one rule this module keeps: it never writes. Nothing here calls `run`, and every read
 * is a `SELECT`.
 * @module @tzs/core/queries
 */

import type { WorkerSlots } from './slots.ts'
import type {
  AssignmentView,
  FindingListQueryValue,
  FindingView,
  HealthResponse,
  InputView,
  Page,
  StageFilter,
  StateResponse,
  TicketDetail,
  TicketStageView,
  TicketSummary,
} from '@tzs/contracts'
import {
  ApiError,
  TicketRecord,
  decodeCursor,
  nextCursor,
  resolvePageLimit,
  type FindingRecordValue,
  type PageCursor,
  type TicketRecordValue,
} from '@tzs/contracts'
import type { Store } from '@tzs/orchestration-store'
import { readDeliveryAcceptance } from './delivery-acceptance.ts'
import type { HealthBoard } from './health.ts'
import { THRESHOLDS } from './limits.ts'
import { latestReport, ticketStage, waitsForPerson, type InputMarker } from './stage.ts'
import type { HeartbeatStatus, WatchdogHeartbeat } from './watchdog-service.ts'

/** One audit event in a chronological trace chain (`§7.8`, `§12.4` item 3). */
export interface TraceEvent {
  readonly eventId: string
  readonly aggregateId: string
  readonly aggregate: string
  readonly aggregateSeq: number
  readonly actor: unknown
  readonly commandId: string
  readonly causationId: string
  readonly traceId: string
  readonly from: string | null
  readonly to: string
  readonly reason: string | null
  readonly revision: number
  readonly at: string
  readonly detail: Readonly<Record<string, unknown>>
}

/**
 * Runtime state projection returned by {@link Queries.state} (`§8.11`, `§12.4` item 4).
 *
 * Extends {@link StateResponse} with the narrowed `§7.1` {@link HeartbeatStatus} and optional
 * runtime telemetry counters when supplied by the host.
 */
export interface RuntimeStateResponse extends StateResponse {
  readonly watchdog: {
    readonly status: HeartbeatStatus
    readonly activeFindings: number
    readonly lastScanAt?: string
    readonly lastScanStartedAt?: string
    readonly scanTotal?: number
    readonly overlapSkipped?: number
    readonly activeWorkers?: number
    readonly lastResult?: string
  }
  readonly workers: {
    readonly running: number
    readonly slotUsage?: ReturnType<WorkerSlots['usage']>
    readonly queued: number
    readonly limits: { readonly global: number; readonly perOrigin: number; readonly perRepo: number }
  }
  readonly tokenUsage?: {
    readonly input: number
    readonly output: number
    readonly estimatedCostUsd: number | null
  }
  readonly sessionRecoveries?: number
}

/** Row shape of the `domain_event` table. */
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

/** Row shape the `ticket` table returns; only the columns a projection needs. */
interface TicketRow {
  readonly id: string
  readonly created_at: string
  readonly value: string
}

/** Row shape of the `finding` table. */
interface FindingRow {
  readonly id: string
  readonly fingerprint: string
  readonly kind: string
  readonly status: string
  readonly severity: string
  readonly assignment_id: string | null
  readonly lease_epoch: number
  readonly status_revision: number
  readonly occurrence_count: number
  readonly opened_at: string
  readonly updated_at: string
  readonly value: string
}

/** Facts a host knows about itself and the projections cannot derive. */
export interface QueryOptions {
  /** Build version shown on `GET /state` (`§8.11`). */
  readonly version: string
  /** Build identifier shown on `GET /state`. */
  readonly build: string
  /** Instant this host started, ISO 8601 UTC. */
  readonly startedAt: string
  /** Single-writer subsystem health registry merged into `GET /health` (`§8.11`). */
  readonly healthBoard?: HealthBoard
  /** Live watchdog heartbeat supplier for `GET /state` (`§7.1`, `§8.11`). */
  readonly watchdogHeartbeat?: () => WatchdogHeartbeat
  /** Live admission categories, not inferred by comparing a total with one quota. */
  readonly workerSlotUsage?: () => ReturnType<WorkerSlots['usage']>
  /** Live active session count supplier for `GET /state` (`§8.11`). */
  readonly activeSessions?: () => number
  /** Live memory statistics supplier for `GET /state` (`§8.11`). */
  readonly memoryStats?: () => { readonly episodes: number; readonly operations: number }
  /** Optional token usage and cost summary supplier for `GET /state` (`§12.4` item 4). */
  readonly tokenUsage?: () => {
    readonly input: number
    readonly output: number
    readonly estimatedCostUsd: number | null
  }
  /** Optional session recovery count supplier for `GET /state` (`§12.4` item 4). */
  readonly sessionRecoveries?: () => number
}

/** Chunk size for `IN (...)` lookups; SQLite caps how many parameters one statement takes. */
const IN_CHUNK = 400

/** Statuses counted as an open finding on `GET /state` (`§7.1`, `§10.8`). */
const ACTIVE_FINDING_STATUSES = ['open', 'acknowledged', 'mitigating', 'reopened'] as const

/** Every stage `§9.1.1` can produce, at zero, so a quiet installation still reports all four. */
const EMPTY_STAGE_COUNTS: Readonly<Record<string, number>> = { working: 0, person: 0, idle: 0, ended: 0 }

/**
 * Read-side projection of the orchestration store.
 *
 * Stateless apart from the store handle: two requests never see each other's data, so this
 * can be shared by every handler.
 */
export class Queries {
  constructor(
    private readonly store: Store,
    private readonly options: QueryOptions,
  ) {}

  /**
   * One page of tickets, newest first (`§8.2`, `§7.4`).
   *
   * The stage filter runs after classification rather than in SQL, because stage is derived
   * from the ticket's assignments and its inputs — there is no column to filter on. Rows are
   * therefore scanned in list order until `limit` matches are collected, and the cursor is the
   * last *delivered* row, so a client that pages never skips a match: rows scanned past the
   * last delivered one are re-scanned by the next request, which is correct and wasteful in
   * the same breath. With a filter that matches nothing this reads the whole table once.
   * @param query - parsed `GET /tickets` query.
   * @returns the page and the cursor to continue from.
   */
  listTickets(query: {
    readonly stage?: StageFilter
    readonly cursor?: string
    readonly limit?: number
  }): Page<TicketSummary> {
    const limit = this.pageLimit(query.limit)
    const cursor = this.cursorOf(query.cursor)
    const rows = this.store.all<TicketRow>(
      cursor === undefined
        ? 'SELECT id, created_at, value FROM ticket ORDER BY created_at DESC, id ASC'
        : `SELECT id, created_at, value FROM ticket
           WHERE created_at < ? OR (created_at = ? AND id > ?)
           ORDER BY created_at DESC, id ASC`,
      ...(cursor === undefined ? [] : [cursor.at, cursor.at, cursor.id]),
    )
    const markers = this.markers(rows.map(row => row.id))
    const items: TicketSummary[] = []
    let last: PageCursor | undefined
    let more = false
    for (const row of rows) {
      const ticket = parseTicket(row.value)
      const inputs = markers.get(ticket.id) ?? []
      const stage = stageView(ticketStage(ticket, inputs))
      // The filter is decided before the page budget: a row that does not match is not part
      // of this page, but it must not consume a slot either.
      if (query.stage !== undefined && stage.stage !== query.stage) continue
      if (items.length === limit) {
        more = true
        break
      }
      items.push(summaryOf(ticket, stage, inputs))
      last = { at: row.created_at, id: row.id }
    }
    return { items, nextCursor: more ? nextCursor(last) : null }
  }

  /**
   * One ticket with the detail `§8.3` promises, including ended ones.
   * @param ticketId - ticket to read.
   * @returns the detail view.
   * @throws ApiError `not-found` when no such ticket exists.
   */
  ticketDetail(ticketId: string): TicketDetail {
    const row = this.store.one<TicketRow>('SELECT id, created_at, value FROM ticket WHERE id = ?', ticketId)
    if (row === undefined) throw new ApiError('not-found', `no ticket ${ticketId}`)
    const ticket = parseTicket(row.value)
    const inputs = this.markers([ticketId]).get(ticketId) ?? []
    const stage = ticketStage(ticket, inputs)
    return {
      ...summaryOf(ticket, stageView(stage), inputs),
      ...readDeliveryAcceptance(this.store, ticket, stage),
      // A ticket written after the snapshot contract carries its model route here. Rows from
      // before it simply omit the key rather than inventing a model the ticket never bound.
      ...(ticket.execution?.modelSnapshot === undefined
        ? {}
        : {
            execution: {
              modelSnapshot: {
                provider: ticket.execution.modelSnapshot.provider,
                modelId: ticket.execution.modelSnapshot.modelId,
                ...(ticket.execution.modelSnapshot.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: ticket.execution.modelSnapshot.reasoningEffort }),
                source: ticket.execution.modelSnapshot.source,
                boundAt: ticket.execution.modelSnapshot.boundAt,
              },
            },
          }),
      // The domain's own optimistic-concurrency token, the same number `If-Match` carries.
      // `§8.3`'s field list omits it, and without it a client cannot use the check `§8.4` and
      // `§8.6` exist to provide: every write would be unconditional, and two people pressing
      // a button at once would both succeed.
      revision: ticket.revision,
      // Nothing records a later revalidation yet, so the creation instant is the one moment
      // the mandate is provably established. When revalidation lands it replaces this, not
      // the other way round: a timestamp invented from `updatedAt` would claim a check that
      // never happened.
      mandate: { strength: ticket.mandate.strength, revalidatedAt: ticket.createdAt },
      assignments: ticket.assignments.map(assignmentOf),
      inputs: this.inputsOf(ticketId),
      // No subsystem produces artifacts yet; an empty list is the truth, not a placeholder
      // to be filled with guesses.
      artifacts: [],
      traceId: this.traceOf(ticket),
    }
  }

  /**
   * The stage view of one ticket, for responses that report where a decision left it.
   * @param ticketId - ticket to classify.
   * @returns the stage with its action, if any.
   * @throws ApiError `not-found` when no such ticket exists.
   */
  stageOf(ticketId: string): TicketStageView {
    const row = this.store.one<TicketRow>('SELECT id, created_at, value FROM ticket WHERE id = ?', ticketId)
    if (row === undefined) throw new ApiError('not-found', `no ticket ${ticketId}`)
    const ticket = parseTicket(row.value)
    return stageView(ticketStage(ticket, this.markers([ticketId]).get(ticketId) ?? []))
  }

  /**
   * One page of findings, newest first (`§8.7`).
   * @param query - parsed `GET /watchdog/findings` query.
   * @returns the page and the cursor to continue from.
   */
  listFindings(query: FindingListQueryValue): Page<FindingView> {
    const limit = this.pageLimit(query.limit)
    const cursor = this.cursorOf(query.cursor)
    const where: string[] = []
    const parameters: (string | number)[] = []
    if (cursor !== undefined) {
      where.push('(f.opened_at < ? OR (f.opened_at = ? AND f.id > ?))')
      parameters.push(cursor.at, cursor.at, cursor.id)
    }
    if (query.status !== undefined) {
      where.push('f.status = ?')
      parameters.push(query.status)
    }
    if (query.ticketId !== undefined) {
      // Findings point at an assignment, and the assignment points at the ticket. The join is
      // how a finding is attributed; a finding whose assignment was deleted with its ticket
      // has no owner left to ask about, and is not returned for that ticket.
      where.push('f.assignment_id IN (SELECT a.id FROM assignment a WHERE a.ticket_id = ?)')
      parameters.push(query.ticketId)
    }
    const rows = this.store.all<FindingRow>(
      `SELECT f.id, f.fingerprint, f.kind, f.status, f.severity, f.assignment_id, f.lease_epoch,
              f.status_revision, f.occurrence_count, f.opened_at, f.updated_at, f.value
         FROM finding f
        ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
        ORDER BY f.opened_at DESC, f.id ASC
        LIMIT ?`,
      ...parameters,
      // One extra row answers "is there another page" without a second count query.
      limit + 1,
    )
    const page = rows.slice(0, limit)
    const more = rows.length > limit
    const last = page.at(-1)
    return {
      items: page.map(row => findingOf(row, this.ticketOfAssignment(row.assignment_id))),
      nextCursor: more && last !== undefined ? nextCursor({ at: last.opened_at, id: last.id }) : null,
    }
  }

  /**
   * `GET /health` (`§8.11`).
   *
   * Every check here is one that can fail for a reason worth telling a person about. Core
   * store/effect/outbox checks are merged with any entries registered on `healthBoard` without
   * duplicating check names.
   * @returns overall status and the individual checks.
   */
  health(): HealthResponse {
    const now = new Date().toISOString()
    const byName = new Map<string, HealthResponse['checks'][number]>()
    try {
      this.store.one<{ one: number }>('SELECT 1 AS one')
      byName.set('store', { name: 'store', status: 'ok', at: now })
    } catch (error) {
      byName.set('store', { name: 'store', status: 'down', detail: messageOf(error), at: now })
    }
    const effects = this.effectCounts()
    byName.set('effects', {
      name: 'effects',
      // A failed effect is waiting for its next attempt, not broken; a queue that never
      // drains is what this reports, and only the pending count can say that.
      status: effects.failed > 0 ? 'degraded' : 'ok',
      ...(effects.failed > 0 ? { detail: `${String(effects.failed)} effect(s) waiting for a retry` } : {}),
      at: now,
    })
    const outbox = this.store.one<{ n: number }>(`SELECT count(*) AS n FROM outbox WHERE status = 'dead'`)
    const dead = outbox?.n ?? 0
    byName.set('outbox', {
      name: 'outbox',
      status: dead > 0 ? 'degraded' : 'ok',
      ...(dead > 0 ? { detail: `${String(dead)} message(s) could not be delivered` } : {}),
      at: now,
    })
    for (const entry of this.options.healthBoard?.checks() ?? []) {
      const existing = byName.get(entry.name)
      if (existing === undefined || healthStatusRank(entry.status) > healthStatusRank(existing.status)) {
        byName.set(entry.name, entry)
      }
    }
    const checks = [...byName.values()]
    return { status: checks.every(check => check.status === 'ok') ? 'ok' : 'degraded', checks }
  }

  /**
   * `GET /state` (`§8.11`).
   *
   * Counts only. `§8.11` forbids returning another origin's text, so nothing here carries a
   * title, a message, or a credential — the numbers are the whole answer.
   * @returns the counters the panel shows.
   */
  state(): RuntimeStateResponse {
    // Seeded with every stage at zero so a stage with no tickets still appears on the wire:
    // a key that vanishes when empty makes a client's `.find` return undefined for a value it
    // is entitled to read as zero.
    const counts = new Map<string, number>(Object.entries(EMPTY_STAGE_COUNTS))
    const rows = this.store.all<TicketRow>('SELECT id, created_at, value FROM ticket')
    const markers = this.markers(rows.map(row => row.id))
    for (const row of rows) {
      const ticket = parseTicket(row.value)
      const stage = ticketStage(ticket, markers.get(ticket.id) ?? []).stage
      counts.set(stage, (counts.get(stage) ?? 0) + 1)
    }
    const effects = this.effectCounts()
    const queued = this.store.one<{ n: number }>(`SELECT count(*) AS n FROM assignment WHERE state = 'pending'`)
    const active = this.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM finding WHERE status IN (${ACTIVE_FINDING_STATUSES.map(() => '?').join(', ')})`,
      ...ACTIVE_FINDING_STATUSES,
    )
    const residuals = this.store.all<{ resource_ref: string }>(
      'SELECT resource_ref FROM residual ORDER BY recorded_at DESC, id ASC',
    )
    const watchdogStatus = this.resolveWatchdogStatus()
    const heartbeat = this.options.watchdogHeartbeat?.()
    const workerCounts = this.store.one<{ running: number; queued: number }>(
      `SELECT
         coalesce(sum(CASE WHEN a.state = 'running' THEN 1 ELSE 0 END), 0) AS running,
         coalesce(sum(CASE WHEN a.state = 'pending' THEN 1 ELSE 0 END), 0) AS queued
         FROM assignment a
         JOIN ticket t ON t.id = a.ticket_id
        WHERE t.ended = 0`,
    ) ?? { running: 0, queued: 0 }
    const memory = this.options.memoryStats?.() ?? { episodes: 0, operations: 0 }
    return {
      version: this.options.version,
      build: this.options.build,
      startedAt: this.options.startedAt,
      sessions: { active: this.options.activeSessions?.() ?? 0 },
      tickets: { byStage: Object.fromEntries(counts) },
      queueDepth: queued?.n ?? 0,
      effects,
      watchdog: {
        status: watchdogStatus,
        activeFindings: active?.n ?? 0,
        ...(heartbeat?.lastScanAt === undefined ? {} : { lastScanAt: heartbeat.lastScanAt }),
        ...(heartbeat?.lastScanStartedAt === undefined
          ? {}
          : { lastScanStartedAt: heartbeat.lastScanStartedAt }),
        ...(heartbeat?.scanTotal === undefined ? {} : { scanTotal: heartbeat.scanTotal }),
        ...(heartbeat?.overlapSkipped === undefined
          ? {}
          : { overlapSkipped: heartbeat.overlapSkipped }),
        ...(heartbeat?.activeCount === undefined ? {} : { activeWorkers: heartbeat.activeCount }),
        ...(heartbeat?.lastResult === undefined ? {} : { lastResult: heartbeat.lastResult }),
      },
      workers: {
        running: workerCounts.running,
        queued: workerCounts.queued,
        ...(this.options.workerSlotUsage === undefined ? {} : { slotUsage: this.options.workerSlotUsage() }),
        limits: {
          global: THRESHOLDS.maxWorkersGlobal,
          perOrigin: THRESHOLDS.maxWorkersPerOrigin,
          perRepo: THRESHOLDS.maxWorkersPerRepo,
        },
      },
      memory: { episodes: memory.episodes, operations: memory.operations },
      residuals: residuals.map(row => row.resource_ref),
      ...(this.options.tokenUsage === undefined ? {} : { tokenUsage: this.options.tokenUsage() }),
      ...(this.options.sessionRecoveries === undefined
        ? {}
        : { sessionRecoveries: this.options.sessionRecoveries() }),
    }
  }

  /**
   * Chronological audit trail for one `traceId` (`§7.8`, `§12.4` item 3).
   *
   * Returns every committed `domain_event` carrying `traceId` in `at ASC, aggregate_seq ASC`
   * order so an operator or test can inspect the full Trigger→Decision→Ticket→Assignment→Effect→Outbox chain.
   * @param traceId - Trace identifier to look up.
   * @returns Chronological list of trace events; empty when no events carry `traceId`.
   * @throws ApiError `invalid-params` when `traceId` is empty.
   */
  traceChain(traceId: string): TraceEvent[] {
    const trimmed = traceId.trim()
    if (trimmed === '') {
      throw new ApiError('invalid-params', 'traceId must not be empty', { field: 'traceId' })
    }
    const rows = this.store.all<DomainEventRow>(
      `SELECT event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id,
              trace_id, from_state, to_state, reason, revision, at, value
         FROM domain_event
        WHERE trace_id = ?
        ORDER BY at ASC, aggregate_seq ASC, event_id ASC`,
      trimmed,
    )
    return rows.map(traceEventOf)
  }

  // --------------------------------------------------------------- internals

  /**
   * Page size, with `§8.2`'s refusal instead of the helper's `RangeError`.
   *
   * `resolvePageLimit` is shared with the query parsers and reports a programming-style error;
   * the wire wants `invalid-params` naming the field, because the caller's `limit=201` is a
   * request mistake and the panel shows the field to fix.
   */
  private pageLimit(value: number | undefined): number {
    try {
      return resolvePageLimit(value)
    } catch (error) {
      throw new ApiError('invalid-params', messageOf(error), { field: 'limit' })
    }
  }

  private cursorOf(value: string | undefined): PageCursor | undefined {
    if (value === undefined) return undefined
    const cursor = decodeCursor(value)
    // A cursor we did not issue is a caller mistake, not an empty page: answering with rows
    // from the start would silently repeat whatever the client already showed.
    if (cursor === undefined) {
      throw new ApiError('invalid-params', 'Invalid cursor: not issued by this service', { field: 'cursor' })
    }
    return cursor
  }

  /**
   * Input markers for a set of tickets, in one or two queries per chunk.
   *
   * The classifier needs the inputs, and inputs live in `delivery` rather than in the
   * ticket's JSON. Reading them per row would be one query per ticket in the page.
   * @param ids - ticket ids to load.
   * @returns markers keyed by ticket id; tickets with no inputs are absent.
   */
  private markers(ids: readonly string[]): Map<string, InputMarker[]> {
    const byTicket = new Map<string, InputMarker[]>()
    for (let start = 0; start < ids.length; start += IN_CHUNK) {
      const chunk = ids.slice(start, start + IN_CHUNK)
      if (chunk.length === 0) continue
      const placeholders = chunk.map(() => '?').join(', ')
      // `triggerId` is what tells a person's message from a bot's; the delivery row does not
      // carry that flag, so the join answers it (same rule as `Engine.inputMarkers`).
      const humans = new Set(
        this.store
          .all<{ id: string }>(
            `SELECT t.id AS id FROM trigger t WHERE t.human = 1 AND t.id IN (
               SELECT json_extract(d.value, '$.triggerId') FROM delivery d
                WHERE d.ticket_id IN (${placeholders})
             )`,
            ...chunk,
          )
          .map(row => row.id),
      )
      const rows = this.store.all<{ ticket_id: string; created_at: string; value: string }>(
        `SELECT ticket_id, created_at, value FROM delivery
          WHERE ticket_id IN (${placeholders})
          ORDER BY ticket_id, seq ASC`,
        ...chunk,
      )
      for (const row of rows) {
        const record = JSON.parse(row.value) as { triggerId?: string }
        const marker: InputMarker = {
          at: row.created_at,
          human: record.triggerId === undefined ? true : humans.has(record.triggerId),
        }
        const list = byTicket.get(row.ticket_id)
        if (list === undefined) byTicket.set(row.ticket_id, [marker])
        else list.push(marker)
      }
    }
    return byTicket
  }

  private inputsOf(ticketId: string): InputView[] {
    const rows = this.store.all<{ id: string; state: string; created_at: string }>(
      'SELECT id, state, created_at FROM delivery WHERE ticket_id = ? ORDER BY seq ASC',
      ticketId,
    )
    return rows.map(row => ({ inputId: row.id, deliveryStatus: row.state, at: row.created_at }))
  }

  /**
   * The trace that opened a ticket, for the log chain `§12.4` asks for.
   *
   * The opening event is the one `Engine.openTicket` appends; a ticket written by hand has no
   * event at all, and saying so with an empty string is more useful to a reader than a
   * plausible id that leads nowhere.
   */
  private traceOf(ticket: TicketRecordValue): string {
    const row = this.store.one<{ trace_id: string }>(
      `SELECT trace_id FROM domain_event
        WHERE aggregate_id IN (?, ?)
        ORDER BY at ASC, aggregate_seq ASC
        LIMIT 1`,
      ticket.id,
      ticket.origin.triggerId,
    )
    return row?.trace_id ?? ''
  }

  private effectCounts(): { pending: number; running: number; failed: number } {
    const row = this.store.one<{ pending: number | null; running: number | null; failed: number | null }>(
      `SELECT sum(state = 'pending') AS pending,
              sum(state = 'running') AS running,
              sum(state = 'failed') AS failed
         FROM effect`,
    )
    return { pending: row?.pending ?? 0, running: row?.running ?? 0, failed: row?.failed ?? 0 }
  }

  private resolveWatchdogStatus(): HeartbeatStatus {
    if (this.options.watchdogHeartbeat !== undefined) {
      return this.options.watchdogHeartbeat().status
    }
    const watchdogCheck = this.options.healthBoard?.get('watchdog')
    if (watchdogCheck !== undefined && watchdogCheck.status !== 'ok') {
      return 'degraded'
    }
    return 'healthy'
  }

  private ticketOfAssignment(assignmentId: string | null): string {
    if (assignmentId === null) return ''
    const row = this.store.one<{ ticket_id: string }>('SELECT ticket_id FROM assignment WHERE id = ?', assignmentId)
    return row?.ticket_id ?? ''
  }
}

/**
 * Map the classifier's stage onto the wire shape.
 *
 * `queued` travels: `§7.1` types the stage as `working(queued?)`, `§12.1` sample A expects
 * `working/queued` for a ticket whose first attempt has not started, and the panel needs it
 * to say "waiting for a free slot" instead of "a worker is on it". Nothing is dropped here
 * because nothing in the internal vocabulary is missing from the wire one.
 * @param stage - what `ticketStage` decided.
 * @returns the stage as `§8.2` and `§8.3` publish it.
 */
function stageView(stage: ReturnType<typeof ticketStage>): TicketStageView {
  return stage.action === undefined ? { stage: stage.stage } : { stage: stage.stage, action: stage.action }
}

function summaryOf(ticket: TicketRecordValue, stage: TicketStageView, inputs: readonly InputMarker[]): TicketSummary {
  const report = latestReport(ticket)
  return {
    ticketId: ticket.id,
    title: ticket.title,
    stage,
    ...(ticket.ended === undefined ? {} : { outcome: ticket.ended.outcome }),
    ...(report === undefined ? {} : { latestReport: { state: report.state, at: report.at } }),
    waitsForPerson: waitsForPerson(ticket, inputs),
  }
}

function assignmentOf(assignment: TicketRecordValue['assignments'][number]): AssignmentView {
  return {
    assignmentId: assignment.id,
    state: assignment.state,
    attempt: assignment.attempt,
    startedAt: assignment.startedAt ?? null,
    endedAt: assignment.endedAt ?? null,
  }
}

function findingOf(row: FindingRow, ticketId: string): FindingView {
  const record = JSON.parse(row.value) as FindingRecordValue
  return {
    findingId: record.id,
    ticketId,
    assignmentId: record.assignmentId ?? '',
    observedLeaseEpoch: record.leaseEpoch,
    kind: record.kind,
    severity: record.severity,
    status: record.status,
    fingerprint: record.fingerprint,
    // Evidence is stored as structured records; the view names each one by the keys it
    // carries, which is what a reader can search the logs for.
    evidenceRefs: record.evidence.map(entry => JSON.stringify(entry)),
    statusRevision: record.statusRevision,
    firstObservedAt: record.openedAt,
    lastObservedAt: record.updatedAt,
    occurrenceCount: record.occurrenceCount,
  }
}

function parseTicket(value: string): TicketRecordValue {
  return TicketRecord.parse(JSON.parse(value)) as TicketRecordValue
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function healthStatusRank(status: string): number {
  if (status === 'down') return 2
  if (status === 'degraded') return 1
  return 0
}

function traceEventOf(row: DomainEventRow): TraceEvent {
  let actor: unknown = row.actor
  try {
    actor = JSON.parse(row.actor)
  } catch {
    actor = row.actor
  }
  const detail = JSON.parse(row.value) as Record<string, unknown>
  const aggregate = typeof detail.aggregate === 'string' ? detail.aggregate : 'unknown'
  return {
    eventId: row.event_id,
    aggregateId: row.aggregate_id,
    aggregate,
    aggregateSeq: row.aggregate_seq,
    actor,
    commandId: row.command_id,
    causationId: row.causation_id,
    traceId: row.trace_id,
    from: row.from_state,
    to: row.to_state,
    reason: row.reason,
    revision: row.revision,
    at: row.at,
    detail,
  }
}
