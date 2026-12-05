/** Host timer over standalone tasks; target Session activation is a delivery operation. */
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@tzs/llm'
import { brandString } from '@tzs/brand'
import type { SessionId as SessionIdType } from '@tzs/session/types'
import type { Context } from '@tzs/cordis'
import type { Agent } from '@tzs/agent'
import { SessionPersistenceNotFoundError } from '@tzs/session-persistence'
import { RemoteError } from '@tzs/typert-protocol'
import type {} from '@tzs/session-title'
import type {} from '@tzs/workspace'
import {
  isRecurringScheduleRecord, MIN_EVERY_INTERVAL_SECONDS, renderRecurringReminderBatchFraming, renderReminderFraming,
  resolveRecurringOccurrence, type RecurringOccurrence,
} from './domain.ts'
import { formatScheduleLocalTime } from './domain.ts'
import { appendDelivery } from './delivery-history.ts'
import { boundedRunError, findRun, interruptedRuns, runNowRequestKey, scheduledRunKey } from './runs.ts'
import type { ScheduleTask } from './storage.ts'
import type {
  DeliveryRetentionBounds, ScheduleDeliveryReceipt, ScheduleId, ScheduleRunRecord, ScheduleSessionCreateSpec,
} from './types.ts'

/** Durable run ledger the runtime writes through; the service owns storage and retention. */
export interface ScheduleRunLedger {
  /** Every retained run of one task. */
  read(scheduleId: ScheduleId): Promise<ScheduleRunRecord[]>
  /** Store one run and apply retention. */
  write(run: ScheduleRunRecord): Promise<void>
  /** Close an interrupted or in-flight run only while it is still non-terminal. */
  closeIfActive(runId: string, patch: Partial<ScheduleRunRecord>): Promise<ScheduleRunRecord | undefined>
}

/** Largest delay Node timers represent without clamping. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Fixed per-task delivery floor interval, timed or manual, of a target other than `new`; it matches the shortest recurrence spacing. */
export const MIN_DELIVERY_INTERVAL_MS = MIN_EVERY_INTERVAL_SECONDS * 1_000

/** Resolved deployment limits of one runtime. */
export interface ScheduleRuntimeLimits {
  /** Retention window and record cap applied on each delivery commit. */
  readonly retention: DeliveryRetentionBounds
  /** Delivery floor interval of one task whose every delivery creates a Session. */
  readonly newSessionIntervalMs: number
}

/** Target Session of one delivery and its live Agent. */
interface DeliveryTarget {
  readonly sessionId: SessionIdType
  readonly agent: Agent
}

/** Message identity, acknowledgment time, and, while a delivered task holds its slot, Agent activity of one enqueued reminder. */
interface SentReminder {
  readonly messageId: ScheduleDeliveryReceipt['messageId']
  readonly deliveredAt: string
  readonly execution: Promise<void> | undefined
}

/**
 * Return the Session whose due recurring tasks share one message.
 * @param task - Due task.
 * @returns Target Session of a recurring `session` task, or undefined for a task delivered alone.
 */
function batchSessionOf(task: ScheduleTask): SessionIdType | undefined {
  const { target, record } = task
  return target.kind === 'session' && isRecurringScheduleRecord(record)
    ? target.sessionId
    : undefined
}

/**
 * Advance a task past an occurrence the Host was not running for, without delivering it.
 * @param task - Task whose stored occurrence is at or before the Host start time.
 * @param now - Host start time in epoch milliseconds.
 * @returns The task at its next occurrence, or ended when the rule has none.
 */
function advanceMissed(task: ScheduleTask, now: number): ScheduleTask {
  const occurrence: RecurringOccurrence = isRecurringScheduleRecord(task.record)
    ? resolveRecurringOccurrence(task.record, now)
    : { occurrenceAt: task.record.scheduledAt }
  return {
    ...task,
    record: { ...task.record, scheduledAt: occurrence.nextScheduledAt ?? occurrence.occurrenceAt },
    status: occurrence.nextScheduledAt === undefined ? 'ended' : 'active',
    updatedAt: new Date(Math.max(now, task.updatedAt === undefined ? now : Date.parse(task.updatedAt) + 1)).toISOString(),
  }
}

