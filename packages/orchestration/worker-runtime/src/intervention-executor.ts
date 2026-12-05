// 复用形态: F2 | 来源: packages/orchestration/core:src/engine.ts:1307
/**
 * Executes an approved Watchdog intervention against the worker that is still there.
 *
 * `Engine.decideIntervention` has already re-checked the lease and the user-activity guards
 * before calling this. This layer repeats the checks against the *live* registry and process
 * identity because an approval can arrive after the worker was replaced; a mismatch throws, and
 * the Engine records the request as rejected rather than signalling the wrong process.
 *
 * The executor only asks `WorkerRuntime` to cancel its own turn. It never kills a PID directly.
 * @module @tzs/worker-runtime/intervention-executor
 */

import { ApiError, type InterventionRecordValue } from '@tzs/contracts'
import type { InterventionReceipt, WatchdogService } from '@tzs/core'
import type { Store } from '@tzs/orchestration-store'
import type { WorkerProcessRegistry } from './worker-process-registry.ts'

/** The narrow control surface `WorkerRuntime` exposes to an approved intervention. */
export interface WorkerControlPort {
  /** Mark the matching turn stopping and ask the adapter to cancel it. */
  interrupt(assignmentId: string, leaseEpoch: number): { readonly sessionId: string; readonly ticketId: string }
  /** Ask the adapter for a status report when it supports one. */
  requestStatus(
    assignmentId: string,
    leaseEpoch: number,
  ): { readonly sessionId: string; readonly ticketId: string; readonly dispatched: boolean }
}

/** Options for {@link WorkerInterventionExecutor}. */
export interface WorkerInterventionExecutorOptions {
  readonly store: Store
  readonly watchdog: WatchdogService
  readonly processes: WorkerProcessRegistry
  readonly runtime: WorkerControlPort
  /** Human input inside this window blocks destructive actions; defaults to 2 minutes. */
  readonly userActiveWindowMs?: number
  readonly now?: () => number
}

interface StoredIntervention {
  readonly requestId: string
  readonly findingId: string
  readonly action: InterventionRecordValue['action']
  readonly state: string
  readonly expectedLeaseEpoch?: number
  readonly expectedProcessIdentity?: string
}

interface FindingOwnerRow {
  readonly assignment_id: string | null
  readonly lease_epoch: number
}

interface AssignmentStateRow {
  readonly ticket_id: string
  readonly lease_epoch: number
  readonly state: string
}

const DEFAULT_USER_ACTIVE_WINDOW_MS = 2 * 60_000

/** Synchronous decision callback for `interventionOptions()`. */
export class WorkerInterventionExecutor {
  private readonly userActiveWindowMs: number
  private readonly now: () => number

  constructor(private readonly options: WorkerInterventionExecutorOptions) {
    this.userActiveWindowMs = options.userActiveWindowMs ?? DEFAULT_USER_ACTIVE_WINDOW_MS
    this.now = options.now ?? Date.now
  }

  /** The callback handed to `Engine.decideIntervention` and the HTTP route. */
  execute(request: InterventionRecordValue): void {
    const stored = this.readIntervention(request.requestId)
    if (stored.state !== 'requested') {
      throw new ApiError('conflict', `intervention ${request.requestId} is already ${stored.state}`)
    }
    const finding = this.options.store.one<FindingOwnerRow>(
      'SELECT assignment_id, lease_epoch FROM finding WHERE id = ?',
      stored.findingId,
    )
    if (finding?.assignment_id === null || finding?.assignment_id === undefined) {
      throw new ApiError('not-found', `finding ${stored.findingId} has no assignment`)
    }
    const assignment = this.options.store.one<AssignmentStateRow>(
      'SELECT ticket_id, lease_epoch, state FROM assignment WHERE id = ?',
      finding.assignment_id,
    )
    if (assignment === undefined || assignment.state !== 'running') {
      throw new ApiError('watchdog-action-failed', `assignment ${finding.assignment_id} is not running`)
    }
    const expectedEpoch = stored.expectedLeaseEpoch ?? finding.lease_epoch
    if (assignment.lease_epoch !== expectedEpoch) {
      throw new ApiError(
        'lease-epoch-mismatch',
        `assignment ${finding.assignment_id} lease ${String(assignment.lease_epoch)} != ${String(expectedEpoch)}`,
      )
    }
    const candidate = this.options.processes.get(finding.assignment_id)
    if (candidate === undefined) {
      throw new ApiError('watchdog-action-failed', `assignment ${finding.assignment_id} has no live worker`)
    }
    if (candidate.leaseEpoch !== expectedEpoch) {
      throw new ApiError(
        'lease-epoch-mismatch',
        `worker lease ${String(candidate.leaseEpoch)} != ${String(expectedEpoch)}`,
      )
    }
    if (stored.expectedProcessIdentity !== undefined && candidate.processIdentity !== stored.expectedProcessIdentity) {
      throw new ApiError(
        'watchdog-action-failed',
        `worker identity changed: ${candidate.processIdentity} != ${stored.expectedProcessIdentity}`,
      )
    }
    const userActive = this.isUserActive(assignment.ticket_id)
    if (userActive && stored.action !== 'request_status') {
      throw new ApiError('watchdog-action-failed', 'a person is active on this ticket; destructive action refused')
    }

    const at = new Date(this.now()).toISOString()
    if (stored.action === 'request_status') {
      const status = this.options.runtime.requestStatus(finding.assignment_id, expectedEpoch)
      this.options.watchdog.recordInterventionReceipt({
        requestId: stored.requestId,
        findingId: stored.findingId,
        assignmentId: finding.assignment_id,
        ticketId: assignment.ticket_id,
        action: stored.action,
        leaseEpoch: expectedEpoch,
        processIdentity: candidate.processIdentity,
        outcome: status.dispatched ? 'status-requested' : 'status-unsupported',
        at,
      })
      return
    }
    if (stored.action === 'requeue') {
      // A requeue is a new attempt, not a signal to the old process; the Host cannot begin one
      // inside the decision transaction, so refusing is honest and leaves the finding open.
      throw new ApiError('watchdog-action-failed', 'requeue requires a new attempt and is not executed here')
    }
    const control = this.options.runtime.interrupt(finding.assignment_id, expectedEpoch)
    this.options.watchdog.recordInterventionReceipt({
      requestId: stored.requestId,
      findingId: stored.findingId,
      assignmentId: finding.assignment_id,
      ticketId: control.ticketId,
      action: stored.action,
      leaseEpoch: expectedEpoch,
      processIdentity: candidate.processIdentity,
      outcome: 'cancel-dispatched',
      at,
    })
  }

  private readIntervention(requestId: string): StoredIntervention {
    const row = this.options.store.one<{ value: string }>(
      'SELECT value FROM intervention WHERE request_id = ?',
      requestId,
    )
    if (row === undefined) throw new ApiError('not-found', `no intervention ${requestId}`)
    return JSON.parse(row.value) as StoredIntervention
  }

  private isUserActive(ticketId: string): boolean {
    const row = this.options.store.one<{ at: string | null }>(
      `SELECT max(d.created_at) AS at
         FROM delivery d
         JOIN trigger tr ON tr.id = json_extract(d.value, '$.triggerId')
        WHERE d.ticket_id = ? AND tr.human = 1`,
      ticketId,
    )
    if (row?.at === null || row?.at === undefined) return false
    return this.now() - Date.parse(row.at) < this.userActiveWindowMs
  }
}

export type { InterventionReceipt }
