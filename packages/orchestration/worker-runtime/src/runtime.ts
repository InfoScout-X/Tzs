/**
 * Worker runtime coordinator implementing the in-process {@link Executor} port (`§8.12`, `06 §2–§3`).
 *
 * Coordinates `Engine`, `Store`, `WorkerSlots`, `HealthBoard`, `WatchdogService`,
 * `BackgroundResourcePort`, and a pluggable {@link WorkerSessionAdapter}. Strictly respects the
 * single-writer invariant (`§2.3`): all domain state changes flow through `Engine` methods, while
 * background residuals are persisted honestly (`§8.5`, `§11.5`) and stall/orphan signals go to
 * `WatchdogService.observe()`.
 * @module @tzs/worker-runtime/runtime
 */

import { randomUUID } from 'node:crypto'
import {
  ApiError,
  AssignmentRecord,
  TicketRecord,
  toUtcInstant,
  workerSessionId,
  type AssignmentRecordValue,
  type DeliveryRecordValue,
  type DeliveryContract,
  type TicketRecordValue,
} from '@tzs/contracts'
import {
  EffectQueue,
  latestReport,
  readDeliveryContract,
  recover,
  recoveryOrder,
  residualsFrom,
  type CapacityRefusal,
  type CommandContext,
  type EffectHandlers,
  type EffectTask,
  type Engine,
  type Executor,
  type HealthBoard,
  type InputMarker,
  type PermissionLayers,
  type ReportPayload,
  type SlotRequest,
  type ToolSurface,
  type WatchdogService,
  type WorkerSlots,
} from '@tzs/core'
import type { DeliveryState, ReportState, Store } from '@tzs/orchestration-store'
import type { WorkerProcessRegistry } from './worker-process-registry.ts'
import {
  BACKGROUND_STOP_TIMEOUT_MS,
  persistResiduals,
  stopBackground,
  type BackgroundResourcePort,
  type StopBackgroundResult,
} from './background.ts'
import {
  buildWorkerToolSurface,
  type WorkerToolSurfaceOptions,
} from './preset.ts'

/** Lifecycle command kind emitted by {@link WorkerRuntime} into {@link Engine}. */
export type WorkerCommandAction =
  | 'assignmentStarted'
  | 'turnEnded'
  | 'deliveryDelivered'
  | 'deliveryConsumed'
  | 'deliveryApplied'
  | 'deliveryFailed'
  | 'assignmentInterrupted'
  | 'beginAttempt'

/** Metadata supplied to a {@link CommandFactory} when building a {@link CommandContext}. */
export interface WorkerCommandRequest {
  readonly action: WorkerCommandAction
  readonly ticketId: string
  readonly assignmentId?: string
  readonly deliveryId?: string
}

/** Factory producing traceable {@link CommandContext} envelopes for worker commands (`§7.6`). */
export type CommandFactory = (request: WorkerCommandRequest) => CommandContext

/** Queued input item delivered to a worker session at launch time. */
export interface WorkerInputItem {
  readonly id: string
  readonly seq: number
  readonly attempt: number
  readonly createdAt: string
  readonly text?: string
}

/** Context handed to {@link WorkerSessionAdapter.launchTurn} when starting an assignment. */
export interface LaunchTurnContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly attempt: number
  readonly leaseEpoch: number
  /** Deterministic worker session identifier (`worker-<ticketId>`). */
  readonly sessionId: string
  readonly ticket: TicketRecordValue
  readonly deliveryContract?: DeliveryContract
  /** Queued inputs waiting for this attempt, in ascending sequence order. */
  readonly inputs: readonly WorkerInputItem[]
  /** Physically trimmed tool names exposed to this worker (`06 §2`, `§9.1.2`). */
  readonly toolSurface: readonly string[]
  /** Tools that require approval and must not execute unattended. */
  readonly approvalRequiredTools?: readonly string[]
  /** Recovery continuation note when this attempt restarts after a crash (`§9.1.4`). */
  readonly recoveryNote?: string
  /** Optional progress tick for the Watchdog's `no_progress` measurement. */
  readonly onActivity?: () => void
  /** Optional real child-process facts once the adapter has spawned one. */
  readonly onProcess?: (process: WorkerProcessHandle) => void
}

/** Process facts a worker adapter reports after spawning or attaching to a real child. */
export interface WorkerProcessHandle {
  readonly pid: number
  /** `pid@start`-style identity; must change when the OS reuses the PID. */
  readonly processIdentity: string
  readonly mode?: 'process' | 'in-process'
}

/** Outcome returned by {@link WorkerSessionAdapter.launchTurn}. */
export interface WorkerTurnResult {
  readonly report: ReportState
  /** Operator-facing English summary of what the turn accomplished. */
  readonly summary: string
  /** Optional question for a person (disallowed when `report === 'ready'`). */
  readonly ask?: { readonly question: string; readonly triggerId?: string }
  /** Optional structured report payload. */
  readonly payload?: ReportPayload
}