/** Owns at most one timer across recomputations; delivery and management share the serialized operation. */
export class ScheduleRuntime {
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private readonly executing = new Set<ScheduleId>()
  private stopping = false
  private requested = false
  /** Host start time; an occurrence at or before it was missed while the Host was down. */
  private readonly startedAt = Date.now()
  private reconciled = false

  /**
   * @param ctx - Host services used to resume and enqueue.
   * @param tasks - Current durable tasks.
   * @param transact - Serialize delivery against management writes.
   * @param commit - Persist one task value and publish its change; delivery commits status, target, and receipt together.
   * @param changed - Publish a change that has no task write, such as an execution reaching whole-agent idle.
   * @param limits - Resolved retention and new-Session admission limits.
   * @param resolveAgent - Host fallback after embedding activation handlers delegate.
   */
  constructor(
    private readonly ctx: Context,
    private readonly tasks: () => readonly ScheduleTask[],
    private readonly transact: <T>(work: () => Promise<T>) => Promise<T>,
    private readonly commit: (task: ScheduleTask) => Promise<void>,
    private readonly changed: () => void,
    private readonly limits: ScheduleRuntimeLimits,
    private readonly resolveAgent: (sessionId: SessionIdType) => Promise<Agent>,
    private readonly runs: ScheduleRunLedger,
  ) {}

  /**
   * Recompute the nearest obligation after startup or a durable change.
   * Dispatch failures are logged; refused admission does not retry automatically.
   */
  requestDrive(): void {
    if (this.stopping) return
    this.requested = true
    this.clearTimer()
    if (this.running !== undefined) return
    let run: Promise<void>
    try {
      run = this.ctx.agents.withoutInitiator(async () => {
        while (this.requested && !this.stopping) {
          this.requested = false
          await this.transact(async () => { await this.drive() })
        }
      })
    } catch (error: unknown) {
      // Ancestor unloading closes initiator admission before runtime cleanup runs.
      this.requested = false
      this.ctx.logger.warn(`schedule: dispatch stopped: ${String(error)}`)
      return
    }
    this.running = run
    void run.catch((error: unknown) => {
      this.ctx.logger.warn(`schedule: dispatch stopped: ${String(error)}`)
    }).finally(() => {
      this.running = undefined
      /* v8 ignore next -- a request can arrive in the microtask gap between the drive loop and this finalizer. */
      if (this.requested && !this.stopping) this.requestDrive()
    })
  }

  /** Stop the timer and drain an accepted delivery before storage closes. */
  async dispose(): Promise<void> {
    this.stopping = true
    this.clearTimer()
    // requestDrive reports execution failures; teardown only waits for quiescence.
    await this.running?.catch(() => undefined)
  }

