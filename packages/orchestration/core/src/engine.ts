/**
 * The single writer (`§3.7`, `§8.12`).
 *
 * Every method runs one SQLite transaction and is synchronous. Nothing here awaits: the
 * external action that follows a command lives in a durable row (`effect`, `outbox`) written
 * in that same transaction, and is poked after commit. That is what makes a crash between
 * "decided" and "did it" recoverable instead of ambiguous.
 *
 * The role interfaces below are deliberately narrow. A source that could reach
 * `turnEnded` would be able to close an assignment it never ran; the pick lists in
 * `§8.12` exist so that the compiler, not a review, is what stops it.
 *
 * Refusals throw `ApiError` from `@tzs/contracts` because the §8 error table already *is*
 * this domain's vocabulary for "no, and here is why": mapping a private error type onto it
 * in the API layer would only create a second place for the two to disagree.
 * @module @tzs/core/engine
 */

import { randomUUID } from 'node:crypto'
import type {
  ActorRef,
  AssignmentRecordValue,
  ChannelRef,
  DeliveryRecordValue,
  EffectRecordValue,
  FindingRecordValue,
  InterventionRecordValue,
  MandateRecord,
  OutboxRecordValue,
  TicketRecordValue,
} from '@tzs/contracts'
import {
  ApiError,
  AssignmentRecord,
  DeliveryRecord,
  DeliveryContract,
  DeliveryReportPayload,
  DispositionRecord,
  FindingRecord,
  InterventionRecord,
  OutboxRecord,
  TicketRecord,
  TriggerRecord,
  launchEffectKey,
  parseRecord,
  valueColumn,
} from '@tzs/contracts'
import type {
  AcceptMode,
  DecisionKind,
  DeliveryState,
  EffectKind,
  EffectState,
  FindingStatus,
  InterventionAction,
  InterventionState,
  ReportState,
  Store,
  TicketEndBy,
  TicketOutcome,
} from '@tzs/orchestration-store'
import { admit, type AdmissionResult } from './admission.ts'
import { readDeliveryAcceptance, readDeliveryContract, reportMatchesContract } from './delivery-acceptance.ts'
import { effectAvailableAt } from './backoff.ts'
import { assertCommand, type Principal } from './decider.ts'
import { writeEffectRow } from './effects.ts'
import { recall, remember } from './idempotency.ts'
import { THRESHOLDS } from './limits.ts'
import {
  ASSIGNMENT,
  DELIVERY,
  EFFECT,
  FINDING,
  INTERVENTION,
  IllegalTransitionError,
  TICKET,
  TRIGGER,
  assertTransition,
} from './machines.ts'
import { latestAssignment, ticketStage, type InputMarker, type TicketStage } from './stage.ts'
import { MAX_DESTRUCTIVE_ATTEMPTS } from './watchdog.ts'

/** Who a command came from. `§7.6` requires all four on every event. */
export interface CommandContext {
  readonly commandId: string
  readonly traceId: string
  readonly causationId: string
  readonly actor: ActorRef
  /** Only used where the wire supplies one; the default is derived from the trigger. */
  readonly idempotencyKey?: string
  /** Optional principal for Decider standing checks (`§3.7`, `§8.12`). Defaults to `'root_user'`. */
  readonly principal?: Principal
}

/** A message arriving from somewhere outside the orchestrator. */
export interface TriggerInput {
  readonly source: string
  /** Primary thread. Additional ones go in `threads`. */
  readonly thread: string
  readonly externalId: string
  readonly text: string
  readonly actor: ActorRef
  readonly human: boolean
  readonly addressed?: 'mention' | 'direct'
  readonly threads?: readonly string[]
  readonly channel?: ChannelRef
  readonly url?: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly deliveryContract?: DeliveryContract
  /** Host-validated workspace for the ticket's initial execution. */
  readonly workspaceDir?: string
  /** Defaults to now; tests pin it. */
  readonly at?: string
}

/** What intake concluded, in the shape `§8.1` returns. */
export interface Disposition {
  readonly triggerId: string
  readonly disposition: 'accepted' | 'merged' | 'ignored'
  readonly ticketId?: string
  readonly admission: AdmissionResult
}

/** Everything the Engine needs from outside itself. */
export interface EnginePorts {
  /** Wall clock in epoch ms. Injected so a test can move time without sleeping. */
  readonly now?: () => number
  /** Called after commit so a waiting effects loop need not wait for its timer. */
  readonly wake?: (kind: EffectKind) => void
  /** Which threads and senders count as listed, for the `§9.1.6` matrix. */
  readonly listed?: (thread: string, actor: ActorRef) => boolean
  /** Installation-wide accept mode; `§9.2` makes this global, not per-ticket. */
  readonly mode?: () => AcceptMode
}

/** Narrow face for trigger sources (`§8.12`). */
export interface EngineForSources {
  intake(trigger: TriggerInput, command: CommandContext): Disposition
}

/** Narrow face for the executor (`§8.12`). */
export interface EngineForExecutor {
  assignmentStarted(assignmentId: string, command: CommandContext): void
  turnEnded(
    assignmentId: string, report: ReportState, summary: string, command: CommandContext,
    ask?: { readonly question: string; readonly triggerId?: string },
    delivery?: { readonly leaseEpoch: number; readonly payload?: DeliveryReportPayload },
  ): void
  deliveryFailed(assignmentId: string, error: string, command: CommandContext): void
  assignmentInterrupted(assignmentId: string, command: CommandContext): void
}

/** What a person asked for when they looked at a ticket (`§8.6`). */
export interface DecisionInput {
  readonly action: 'accept' | 'rework' | 'drop' | 'answer'
  readonly text?: string
  /**
   * The revision the person was looking at.
   *
   * `§8.6` answers a second verdict on the same view with `conflict`: two people deciding
   * revision 3 both believe they saw the current state, and applying both would record a
   * verdict nobody made. Optional because a scripted caller has no view to be stale.
   */
  readonly expectedRevision?: number
}

/** What `decide` reports back, matching `§8.6`'s response body. */
export interface TicketDecision {
  readonly decision: DecisionKind
  readonly ticket: TicketRecordValue
}

/** Narrow face for people (`§8.12`). */
export interface EngineForPeople {
  decide(ticketId: string, input: DecisionInput, command: CommandContext): TicketDecision
  stopTicket(ticketId: string, reason: string | undefined, command: CommandContext): TicketRecordValue
  input(ticketId: string, text: string, command: CommandContext, expectedRevision?: number): string
}

const DEFAULT_MODE: AcceptMode = 'auto'

/** Options for {@link Engine.decideIntervention} (`§8.8`, `§10.8`, `§10.9`). */
export interface InterventionDecideOptions {
  /** Whether a person is currently active on the ticket (`§9.1.5`). */
  readonly userActive?: boolean
  /** Whether intervention cooldown is currently active (`§8.8`, `§10.9`). */
  readonly cooldownActive?: boolean
  /** External action executed inside the Router control transaction when approved. */
  readonly execute?: (request: InterventionRecordValue) => void
}

/** Result of {@link Engine.decideIntervention}, matching `§8.8`'s response body. */
export interface InterventionDecision {
  readonly executed: boolean
  readonly findingStatus: FindingStatus
}

interface RefusalAuditContext {
  readonly aggregateId: string
  readonly aggregate: string
  readonly state: string
  readonly revision: number
  readonly at: string
  readonly command: CommandContext
}

/** Internal wrapper so a rolled-back transaction still records a Sample F refusal audit event. */
class RefusalAuditError extends Error {
  constructor(
    readonly apiError: ApiError,
    readonly audit: RefusalAuditContext,
  ) {
    super(apiError.message)
    this.name = 'RefusalAuditError'
  }
}

interface StoredDeliveryRecord extends DeliveryRecordValue {
  readonly triggerId?: string
  readonly hostMessageId?: string
  readonly checkpointRef?: string
}

interface StoredInterventionRecord extends InterventionRecordValue {
  readonly expectedLeaseEpoch?: number
  readonly expectedProcessIdentity?: string
}

interface DeliveryRow {
  readonly id: string
  readonly ticket_id: string
  readonly assignment_id: string | null
  readonly attempt: number
  readonly seq: number
  readonly state: DeliveryState
  readonly created_at: string
  readonly delivered_at: string | null
  readonly consumed_at: string | null
  readonly applied_at: string | null
  readonly value: string
}

export class Engine implements EngineForSources, EngineForExecutor, EngineForPeople {
  constructor(
    private readonly store: Store,
    private readonly ports: EnginePorts = {},
  ) {}

  // ---------------------------------------------------------------- sources

  intake(trigger: TriggerInput, command: CommandContext): Disposition {
    return this.withRefusalAudit(() =>
      this.store.atomic(() =>
        this.once(command, requestBody(trigger), () => this.intakeOnce(trigger, command)),
      ),
    )
  }