/** Context handed to {@link WorkerSessionAdapter.steer} when delivering a follow-up input. */
export interface SteerContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly sessionId: string
  readonly inputId: string
  readonly seq: number
  readonly attempt: number
  readonly text: string
}

/** Delivery acknowledgement returned by {@link WorkerSessionAdapter.steer} (`§10.5`). */
export interface SteerReceipt {
  /** Receipt identifier assigned by the worker session host. */
  readonly hostMessageId: string
  /** Whether the worker claimed/consumed the input; defaults to `true`. */
  readonly consumed?: boolean
  /** Whether the worker reached a checkpoint applying the input; defaults to `true` when consumed. */
  readonly applied?: boolean
  /** Durable checkpoint reference recorded on `applied`; defaults to `checkpoint:<hostMessageId>`. */
  readonly checkpointRef?: string
}

/** Pluggable host session adapter operated by {@link WorkerRuntime}. */
/** Context handed to {@link WorkerSessionAdapter.requestStatus} on an approved status request. */
export interface WorkerStatusContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly sessionId: string
  readonly leaseEpoch: number
}

export interface WorkerSessionAdapter {
  /** Launch and run one worker turn for the assignment. */
  launchTurn(context: LaunchTurnContext): Promise<WorkerTurnResult>
  /** Inject a steer or follow-up input into a running or live worker session (`06 §3`). */
  steer(context: SteerContext): Promise<SteerReceipt>
  /** Cancel an in-flight turn for `sessionId` (`06 §3`). */
  cancelTurn(sessionId: string, ticketId: string): Promise<void>
  /** Check whether a live worker session exists for `sessionId` (`§9.1.4`, `§11.5`). */
  hasLiveSession(sessionId: string): Promise<boolean> | boolean
  /** Optional: answer an approved `request_status` intervention (`§8.8`). */
  requestStatus?(context: WorkerStatusContext): Promise<void> | void
}

/** Error thrown when {@link WorkerSlots} refuses to admit a worker due to `§9.4` capacity limits. */
export class WorkerCapacityError extends Error {
  /**
   * @param refusal - Capacity cap that rejected admission.
   * @param assignmentId - Assignment that could not be admitted.
   * @param ticketId - Owning ticket identifier.
   */
  constructor(
    readonly refusal: CapacityRefusal,
    readonly assignmentId: string,
    readonly ticketId: string,
  ) {
    super(`Worker slot refused for assignment ${assignmentId} on ticket ${ticketId}: ${refusal}`)
    this.name = 'WorkerCapacityError'
  }
}

/** Outcome of recovering one interrupted ticket during {@link WorkerRuntime.resumeInterrupted} (`§9.1.4`). */
export type RecoveryOutcome =
  | {
      readonly ticketId: string
      readonly interruptedAssignmentId: string
      readonly sessionId: string
      readonly action: 'resume'
      readonly queuedInputIds: readonly string[]
    }
  | {
      readonly ticketId: string
      readonly interruptedAssignmentId: string
      readonly sessionId: string
      readonly action: 'restart'
      readonly newAssignmentId: string
      readonly note: string
    }

/** Dependencies and options for {@link WorkerRuntime}. */
export interface WorkerRuntimeOptions {
  /** Single-writer orchestration engine (`§3.7`). */
  readonly engine: Engine
  /** Orchestration SQLite store (read-only for domain queries; writes residuals via `stopBackground`). */
  readonly store: Store
  /** Worker concurrency slot ledger (`§9.4`). */
  readonly slots: WorkerSlots
  /** Subsystem health board (`§8.11`). */
  readonly healthBoard: HealthBoard
  /** Persistent Watchdog service (`§8.12`). */
  readonly watchdog: WatchdogService
  /** Background resource reaping port (`06 §3`). */
  readonly background: BackgroundResourcePort
  /** Pluggable worker session adapter. */
  readonly adapter: WorkerSessionAdapter
  /** Optional durable effect queue used when enqueueing follow-up deliveries during recovery. */
  readonly effects?: EffectQueue
  /** Registered installation tools trimmed via {@link buildWorkerToolSurface}. */
  readonly availableTools?: ToolSurface
  /** Permission layers evaluated when trimming the worker tool surface (`§9.1.2`). */
  readonly permissionLayers?: PermissionLayers
  /** Optional extra tool surface trimming options. */
  readonly toolSurfaceOptions?: WorkerToolSurfaceOptions
  /** Background stop deadline in milliseconds; defaults to 10,000 ms (`06 §6`). */
  readonly backgroundStopTimeoutMs?: number
  /** Default command context factory; defaults to a `worker` principal factory. */
  readonly commandFactory?: CommandFactory
  /** Optional custom resolver for `WorkerSlots` request attributes (`origin`, `repo`, `human`). */
  readonly resolveSlotRequest?: (
    ticket: TicketRecordValue,
    assignment: AssignmentRecordValue,
  ) => Omit<SlotRequest, 'assignmentId'>
  /** Optional wall clock returning epoch milliseconds. */
  readonly now?: () => number
  /** Optional live process registry the Watchdog scans and an intervention re-checks. */
  readonly processes?: WorkerProcessRegistry
}