  /**
   * Queue one manual execution without consuming or moving its scheduled occurrence.
   *
   * The run is identified by the caller's request, so a repeated request answers with the run it
   * already created instead of delivering twice. run-now never changes `enabled`/`status`: a
   * paused task is refused here, and a task that is already executing records a skipped run.
   * @param id - Canonical task identity resolved again inside the shared transaction.
   * @param clientRequestId - Caller idempotency key; omission allocates one run per call.
   * @param signal - Cancellation checked after entering the transaction and before delivery.
   * @returns The task, the run this request owns, or undefined when the task was deleted first.
   */
  async runNow(id: ScheduleId, clientRequestId: string | undefined, signal?: AbortSignal): Promise<
    { readonly task: ScheduleTask; readonly run: ScheduleRunRecord } | undefined
  > {
    return this.ctx.agents.withoutInitiator(() => this.transact(async () => {
      signal?.throwIfAborted()
      const task = this.tasks().find(candidate => candidate.record.id === id)
      if (task === undefined) return
      const now = Date.now()
      const requestId = clientRequestId?.trim() ?? ''
      const requestKey = runNowRequestKey(id, requestId.length > 0 ? requestId : randomUUID())
      const existing = findRun(await this.runs.read(id), requestKey)
      if (existing !== undefined) return { task, run: existing }
      const occurrenceAt = new Date(now).toISOString()
      if (this.executing.has(id)
        || this.nextAdmissionAt(task) > now
        || await this.recoverOutstandingExecution(task)) {
        const skipped = this.skippedRun(task, 'run-now', requestKey, occurrenceAt, now, 'overlap')
        await this.runs.write(skipped)
        return { task, run: skipped }
      }
      const target = await this.resolveTarget(task)
      if (this.stopping) throw new Error('Schedule runtime is stopping')
      // Sample the occurrence after Session restoration, which can take longer than one recurrence interval.
      const admittedAt = Date.now()
      const scheduledInstant = new Date(admittedAt).toISOString()
      const queued = this.newRun(task, 'run-now', requestKey, scheduledInstant, admittedAt)
      const running = { ...queued, state: 'running' as const, startedAt: new Date(admittedAt).toISOString() }
      await this.runs.write(running)
      const held = task.target.kind !== 'new' ? [id] : []
      try {
        const sent = await this.send(target.agent, renderReminderFraming({ ...task.record, scheduledAt: scheduledInstant }), held)
        const committed = new Set<ScheduleId>()
        try {
          const delivered = this.delivered(task, {
            scheduledAt: scheduledInstant, deliveredAt: sent.deliveredAt, messageId: sent.messageId, targetSessionId: target.sessionId,
          })
          await this.commit(delivered)
          committed.add(id)
          const run = this.settleRun(running, sent.execution)
          return { task: delivered, run }
        } finally {
          this.settle(held, committed, sent.execution)
        }
      } catch (error: unknown) {
        await this.failRun(running, error)
        throw error
      }
    }))
  }

  /**
   * Whether a queued or running execution holds this task's slot.
   * @param id - Task identity.
   * @returns Whether a delivery to the task's reused target Session has not yet reached whole-agent idle; a `new` target holds no slot.
   */
  isExecutionActive(id: ScheduleId): boolean {
    return this.executing.has(id)
  }