  /** Body of {@link intake}, once the replay identity has been checked. */
  private intakeOnce(trigger: TriggerInput, command: CommandContext): Disposition {
    return this.store.atomic(() => {
      const at = trigger.at ?? this.iso()
      this.checkCommand(
        {
          principal: command.principal ?? 'root_user',
          actsFor: 'worker',
          revision: 1,
          closed: false,
        },
        {
          aggregateId: `${trigger.source}:${trigger.thread}:${trigger.externalId}`,
          aggregate: 'trigger',
          state: 'received',
          revision: 1,
          at,
          command,
        },
      )
      const threads = unique([trigger.thread, ...(trigger.threads ?? [])])

      // `§7.7`: `(source, thread, externalId)` is the dedupe key. A replay must return the
      // first answer, not a second ticket — the sender retrying after a timeout cannot tell
      // the two apart, so neither may we.
      const existing = this.store.one<{ id: string }>(
        'SELECT id FROM trigger WHERE source = ? AND thread = ? AND external_id = ?',
        trigger.source,
        trigger.thread,
        trigger.externalId,
      )
      if (existing !== undefined) {
        const previous = this.dispositionOf(existing.id)
        // `§11.1` / golden B: a replay reports `merged` so the sender learns their second
        // send added no work. A trigger the first pass ignored stays ignored — saying
        // "merged" there would claim a ticket that never existed.
        const value = previous?.value === 'accepted' ? 'merged' : (previous?.value ?? 'merged')
        return {
          triggerId: existing.id,
          disposition: value,
          ...(previous?.ticketId === undefined ? {} : { ticketId: previous.ticketId }),
          admission: { admission: 'ignore', strength: undefined, cell: undefined },
        }
      }

      const id = this.insertTrigger(trigger, threads, at)

      const mode = this.ports.mode?.() ?? DEFAULT_MODE
      const listed = this.ports.listed?.(trigger.thread, trigger.actor) ?? false
      const admission = admit({ mode, listed, addressed: trigger.addressed })

      // `observe` records without opening a ticket (`§9.1.6`), and only `auto` can grant one.
      // The matrix still runs under `observe` so the disposition shows what it *would* have
      // decided — the whole point of the mode is being able to read that back later.
      const opens = mode === 'auto' && admission.admission !== 'ignore'
      const ticketId = opens ? this.openTicket(trigger, id, admission, at, command) : undefined

      this.recordDisposition(id, opens ? 'accepted' : 'ignored', ticketId, at)
      // Classification succeeded either way: `failed` belongs to a classifier that gave up
      // (`§10.2`), not to one that read the message and correctly declined it.
      assertTransition(TRIGGER, 'resolving', 'processed')
      this.appendEvent({
        aggregateId: id,
        aggregate: 'trigger',
        from: 'resolving',
        to: 'processed',
        reason: `admission:${admission.admission}`,
        revision: 1,
        at,
        command,
      })
      this.store.run('UPDATE trigger SET status = ? WHERE id = ?', 'processed', id)

      return {
        triggerId: id,
        disposition: opens ? 'accepted' : 'ignored',
        ...(ticketId === undefined ? {} : { ticketId }),
        admission,
      }
    })
  }

  /**
   * Open a successor ticket linked to an ended parent ticket (`§10.3`).
   *
   * An ended ticket never resumes; new work creates a fresh ticket with `successor_of`
   * pointing at the parent while leaving the parent row untouched.
   * @param parentTicketId - ended ticket this work continues from.
   * @param trigger - incoming trigger that starts the successor ticket.
   * @param command - who asked, and on whose trace.
   * @returns the accepted disposition naming the new successor ticket.
   */
  openSuccessorTicket(parentTicketId: string, trigger: TriggerInput, command: CommandContext): Disposition {
    return this.withRefusalAudit(() =>
      this.store.atomic(() =>
        this.once(command, { parentTicketId, trigger: requestBody(trigger) }, () => {
          const at = trigger.at ?? this.iso()
          const parent = this.ticketRow(parentTicketId)
          this.checkCommand(
            {
              principal: command.principal ?? 'root_user',
              actsFor: 'root_user',
              revision: parent.revision,
              closed: false,
            },
            {
              aggregateId: parentTicketId,
              aggregate: 'ticket',
              state: parent.ended === undefined ? 'open' : 'ended',
              revision: parent.revision,
              at,
              command,
            },
          )
          if (parent.ended === undefined) {
            this.refuse(
              new ApiError(
                'not-terminal',
                `ticket ${parentTicketId} has not ended; only an ended ticket can open a successor`,
              ),
              {
                aggregateId: parentTicketId,
                aggregate: 'ticket',
                state: 'open',
                revision: parent.revision,
                at,
                command,
              },
            )
          }

          const threads = unique([trigger.thread, ...(trigger.threads ?? [])])
          const existing = this.store.one<{ id: string }>(
            'SELECT id FROM trigger WHERE source = ? AND thread = ? AND external_id = ?',
            trigger.source,
            trigger.thread,
            trigger.externalId,
          )
          if (existing !== undefined) {
            const previous = this.dispositionOf(existing.id)
            const value = previous?.value === 'accepted' ? 'merged' : (previous?.value ?? 'merged')
            return {
              triggerId: existing.id,
              disposition: value,
              ...(previous?.ticketId === undefined ? {} : { ticketId: previous.ticketId }),
              admission: { admission: 'ignore', strength: undefined, cell: undefined },
            }
          }

          const triggerId = this.insertTrigger(trigger, threads, at)
          const mode = this.ports.mode?.() ?? DEFAULT_MODE
          const listed = this.ports.listed?.(trigger.thread, trigger.actor) ?? false
          const rawAdmission = admit({ mode, listed, addressed: trigger.addressed })
          const admission: AdmissionResult =
            rawAdmission.admission === 'ignore'
              ? { admission: 'explicit', strength: 'explicit', cell: undefined }
              : rawAdmission

          const ticketId = this.openTicket(trigger, triggerId, admission, at, command, parentTicketId)
          this.recordDisposition(triggerId, 'accepted', ticketId, at)
          assertTransition(TRIGGER, 'resolving', 'processed')
          this.appendEvent({
            aggregateId: triggerId,
            aggregate: 'trigger',
            from: 'resolving',
            to: 'processed',
            reason: `successor:${parentTicketId}`,
            revision: 1,
            at,
            command,
          })
          this.store.run('UPDATE trigger SET status = ? WHERE id = ?', 'processed', triggerId)

          return {
            triggerId,
            disposition: 'accepted',
            ticketId,
            admission,
          }
        }),
      ),
    )
  }

  // --------------------------------------------------------------- executor