interface ActiveWorkerRun {
  readonly ticketId: string
  readonly assignmentId: string
  readonly attempt: number
  readonly leaseEpoch: number
  readonly sessionId: string
  stopping: boolean
}

interface StoredDeliveryRow {
  readonly id: string
  readonly ticket_id: string
  readonly assignment_id: string | null
  readonly attempt: number
  readonly seq: number
  readonly state: DeliveryState
  readonly created_at: string
  readonly value: string
}

interface StoredDeliveryJson extends DeliveryRecordValue {
  readonly triggerId?: string
}

const MISSING_SESSION_RECOVERY_NOTE =
  'The previous worker session is no longer available after the host restarted. Continue the work from what the ticket records; do not assume what that attempt had done.'

const MAX_STOP_RESULTS = 1_000

/**
 * Default {@link CommandFactory} issuing commands under the least-privilege `'worker'` principal.
 * @param request - Worker command metadata.
 * @returns Fresh {@link CommandContext} with UUID v4 trace/command identifiers.
 */
export function defaultWorkerCommandFactory(request: WorkerCommandRequest): CommandContext {
  const commandId = randomUUID()
  return {
    commandId,
    traceId: randomUUID(),
    causationId: commandId,
    actor: {
      source: 'system',
      id: `worker-runtime:${request.action}`,
    },
    principal: 'worker',
  }
}

/**
 * Worker runtime implementing {@link Executor} (`§8.12`, `06 §2–§3`).
 *
 * Enforces {@link WorkerSlots}, physically trims the worker tool surface, runs worker turns
 * through {@link WorkerSessionAdapter}, records delivery evidence via {@link Engine}, reaps
 * background resources via {@link stopBackground}, and performs `§9.1.4` crash recovery.
 */
export class WorkerRuntime implements Executor {
  private readonly engine: Engine
  private readonly store: Store
  private readonly slots: WorkerSlots
  private readonly healthBoard: HealthBoard
  private readonly watchdog: WatchdogService
  private readonly background: BackgroundResourcePort
  private readonly adapter: WorkerSessionAdapter
  private readonly effects: EffectQueue
  private readonly availableTools: ToolSurface
  private readonly permissionLayers: PermissionLayers
  private readonly toolSurfaceOptions: WorkerToolSurfaceOptions
  private readonly backgroundStopTimeoutMs: number
  private readonly commandFactory: CommandFactory
  private readonly resolveSlotRequest:
    | ((ticket: TicketRecordValue, assignment: AssignmentRecordValue) => Omit<SlotRequest, 'assignmentId'>)
    | undefined
  private readonly now: () => number
  private readonly processes: WorkerProcessRegistry | undefined

  private readonly activeRuns = new Map<string, ActiveWorkerRun>()
  private readonly pendingRecoveryNotes = new Map<string, string>()
  private readonly lastStopResults = new Map<string, StopBackgroundResult>()

  /**
   * @param options - Core orchestration dependencies and pluggable worker adapters.
   */
  constructor(options: WorkerRuntimeOptions) {
    this.engine = options.engine
    this.store = options.store
    this.slots = options.slots
    this.healthBoard = options.healthBoard
    this.watchdog = options.watchdog
    this.background = options.background
    this.adapter = options.adapter
    this.now = options.now ?? Date.now
    this.effects = options.effects ?? new EffectQueue(options.store, {}, { now: this.now })
    this.availableTools = options.availableTools ?? []
    this.permissionLayers = options.permissionLayers ?? {}
    this.toolSurfaceOptions = options.toolSurfaceOptions ?? {}
    this.backgroundStopTimeoutMs = options.backgroundStopTimeoutMs ?? BACKGROUND_STOP_TIMEOUT_MS
    this.commandFactory = options.commandFactory ?? defaultWorkerCommandFactory
    this.resolveSlotRequest = options.resolveSlotRequest
    this.processes = options.processes
  }

  /**
   * Launch and execute an assignment under {@link WorkerSlots} concurrency limits (`§8.12`, `§9.4`).
   *
   * Acquires a slot, computes `worker-<ticketId>`, reports `engine.assignmentStarted()`, runs the
   * adapter turn, reports `engine.turnEnded()`, reaps background resources via {@link stopBackground},
   * and always releases the slot in `finally`.
   * @param assignment - Assignment record to start.
   * @throws WorkerCapacityError when `WorkerSlots` refuses admission.
   */
  async start(assignment: AssignmentRecordValue): Promise<void> {
    await this.startWithFactory(assignment, this.commandFactory)
  }

  /**
   * Deliver a queued steer or follow-up input to the worker session for `ticketId` (`§8.12`, `§10.5`).
   *
   * Records `markDeliveryDelivered`, `markDeliveryConsumed`, and `markDeliveryApplied` on success,
   * or calls `engine.deliveryFailed()` and reports a degraded health entry on error (`§10.3`).
   * @param ticketId - Ticket owning the queued input.
   * @param inputId - Delivery row identifier to deliver.
   */
  async deliver(ticketId: string, inputId: string): Promise<void> {
    await this.deliverWithFactory(ticketId, inputId, this.commandFactory)
  }