  /**
   * End of this task's current minimum delivery interval.
   * @param task - Current durable task state.
   * @returns Epoch milliseconds while the interval remains in the future.
   */
  deliveryFloorEnd(task: ScheduleTask): number | undefined {
    const end = this.nextAdmissionAt(task)
    return end > Date.now() ? end : undefined
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * Build the queued record of one admitted run.
   * @param task - Owning task.
   * @param trigger - What admitted the run.
   * @param requestKey - Idempotency key.
   * @param scheduledInstant - Occurrence the run accounts for.
   * @param now - Admission time in epoch milliseconds.
   * @returns A queued run ready to store.
   */
  private newRun(
    task: ScheduleTask, trigger: ScheduleRunRecord['trigger'], requestKey: string, scheduledInstant: string, now: number,
  ): ScheduleRunRecord {
    return {
      runId: randomUUID(),
      scheduleId: task.record.id,
      trigger,
      requestKey,
      scheduledInstant,
      state: 'queued',
      attempts: 1,
      queuedAt: new Date(now).toISOString(),
    }
  }

  /**
   * Build a run that delivered nothing.
   * @param task - Owning task.
   * @param trigger - What admitted the run.
   * @param requestKey - Idempotency key.
   * @param scheduledInstant - Occurrence the run accounts for.
   * @param now - Decision time in epoch milliseconds.
   * @param reason - Overlap, missed while stopped, or paused.
   * @returns A terminal skipped run.
   */
  private skippedRun(
    task: ScheduleTask, trigger: ScheduleRunRecord['trigger'], requestKey: string, scheduledInstant: string,
    now: number, reason: 'overlap' | 'missed' | 'paused',
  ): ScheduleRunRecord {
    const at = new Date(now).toISOString()
    return { ...this.newRun(task, trigger, requestKey, scheduledInstant, now), state: 'skipped', skipReason: reason, endedAt: at }
  }

  /**
   * Close an admitted run once its delivery was acknowledged.
   * @param running - The stored running record.
   * @param execution - The target Agent's whole-agent idle promise, absent for an unwatched delivery.
   * @returns The terminal record returned to the caller; the durable close follows `execution`.
   */
  private settleRun(running: ScheduleRunRecord, execution: Promise<void> | undefined): ScheduleRunRecord {
    const completion = execution === undefined ? 'delivery-ack' : 'turn-idle'
    const now = new Date().toISOString()
    const done: ScheduleRunRecord = { ...running, state: 'succeeded', completion, endedAt: now }
    if (execution === undefined) {
      void this.runs.closeIfActive(running.runId, { state: 'succeeded', completion, endedAt: now })
        .catch((error: unknown) => { this.ctx.logger.warn(`schedule: run ${running.runId} was not closed: ${String(error)}`) })
      return done
    }
    void execution.then(
      () => this.runs.closeIfActive(running.runId, { state: 'succeeded', completion, endedAt: new Date().toISOString() }),
      (error: unknown) => this.runs.closeIfActive(running.runId, {
        state: 'failed', errorCode: 'SCHEDULE_TURN_FAILED', errorMessage: boundedRunError(String(error)), endedAt: new Date().toISOString(),
      }),
    ).catch((error: unknown) => { this.ctx.logger.warn(`schedule: run ${running.runId} was not closed: ${String(error)}`) })
    return done
  }

  /**
   * Close an admitted run whose delivery failed.
   * @param running - The stored running record.
   * @param error - Delivery failure.
   */
  private async failRun(running: ScheduleRunRecord, error: unknown): Promise<void> {
    const code = error instanceof RemoteError ? error.code : 'SCHEDULE_DELIVERY_FAILED'
    await this.runs.closeIfActive(running.runId, {
      state: 'failed', errorCode: code, errorMessage: boundedRunError(String(error)), endedAt: new Date().toISOString(),
    }).catch((closeError: unknown) => {
      this.ctx.logger.warn(`schedule: failed run ${running.runId} was not closed: ${String(closeError)}`)
    })
  }

  /**
   * Close the runs a restart interrupted, then account for occurrences missed while the Host
   * was down. Missed occurrences are recorded and advanced without delivering: a restart must
   * not release a backlog of side effects.
   */
  private async reconcileStartup(): Promise<void> {
    if (this.reconciled) return
    this.reconciled = true
    const at = new Date(this.startedAt).toISOString()
    for (const task of this.tasks()) {
      for (const run of interruptedRuns(await this.runs.read(task.record.id), at)) {
        await this.runs.write(run)
        this.ctx.logger.warn(`schedule: run ${run.runId} of task "${task.record.id}" was interrupted by a Host restart`)
      }
    }
    for (const task of this.tasks()) {
      if (task.status !== 'active') continue
      const occurrenceAt = task.record.scheduledAt
      if (Date.parse(occurrenceAt) > this.startedAt) continue
      const key = scheduledRunKey(task.record.id, occurrenceAt)
      if (findRun(await this.runs.read(task.record.id), key) !== undefined) continue
      await this.runs.write(this.skippedRun(task, 'scheduled', key, occurrenceAt, this.startedAt, 'missed'))
      await this.commit(advanceMissed(task, this.startedAt))
    }
  }

  private async drive(): Promise<void> {
    this.clearTimer()
    await this.reconcileStartup()
    const failed = new Set<ScheduleId>()
    const handled = new Set<ScheduleId>()
    const scanNow = Date.now()
    const due = this.tasks().filter(task => task.status === 'active'
      && !this.executing.has(task.record.id)
      && Date.parse(task.record.scheduledAt) <= scanNow)
    for (const task of due) {
      if (this.stopping) return
      if (handled.has(task.record.id)) continue
      const session = batchSessionOf(task)
      const group = session === undefined ? [task] : due.filter(candidate => batchSessionOf(candidate) === session)
      for (const member of group) handled.add(member.record.id)
      for (const id of await this.deliverDue(group, session !== undefined)) failed.add(id)
    }
    if (this.stopping) return
    const next = this.tasks().filter(task => task.status === 'active'
      && !failed.has(task.record.id)
      && !this.executing.has(task.record.id))
      .reduce<number | undefined>((at, task) => {
        const target = Math.max(Date.parse(task.record.scheduledAt), this.nextAdmissionAt(task))
        return at === undefined ? target : Math.min(at, target)
      }, undefined)
    if (next !== undefined) {
      this.timer = setTimeout(() => { this.timer = undefined; this.requestDrive() },
        Math.max(0, Math.min(next - Date.now(), MAX_TIMER_DELAY_MS)))
      this.timer.unref()
    }
  }

  /**
   * Deliver one due group in one message and advance each committed member.
   * @param group - One task, or the due recurring tasks of one target Session.
   * @param batch - Whether the message uses the batch framing.
   * @returns Members that remain due after a failure; the timer skips them until the next drive request.
   */
  private async deliverDue(group: readonly ScheduleTask[], batch: boolean): Promise<readonly ScheduleId[]> {
    let admitted = group
    const committed = new Set<ScheduleId>()
    try {
      const candidates: ScheduleTask[] = []
      for (const member of group) {
        if (this.nextAdmissionAt(member) > Date.now() || await this.recoverOutstandingExecution(member)) continue
        candidates.push(member)
      }
      // The check precedes target resolution, so a target made future by clock rollback creates no Session.
      const checkedAt = Date.now()
      admitted = candidates.filter(member => Date.parse(member.record.scheduledAt) <= checkedAt)
      const first = admitted[0]
      if (first === undefined) return []
      const target = await this.resolveTarget(first)
      if (this.stopping) return []
      const now = Date.now()
      // Session restoration can span a wall-clock rollback; future members keep their timer obligation.
      admitted = admitted.filter(member => Date.parse(member.record.scheduledAt) <= now)
      const planned = admitted.map(task => ({
        task, occurrence: isRecurringScheduleRecord(task.record)
          ? resolveRecurringOccurrence(task.record, now) : { occurrenceAt: task.record.scheduledAt },
      }))
      // One scheduledInstant owns one run: a member whose instant already has a run was accounted
      // for (a crash between the run write and the task advance), so it is advanced, not re-sent.
      const deliveries: typeof planned = []
      for (const member of planned) {
        const key = scheduledRunKey(member.task.record.id, member.occurrence.occurrenceAt)
        const existing = findRun(await this.runs.read(member.task.record.id), key)
        if (existing === undefined) {
          deliveries.push(member)
          continue
        }
        await this.commit(this.advanceOnly(member.task, member.occurrence, now))
        committed.add(member.task.record.id)
      }
      const single = deliveries[0]
      if (single === undefined) return []
      const text = batch
        ? renderRecurringReminderBatchFraming(deliveries.map(({ task, occurrence }) => ({
          record: task.record, occurrenceAt: occurrence.occurrenceAt,
        })))
        : renderReminderFraming({ ...single.task.record, scheduledAt: single.occurrence.occurrenceAt })
      const held = deliveries.filter(({ task }) => task.target.kind !== 'new').map(({ task }) => task.record.id)
      const running: { readonly task: ScheduleTask; readonly run: ScheduleRunRecord }[] = []
      const startedAt = new Date().toISOString()
      for (const { task, occurrence } of deliveries) {
        const run = this.newRun(task, 'scheduled', scheduledRunKey(task.record.id, occurrence.occurrenceAt), occurrence.occurrenceAt, now)
        const admittedRun = { ...run, state: 'running' as const, startedAt }
        await this.runs.write(admittedRun)
        running.push({ task, run: admittedRun })
      }
      let sent: SentReminder
      try {
        sent = await this.send(target.agent, text, held)
      } catch (error: unknown) {
        for (const { run } of running) await this.failRun(run, error)
        throw error
      }
      try {
        for (const { task, occurrence } of deliveries) {
          await this.commit(this.advanced(task, occurrence, {
            scheduledAt: occurrence.occurrenceAt, deliveredAt: sent.deliveredAt, messageId: sent.messageId,
            targetSessionId: target.sessionId,
          }))
          committed.add(task.record.id)
        }
      } finally {
        for (const { run } of running) this.settleRun(run, sent.execution)
        this.settle(held, committed, sent.execution)
      }
      return []
    } catch (error: unknown) {
      // Successful commits and targets made future by clock rollback keep their timer obligation.
      const pending = admitted.filter(member => !committed.has(member.record.id))
      const failedAt = Date.now()
      const ids = pending.map(member => member.record.id)
      this.ctx.logger.warn(`schedule: reminders ${JSON.stringify(ids)} were not acknowledged: ${String(error)}`)
      return pending.filter(member => Date.parse(member.record.scheduledAt) <= failedAt).map(member => member.record.id)
    }
  }

  /** Earliest wall-clock instant at which this task may admit another delivery. */
  private nextAdmissionAt(task: ScheduleTask): number {
    const receipt = task.lastDelivery
    if (receipt === undefined) return Number.NEGATIVE_INFINITY
    const interval = task.target.kind === 'new' ? this.limits.newSessionIntervalMs : MIN_DELIVERY_INTERVAL_MS
    const occurrence = Date.parse(receipt.scheduledAt)
    // An occurrence whose successor already keeps the interval anchors the floor, so acknowledgment latency neither
    // accumulates across occurrences nor carries a deferral forward.
    const anchor = Date.parse(task.record.scheduledAt) - occurrence >= interval ? occurrence : Date.parse(receipt.deliveredAt)
    return anchor + interval
  }

  /** Whether the Workspace registry lists this Session as archived; without a registry, no Session is archived. */
  private archived(sessionId: SessionIdType): boolean {
    return this.ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId) ?? false
  }

