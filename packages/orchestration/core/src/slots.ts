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
import { THRESHOLDS, refuseWorker, type CapacityRefusal, type WorkerLoad } from './limits.ts'

/** What one running worker occupies. */
export interface SlotRequest {
  readonly assignmentId: string
  /** The origin whose conversation produced the work. */
  readonly origin: string
  /** The repository being written to, when the work names one. */
  readonly repo?: string
  /** A person is waiting on this one (`§9.4`: they may take one slot past each cap). */
  readonly human: boolean
  /** Lease epoch this admission belongs to (`§9.1.5`, `§7.6`); a release must match it. */
  readonly leaseEpoch?: number
}

/** What happened when a slot was requested. */
export type SlotOutcome =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly refusal: CapacityRefusal }

/** Read-only view of the ledger for `/state` and the acceptance evidence. */
export interface WorkerSlotSnapshot {
  readonly running: number
  readonly queued: number
  readonly limits: { readonly global: number; readonly perOrigin: number; readonly perRepo: number }
  readonly held: readonly SlotRequest[]
  readonly admissions: number
  readonly releases: number
  readonly duplicateAdmits: number
  readonly staleReleases: number
  readonly refusals: Readonly<Record<CapacityRefusal, number>>
}

const REFUSALS: readonly CapacityRefusal[] = [
  'max-work-for-global',
  'max-work-for-origin',
  'max-work-for-repo',
  'queue-full',
]

/**
 * Counts of running workers, and the queue depth the caller reports.
 *
 * `queued` is not derived here: the queue lives in the database and this ledger deliberately
 * does not read it, so a caller must say how deep it is at the moment it asks.
 */
export class WorkerSlots {
  private readonly held = new Map<string, SlotRequest>()
  private readonly usedHumanSlack = new Set<string>()
  private readonly refusalCounts = new Map<CapacityRefusal, number>(REFUSALS.map(refusal => [refusal, 0]))
  private admissions = 0
  private releases = 0
  private duplicateAdmits = 0
  private staleReleases = 0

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
    if (this.held.has(request.assignmentId)) {
      this.duplicateAdmits += 1
      return { admitted: true }
    }
    const load = this.measure(request)
    const refusal = refuseWorker(load)
    if (refusal !== undefined) {
      this.refusalCounts.set(refusal, (this.refusalCounts.get(refusal) ?? 0) + 1)
      return { admitted: false, refusal }
    }
    this.held.set(request.assignmentId, request)
    if (request.human && refuseWorker({ ...load, human: false }) !== undefined) {
      this.usedHumanSlack.add(request.assignmentId)
    }
    this.admissions += 1
    return { admitted: true }
  }

  /**
   * Give a slot back. Unknown assignments are ignored, not an error.
   *
   * When `leaseEpoch` is supplied it must match the admission: a late `finally` from an older
   * attempt must not release the slot a newer lease now owns (`§9.1.5`).
   */
  release(assignmentId: string, leaseEpoch?: number): boolean {
    const held = this.held.get(assignmentId)
    if (held === undefined) return false
    if (leaseEpoch !== undefined && held.leaseEpoch !== undefined && held.leaseEpoch !== leaseEpoch) {
      this.staleReleases += 1
      return false
    }
    this.held.delete(assignmentId)
    this.usedHumanSlack.delete(assignmentId)
    this.releases += 1
    return true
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

  /** Classify live leases by whether admission needed the human +1 rule. */
  usage(): { readonly automatic: number; readonly human: number; readonly humanExtra: number } {
    let human = 0
    for (const request of this.held.values()) {
      if (request.human) human += 1
    }
    return { automatic: this.held.size - human, human, humanExtra: this.usedHumanSlack.size }
  }

  /** Counts and held slots for the panel, including why admissions were refused. */
  snapshot(): WorkerSlotSnapshot {
    return {
      running: this.held.size,
      queued: this.queued,
      limits: {
        global: THRESHOLDS.maxWorkersGlobal,
        perOrigin: THRESHOLDS.maxWorkersPerOrigin,
        perRepo: THRESHOLDS.maxWorkersPerRepo,
      },
      held: [...this.held.values()],
      admissions: this.admissions,
      releases: this.releases,
      duplicateAdmits: this.duplicateAdmits,
      staleReleases: this.staleReleases,
      refusals: Object.fromEntries(this.refusalCounts) as Record<CapacityRefusal, number>,
    }
  }

  private measure(request: SlotRequest): WorkerLoad {
    // A human's extra slot is theirs alone: it must not permanently consume one of the three
    // agent slots. Non-human requests therefore count only non-human holders, while a human
    // request counts every holder and may go exactly one past each cap.
    const peers = request.human
      ? [...this.held.values()]
      : [...this.held.values()].filter(held => !held.human)
    return {
      global: peers.length,
      perOrigin: peers.filter(held => held.origin === request.origin).length,
      perRepo:
        request.repo === undefined
          ? 0
          : peers.filter(held => held.repo === request.repo).length,
      queued: this.queued,
      human: request.human,
    }
  }
}