  /**
   * Cancel the active turn for `ticketId` and reap background resources (`§2.3`, `§8.5`, `§8.12`).
   *
   * Never fabricates convergence: any cancel failure, arm error, or stubborn resource is persisted
   * in the `residual` table and reported to `HealthBoard`.
   * @param ticketId - Ticket whose worker is being stopped.
   */
  async stop(ticketId: string): Promise<void> {
    await this.stopAndReap(ticketId)
  }

  /**
   * Cancel the live turn for `ticketId`, run {@link stopBackground}, and return the honest
   * convergence report (`§2.3`, `§8.5`, `§11.5`).
   * @param ticketId - Ticket whose worker is being stopped.
   * @returns Convergence verdict, persisted residuals, and arm errors.
   */
  async stopAndReap(ticketId: string): Promise<StopBackgroundResult> {
    const active = this.activeRuns.get(ticketId)
    if (active !== undefined) {
      active.stopping = true
    }

    const sessionId = workerSessionId(ticketId)
    let cancelErrorMessage: string | undefined
    try {
      await this.adapter.cancelTurn(sessionId, ticketId)
    } catch (error) {
      cancelErrorMessage = error instanceof Error ? error.message : String(error)
    }

    const watchdogContext = this.resolveWatchdogContext(ticketId, active)
    const bgResult = await stopBackground({
      ticketId,
      port: this.background,
      store: this.store,
      healthBoard: this.healthBoard,
      timeoutMs: this.backgroundStopTimeoutMs,
      now: this.now,
      ...(watchdogContext === undefined ? {} : { watchdogContext }),
    })

    if (cancelErrorMessage === undefined) {
      this.recordStopResult(ticketId, bgResult)
      return bgResult
    }

    const at = toUtcInstant(new Date(this.now()).toISOString())
    const cancelResiduals = residualsFrom(
      [
        {
          resourceRef: `session:${sessionId}`,
          state: 'unreachable',
          observedState: `cancelTurn failed: ${cancelErrorMessage}`,
        },
      ],
      at,
    )
    persistResiduals(this.store, cancelResiduals)
    const combinedResiduals = [...bgResult.residuals, ...cancelResiduals]
    this.healthBoard.report(
      'worker-background',
      'degraded',
      `Failed to cancel worker turn for session ${sessionId}: ${cancelErrorMessage}`,
      at,
    )
    if (watchdogContext !== undefined) {
      this.watchdog.observe({
        assignmentId: watchdogContext.assignmentId,
        ticketId,
        leaseEpoch: watchdogContext.leaseEpoch,
        observedAt: at,
        signals: [
          {
            kind: 'orphaned_tree',
            severity: 'critical',
            evidence: {
              ref: `session:cancel-failed/${sessionId}`,
              sessionId,
              error: cancelErrorMessage,
            },
          },
        ],
      })
    }

    const combined: StopBackgroundResult = {
      converged: false,
      residuals: combinedResiduals,
      errors: bgResult.errors,
    }
    this.recordStopResult(ticketId, combined)
    return combined
  }

  /**
   * Recover all tickets that were left with `running` assignments after a host crash (`§9.1.4`).
   *
   * Processes interrupted tickets in {@link recoveryOrder} (oldest first to prevent starvation),
   * reports `engine.assignmentInterrupted()`, evaluates {@link recover}, and either keeps the
   * live worker session and queues remaining inputs or begins a new attempt with a recovery note.
   * @param commandFactory - Optional command factory override for recovery Engine calls.
   * @returns Ordered list of recovery actions taken.
   */
  async resumeInterrupted(commandFactory: CommandFactory = this.commandFactory): Promise<readonly RecoveryOutcome[]> {
    const rows = this.store.all<{ value: string }>(
      `SELECT DISTINCT t.value
         FROM ticket t
         JOIN assignment a ON a.ticket_id = t.id
        WHERE a.state = 'running' AND t.ended = 0`,
    )
    const interruptedTickets = rows.map(row => TicketRecord.parse(JSON.parse(row.value)) as TicketRecordValue)
    const ordered = recoveryOrder(interruptedTickets)
    const outcomes: RecoveryOutcome[] = []

    for (const ticket of ordered) {
      const running = ticket.assignments.findLast(assignment => assignment.state === 'running')
      if (running === undefined) continue

      const deliveries = this.readTicketDeliveries(ticket.id)
      const markers = this.buildInputMarkers(ticket.id, deliveries)

      this.engine.assignmentInterrupted(
        running.id,
        commandFactory({
          action: 'assignmentInterrupted',
          ticketId: ticket.id,
          assignmentId: running.id,
        }),
      )

      const refreshed = this.engine.ticket(ticket.id)
      const decision = recover(refreshed, markers)
      const sessionId = workerSessionId(ticket.id)
      const hasLiveSession = await this.adapter.hasLiveSession(sessionId)

      if (decision.action === 'resume' && hasLiveSession) {
        const report = latestReport(refreshed)
        const reportAt = report?.at
        const remainingDeliveries = deliveries.filter(
          row =>
            row.state === 'queued'
            && (reportAt === undefined || row.created_at > reportAt),
        )
        const queuedInputIds: string[] = []
        for (const delivery of remainingDeliveries) {
          this.effects.enqueue('delivery', `delivery:${ticket.id}:${delivery.id}`, {
            ticketId: ticket.id,
            inputId: delivery.id,
            deliveryId: delivery.id,
          })
          queuedInputIds.push(delivery.id)
        }
        outcomes.push({
          ticketId: ticket.id,
          interruptedAssignmentId: running.id,
          sessionId,
          action: 'resume',
          queuedInputIds,
        })
        continue
      }

      const note = decision.action === 'restart' ? decision.note : MISSING_SESSION_RECOVERY_NOTE
      const newAssignmentId = this.engine.beginAttempt(
        ticket.id,
        commandFactory({
          action: 'beginAttempt',
          ticketId: ticket.id,
        }),
      )
      this.pendingRecoveryNotes.set(newAssignmentId, note)

      outcomes.push({
        ticketId: ticket.id,
        interruptedAssignmentId: running.id,
        sessionId,
        action: 'restart',
        newAssignmentId,
        note,
      })
    }

    return outcomes
  }