  /**
   * Reconstruct a still-queued last delivery after a Host restart without storing model completion state.
   * @param task - Task whose last delivered message may still wait in its target inbox.
   * @returns Whether the task holds its slot for that delivery; a woken reminder of a `new` target holds none.
   */
  private async recoverOutstandingExecution(task: ScheduleTask): Promise<boolean> {
    if (this.executing.has(task.record.id)) return true
    const receipt = task.lastDelivery
    // The archived-Session gate blocks the turn that a requeued reminder would wake.
    if (receipt === undefined || this.archived(receipt.targetSessionId)) return false
    let agent: Agent
    try {
      agent = await this.activate(receipt.targetSessionId)
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: could not restore the last delivery's Session for task "${task.record.id}": ${String(error)}`)
      return false
    }
    const message = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].find(candidate => candidate.id === receipt.messageId)
    if (message === undefined) return false
    const held = this.tasks().filter(candidate => candidate.target.kind !== 'new'
      && candidate.lastDelivery?.messageId === receipt.messageId
      && candidate.lastDelivery.targetSessionId === receipt.targetSessionId).map(candidate => candidate.record.id)
    for (const id of held) this.executing.add(id)
    try {
      if (agent.status === 'idle') {
        // A restored inbox does not wake an idle Agent by itself. Requeue the
        // same identity at the next-turn tail so followup opens its driver
        // without creating a second logical delivery or Session.
        agent.inbox.remove(message.id)
        await this.enqueue(agent, message)
        const execution = held.length > 0 ? agent.whenIdle() : undefined
        const flushed = await (agent.ctx?.sessions ?? this.ctx.sessions).flush(agent.session)
        if (!flushed) throw new Error('Session persistence did not acknowledge the recovered reminder')
        if (execution !== undefined) this.watchExecution(held, execution)
      } else if (held.length > 0) {
        this.watchExecution(held, agent.whenIdle())
      }
      return held.includes(task.record.id)
    } catch (error: unknown) {
      for (const id of held) this.executing.delete(id)
      throw error
    }
  }

  /**
   * Enqueue one reminder and wait for Session persistence to acknowledge it.
   * The held tasks hold their slots from the enqueue; a failure releases them.
   */
  private async send(agent: Agent, text: string, held: readonly ScheduleId[]): Promise<SentReminder> {
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'schedule' } })
    for (const id of held) this.executing.add(id)
    try {
      await this.enqueue(agent, message)
      // Capture the activity immediately after wakeup. Waiting for durable flush
      // can miss the whole lifecycle of a fast target Agent.
      const execution = held.length > 0 ? agent.whenIdle() : undefined
      const flushed = await (agent.ctx?.sessions ?? this.ctx.sessions).flush(agent.session)
      if (!flushed) throw new Error('Session persistence did not acknowledge the reminder')
      return { messageId: message.id, deliveredAt: new Date(Date.now()).toISOString(), execution }
    } catch (error: unknown) {
      for (const id of held) this.executing.delete(id)
      throw error
    }
  }

  /** Reuse the embedding's guarded turn admission when it owns the target. */
  private async enqueue(agent: Agent, message: ReturnType<typeof createUserMessage>): Promise<void> {
    await this.ctx.waterfall('schedule/enqueue', agent, message, async () => { agent.followup(message) })
  }

  /** Release each uncommitted held slot now and each committed one at the target Agent's whole-agent idle boundary. */
  private settle(held: readonly ScheduleId[], committed: ReadonlySet<ScheduleId>, execution: Promise<void> | undefined): void {
    for (const id of held) {
      if (!committed.has(id)) this.executing.delete(id)
    }
    const watched = held.filter(id => committed.has(id))
    if (watched.length > 0 && execution !== undefined) this.watchExecution(watched, execution)
  }

  /** Release admitted executions at the target Agent's whole-agent idle boundary, then recompute the timer. */
  private watchExecution(ids: readonly ScheduleId[], execution: Promise<void>): void {
    const finish = (): void => {
      for (const id of ids) this.executing.delete(id)
      if (this.stopping) return
      this.changed()
      this.requestDrive()
    }
    void execution.then(finish, finish)
  }

  /** Apply one receipt to the target, involved Sessions, and history while keeping the scheduled occurrence. */
  private delivered(task: ScheduleTask, receipt: ScheduleDeliveryReceipt): ScheduleTask {
    return {
      ...task,
      target: task.target.kind === 'new_once' ? { kind: 'session', sessionId: receipt.targetSessionId } : task.target,
      // Each delivery of a `new` target creates a Session; recording them all would grow the task without bound.
      involvedSessionIds: task.target.kind === 'new'
        ? task.involvedSessionIds
        : [...new Set([...task.involvedSessionIds, receipt.targetSessionId])],
      updatedAt: new Date(Math.max(
        Date.parse(receipt.deliveredAt),
        task.updatedAt === undefined ? Date.parse(receipt.deliveredAt) : Date.parse(task.updatedAt) + 1,
      )).toISOString(),
      pendingDelivery: undefined,
      ...appendDelivery(task, receipt, this.limits.retention),
    }
  }

  /** Advance a rule whose occurrence was already accounted for, without recording another delivery. */
  private advanceOnly(task: ScheduleTask, occurrence: RecurringOccurrence, now: number): ScheduleTask {
    return {
      ...task,
      record: { ...task.record, scheduledAt: occurrence.nextScheduledAt ?? occurrence.occurrenceAt },
      status: occurrence.nextScheduledAt === undefined ? 'ended' : 'active',
      updatedAt: new Date(Math.max(now, task.updatedAt === undefined ? now : Date.parse(task.updatedAt) + 1)).toISOString(),
    }
  }

  /** Apply one timed receipt and advance the rule that owns dispatch to its next target. */
  private advanced(task: ScheduleTask, occurrence: RecurringOccurrence, receipt: ScheduleDeliveryReceipt): ScheduleTask {
    const scheduledAt = occurrence.nextScheduledAt ?? occurrence.occurrenceAt
    return {
      ...this.delivered(task, receipt),
      record: { ...task.record, scheduledAt },
      status: occurrence.nextScheduledAt === undefined ? 'ended' : 'active',
    }
  }

  /**
   * Resolve the delivery target and its live Agent.
   * A `new` target reserves its Session identity in the task before creation, so a failed delivery retries the same
   * Session instead of creating another. A stored reserved identity is resolved first and created only when no Session
   * has it, because the Session controller creates a Session with a different id when the named Session has already
   * started a turn. A created Session joins the Workspace registered at `create.cwd` and takes the task title; a `new`
   * target's title adds its launch time in the task's time zone. Neither step blocks delivery.
   */
  private async resolveTarget(task: ScheduleTask): Promise<DeliveryTarget> {
    const { target } = task
    const reserved = target.kind === 'new' ? task.pendingDelivery?.targetSessionId : target.sessionId
    // An archived Session cannot run the reminder, including a retry in an already-created reserved Session.
    if (reserved !== undefined && this.archived(reserved)) {
      throw new RemoteError('schedule/target-archived', `Session ${reserved} is archived`, { sessionId: reserved })
    }
    if (target.kind === 'session') {
      return { sessionId: target.sessionId, agent: await this.activate(target.sessionId) }
    }
    let sessionId: SessionIdType
    let agent: Agent | undefined
    if (target.kind === 'new_once') {
      sessionId = target.sessionId
      agent = await this.reservedAgent(sessionId)
    } else if (task.pendingDelivery === undefined) {
      sessionId = brandString<SessionIdType>(`session-${randomUUID()}`)
      await this.commit({ ...task, pendingDelivery: { targetSessionId: sessionId } })
    } else {
      sessionId = task.pendingDelivery.targetSessionId
      agent = await this.reservedAgent(sessionId)
    }
    agent ??= await this.createAgent(sessionId, target.create)
    await this.joinWorkspace(sessionId, target.create.cwd)
    this.nameSession(agent, task)
    return { sessionId, agent }
  }

  /** Resolve the live Agent of a reserved Session; `undefined` means that no Session has its id yet. */
  private async reservedAgent(sessionId: SessionIdType): Promise<Agent | undefined> {
    try {
      return await this.activate(sessionId)
    } catch (error: unknown) {
      if (error instanceof SessionPersistenceNotFoundError
        || (error instanceof RemoteError && error.code === 'session/not-found')) return undefined
      throw error
    }
  }

  /** Resolve through the embedding's activation owner, with the injected Web controller as fallback. */
  private activate(sessionId: SessionIdType): Promise<Agent> {
    return this.ctx.waterfall('schedule/resolve-agent', sessionId, () => this.resolveAgent(sessionId))
  }

  /** Create a reserved Session with the target's working directory and Agent preset, then resolve its live Agent. */
  private async createAgent(sessionId: SessionIdType, create: ScheduleSessionCreateSpec): Promise<Agent> {
    await this.ctx.waterfall('schedule/create-session', sessionId, create, async () => {
      const controller = this.ctx.get('sessionController')
      if (controller === undefined) throw new Error('schedule: no Session creation provider')
      await controller.create({
        sessionId,
        ...(create.cwd === undefined ? {} : { cwd: create.cwd }),
        ...(create.agentPreset === undefined ? {} : { agentPreset: create.agentPreset }),
      })
    })
    return this.activate(sessionId)
  }

  /** Attach a created Session to the Workspace registered at its directory; a failure is logged and does not stop delivery. */
  private async joinWorkspace(sessionId: SessionIdType, cwd: string | undefined): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || cwd === undefined) return
    try {
      await (await registry.resolveByPath(cwd))?.attachSession(sessionId)
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: Session ${sessionId} did not join the Workspace at ${cwd}: ${String(error)}`)
    }
  }

  /** Name a created Session that has no title yet; a failure is logged and does not stop delivery. */
  private nameSession(agent: Agent, task: ScheduleTask): void {
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined || titles.get(agent.session) !== undefined) return
    const { title } = task.record
    try {
      titles.rename(agent.session, task.target.kind === 'new' ? `${title} · ${formatScheduleLocalTime(task.record, new Date().toISOString()).slice(0, 16).replace('T', ' ')}` : title)
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: Session ${agent.id} was not named: ${String(error)}`)
    }
  }
}