  /**
   * Create the next attempt and queue its launch.
   *
   * Called by the scheduler, not by any external role: an attempt that a source could
   * create on its own would let a webhook spend the person's budget without a decision.
   * The `launch` effect row is what survives a crash — the ticket has an attempt, and the
   * durable record says one is owed.
   * @param ticketId - ticket to attempt.
   * @param command - who asked, and on whose trace.
   * @returns the new assignment's id.
   */
  beginAttempt(ticketId: string, command: CommandContext): string {
    return this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const ticket = this.ticketRow(ticketId)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: ticketId,
            aggregate: 'ticket',
            state: ticket.ended === undefined ? 'open' : 'ended',
            revision: ticket.revision,
            at,
            command,
          },
        )
        const last = latestAssignment(ticket)
        if (last !== undefined && last.state !== 'ended') {
          this.refuse(
            new ApiError('conflict', `ticket ${ticketId} already has a live attempt ${last.id}`),
            {
              aggregateId: ticketId,
              aggregate: 'ticket',
              state: 'open',
              revision: ticket.revision,
              at,
              command,
            },
          )
        }
        return this.queueAttempt(ticket, at, command)
      }),
    )
  }

  assignmentStarted(assignmentId: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const { ticket, assignment, attempt } = this.assignmentRow(assignmentId)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: assignmentId,
            aggregate: 'assignment',
            state: assignment.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(ASSIGNMENT, assignment.state, 'running')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('conflict', `assignment ${assignmentId} is already ${assignment.state}`),
              {
                aggregateId: assignmentId,
                aggregate: 'assignment',
                state: assignment.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        const started: typeof assignment = { ...assignment, state: 'running', startedAt: at }
        this.writeAssignment(ticket, assignmentId, attempt, started, at)
        this.appendEvent({
          aggregateId: assignmentId,
          aggregate: 'assignment',
          from: 'pending',
          to: 'running',
          reason: 'launched',
          revision: 1,
          at,
          command,
        })
        this.wake('launch')
      }),
    )
  }

  /** Queue one fresh attempt and its launch effect inside the caller's transaction. */
  private queueAttempt(ticket: TicketRecordValue, at: string, command: CommandContext): string {
    // Do not leave a ticket queued behind an attempt that cannot enter the scheduler.
    this.assertQueueCapacity()
    const last = latestAssignment(ticket)
    const id = randomUUID()
    const attempt = (last?.attempt ?? 0) + 1
    const created = {
      id,
      state: 'pending' as const,
      attempt,
      // The Watchdog compares strictly increasing leases, not timestamps.
      leaseEpoch: (last?.leaseEpoch ?? 0) + 1,
      createdAt: at,
    }
    this.writeAssignment(ticket, id, attempt, created, at)
    this.appendEvent({
      aggregateId: ticket.id,
      aggregate: 'ticket',
      from: 'open',
      to: 'open',
      reason: `attempt:${String(attempt)}`,
      revision: ticket.revision + 1,
      at,
      command,
    })
    this.enqueueEffect('launch', launchEffectKey(id), { ticketId: ticket.id, assignmentId: id, attempt })
    return id
  }

  /**
   * An attempt whose host died: it stops counting as running, and the next attempt carries on.
   *
   * `§9.1.4` decides whether the next attempt resumes the session or restarts it, and that
   * decision needs a ticket whose latest assignment is no longer `running` — a row left behind
   * by a killed process would otherwise look like work in progress forever, and `§12.1-C`'s
   * `orphaned_tree` finding is what happens when the panel is told that lie.
   *
   * The report is deliberately absent: nothing about the work was learned, so recording a
   * `failed` report would invent evidence. `endedReason` is where the truth goes.
   */
  assignmentInterrupted(assignmentId: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const { ticket, assignment, attempt } = this.assignmentRow(assignmentId)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: false,
          },
          {
            aggregateId: assignmentId,
            aggregate: 'assignment',
            state: assignment.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        // Already accounted for: an interrupted report arriving after the turn ended is the
        // ordinary race, and throwing here would crash the process that is trying to recover.
        if (assignment.state === 'ended') return
        assertTransition(ASSIGNMENT, assignment.state, 'ended')
        const ended: typeof assignment = {
          ...assignment,
          state: 'ended',
          endedAt: at,
          endedReason: 'interrupted',
        }
        this.writeAssignment(ticket, assignmentId, attempt, ended, at)
        this.appendEvent({
          aggregateId: assignmentId,
          aggregate: 'assignment',
          from: assignment.state,
          to: 'ended',
          reason: 'interrupted',
          revision: 1,
          at,
          command,
        })
      }),
    )
  }

  turnEnded(
    assignmentId: string,
    reportedState: ReportState,
    summary: string,
    command: CommandContext,
    ask?: { readonly question: string; readonly triggerId?: string },
    delivery?: { readonly leaseEpoch: number; readonly payload?: DeliveryReportPayload },
  ): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const { ticket, assignment, attempt } = this.assignmentRow(assignmentId)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: false,
          },
          {
            aggregateId: assignmentId,
            aggregate: 'assignment',
            state: assignment.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(ASSIGNMENT, assignment.state, 'ended')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('not-terminal', `assignment ${assignmentId} already ended`),
              {
                aggregateId: assignmentId,
                aggregate: 'assignment',
                state: assignment.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        if (delivery !== undefined && delivery.leaseEpoch !== assignment.leaseEpoch) {
          throw new ApiError('lease-epoch-mismatch')
        }
        const payload = delivery?.payload === undefined ? undefined : DeliveryReportPayload.parse(delivery.payload)
        if (payload?.toolReceipts.some(receipt => receipt.ticketId !== ticket.id || receipt.assignmentId !== assignmentId)) {
          throw new ApiError('invalid-params', 'Tool receipts do not belong to this assignment')
        }
        const contract = readDeliveryContract(this.store, ticket.id)
        const report = reportedState === 'ready' && contract !== undefined
          && !reportMatchesContract(ticket, assignmentId, contract, payload) ? 'blocked' : reportedState
        if (ask !== undefined && reportedState === 'ready') {
          // `§10.3`: a ready report is the *result*; a question beside it would leave the person
          // unsure which one they are being shown. SA `assignments.ts:102` refuses the same pair.
          throw new ApiError('invalid-params', 'a ready report cannot also ask a question', { field: 'question' })
        }
        const ended: typeof assignment = {
          ...assignment,
          state: 'ended',
          endedAt: at,
          report: { state: report, summary, at },
        }
        this.writeAssignment(ticket, assignmentId, attempt, ended, at)

        // `§10.3` "working -> person/answer" (attention set). The mark belongs on the ticket so a
        // restart still knows a person owes an answer. It is dropped when the worker withdrew
        // the question or handed back a result, exactly as SA `assignments.ts:117` decides it.
        const current = this.ticketRow(ticket.id)
        const question =
          ask === undefined || report === 'ready'
            ? undefined
            : {
                // Reusing the id for the same words keeps a repeated report pointing at one
                // question: an already-open notice should not be withdrawn and re-sent.
                id: current.attention?.question === ask.question ? current.attention.id : randomUUID(),
                question: ask.question,
                ...(ask.triggerId === undefined ? {} : { triggerId: ask.triggerId }),
              }
        const next: TicketRecordValue = { ...current, updatedAt: at, revision: current.revision + 1 }
        if (question === undefined) delete next.attention
        else next.attention = question
        this.writeTicket(next)

        this.appendEvent({
          aggregateId: assignmentId,
          aggregate: 'assignment',
          from: assignment.state,
          to: 'ended',
          reason: report,
          revision: 1,
          at,
          command,
          value: payload === undefined ? {} : { reportPayload: payload },
        })

        // `§10.3`: `dropped` ends the ticket outright. A `ready` report does not — `§9.1.1` keeps
        // it in `person/review` so a person can accept it or send it back, which is the whole
        // point of having a review stage.
        if (report === 'dropped') {
          this.endTicket(next, at, { outcome: 'dropped', by: 'executor', reason: 'dropped', command })
        }
      }),
    )
  }

  deliveryFailed(assignmentId: string, error: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const { ticket, attempt } = this.assignmentRow(assignmentId)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: ticket.id,
            aggregate: 'ticket',
            state: ticket.ended === undefined ? 'open' : 'ended',
            revision: ticket.revision,
            at,
            command,
          },
        )
        const active = this.store.one<DeliveryRow>(
          `SELECT id, ticket_id, assignment_id, attempt, seq, state, created_at, delivered_at, consumed_at, applied_at, value
             FROM delivery
            WHERE assignment_id = ? AND state IN ('queued', 'delivered', 'consumed')
            ORDER BY seq ASC
            LIMIT 1`,
          assignmentId,
        )
        if (active !== undefined) {
          assertTransition(DELIVERY, active.state, 'failed')
          const parsed = JSON.parse(active.value) as StoredDeliveryRecord
          const failedRecord: StoredDeliveryRecord = { ...parsed, state: 'failed', error }
          this.store.run(
            `UPDATE delivery SET state = 'failed', value = ? WHERE id = ?`,
            serializeDelivery(failedRecord),
            active.id,
          )
          this.appendEvent({
            aggregateId: active.id,
            aggregate: 'delivery',
            from: active.state,
            to: 'failed',
            reason: `delivery-failed:${error}`,
            revision: ticket.revision + 1,
            at,
            command,
          })
        }
        const next: TicketRecordValue = { ...ticket, delivery: { error, at }, updatedAt: at, revision: ticket.revision + 1 }
        this.writeTicket(next)
        this.appendEvent({
          aggregateId: ticket.id,
          aggregate: 'ticket',
          from: 'open',
          to: 'open',
          reason: `delivery-failed:${String(attempt)}`,
          revision: next.revision,
          at,
          command,
        })
      }),
    )
  }

  /**
   * Mark a queued delivery as delivered to the host (`§10.5`, `§11.3`).
   *
   * Enforces the `§11.3` consumption barrier: no earlier delivery (smaller `seq`) on the same
   * `(ticket_id, attempt)` may still be in `queued`, `delivered`, or `consumed`.
   * @param deliveryId - delivery row to advance.
   * @param hostMessageId - receipt identifier assigned by the worker host.
   * @param command - who reported delivery, and on whose trace.
   */
  markDeliveryDelivered(deliveryId: string, hostMessageId: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const row = this.deliveryRow(deliveryId)
        const ticket = this.ticketRow(row.ticket_id)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: deliveryId,
            aggregate: 'delivery',
            state: row.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(DELIVERY, row.state, 'delivered')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('conflict', `delivery ${deliveryId} cannot transition from ${row.state} to delivered`),
              {
                aggregateId: deliveryId,
                aggregate: 'delivery',
                state: row.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        // `§11.3` consumption barrier: do not begin delivering a later input while an earlier
        // input on the same attempt has not reached applied/failed/cancelled/superseded.
        const blocker = this.store.one<{ id: string; seq: number; state: string }>(
          `SELECT id, seq, state FROM delivery
            WHERE ticket_id = ? AND attempt = ? AND seq < ?
              AND state IN ('queued', 'delivered', 'consumed')
            ORDER BY seq ASC
            LIMIT 1`,
          row.ticket_id,
          row.attempt,
          row.seq,
        )
        if (blocker !== undefined) {
          this.refuse(
            new ApiError(
              'conflict',
              `delivery ${deliveryId} (seq ${String(row.seq)}) is blocked by earlier delivery ${blocker.id} (seq ${String(blocker.seq)}, state ${blocker.state})`,
            ),
            {
              aggregateId: deliveryId,
              aggregate: 'delivery',
              state: row.state,
              revision: ticket.revision,
              at,
              command,
            },
          )
        }
        let assignmentId = row.assignment_id
        if (assignmentId === null) {
          const matching = ticket.assignments.find(
            candidate => candidate.attempt === row.attempt && candidate.state !== 'ended',
          )
          if (matching !== undefined) {
            const occupied = this.store.one<{ n: number }>(
              `SELECT count(*) AS n FROM delivery
                WHERE assignment_id = ? AND id <> ? AND state IN ('queued', 'delivered', 'consumed')`,
              matching.id,
              deliveryId,
            )
            if ((occupied?.n ?? 0) === 0) assignmentId = matching.id
          }
        }
        const record = JSON.parse(row.value) as StoredDeliveryRecord
        const updated: StoredDeliveryRecord = {
          ...record,
          ...(assignmentId === null ? {} : { assignmentId }),
          state: 'delivered',
          deliveredAt: at,
          hostMessageId,
        }
        this.store.run(
          `UPDATE delivery SET state = 'delivered', delivered_at = ?, assignment_id = ?, value = ? WHERE id = ?`,
          at,
          assignmentId,
          serializeDelivery(updated),
          deliveryId,
        )
        this.appendEvent({
          aggregateId: deliveryId,
          aggregate: 'delivery',
          from: row.state,
          to: 'delivered',
          reason: `delivered:${hostMessageId}`,
          revision: ticket.revision,
          at,
          command,
        })
      }),
    )
  }

  /**
   * Mark a delivered input as claimed/consumed by the worker (`§10.5`).
   * @param deliveryId - delivery row to advance.
   * @param command - who reported consumption, and on whose trace.
   */
  markDeliveryConsumed(deliveryId: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const row = this.deliveryRow(deliveryId)
        const ticket = this.ticketRow(row.ticket_id)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: deliveryId,
            aggregate: 'delivery',
            state: row.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(DELIVERY, row.state, 'consumed')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('conflict', `delivery ${deliveryId} cannot transition from ${row.state} to consumed`),
              {
                aggregateId: deliveryId,
                aggregate: 'delivery',
                state: row.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        const record = JSON.parse(row.value) as StoredDeliveryRecord
        const updated: StoredDeliveryRecord = { ...record, state: 'consumed', consumedAt: at }
        this.store.run(
          `UPDATE delivery SET state = 'consumed', consumed_at = ?, value = ? WHERE id = ?`,
          at,
          serializeDelivery(updated),
          deliveryId,
        )
        this.appendEvent({
          aggregateId: deliveryId,
          aggregate: 'delivery',
          from: row.state,
          to: 'consumed',
          reason: 'claimed',
          revision: ticket.revision,
          at,
          command,
        })
      }),
    )
  }

  /**
   * Mark a consumed input as applied at a worker checkpoint, releasing the `§11.3` barrier (`§10.5`).
   * @param deliveryId - delivery row to finalize.
   * @param checkpointRef - durable checkpoint reference produced by the worker.
   * @param command - who reported the checkpoint, and on whose trace.
   */
  markDeliveryApplied(deliveryId: string, checkpointRef: string, command: CommandContext): void {
    this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const row = this.deliveryRow(deliveryId)
        const ticket = this.ticketRow(row.ticket_id)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: deliveryId,
            aggregate: 'delivery',
            state: row.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(DELIVERY, row.state, 'applied')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('conflict', `delivery ${deliveryId} cannot transition from ${row.state} to applied`),
              {
                aggregateId: deliveryId,
                aggregate: 'delivery',
                state: row.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        const record = JSON.parse(row.value) as StoredDeliveryRecord
        const updated: StoredDeliveryRecord = {
          ...record,
          state: 'applied',
          appliedAt: at,
          checkpointRef,
        }
        this.store.run(
          `UPDATE delivery SET state = 'applied', applied_at = ?, value = ? WHERE id = ?`,
          at,
          serializeDelivery(updated),
          deliveryId,
        )
        this.appendEvent({
          aggregateId: deliveryId,
          aggregate: 'delivery',
          from: row.state,
          to: 'applied',
          reason: `checkpoint:${checkpointRef}`,
          revision: ticket.revision,
          at,
          command,
        })
      }),
    )
  }

  /**
   * Replace a still-queued delivery with revised text (`§10.5`).
   *
   * Marks the original row `superseded` and appends a new `queued` delivery carrying the
   * replacement text so history stays intact.
   * @param deliveryId - queued delivery to supersede.
   * @param replacementText - revised input text.
   * @param command - who revised the input, and on whose trace.
   * @returns the new replacement delivery's id.
   */
  supersedeDelivery(deliveryId: string, replacementText: string, command: CommandContext): string {
    return this.withRefusalAudit(() =>
      this.store.atomic(() => {
        const at = this.iso()
        const row = this.deliveryRow(deliveryId)
        const ticket = this.ticketRow(row.ticket_id)
        this.checkCommand(
          {
            principal: command.principal ?? 'root_user',
            actsFor: 'worker',
            revision: ticket.revision,
            closed: ticket.ended !== undefined,
          },
          {
            aggregateId: deliveryId,
            aggregate: 'delivery',
            state: row.state,
            revision: ticket.revision,
            at,
            command,
          },
        )
        try {
          assertTransition(DELIVERY, row.state, 'superseded')
        } catch (error) {
          if (error instanceof IllegalTransitionError) {
            this.refuse(
              new ApiError('conflict', `delivery ${deliveryId} cannot be superseded from ${row.state}`),
              {
                aggregateId: deliveryId,
                aggregate: 'delivery',
                state: row.state,
                revision: ticket.revision,
                at,
                command,
              },
            )
          }
          throw error
        }
        const revision = ticket.revision + 1
        const record = JSON.parse(row.value) as StoredDeliveryRecord
        const superseded: StoredDeliveryRecord = { ...record, state: 'superseded' }
        this.store.run(
          `UPDATE delivery SET state = 'superseded', value = ? WHERE id = ?`,
          serializeDelivery(superseded),
          deliveryId,
        )
        this.appendEvent({
          aggregateId: deliveryId,
          aggregate: 'delivery',
          from: row.state,
          to: 'superseded',
          reason: 'revised',
          revision,
          at,
          command,
        })
        const filed = this.queueInput(ticket, at, replacementText, command, revision)
        this.writeTicket({ ...ticket, updatedAt: at, revision })
        return filed.deliveryId
      }),
    )
  }

  // ----------------------------------------------------------------- people

  decide(ticketId: string, input: DecisionInput, command: CommandContext): TicketDecision {
    return this.withRefusalAudit(() =>
      this.store.atomic(() =>
        this.once(command, { ticketId, input }, () => this.decideOnce(ticketId, input, command)),
      ),
    )
  }

  /** Body of {@link decide}, once the replay identity has been checked. */
  private decideOnce(ticketId: string, input: DecisionInput, command: CommandContext): TicketDecision {
    const at = this.iso()
    const ticket = this.ticketRow(ticketId)
    const audit: RefusalAuditContext = {
      aggregateId: ticketId,
      aggregate: 'ticket',
      state: ticket.ended === undefined ? 'open' : 'ended',
      revision: ticket.revision,
      at,
      command,
    }
    try {
      assertCommand({
        principal: command.principal ?? 'root_user',
        actsFor: 'root_user',
        revision: ticket.revision,
        closed: ticket.ended !== undefined,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      })
    } catch (error) {
      if (error instanceof ApiError) {
        // `§8.6` & `§9.5`: a person looking at revision N cannot decide revision N+1 — concurrent
        // verdicts answer with `conflict` rather than `stale-revision`.
        const mapped =
          error.code === 'stale-revision'
            ? new ApiError('conflict', 'A newer decision has already been recorded for this ticket')
            : error
        this.refuse(mapped, audit)
      }
      throw error
    }
    const stage = ticketStage(ticket, this.inputMarkers(ticketId, ticket))
    if (input.action === 'accept') {
      const delivery = readDeliveryAcceptance(this.store, ticket, stage)
      if (!delivery.acceptanceEligible) {
        this.refuse(new ApiError('TICKET_ACCEPTANCE_NOT_READY', undefined, delivery), audit)
      }
    }
    // `§8.6`'s four verbs describe what a person does, which is not the same axis as the
    // domain's `DecisionKind`. `answer` and `rework` both send the ticket back to work, so
    // both report `reopen`; the audit reason is what tells them apart afterwards.
    const decision: DecisionKind =
      input.action === 'accept' ? 'accept' : input.action === 'drop' ? 'stop' : 'reopen'

    if (input.action === 'answer') {
      // Answering means the question is settled, so the attention mark must go: leaving it
      // would keep the ticket in `person/answer` and ask the same question twice.
      if (ticket.attention === undefined) {
        this.refuse(new ApiError('conflict', `ticket ${ticketId} is not waiting for an answer`), audit)
      }
      if (input.text === undefined || input.text.trim() === '') {
        throw new ApiError('invalid-params', 'answer requires non-empty text', { field: 'text' })
      }
    }

    const settled =
      input.action === 'accept' || input.action === 'drop'
        ? this.endTicket(ticket, at, {
            outcome: input.action === 'accept' ? 'completed' : 'dropped',
            by: 'human',
            reason: input.text ?? input.action,
            command,
          })
        : this.reopenTicket(ticket, at, input, stage, command)

    return { decision, ticket: settled }
  }

  stopTicket(ticketId: string, reason: string | undefined, command: CommandContext): TicketRecordValue {
    return this.withRefusalAudit(() =>
      this.store.atomic(() =>
        this.once(command, { ticketId, reason }, () => this.stopOnce(ticketId, reason, command)),
      ),
    )
  }

  /** Body of {@link stopTicket}, once the replay identity has been checked. */
  private stopOnce(ticketId: string, reason: string | undefined, command: CommandContext): TicketRecordValue {
    const at = this.iso()
    const ticket = this.ticketRow(ticketId)
    this.checkCommand(
      {
        principal: command.principal ?? 'root_user',
        actsFor: 'root_user',
        revision: ticket.revision,
        closed: false,
      },
      {
        aggregateId: ticketId,
        aggregate: 'ticket',
        state: ticket.ended === undefined ? 'open' : 'ended',
        revision: ticket.revision,
        at,
        command,
      },
    )
    // `§8.5`: a repeat stop returns the same `stopRequestedAt` rather than moving it. The
    // person pressing the button twice has not asked for two different stops.
    if (ticket.ended !== undefined) return ticket
    const ended = this.endTicket(ticket, at, {
      outcome: 'stopped',
      by: 'human',
      reason: reason ?? 'stopped',
      command,
    })
    const channel = ticket.channels[0]?.source ?? this.originSourceOf(ticket)
    this.enqueueOutbox({
      channel,
      externalId: `stopped:${ticketId}`,
      ticketId,
      at,
      body: {
        kind: 'stopped',
        ticketId,
        outcome: 'stopped',
        reason: reason ?? 'stopped',
        stopRequestedAt: at,
      },
    })
    return ended
  }

  input(ticketId: string, text: string, command: CommandContext, expectedRevision?: number): string {
    return this.withRefusalAudit(() =>
      this.store.atomic(() =>
        this.once(command, { ticketId, text, expectedRevision }, () =>
          this.inputOnce(ticketId, text, command, expectedRevision),
        ),
      ),
    )
  }

  /** Body of {@link input}, once the replay identity has been checked. */
  private inputOnce(
    ticketId: string,
    text: string,
    command: CommandContext,
    expectedRevision: number | undefined,
  ): string {
    const at = this.iso()
    const ticket = this.ticketRow(ticketId)
    // `§8.4`: check authorization, terminal state, and view revision through the Decider.
    this.checkCommand(
      {
        principal: command.principal ?? 'root_user',
        actsFor: 'root_user',
        revision: ticket.revision,
        closed: ticket.ended !== undefined,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      },
      {
        aggregateId: ticketId,
        aggregate: 'ticket',
        state: ticket.ended === undefined ? 'open' : 'ended',
        revision: ticket.revision,
        at,
        command,
      },
    )
    const filed = this.queueInput(ticket, at, text, command, ticket.revision + 1)
    // The input is part of what the ticket now holds, so the revision moves with it. Leaving
    // it behind would let the next `expectedRevision` match a ticket whose content the caller
    // never saw.
    this.writeTicket({ ...ticket, updatedAt: at, revision: ticket.revision + 1 })
    return filed.deliveryId
  }

  /**
   * Router control transaction for deciding a Watchdog intervention request (`§8.8`, `§10.8`, `§10.9`).
   *
   * Re-verifies standing, one-shot `requestId`, `expiresAt`, assignment `leaseEpoch`, user activity,
   * and cooldown before allowing any Watchdog action to run.
   * @param requestId - one-shot intervention request identifier.
   * @param approve - whether the Router / person approves executing the intervention.
   * @param command - who decided, and on whose trace.
   * @param options - activity/cooldown guards and optional execution callback.
   * @returns whether the intervention executed and the resulting finding status.
   */
  decideIntervention(
    requestId: string,
    approve: boolean,
    command: CommandContext,
    options?: InterventionDecideOptions,
  ): InterventionDecision {
    const outcome = this.withRefusalAudit(() =>
      this.store.atomic(
        ():
          | { readonly kind: 'return'; readonly value: InterventionDecision }
          | { readonly kind: 'throw'; readonly error: ApiError } => {
          const nowMs = this.ports.now?.() ?? Date.now()
          const at = new Date(nowMs).toISOString()
          const row = this.store.one<{
            request_id: string
            finding_id: string
            action: InterventionAction
            state: InterventionState
            created_at: string
            expires_at: string
            decided_at: string | null
            value: string
          }>(
            'SELECT request_id, finding_id, action, state, created_at, expires_at, decided_at, value FROM intervention WHERE request_id = ?',
            requestId,
          )
          if (row === undefined) throw new ApiError('not-found', `no intervention ${requestId}`)

          const findingRow = this.store.one<{
            id: string
            status: FindingStatus
            assignment_id: string | null
            lease_epoch: number
            status_revision: number
            value: string
          }>(
            'SELECT id, status, assignment_id, lease_epoch, status_revision, value FROM finding WHERE id = ?',
            row.finding_id,
          )
          if (findingRow === undefined) throw new ApiError('not-found', `no finding ${row.finding_id}`)

          let finding = FindingRecord.parse(JSON.parse(findingRow.value)) as FindingRecordValue
          const stored = JSON.parse(row.value) as StoredInterventionRecord
          const audit: RefusalAuditContext = {
            aggregateId: requestId,
            aggregate: 'intervention',
            state: row.state,
            revision: finding.statusRevision,
            at,
            command,
          }

          this.checkCommand(
            {
              principal: command.principal ?? 'root_user',
              actsFor: 'admin',
              revision: finding.statusRevision,
              closed: false,
            },
            audit,
          )

          // `§10.9`: `requestId` is one-shot; deciding any non-`requested` row is a conflict.
          if (row.state !== 'requested') {
            this.refuse(
              new ApiError('conflict', `intervention ${requestId} is already ${row.state}`),
              audit,
            )
          }

          // `§8.8`, `§10.9`: expired requests transition to `expired` (committing the state) and fail with 410.
          if (nowMs > Date.parse(row.expires_at)) {
            assertTransition(INTERVENTION, 'requested', 'expired')
            const { decidedAt: _dropped, ...withoutDecided } = stored
            const expiredRecord: StoredInterventionRecord = { ...withoutDecided, state: 'expired' }
            this.store.run(
              `UPDATE intervention SET state = 'expired', decided_at = NULL, value = ? WHERE request_id = ?`,
              serializeIntervention(expiredRecord),
              requestId,
            )
            this.appendEvent({
              aggregateId: requestId,
              aggregate: 'intervention',
              from: 'requested',
              to: 'expired',
              reason: 'expired',
              revision: finding.statusRevision,
              at,
              command,
            })
            return {
              kind: 'throw',
              error: new ApiError('intervention-expired', `intervention ${requestId} expired at ${row.expires_at}`),
            }
          }

          // `§8.8`: verify leaseEpoch against the linked assignment (and latest attempt on the ticket).
          if (findingRow.assignment_id !== null) {
            const expectedLeaseEpoch = stored.expectedLeaseEpoch ?? findingRow.lease_epoch
            const assignment = this.store.one<{ ticket_id: string; lease_epoch: number }>(
              'SELECT ticket_id, lease_epoch FROM assignment WHERE id = ?',
              findingRow.assignment_id,
            )
            const latest =
              assignment === undefined
                ? undefined
                : this.store.one<{ lease_epoch: number }>(
                    'SELECT lease_epoch FROM assignment WHERE ticket_id = ? ORDER BY attempt DESC LIMIT 1',
                    assignment.ticket_id,
                  )
            if (
              assignment === undefined
              || assignment.lease_epoch !== expectedLeaseEpoch
              || (latest !== undefined && latest.lease_epoch !== expectedLeaseEpoch)
            ) {
              this.refuse(
                new ApiError(
                  'lease-epoch-mismatch',
                  `assignment lease epoch no longer matches expected epoch ${String(expectedLeaseEpoch)}`,
                ),
                audit,
              )
            }
          }

          // `§10.9`: during user activity or cooldown, only non-destructive `request_status` is allowed.
          const blockedByGuard =
            (options?.userActive === true || options?.cooldownActive === true) && row.action !== 'request_status'
          if (!approve || blockedByGuard) {
            assertTransition(INTERVENTION, 'requested', 'rejected')
            const rejectReason = !approve
              ? 'rejected'
              : options?.userActive === true
                ? 'rejected:user-active'
                : 'rejected:cooldown'
            const rejectedRecord: StoredInterventionRecord = {
              ...stored,
              state: 'rejected',
              decidedAt: at,
            }
            this.store.run(
              `UPDATE intervention SET state = 'rejected', decided_at = ?, value = ? WHERE request_id = ?`,
              at,
              serializeIntervention(rejectedRecord),
              requestId,
            )
            if (blockedByGuard && (finding.status === 'open' || finding.status === 'reopened')) {
              finding = this.transitionFinding(finding, 'suppressed', rejectReason, at, command)
            }
            this.appendEvent({
              aggregateId: requestId,
              aggregate: 'intervention',
              from: 'requested',
              to: 'rejected',
              reason: rejectReason,
              revision: finding.statusRevision,
              at,
              command,
            })
            return {
              kind: 'return',
              value: { executed: false, findingStatus: finding.status },
            }
          }

          // Move finding toward `mitigating` through the `FINDING` state machine (`§10.8`).
          try {
            if (finding.status === 'open' || finding.status === 'reopened') {
              finding = this.transitionFinding(finding, 'acknowledged', 'acknowledged', at, command)
              finding = this.transitionFinding(finding, 'mitigating', 'intervening', at, command)
            } else if (finding.status === 'acknowledged') {
              finding = this.transitionFinding(finding, 'mitigating', 'intervening', at, command)
            } else if (finding.status !== 'mitigating') {
              assertTransition(FINDING, finding.status, 'mitigating')
            }
          } catch (error) {
            if (error instanceof IllegalTransitionError) {
              this.refuse(
                new ApiError('conflict', `finding ${finding.id} cannot move from ${finding.status} to mitigating`),
                audit,
              )
            }
            throw error
          }

          const {
            expectedLeaseEpoch: _epoch,
            expectedProcessIdentity: _processIdentity,
            ...coreRequestFields
          } = stored
          const coreRequest = parseRecord(InterventionRecord, 'intervention', coreRequestFields)

          try {
            options?.execute?.(coreRequest)
          } catch (error) {
            assertTransition(INTERVENTION, 'requested', 'rejected')
            const failedRecord: StoredInterventionRecord = {
              ...stored,
              state: 'rejected',
              decidedAt: at,
            }
            this.store.run(
              `UPDATE intervention SET state = 'rejected', decided_at = ?, value = ? WHERE request_id = ?`,
              at,
              serializeIntervention(failedRecord),
              requestId,
            )
            const priorDestructiveFailures =
              this.store.one<{ n: number }>(
                `SELECT count(*) AS n FROM intervention
                  WHERE finding_id = ? AND request_id <> ?
                    AND action IN ('pause', 'interrupt', 'quarantine')
                    AND state = 'rejected'`,
                finding.id,
                requestId,
              )?.n ?? 0
            const destructiveFailures = priorDestructiveFailures + (row.action === 'request_status' ? 0 : 1)
            finding = this.transitionFinding(finding, 'open', 'intervention-failed', at, command)
            if (destructiveFailures >= MAX_DESTRUCTIVE_ATTEMPTS) {
              finding = this.transitionFinding(finding, 'suppressed', 'suppressed:destructive-failures-exhausted', at, command)
            }
            this.appendEvent({
              aggregateId: requestId,
              aggregate: 'intervention',
              from: 'requested',
              to: 'rejected',
              reason: 'watchdog-action-failed',
              revision: finding.statusRevision,
              at,
              command,
            })
            const detail = error instanceof Error ? error.message : String(error)
            return {
              kind: 'throw',
              error: new ApiError('watchdog-action-failed', `Watchdog intervention failed: ${detail}`, undefined, {
                cause: error,
              }),
            }
          }

          assertTransition(INTERVENTION, 'requested', 'executed')
          const executedRecord: StoredInterventionRecord = {
            ...stored,
            state: 'executed',
            decidedAt: at,
          }
          this.store.run(
            `UPDATE intervention SET state = 'executed', decided_at = ?, value = ? WHERE request_id = ?`,
            at,
            serializeIntervention(executedRecord),
            requestId,
          )
          this.appendEvent({
            aggregateId: requestId,
            aggregate: 'intervention',
            from: 'requested',
            to: 'executed',
            reason: 'approved',
            revision: finding.statusRevision,
            at,
            command,
          })
          return {
            kind: 'return',
            value: { executed: true, findingStatus: finding.status },
          }
        },
      ),
    )
    if (outcome.kind === 'throw') throw outcome.error
    return outcome.value
  }

  /** Read one ticket, or fail with `not-found` (`§8.3`). */
  ticket(ticketId: string): TicketRecordValue {
    return this.ticketRow(ticketId)
  }

  // --------------------------------------------------------------- internals

  /**
   * Run a command mutation so that any Decider/machine refusal rolls back domain state
   * AND persists a Sample F refusal audit event in `domain_event` (`§12.1` Sample F).
   */
  private withRefusalAudit<T>(operation: () => T): T {
    try {
      return operation()
    } catch (error) {
      if (error instanceof RefusalAuditError) {
        this.store.atomic(() => {
          this.appendEvent({
            aggregateId: error.audit.aggregateId,
            aggregate: error.audit.aggregate,
            from: error.audit.state,
            to: error.audit.state,
            reason: `refused:${error.apiError.code}`,
            revision: error.audit.revision,
            at: error.audit.at,
            command: error.audit.command,
          })
        })
        throw error.apiError
      }
      throw error
    }
  }

  /** Abort the active transaction and record a refusal audit event outside the rolled-back savepoint. */
  private refuse(error: ApiError, audit: RefusalAuditContext): never {
    throw new RefusalAuditError(error, audit)
  }

  /** Run the Decider against command facts and convert any ApiError refusal into an audited rollback. */
  private checkCommand(
    facts: {
      readonly principal: Principal
      readonly actsFor: Principal
      readonly revision: number
      readonly closed: boolean
      readonly expectedRevision?: number
    },
    audit: RefusalAuditContext,
  ): void {
    try {
      assertCommand(facts)
    } catch (error) {
      if (error instanceof ApiError) this.refuse(error, audit)
      throw error
    }
  }

  /** Enforce `§9.4`'s ceiling on pending assignments. */
  private assertQueueCapacity(): void {
    const queued = this.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM assignment WHERE state = 'pending'`,
    )
    if ((queued?.n ?? 0) >= THRESHOLDS.maxQueuedAssignments) {
      throw new ApiError('queue-full', `the assignment queue is full (${String(THRESHOLDS.maxQueuedAssignments)})`)
    }
  }

  /** Persist a new Trigger row in `resolving` state after checking the `TRIGGER` machine (`§10.2`). */
  private insertTrigger(trigger: TriggerInput, threads: readonly string[], at: string): string {
    assertTransition(TRIGGER, 'received', 'resolving')
    const id = randomUUID()
    const record: TriggerRecord = {
      id,
      source: trigger.source,
      threads: threads.map(thread => ({ source: trigger.source, id: thread })),
      actor: trigger.actor,
      human: trigger.human,
      ...(trigger.addressed === undefined ? {} : { addressed: trigger.addressed }),
      at,
      // Stored as sent: §7.4 normalizes text for comparison, not for the archive.
      text: trigger.text,
      ...(trigger.channel === undefined ? {} : { channel: trigger.channel }),
      ...(trigger.url === undefined ? {} : { url: trigger.url }),
      meta: { ...trigger.meta },
    }
    this.store.run(
      'INSERT INTO trigger (id, source, thread, external_id, actor_id, human, status, at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      trigger.source,
      trigger.thread,
      trigger.externalId,
      `${trigger.actor.source}:${trigger.actor.id}`,
      trigger.human ? 1 : 0,
      'resolving',
      at,
      valueColumn(TriggerRecord, 'trigger', record),
    )
    for (const thread of threads) {
      this.store.run(
        'INSERT INTO trigger_thread (thread, trigger_id, at, human) VALUES (?, ?, ?, ?)',
        thread,
        id,
        at,
        trigger.human ? 1 : 0,
      )
      this.touchThread(thread, at)
    }
    return id
  }

  /**
   * Run a command once per `Idempotency-Key` (`§7.7`).
   *
   * A sender that timed out cannot tell whether its write landed, so it sends it again. The
   * second send must return the first answer and perform no second side effect. The ledger row
   * is written in the same transaction as the work, so a command that rolls back leaves no
   * key behind to answer a request that never happened.
   *
   * A command with no key runs every time: only the wire promises replay safety, and a caller
   * that did not ask for it (the scheduler, a test) is not making that promise.
   */
  private once<T>(command: CommandContext, body: unknown, run: () => T): T {
    const key = command.idempotencyKey
    if (key === undefined) return run()
    const at = this.iso()
    const hit = recall<T>(this.store, key, body, at)
    if (hit.replayed) return hit.response
    const response = run()
    remember(this.store, key, body, response, at)
    return response
  }

  /**
   * File a message for the worker that will read it next (`§8.4`, `§10.5`).
   *
   * Shared by `input` and by `decide`'s `answer`/`rework`: both put text in front of a worker,
   * and a second implementation would be a second answer to "which attempt does this belong to".
   *
   * It does not bump the revision. One command moves the ticket's revision exactly once, and
   * that number is the caller's to compute — {@link input} and {@link reopenTicket} both pass
   * the revision their own command lands on, so the audit event and the row agree.
   */
  private queueInput(
    ticket: TicketRecordValue,
    at: string,
    text: string,
    command: CommandContext,
    revision: number,
  ): { deliveryId: string; attempt: number; seq: number } {
    const ticketId = ticket.id
    const last = latestAssignment(ticket)
    // A message that arrives after an attempt ended belongs to the attempt that will replace
    // it (`§9.2`): its delivery must not be filed under an attempt no worker will ever poll.
    const attempt = last === undefined ? 1 : last.state === 'ended' ? last.attempt + 1 : last.attempt
    // `delivery_one_active` allows at most one active delivery (`queued`/`delivered`/`consumed`)
    // bound to a live `assignment_id`; when an earlier delivery is still active on that attempt,
    // keep `assignmentId` unassigned until the `§11.3` consumption barrier clears.
    let boundAssignmentId: string | undefined
    if (last !== undefined && last.state !== 'ended') {
      const active = this.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM delivery
          WHERE assignment_id = ? AND state IN ('queued', 'delivered', 'consumed')`,
        last.id,
      )
      if ((active?.n ?? 0) === 0) boundAssignmentId = last.id
    }
    const seq = this.nextDeliverySeq(ticketId)
    const id = randomUUID()
    const record: DeliveryRecord = {
      id,
      ticketId,
      ...(boundAssignmentId === undefined ? {} : { assignmentId: boundAssignmentId }),
      attempt,
      seq,
      state: 'queued',
      createdAt: at,
      // Kept verbatim: the worker reads what the person typed, not a normalized copy.
      text,
    }
    this.store.run(
      'INSERT INTO delivery (id, ticket_id, assignment_id, attempt, seq, state, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      ticketId,
      record.assignmentId ?? null,
      attempt,
      seq,
      'queued',
      at,
      valueColumn(DeliveryRecord, 'delivery', record),
    )
    this.appendEvent({
      aggregateId: ticketId,
      aggregate: 'ticket',
      from: 'open',
      to: 'open',
      reason: `input:${String(seq)}`,
      revision,
      at,
      command,
    })
    return { deliveryId: id, attempt, seq }
  }

  /**
   * The input markers the stage classifier needs, read from the delivery rows.
   *
   * `stage.ts` takes them as an argument rather than reading the store, because the classifier
   * is also used by the panel on a ticket it fetched elsewhere. Here we have the store, so
   * this is the one place that turns rows into markers.
   */
  private inputMarkers(ticketId: string, ticket: TicketRecordValue): InputMarker[] {
    const rows = this.store.all<{ attempt: number; state: DeliveryState; created_at: string; value: string }>(
      'SELECT attempt, state, created_at, value FROM delivery WHERE ticket_id = ? ORDER BY seq ASC',
      ticketId,
    )
    // A `trigger` input is human only when the trigger it came from was human; the delivery
    // row does not carry that flag, so the join answers it. Anything else in the table came
    // from the person operating the ticket.
    const humans = new Set(
      this.store
        .all<{ id: string }>(
          `SELECT t.id AS id FROM trigger t WHERE t.human = 1 AND t.id IN (
             SELECT json_extract(d.value, '$.triggerId') FROM delivery d WHERE d.ticket_id = ?
           )`,
          ticketId,
        )
        .map(row => row.id),
    )
    void ticket
    return rows.map(row => {
      const record = JSON.parse(row.value) as StoredDeliveryRecord
      return {
        at: row.created_at,
        human: record.triggerId === undefined ? true : humans.has(record.triggerId),
        reachedWorker: row.state === 'delivered' || row.state === 'consumed' || row.state === 'applied',
      }
    })
  }

  /** End a ticket and do the work that ending implies (`§10.3`, `§10.5`). */
  private endTicket(
    ticket: TicketRecordValue,
    at: string,
    ended: { outcome: TicketOutcome; by?: TicketEndBy; reason: string; command: CommandContext },
  ): TicketRecordValue {
    assertTransition(TICKET, ticket.ended === undefined ? 'open' : 'ended', 'ended')
    const updatedAssignments: AssignmentRecordValue[] = []
    for (const assignment of ticket.assignments) {
      if (assignment.state === 'ended') {
        updatedAssignments.push(assignment)
        continue
      }
      assertTransition(ASSIGNMENT, assignment.state, 'ended')
      const closedAssignment: AssignmentRecordValue = {
        ...assignment,
        state: 'ended',
        endedAt: at,
        endedReason: ended.outcome,
      }
      this.store.run(
        `UPDATE assignment SET state = 'ended', ended_at = ?, value = ? WHERE id = ?`,
        at,
        valueColumn(AssignmentRecord, 'assignment', closedAssignment),
        assignment.id,
      )
      this.appendEvent({
        aggregateId: assignment.id,
        aggregate: 'assignment',
        from: assignment.state,
        to: 'ended',
        reason: ended.outcome,
        revision: 1,
        at,
        command: ended.command,
      })
      this.cancelLaunchEffect(assignment.id)
      updatedAssignments.push(closedAssignment)
    }

    const next: TicketRecordValue = {
      ...ticket,
      assignments: updatedAssignments,
      ended: {
        at,
        by: ended.by ?? 'human',
        outcome: ended.outcome,
        ...(ended.reason === '' ? {} : { reason: ended.reason }),
      },
      updatedAt: at,
      revision: ticket.revision + 1,
    }
    this.writeTicket(next)
    this.appendEvent({
      aggregateId: ticket.id,
      aggregate: 'ticket',
      from: 'open',
      to: 'ended',
      reason: ended.reason,
      revision: next.revision,
      at,
      command: ended.command,
    })

    // An ended ticket stops asking: transition every queued delivery to `cancelled` through
    // the `DELIVERY` machine (`§10.3`, `§10.5`) instead of deleting rows.
    const queuedDeliveries = this.store.all<{ id: string; value: string }>(
      `SELECT id, value FROM delivery WHERE ticket_id = ? AND state = 'queued' ORDER BY seq ASC`,
      ticket.id,
    )
    for (const row of queuedDeliveries) {
      assertTransition(DELIVERY, 'queued', 'cancelled')
      const record = JSON.parse(row.value) as StoredDeliveryRecord
      const cancelled: StoredDeliveryRecord = { ...record, state: 'cancelled' }
      this.store.run(
        `UPDATE delivery SET state = 'cancelled', value = ? WHERE id = ?`,
        serializeDelivery(cancelled),
        row.id,
      )
      this.appendEvent({
        aggregateId: row.id,
        aggregate: 'delivery',
        from: 'queued',
        to: 'cancelled',
        reason: 'ticket-stopped',
        revision: next.revision,
        at,
        command: ended.command,
      })
    }
    return next
  }

  /**
   * Send a ticket back to work after a person looked at it.
   *
   * Answering clears the attention mark and queues the text for the next attempt. Rework does
   * the same without touching attention. An explicit review of a settled result reserves
   * the next attempt and queues its launch in this same transaction.
   */
  private reopenTicket(
    ticket: TicketRecordValue,
    at: string,
    input: DecisionInput,
    stage: TicketStage,
    command: CommandContext,
  ): TicketRecordValue {
    const keepsAttention = input.action === 'rework' && ticket.attention !== undefined
    const revision = ticket.revision + 1
    // Queue first: the delivery row is part of what this command did, and its audit event
    // carries the revision the ticket lands on. Writing the ticket first would leave the event
    // describing a row that does not exist yet if anything below threw.
    if (input.text !== undefined && input.text !== '') {
      this.queueInput(ticket, at, input.text, command, revision)
    }
    const next: TicketRecordValue = {
      ...ticket,
      ...(keepsAttention ? {} : { attention: undefined }),
      updatedAt: at,
      revision,
    }
    // `exactOptionalPropertyTypes` will not let `attention: undefined` stand in for "absent".
    if (!keepsAttention && 'attention' in next) delete next.attention
    // Explicit review of a settled ready result is the only decision that creates
    // a fresh attempt here. A pending stop must not be turned back into work.
    const last = latestAssignment(ticket)
    const startsAttempt = input.action === 'rework' && stage.stage === 'person' && stage.action === 'review'
      && last?.state === 'ended' && last.report?.state === 'ready'
      && this.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM intervention i JOIN finding f ON i.finding_id = f.id
          WHERE f.assignment_id = ? AND i.action IN ('pause', 'interrupt', 'quarantine')
            AND i.state IN ('requested', 'executed')`,
        last.id,
      )?.n === 0
    if (!startsAttempt) this.writeTicket(next)
    this.appendEvent({
      aggregateId: ticket.id,
      aggregate: 'ticket',
      from: 'open',
      to: 'open',
      reason: `${input.action}:${stage.stage}${stage.action === undefined ? '' : `/${stage.action}`}`,
      revision,
      at,
      command,
    })
    if (!startsAttempt) return next
    this.queueAttempt(ticket, at, command)
    return this.ticketRow(ticket.id)
  }

  private openTicket(
    trigger: TriggerInput,
    triggerId: string,
    admission: AdmissionResult,
    at: string,
    command: CommandContext,
    successorOf?: string,
  ): string {
    const deliveryContract = trigger.deliveryContract === undefined ? undefined : DeliveryContract.parse(trigger.deliveryContract)
    // `§9.4`, `§10.3`: enforce queue capacity before creating the ticket and its initial attempt.
    this.assertQueueCapacity()

    const id = randomUUID()
    const assignmentId = randomUUID()
    const initialAssignment: AssignmentRecordValue = {
      id: assignmentId,
      state: 'pending',
      attempt: 1,
      leaseEpoch: 1,
      createdAt: at,
    }

    // The basis has to name a cell when it claims the matrix admitted the sender; the one
    // case with no cell is the listed-and-addressed shortcut, and that basis is `addressed`
    // because that is what actually authorised it (`§9.1.6`).
    const basis: MandateRecord['basis'] =
      admission.cell === undefined
        ? { via: 'addressed', addressed: trigger.addressed ?? 'mention' }
        : {
            via: 'admission',
            cell: admission.cell,
            ...(trigger.addressed === undefined ? {} : { addressed: trigger.addressed }),
            ...(admission.admission === 'inferred' ? { observation: { mode: this.ports.mode?.() ?? DEFAULT_MODE } } : {}),
          }
    const mandate: MandateRecord = {
      // An `inferred` admission may not claim the sender asked for this (`§9.1.6`).
      strength: admission.strength ?? 'inferred',
      policyVersion: 'v1',
      basis,
      actor: trigger.actor,
      scope: 'personal',
    }
    const ticket: TicketRecordValue = {
      id,
      title: titleOf(trigger.text),
      decisionId: command.commandId,
      mandate,
      channels: trigger.channel === undefined ? [] : [trigger.channel],
      origin: { triggerId, triggerIds: [triggerId] },
      createdAt: at,
      updatedAt: at,
      revision: 1,
      ...(successorOf === undefined ? {} : { successorOf }),
      assignments: [initialAssignment],
      ...(trigger.workspaceDir === undefined ? {} : {
        execution: { name: 'workspace', directory: trigger.workspaceDir, assignment: assignmentId },
      }),
    }
    this.store.run(
      'INSERT INTO ticket (id, origin_trigger, successor_of, ended, outcome, outcome_by, revision, created_at, updated_at, value) VALUES (?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?)',
      id,
      triggerId,
      successorOf ?? null,
      ticket.revision,
      at,
      at,
      valueColumn(TicketRecord, 'ticket', ticket),
    )
    for (const thread of unique([trigger.thread, ...(trigger.threads ?? [])])) {
      this.store.run('INSERT INTO ticket_thread (thread, ticket_id) VALUES (?, ?)', thread, id)
    }

    // `§10.3`: initial pending assignment, initial queued delivery, launch effect, and accepted
    // outbox row all land in the same transaction as the ticket.
    this.store.run(
      `INSERT INTO assignment (id, ticket_id, attempt, state, report_state, lease_epoch, created_at, started_at, ended_at, value)
       VALUES (?, ?, 1, 'pending', NULL, 1, ?, NULL, NULL, ?)`,
      assignmentId,
      id,
      at,
      valueColumn(AssignmentRecord, 'assignment', initialAssignment),
    )

    const deliveryId = randomUUID()
    const initialDelivery: StoredDeliveryRecord = {
      id: deliveryId,
      ticketId: id,
      assignmentId,
      attempt: 1,
      seq: 1,
      state: 'queued',
      createdAt: at,
      text: trigger.text,
      triggerId,
    }
    this.store.run(
      'INSERT INTO delivery (id, ticket_id, assignment_id, attempt, seq, state, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      deliveryId,
      id,
      assignmentId,
      1,
      1,
      'queued',
      at,
      serializeDelivery(initialDelivery),
    )

    this.enqueueEffect('launch', launchEffectKey(assignmentId), {
      ticketId: id,
      assignmentId,
      attempt: 1,
    })

    this.enqueueOutbox({
      channel: trigger.channel?.source ?? trigger.source,
      externalId: `accepted:${id}`,
      ticketId: id,
      at,
      body: {
        kind: 'accepted',
        ticketId: id,
        triggerId,
        title: ticket.title,
      },
    })

    this.appendEvent({
      aggregateId: id,
      aggregate: 'ticket',
      from: 'open',
      to: 'open',
      reason: successorOf === undefined ? 'opened' : `opened:successor:${successorOf}`,
      revision: 1,
      at,
      command,
      value: deliveryContract === undefined ? {} : { deliveryContract },
    })
    return id
  }

  private deliveryRow(deliveryId: string): DeliveryRow {
    const row = this.store.one<DeliveryRow>(
      `SELECT id, ticket_id, assignment_id, attempt, seq, state, created_at, delivered_at, consumed_at, applied_at, value
         FROM delivery WHERE id = ?`,
      deliveryId,
    )
    if (row === undefined) throw new ApiError('not-found', `no delivery ${deliveryId}`)
    return row
  }

  private transitionFinding(
    finding: FindingRecordValue,
    to: FindingStatus,
    reason: string,
    at: string,
    command: CommandContext,
  ): FindingRecordValue {
    assertTransition(FINDING, finding.status, to)
    const next: FindingRecordValue = {
      ...finding,
      status: to,
      statusRevision: finding.statusRevision + 1,
      updatedAt: at,
    }
    this.store.run(
      'UPDATE finding SET status = ?, status_revision = ?, updated_at = ?, value = ? WHERE id = ?',
      next.status,
      next.statusRevision,
      at,
      valueColumn(FindingRecord, 'finding', next),
      next.id,
    )
    this.appendEvent({
      aggregateId: finding.id,
      aggregate: 'finding',
      from: finding.status,
      to,
      reason,
      revision: next.statusRevision,
      at,
      command,
    })
    return next
  }

  /** Cancel a launch effect for an ended assignment (`§10.6`). */
  private cancelLaunchEffect(assignmentId: string): void {
    const key = launchEffectKey(assignmentId)
    const row = this.store.one<{ state: EffectState; value: string }>(
      `SELECT state, value FROM effect WHERE kind = 'launch' AND key = ?`,
      key,
    )
    if (row === undefined || row.state === 'done' || row.state === 'cancelled') return
    if (row.state === 'running') {
      assertTransition(EFFECT, 'running', 'cancelled')
      const record = JSON.parse(row.value) as EffectRecordValue
      this.store.run(
        `UPDATE effect SET state = 'cancelled', value = ? WHERE kind = 'launch' AND key = ?`,
        JSON.stringify({ ...record, state: 'cancelled' }),
        key,
      )
      return
    }
    this.store.run(`DELETE FROM effect WHERE kind = 'launch' AND key = ?`, key)
  }

  /** Insert a pending outbound message into the `outbox` table (`§10.7`). */
  private enqueueOutbox(entry: {
    readonly channel: string
    readonly externalId: string
    readonly ticketId?: string
    readonly at: string
    readonly body: Record<string, unknown>
  }): void {
    const id = randomUUID()
    const record: OutboxRecordValue = {
      id,
      channel: entry.channel,
      externalId: entry.externalId,
      ...(entry.ticketId === undefined ? {} : { ticketId: entry.ticketId }),
      status: 'pending',
      attempts: 0,
      availableAt: entry.at,
      createdAt: entry.at,
      body: entry.body,
    }
    this.store.run(
      `INSERT INTO outbox (id, channel, external_id, ticket_id, status, attempts, available_at, created_at, value)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      id,
      record.channel,
      record.externalId,
      entry.ticketId ?? null,
      entry.at,
      entry.at,
      valueColumn(OutboxRecord, 'outbox', record),
    )
  }

  /** Resolve the source channel name for a ticket that has no explicit channel entry. */
  private originSourceOf(ticket: TicketRecordValue): string {
    const row = this.store.one<{ source: string }>(
      'SELECT source FROM trigger WHERE id = ?',
      ticket.origin.triggerId,
    )
    return row?.source ?? ticket.mandate.actor.source
  }

  private assignmentRow(assignmentId: string): {
    ticket: TicketRecordValue
    assignment: TicketRecordValue['assignments'][number]
    attempt: number
  } {
    const row = this.store.one<{ ticket_id: string; attempt: number }>(
      'SELECT ticket_id, attempt FROM assignment WHERE id = ?',
      assignmentId,
    )
    if (row === undefined) throw new ApiError('not-found', `no assignment ${assignmentId}`)
    const ticket = this.ticketRow(row.ticket_id)
    const assignment = ticket.assignments.find(candidate => candidate.id === assignmentId)
    if (assignment === undefined) {
      // The row exists but the ticket's projection forgot it — a drift the Watchdog would
      // report as `restart_inconsistent`, so report it here rather than inventing a record.
      throw new ApiError('internal', `assignment ${assignmentId} is missing from ticket ${row.ticket_id}`)
    }
    return { ticket, assignment, attempt: row.attempt }
  }

  private ticketRow(ticketId: string): TicketRecordValue {
    const row = this.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', ticketId)
    if (row === undefined) throw new ApiError('not-found', `no ticket ${ticketId}`)
    return TicketRecord.parse(JSON.parse(row.value)) as TicketRecordValue
  }

  private writeTicket(ticket: TicketRecordValue): void {
    const ended = ticket.ended === undefined ? 0 : 1
    const changed = this.store.run(
      'UPDATE ticket SET ended = ?, outcome = ?, outcome_by = ?, revision = ?, updated_at = ?, value = ? WHERE id = ?',
      ended,
      ticket.ended?.outcome ?? null,
      ticket.ended?.by ?? null,
      ticket.revision,
      ticket.updatedAt,
      valueColumn(TicketRecord, 'ticket', ticket),
      ticket.id,
    )
    if (changed !== 1) throw new ApiError('not-found', `no ticket ${ticket.id}`)
  }

  /**
   * Write one attempt to both places it lives.
   *
   * The `assignment` table is the index a query reads; the ticket's `assignments` array is
   * the history `ticketStage` reasons over. Both are written from one value inside one
   * transaction, so they cannot disagree about a fact that was never written twice.
   */
  private writeAssignment(
    ticket: TicketRecordValue,
    assignmentId: string,
    attempt: number,
    assignment: TicketRecordValue['assignments'][number],
    at: string,
  ): void {
    const columns = {
      state: assignment.state,
      report: assignment.report?.state ?? null,
      startedAt: assignment.startedAt ?? null,
      endedAt: assignment.endedAt ?? null,
    }
    this.store.run(
      `INSERT INTO assignment (id, ticket_id, attempt, state, report_state, lease_epoch, created_at, started_at, ended_at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, report_state = excluded.report_state,
         started_at = excluded.started_at, ended_at = excluded.ended_at, value = excluded.value`,
      assignmentId,
      ticket.id,
      attempt,
      columns.state,
      columns.report,
      assignment.leaseEpoch,
      assignment.createdAt,
      columns.startedAt,
      columns.endedAt,
      valueColumn(AssignmentRecord, 'assignment', assignment),
    )
    const history = ticket.assignments.filter(candidate => candidate.id !== assignmentId)
    const next: TicketRecordValue = {
      ...ticket,
      assignments: [...history, assignment],
      updatedAt: at,
      revision: ticket.revision + 1,
    }
    this.writeTicket(next)
  }

  private nextDeliverySeq(ticketId: string): number {
    const row = this.store.one<{ seq: number | null }>(
      'SELECT max(seq) AS seq FROM delivery WHERE ticket_id = ?',
      ticketId,
    )
    return (row?.seq ?? 0) + 1
  }

  private touchThread(thread: string, at: string): void {
    this.store.run(
      `INSERT INTO thread (key, created_at, last_at, value) VALUES (?, ?, ?, '{}')
       ON CONFLICT (key) DO UPDATE SET last_at = excluded.last_at`,
      thread,
      at,
      at,
    )
  }

  private dispositionOf(triggerId: string): DispositionRecord | undefined {
    const row = this.store.one<{ value: string }>('SELECT value FROM disposition WHERE trigger_id = ?', triggerId)
    return row === undefined ? undefined : (DispositionRecord.parse(JSON.parse(row.value)) as DispositionRecord)
  }

  private recordDisposition(
    triggerId: string,
    value: DispositionRecord['value'],
    ticketId: string | undefined,
    at: string,
  ): void {
    const record: DispositionRecord = { triggerId, value, ...(ticketId === undefined ? {} : { ticketId }), at }
    this.store.run(
      'INSERT INTO disposition (trigger_id, decision_id, at, value) VALUES (?, NULL, ?, ?)',
      triggerId,
      at,
      valueColumn(DispositionRecord, 'disposition', record),
    )
  }

  /**
   * Append one audit event.
   *
   * `aggregateSeq` is derived from the rows already committed for this aggregate rather
   * than carried by the caller: a caller that computed it would be a second writer of the
   * sequence, and the unique index would then reject the honest command.
   */
  private appendEvent(event: {
    aggregateId: string
    aggregate: string
    from: string
    to: string
    reason: string
    revision: number
    at: string
    command: CommandContext
    value?: Readonly<Record<string, unknown>>
  }): void {
    const row = this.store.one<{ seq: number | null }>(
      'SELECT max(aggregate_seq) AS seq FROM domain_event WHERE aggregate_id = ?',
      event.aggregateId,
    )
    const seq = (row?.seq ?? 0) + 1
    this.store.run(
      `INSERT INTO domain_event
         (event_id, aggregate_id, aggregate_seq, actor, command_id, causation_id, trace_id, from_state, to_state, reason, revision, at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      event.aggregateId,
      seq,
      JSON.stringify(event.command.actor),
      event.command.commandId,
      event.command.causationId,
      event.command.traceId,
      event.from,
      event.to,
      event.reason,
      event.revision,
      event.at,
      JSON.stringify({ aggregate: event.aggregate, ...event.value }),
    )
  }

  private iso(): string {
    return new Date(this.ports.now?.() ?? Date.now()).toISOString()
  }

  /**
   * Write an effect row and poke the loop after commit.
   *
   * The row is the durable half: a restart re-derives `availableAt` from `attempts` and the
   * `§9.3` formula, so a crash cannot make a retry fire early. The poke is only a latency
   * optimization and is allowed to fail.
   *
   * Merging with an existing row goes through {@link writeEffectRow} so the Engine and the
   * queue cannot disagree about what enqueuing the same key twice means.
   */
  protected enqueueEffect(kind: EffectKind, key: string, payload: Record<string, unknown>): void {
    writeEffectRow(this.store, kind, key, payload, this.ports.now?.() ?? Date.now())
    this.store.afterCommit(() => {
      this.ports.wake?.(kind)
    })
  }

  /** Re-queue a failed effect at its next backoff slot. */
  protected retryEffect(kind: EffectKind, key: string, attempts: number, error: string): number {
    const now = this.ports.now?.() ?? Date.now()
    const due = effectAvailableAt(kind, key, attempts, now)
    this.store.run(
      `UPDATE effect SET state = 'pending', attempts = ?, due = ?, error = ? WHERE kind = ? AND key = ?`,
      attempts,
      due,
      error,
      kind,
      key,
    )
    return due
  }

  private wake(kind: EffectKind): void {
    this.store.afterCommit(() => {
      this.ports.wake?.(kind)
    })
  }
}

/** Keep first occurrences, in order. */
function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * The part of an intake request a replay is compared against.
 *
 * Everything the caller sent, minus `at`: a legitimate resend happens later, and including the
 * arrival instant would make every retry look like a different request — which `§9.5` would
 * then answer with `conflict` instead of the first result.
 * @param trigger - the request as it arrived.
 * @returns the body the idempotency ledger hashes.
 */
function requestBody(trigger: TriggerInput): unknown {
  const { at: _arrival, ...body } = trigger
  return body
}

/**
 * The title a person sees in a list.
 *
 * One line, bounded, and never empty: a ticket with a blank title is unfindable, and a
 * ticket whose title is the whole message makes every list unreadable.
 */
function titleOf(text: string): string {
  const line = text.split(/\r?\n/u)[0]?.trim() ?? ''
  if (line === '') return '(no title)'
  return [...line].length <= 80 ? line : `${[...line].slice(0, 79).join('')}…`
}

/**
 * Validate core `DeliveryRecord` fields against the strict contract schema while preserving
 * optional delivery metadata (`triggerId`, `hostMessageId`, `checkpointRef`) used by queries
 * and `§10.5` delivery receipts.
 */
function serializeDelivery(record: StoredDeliveryRecord): string {
  const { triggerId, hostMessageId, checkpointRef, ...core } = record
  const validated = parseRecord(DeliveryRecord, 'delivery', core)
  return JSON.stringify({
    ...validated,
    ...(triggerId === undefined ? {} : { triggerId }),
    ...(hostMessageId === undefined ? {} : { hostMessageId }),
    ...(checkpointRef === undefined ? {} : { checkpointRef }),
  })
}

/**
 * Validate core `InterventionRecord` fields against the strict contract schema while preserving
 * optional `expectedLeaseEpoch` metadata when carried by a stored intervention row.
 */
function serializeIntervention(record: StoredInterventionRecord): string {
  const { expectedLeaseEpoch, expectedProcessIdentity, ...core } = record
  const validated = parseRecord(InterventionRecord, 'intervention', core)
  return JSON.stringify({
    ...validated,
    ...(expectedLeaseEpoch === undefined ? {} : { expectedLeaseEpoch }),
    ...(expectedProcessIdentity === undefined ? {} : { expectedProcessIdentity }),
  })
}

export type { TicketOutcome }