  /**
   * Build `launch` and `delivery` {@link EffectHandlers} ready to wire into `@tzs/core`
   * `EffectQueue` or `@tzs/api` `startHost` (`§8.12`, `§10.6`).
   * @param commandFactory - Optional command factory override used by the effect handlers.
   * @returns Durable effect handlers for `launch` and `delivery`.
   */
  createEffectHandlers(commandFactory: CommandFactory = this.commandFactory): EffectHandlers {
    return {
      launch: async (task: EffectTask): Promise<void> => {
        const assignmentId = readStringPayload(task.payload, 'assignmentId')
        if (assignmentId === undefined) {
          throw new ApiError('invalid-params', `launch effect ${task.key} is missing string payload.assignmentId`)
        }
        const row = this.store.one<{ value: string }>(
          'SELECT value FROM assignment WHERE id = ?',
          assignmentId,
        )
        if (row === undefined) return
        const assignment = AssignmentRecord.parse(JSON.parse(row.value)) as AssignmentRecordValue
        if (assignment.state === 'ended') return
        const recoveryNote = readStringPayload(task.payload, 'recoveryNote')
        if (recoveryNote !== undefined) {
          this.pendingRecoveryNotes.set(assignment.id, recoveryNote)
        }
        let admitted = false
        const run = this.startWithFactory(assignment, commandFactory, () => {
          admitted = true
        })
        if (!admitted) {
          await run
          return
        }
        // `launchTurn` lives for the whole turn. Detach it so the effect queue can admit
        // the remaining workers and the pass loop is never held by one long-running child.
        void run.catch((error: unknown) => {
          this.healthBoard.report(
            'worker',
            'degraded',
            `launch failed for ${assignment.id}: ${error instanceof Error ? error.message : String(error)}`,
            new Date(this.now()).toISOString(),
          )
        })
      },
      delivery: async (task: EffectTask): Promise<void> => {
        const ticketId = readStringPayload(task.payload, 'ticketId')
        const inputId =
          readStringPayload(task.payload, 'inputId')
          ?? readStringPayload(task.payload, 'deliveryId')
        if (ticketId === undefined || inputId === undefined) {
          throw new ApiError(
            'invalid-params',
            `delivery effect ${task.key} requires string payload.ticketId and payload.inputId`,
          )
        }
        await this.deliverWithFactory(ticketId, inputId, commandFactory)
      },
    }
  }

  /**
   * Inspect the most recent {@link StopBackgroundResult} observed for `ticketId`, if any.
   * @param ticketId - Ticket identifier.
   * @returns The last background stop result, or `undefined` if never stopped.
   */
  lastStopResult(ticketId: string): StopBackgroundResult | undefined {
    return this.lastStopResults.get(ticketId)
  }

  private recordStopResult(ticketId: string, result: StopBackgroundResult): void {
    if (this.lastStopResults.has(ticketId)) {
      this.lastStopResults.delete(ticketId)
    } else if (this.lastStopResults.size >= MAX_STOP_RESULTS) {
      const oldest = this.lastStopResults.keys().next().value
      if (oldest !== undefined) {
        this.lastStopResults.delete(oldest)
      }
    }
    this.lastStopResults.set(ticketId, result)
  }

