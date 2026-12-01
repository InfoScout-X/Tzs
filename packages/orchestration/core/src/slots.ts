/**
 * The worker slot ledger (`§9.4` `WorkerSlots`).
 *
 * `refuseWorker` decides whether one more worker may start; this keeps the count it reads. The
 * two live apart because the count is state and the rule is a table: a test can pin the rule
 * with plain numbers, and the ledger can be exercised through the adopt/release cycle that the
 * executor actually performs.
 *
 * Nothing here touches the database. Slots describe processes that are alive right now, and a
 * process cannot outlive a restart — rows would only be stale on the next start, which is
 * exactly what `§9.1.4` recovery is for.
 */
import { refuseWorker, type CapacityRefusal, type WorkerLoad } from './limits.ts'

/** What one running worker occupies. */
export interface SlotRequest {
  readonly assignmentId: string
  /** The origin whose conversation produced the work. */
  readonly origin: string
  /** The repository being written to, when the work names one. */
  readonly repo?: string
  /** A person is waiting on this one (`§9.4`: they may take one slot past each cap). */
  readonly human: boolean
}

/** What happened when a slot was requested. */
export type SlotOutcome =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly refusal: CapacityRefusal }

/**
 * Counts of running workers, and the queue depth the caller reports.
 *
 * `queued` is not derived here: the queue lives in the database and this ledger deliberately
 * does not read it, so a caller must say how deep it is at the moment it asks.
 */
export class WorkerSlots {
  private readonly held = new Map<string, SlotRequest>()

  /** Queue depth as the caller last reported it. */
  private queued = 0

  /** Report how many assignments are waiting to run. */
  setQueueDepth(depth: number): void {
    if (!Number.isInteger(depth) || depth < 0) {
      throw new RangeError(`queue depth must be a non-negative integer; got ${String(depth)}`)
    }
    this.queued = depth
  }

  /**
   * Try to take a slot.
   *
   * Adopting the same assignment twice is not a second slot: an executor that retried its own
   * start would otherwise refuse itself after as many attempts as the installation has slots.
   */
  admit(request: SlotRequest): SlotOutcome {
    if (this.held.has(request.assignmentId)) return { admitted: true }
    const refusal = refuseWorker(this.measure(request))
    if (refusal !== undefined) return { admitted: false, refusal }
    this.held.set(request.assignmentId, request)
    return { admitted: true }
  }

  /** Give a slot back. Unknown assignments are ignored, not an error. */
  release(assignmentId: string): boolean {
    return this.held.delete(assignmentId)
  }

  /** What the ledger currently holds, for `/state` and the reaper. */
  load(request?: SlotRequest): WorkerLoad {
    return request === undefined
      ? { global: this.held.size, perOrigin: 0, perRepo: 0, queued: this.queued, human: false }
      : this.measure(request)
  }

  /** Ids of the workers this ledger thinks are running, for the reaper. */
  running(): readonly SlotRequest[] {
    return [...this.held.values()]
  }

  private measure(request: SlotRequest): WorkerLoad {
    return {
      global: this.held.size,
      perOrigin: [...this.held.values()].filter(held => held.origin === request.origin).length,
      perRepo:
        request.repo === undefined
          ? 0
          : [...this.held.values()].filter(held => held.repo === request.repo).length,
      queued: this.queued,
      human: request.human,
    }
  }
}
