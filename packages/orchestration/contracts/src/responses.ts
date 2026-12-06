/**
 * Wire shapes the management API returns (`§8.1`–`§8.11`) and the domain records they
 * project from. Response types live in the contract package so a handler and a client
 * cannot drift apart.
 * @module @tzs/contracts/responses
 */

import type { StageFilter } from './api.ts'
import type { ErrorCode } from './errors.ts'
import { encodeCursor, type PageCursor } from './values.ts'

/**
 * Stage of a Ticket with the action a person must take, when one exists (`§9.1.1`).
 *
 * `queued` and `working` are the only pair that share a stage: `§7.1` writes the type as
 * `working(queued?)`, so a client that renders one badge reads `stage` and a client that
 * shows a next action reads `action`. `§12.1` sample A expects `working/queued` on a ticket
 * whose first attempt has not started yet, which is this field and not a filter value.
 */
export interface TicketStageView {
  readonly stage: StageFilter
  /** Concrete attention, present only on `person`; `queued` only on `working`. */
  readonly action?: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' | 'queued'
}

/** `POST /triggers` response (`§8.1`). */
export interface TriggerResponse {
  readonly triggerId: string
  /** `merged` means the deduplication key already had a Trigger; `ignored` means admission refused it. */
  readonly disposition: 'accepted' | 'merged' | 'ignored'
  readonly ticketId?: string
}

/** One row of `GET /tickets` (`§8.2`). */
export interface TicketSummary {
  readonly ticketId: string
  readonly title: string
  readonly stage: TicketStageView
  readonly outcome?: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
  readonly latestReport?: { readonly state: string; readonly at: string }
  readonly waitsForPerson: boolean
}

/** Page envelope shared by every list endpoint. */
export interface Page<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
}

/** Mandate as exposed on a Ticket detail (`§8.3`). */
export interface MandateView {
  readonly strength: 'explicit' | 'inferred'
  readonly revalidatedAt: string
}

/** Assignment as exposed on a Ticket detail (`§8.3`). */
export interface AssignmentView {
  readonly assignmentId: string
  readonly state: 'pending' | 'running' | 'ended'
  readonly attempt: number
  readonly startedAt: string | null
  readonly endedAt: string | null
}

/** Delivery as exposed on a Ticket detail (`§8.3`). */
export interface InputView {
  readonly inputId: string
  readonly deliveryStatus: string
  readonly at: string
}

/**
 * The immutable model snapshot bound when the ticket was created (`§6.3`, `§7.5`).
 *
 * `source` names where the selection came from; `boundAt` is the instant it was fixed. A
 * later change to either default never rewrites this object.
 */
export interface TicketModelSnapshotView {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string
  readonly source: 'ticket_override' | 'superagent_default' | 'legacy_default' | 'system_fallback'
  readonly boundAt: string
}

/** `GET /tickets/{id}` response (`§8.3`). */
export interface TicketDetail extends TicketSummary {
  readonly acceptanceEligible?: boolean
  readonly verification?: import('./delivery.ts').DeliveryVerification
  /**
   * The model route the Worker will use, projected from the ticket's creation-time snapshot.
   *
   * Absent for rows written before snapshots existed; present and immutable for every ticket
   * created since, regardless of later Direct Chat or SuperAgent default changes.
   */
  readonly execution?: { readonly modelSnapshot?: TicketModelSnapshotView }
  /**
   * The ticket's revision, which is the value `§8.4` and `§8.6` compare against.
   *
   * `§8.3`'s field list does not name it, and without it the wire is unusable in the way that
   * matters: a client that cannot say which view it saw cannot use the check that exists to
   * protect it, and every write would be unconditional. The number is the domain's own
   * `revision` — the same one `If-Match` carries — not a derived count.
   */
  readonly revision: number
  readonly mandate: MandateView
  readonly assignments: readonly AssignmentView[]
  readonly inputs: readonly InputView[]
  readonly artifacts: readonly { readonly kind: string; readonly uri: string }[]
  readonly traceId: string
}

/** `POST /tickets/{id}/input` response (`§8.4`). */
export interface TicketInputResponse {
  readonly inputId: string
  /** `false` means queued behind the current turn and not yet delivered. */
  readonly delivered: boolean
}

/** `POST /tickets/{id}/stop` response (`§8.5`). */
export interface TicketStopResponse {
  readonly stopped: true
  readonly stopRequestedAt: string
}

/**
 * What the domain recorded, which is `§7.1`'s `decisionKind` and not the four verbs the
 * request accepts.
 *
 * `§8.6` writes `decision: DecisionKind`, and the two vocabularies differ on purpose:
 * `rework` and `answer` are both `reopen` here, because both send the ticket back to work.
 * Reporting the request verb would let a client believe the domain distinguishes two things
 * it does not.
 */
export type DecisionView = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'

/** `POST /tickets/{id}/decide` response (`§8.6`). */
export interface TicketDecideResponse {
  readonly decision: DecisionView
  readonly ticketStage: TicketStageView
}

/** Finding as exposed by `GET /watchdog/findings` (`§8.7`, SA2 `§7.12`). */
export interface FindingView {
  readonly findingId: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly observedLeaseEpoch: number
  readonly kind: string
  readonly severity: 'info' | 'warning' | 'critical'
  readonly status: string
  readonly fingerprint: string
  readonly evidenceRefs: readonly string[]
  readonly statusRevision: number
  readonly firstObservedAt: string
  readonly lastObservedAt: string
  readonly occurrenceCount: number
}

/** `POST /watchdog/interventions/{requestId}/decide` response (`§8.8`). */
export interface InterventionDecideResponse {
  readonly executed: boolean
  readonly findingStatus: string
}

/** One memory hit (`§8.9`). */
export interface MemoryHit {
  readonly memoryId: string
  readonly type: string
  readonly status: string
  readonly excerpt: string
  readonly evidenceRefs: readonly { readonly sessionId: string; readonly seqRange: [number, number] }[]
  readonly version: number
}

/** `POST /plugins/install` response (`§8.10`). */
export interface PluginInstallResponse {
  readonly installId: string
  readonly status: 'pending-approval' | 'installing'
}

/** `GET /health` response (`§8.11`). */
export interface HealthResponse {
  readonly status: 'ok' | 'degraded'
  readonly checks: readonly { readonly name: string; readonly status: string; readonly detail?: string; readonly at: string }[]
}

/** `GET /state` response (`§8.11`). Counts only; never another Origin's body. */
export interface StateResponse {
  readonly version: string
  readonly build: string
  readonly startedAt: string
  readonly sessions: { readonly active: number }
  readonly tickets: { readonly byStage: Readonly<Record<string, number>> }
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly watchdog: { readonly status: string; readonly activeFindings: number }
  readonly memory: { readonly episodes: number; readonly operations: number }
  readonly residuals: readonly string[]
}

/**
 * A cursor pair for list endpoints whose ordering key is `(at, id)`.
 * @param last - last row delivered on the page.
 * @returns the cursor to hand the client, or `null` when the page was the last one.
 */
export function nextCursor(last: PageCursor | undefined): string | null {
  return last === undefined ? null : encodeCursor(last)
}

/** The failure body every handler sends, for typing test expectations. */
export type ApiFailure = { readonly error: { readonly code: ErrorCode; readonly message: string; readonly traceId: string } }