  /**
   * Interrupt the live turn owned by `assignmentId` at `leaseEpoch` (`§8.8`).
   *
   * This is the only destructive control an approved Watchdog intervention may reach: it marks
   * the run stopping and asks the adapter to cancel its own session. It never signals a PID.
   * @param assignmentId - Assignment the intervention was approved for.
   * @param leaseEpoch - Lease the finding observed; a newer lease is refused.
   * @returns The session and ticket the cancel was sent to.
   * @throws ApiError `lease-epoch-mismatch` when the live run no longer matches.
   */
  interrupt(assignmentId: string, leaseEpoch: number): { readonly sessionId: string; readonly ticketId: string } {
    const run = [...this.activeRuns.values()].find(candidate => candidate.assignmentId === assignmentId)
    if (run === undefined) {
      throw new ApiError('watchdog-action-failed', `assignment ${assignmentId} is not running here`)
    }
    if (run.leaseEpoch !== leaseEpoch) {
      throw new ApiError(
        'lease-epoch-mismatch',
        `assignment ${assignmentId} runs lease ${String(run.leaseEpoch)} != ${String(leaseEpoch)}`,
      )
    }
    run.stopping = true
    void this.adapter.cancelTurn(run.sessionId, run.ticketId).catch((error: unknown) => {
      this.healthBoard.report(
        'worker',
        'degraded',
        `cancel failed for ${assignmentId}: ${error instanceof Error ? error.message : String(error)}`,
        new Date(this.now()).toISOString(),
      )
    })
    return { sessionId: run.sessionId, ticketId: run.ticketId }
  }

  /** Ask the adapter for a status report when it supports one; the cancel path is separate. */
  requestStatus(
    assignmentId: string,
    leaseEpoch: number,
  ): { readonly sessionId: string; readonly ticketId: string; readonly dispatched: boolean } {
    const run = [...this.activeRuns.values()].find(candidate => candidate.assignmentId === assignmentId)
    if (run === undefined) {
      throw new ApiError('watchdog-action-failed', `assignment ${assignmentId} is not running here`)
    }
    if (run.leaseEpoch !== leaseEpoch) {
      throw new ApiError(
        'lease-epoch-mismatch',
        `assignment ${assignmentId} runs lease ${String(run.leaseEpoch)} != ${String(leaseEpoch)}`,
      )
    }
    const dispatch = this.adapter.requestStatus
    if (dispatch === undefined) {
      return { sessionId: run.sessionId, ticketId: run.ticketId, dispatched: false }
    }
    void Promise.resolve(dispatch.call(this.adapter, {
      ticketId: run.ticketId,
      assignmentId: run.assignmentId,
      sessionId: run.sessionId,
      leaseEpoch: run.leaseEpoch,
    })).catch((error: unknown) => {
      this.healthBoard.report(
        'worker',
        'degraded',
        `status request failed for ${assignmentId}: ${error instanceof Error ? error.message : String(error)}`,
        new Date(this.now()).toISOString(),
      )
    })
    return { sessionId: run.sessionId, ticketId: run.ticketId, dispatched: true }
  }

  /**
   * Read a pending recovery note queued for an upcoming assignment, if any.
   * @param assignmentId - Pending assignment identifier.
   * @returns Recovery note string or `undefined`.
   */
  recoveryNoteFor(assignmentId: string): string | undefined {
    return this.pendingRecoveryNotes.get(assignmentId)
  }

  // ---------------------------------------------------------------- internals

  private async startWithFactory(
    assignment: AssignmentRecordValue,
    commandFactory: CommandFactory,
    onAdmitted?: () => void,
  ): Promise<void> {
    const owner = this.store.one<{ ticket_id: string }>(
      'SELECT ticket_id FROM assignment WHERE id = ?',
      assignment.id,
    )
    if (owner === undefined) {
      throw new ApiError('not-found', `No assignment ${assignment.id}`)
    }
    const ticketId = owner.ticket_id
    const ticket = this.engine.ticket(ticketId)
    if (ticket.ended !== undefined) return

    const latestRecord = ticket.assignments.find(candidate => candidate.id === assignment.id)
    if (latestRecord === undefined || latestRecord.state === 'ended') return

    const pendingOthers =
      this.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM assignment WHERE state = 'pending' AND id <> ?`,
        assignment.id,
      )?.n ?? 0
    this.slots.setQueueDepth(pendingOthers)

    const slotMeta = this.resolveSlotMeta(ticket, latestRecord)
    const outcome = this.slots.admit({
      assignmentId: assignment.id,
      leaseEpoch: latestRecord.leaseEpoch,
      ...slotMeta,
    })
    if (!outcome.admitted) {
      throw new WorkerCapacityError(outcome.refusal, assignment.id, ticketId)
    }
    onAdmitted?.()

    const sessionId = workerSessionId(ticketId)
    const runState: ActiveWorkerRun = {
      ticketId,
      assignmentId: assignment.id,
      attempt: latestRecord.attempt,
      leaseEpoch: latestRecord.leaseEpoch,
      sessionId,
      stopping: false,
    }
    this.activeRuns.set(ticketId, runState)
    this.processes?.register({
      assignmentId: assignment.id,
      ticketId,
      leaseEpoch: latestRecord.leaseEpoch,
      mode: 'in-process',
      processIdentity: `host:${String(process.pid)}`,
      lastActivityAtMs: this.now(),
    })

    try {
      if (latestRecord.state === 'pending') {
        this.engine.assignmentStarted(
          assignment.id,
          commandFactory({
            action: 'assignmentStarted',
            ticketId,
            assignmentId: assignment.id,
          }),
        )
      }

      const recoveryNote = this.pendingRecoveryNotes.get(assignment.id)
      if (recoveryNote !== undefined) {
        this.pendingRecoveryNotes.delete(assignment.id)
      }

      const surface = buildWorkerToolSurface(
        this.availableTools,
        this.permissionLayers,
        this.toolSurfaceOptions,
      )
      const inputs = this.readQueuedInputsForAttempt(ticketId, latestRecord.attempt)
      const freshTicket = this.engine.ticket(ticketId)

      let turnResult: WorkerTurnResult | undefined
      let turnError: unknown
      try {
        const deliveryContract = readDeliveryContract(this.store, ticketId)
        turnResult = await this.adapter.launchTurn({
          ticketId,
          assignmentId: assignment.id,
          attempt: latestRecord.attempt,
          leaseEpoch: latestRecord.leaseEpoch,
          sessionId,
          ticket: freshTicket,
          ...(deliveryContract === undefined ? {} : { deliveryContract }),
          inputs,
          toolSurface: surface.tools,
          approvalRequiredTools: surface.askRequired,
          ...(recoveryNote === undefined ? {} : { recoveryNote }),
          onActivity: () => {
            this.processes?.touch(assignment.id, this.now())
          },
          onProcess: handle => {
            this.processes?.attach(assignment.id, handle)
          },
        })
      } catch (error) {
        turnError = error
      }

      const currentState = this.store.one<{ state: string }>(
        'SELECT state FROM assignment WHERE id = ?',
        assignment.id,
      )?.state

      if (currentState === 'running') {
        if (turnResult !== undefined) {
          this.engine.turnEnded(
            assignment.id,
            turnResult.report,
            turnResult.summary,
            commandFactory({
              action: 'turnEnded',
              ticketId,
              assignmentId: assignment.id,
            }),
            turnResult.ask,
            {
              leaseEpoch: latestRecord.leaseEpoch,
              ...(turnResult.payload?.delivery === undefined ? {} : { payload: turnResult.payload.delivery }),
            },
          )
        } else if (!runState.stopping) {
          const message = turnError instanceof Error ? turnError.message : String(turnError)
          this.engine.turnEnded(
            assignment.id,
            'failed',
            `Worker turn failed: ${message}`,
            commandFactory({
              action: 'turnEnded',
              ticketId,
              assignmentId: assignment.id,
            }),
          )
        }
      }

      const stopResult = await stopBackground({
        ticketId,
        port: this.background,
        store: this.store,
        healthBoard: this.healthBoard,
        timeoutMs: this.backgroundStopTimeoutMs,
        now: this.now,
        watchdogContext: {
          watchdog: this.watchdog,
          assignmentId: assignment.id,
          leaseEpoch: latestRecord.leaseEpoch,
        },
      })
      this.recordStopResult(ticketId, stopResult)
    } finally {
      if (this.activeRuns.get(ticketId)?.assignmentId === assignment.id) {
        this.activeRuns.delete(ticketId)
      }
      this.processes?.unregister(assignment.id, latestRecord.leaseEpoch)
      this.slots.release(assignment.id, latestRecord.leaseEpoch)
    }
  }

  private async deliverWithFactory(
    ticketId: string,
    inputId: string,
    commandFactory: CommandFactory,
  ): Promise<void> {
    const row = this.store.one<StoredDeliveryRow>(
      `SELECT id, ticket_id, assignment_id, attempt, seq, state, created_at, value
         FROM delivery WHERE id = ?`,
      inputId,
    )
    if (row === undefined || row.ticket_id !== ticketId) {
      throw new ApiError('not-found', `No delivery ${inputId} for ticket ${ticketId}`)
    }
    if (row.state !== 'queued') return

    const ticket = this.engine.ticket(ticketId)
    const active = this.activeRuns.get(ticketId)
    const targetAssignment =
      active?.assignmentId
      ?? row.assignment_id
      ?? ticket.assignments.findLast(candidate => candidate.state !== 'ended')?.id
      ?? ticket.assignments.at(-1)?.id
    if (targetAssignment === undefined) {
      throw new ApiError('not-found', `Ticket ${ticketId} has no assignment for delivery ${inputId}`)
    }

    const parsed = JSON.parse(row.value) as StoredDeliveryJson
    const sessionId = workerSessionId(ticketId)

    try {
      const receipt = await this.adapter.steer({
        ticketId,
        assignmentId: targetAssignment,
        sessionId,
        inputId,
        seq: row.seq,
        attempt: row.attempt,
        text: parsed.text ?? '',
      })

      this.engine.markDeliveryDelivered(
        inputId,
        receipt.hostMessageId,
        commandFactory({
          action: 'deliveryDelivered',
          ticketId,
          assignmentId: targetAssignment,
          deliveryId: inputId,
        }),
      )

      if (receipt.consumed !== false) {
        this.engine.markDeliveryConsumed(
          inputId,
          commandFactory({
            action: 'deliveryConsumed',
            ticketId,
            assignmentId: targetAssignment,
            deliveryId: inputId,
          }),
        )

        if (receipt.applied !== false) {
          const checkpointRef = receipt.checkpointRef ?? `checkpoint:${receipt.hostMessageId}`
          this.engine.markDeliveryApplied(
            inputId,
            checkpointRef,
            commandFactory({
              action: 'deliveryApplied',
              ticketId,
              assignmentId: targetAssignment,
              deliveryId: inputId,
            }),
          )
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.engine.deliveryFailed(
        targetAssignment,
        message,
        commandFactory({
          action: 'deliveryFailed',
          ticketId,
          assignmentId: targetAssignment,
          deliveryId: inputId,
        }),
      )
      this.healthBoard.report(
        'worker-delivery',
        'degraded',
        `Delivery ${inputId} for ticket ${ticketId} failed: ${message}`,
      )
    }
  }

  private resolveSlotMeta(
    ticket: TicketRecordValue,
    assignment: AssignmentRecordValue,
  ): Omit<SlotRequest, 'assignmentId'> {
    if (this.resolveSlotRequest !== undefined) {
      return this.resolveSlotRequest(ticket, assignment)
    }
    const triggerRow = this.store.one<{ source: string; thread: string; human: number; value: string }>(
      'SELECT source, thread, human, value FROM trigger WHERE id = ?',
      ticket.origin.triggerId,
    )
    const metadata = triggerRow === undefined ? undefined : (JSON.parse(triggerRow.value) as { meta?: { workerRepo?: unknown; workerOrigin?: unknown } }).meta
    const origin =
      triggerRow !== undefined
        ? (triggerRow.source === 'local' && triggerRow.human === 0 && typeof metadata?.workerOrigin === 'string'
          ? metadata.workerOrigin : `${triggerRow.source}:${triggerRow.thread}`)
        : `${ticket.mandate.actor.source}:${ticket.mandate.actor.id}`
    // Only use a quota key attached by a workspace-binding route. Legacy and
    // non-Git workspaces fall back to the validated execution directory.
    const key = metadata?.workerRepo
    const repo = ticket.execution === undefined ? undefined : typeof key === 'string' ? key : ticket.execution.directory
    return {
      origin,
      ...(repo === undefined ? {} : { repo }),
      human: triggerRow !== undefined ? triggerRow.human === 1 : false,
    }
  }

  private resolveWatchdogContext(
    ticketId: string,
    active: ActiveWorkerRun | undefined,
  ): { readonly watchdog: WatchdogService; readonly assignmentId: string; readonly leaseEpoch: number } | undefined {
    if (active !== undefined) {
      return {
        watchdog: this.watchdog,
        assignmentId: active.assignmentId,
        leaseEpoch: active.leaseEpoch,
      }
    }
    const latest = this.store.one<{ id: string; lease_epoch: number }>(
      'SELECT id, lease_epoch FROM assignment WHERE ticket_id = ? ORDER BY attempt DESC LIMIT 1',
      ticketId,
    )
    if (latest === undefined) return undefined
    return {
      watchdog: this.watchdog,
      assignmentId: latest.id,
      leaseEpoch: latest.lease_epoch,
    }
  }

  private readQueuedInputsForAttempt(ticketId: string, attempt: number): WorkerInputItem[] {
    const rows = this.store.all<StoredDeliveryRow>(
      `SELECT id, ticket_id, assignment_id, attempt, seq, state, created_at, value
         FROM delivery
        WHERE ticket_id = ? AND attempt <= ? AND state = 'queued'
        ORDER BY seq ASC`,
      ticketId,
      attempt,
    )
    return rows.map(row => {
      const record = JSON.parse(row.value) as StoredDeliveryJson
      return {
        id: row.id,
        seq: row.seq,
        attempt: row.attempt,
        createdAt: row.created_at,
        ...(record.text === undefined ? {} : { text: record.text }),
      }
    })
  }

  private readTicketDeliveries(ticketId: string): StoredDeliveryRow[] {
    return this.store.all<StoredDeliveryRow>(
      `SELECT id, ticket_id, assignment_id, attempt, seq, state, created_at, value
         FROM delivery
        WHERE ticket_id = ?
        ORDER BY seq ASC`,
      ticketId,
    )
  }

  private buildInputMarkers(ticketId: string, deliveries: readonly StoredDeliveryRow[]): InputMarker[] {
    const humanTriggerIds = new Set(
      this.store
        .all<{ id: string }>(
          `SELECT t.id AS id FROM trigger t WHERE t.human = 1 AND t.id IN (
             SELECT json_extract(d.value, '$.triggerId') FROM delivery d WHERE d.ticket_id = ?
           )`,
          ticketId,
        )
        .map(row => row.id),
    )

    return deliveries.map(row => {
      const record = JSON.parse(row.value) as StoredDeliveryJson
      return {
        at: row.created_at,
        human: record.triggerId === undefined ? true : humanTriggerIds.has(record.triggerId),
        reachedWorker: row.state === 'delivered' || row.state === 'consumed' || row.state === 'applied',
      }
    })
  }
}

function readStringPayload(payload: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}
