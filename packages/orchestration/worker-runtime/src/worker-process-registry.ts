// 复用形态: F2 | 来源: packages/orchestration/worker-runtime:src/process-monitor.ts:301
/**
 * Live worker process registry.
 *
 * The Watchdog can only judge a process it can name. `WorkerRuntime` owns when a turn starts
 * and ends; the adapter is the only layer that knows whether a real child process exists. This
 * registry is the one place those facts meet, so the scanner never guesses a PID and an
 * intervention can refuse a process whose identity changed under it.
 *
 * @module @tzs/worker-runtime/worker-process-registry
 */

/** Whether the worker runs as a sampled child process or inside the Host process. */
export type WorkerProcessMode = 'process' | 'in-process'

/** One live worker the Watchdog may inspect. */
export interface WorkerProcessCandidate {
  readonly assignmentId: string
  readonly ticketId: string
  readonly leaseEpoch: number
  readonly mode: WorkerProcessMode
  /** Root PID when `mode === 'process'`; absent for in-process turns. */
  readonly pid?: number
  /** Identity that must not change between finding and intervention (`pid@start`). */
  readonly processIdentity: string
  /** Epoch milliseconds of the last observable worker activity. */
  readonly lastActivityAtMs: number
}

/** Process facts an adapter reports after it has spawned or attached to a worker. */
export interface WorkerProcessAttachment {
  readonly pid?: number
  readonly processIdentity: string
  readonly mode?: WorkerProcessMode
  readonly lastActivityAtMs?: number
}

interface MutableCandidate {
  assignmentId: string
  ticketId: string
  leaseEpoch: number
  mode: WorkerProcessMode
  pid?: number
  processIdentity: string
  lastActivityAtMs: number
}

/** In-memory, lease-aware map of live workers. */
export class WorkerProcessRegistry {
  private readonly candidates = new Map<string, MutableCandidate>()

  /** Rejecting a registration for an assignment that already holds a different epoch. */
  register(candidate: WorkerProcessCandidate): void {
    const existing = this.candidates.get(candidate.assignmentId)
    if (existing !== undefined && existing.leaseEpoch !== candidate.leaseEpoch) {
      throw new Error(
        `assignment ${candidate.assignmentId} already has a live worker at lease epoch ${String(existing.leaseEpoch)}`,
      )
    }
    this.candidates.set(candidate.assignmentId, { ...candidate })
  }

  /** Replace the provisional Host identity with the adapter's real child-process facts. */
  attach(assignmentId: string, attachment: WorkerProcessAttachment): void {
    const existing = this.candidates.get(assignmentId)
    if (existing === undefined) return
    const next: MutableCandidate = {
      ...existing,
      mode: attachment.mode ?? (attachment.pid === undefined ? existing.mode : 'process'),
      ...(attachment.pid === undefined ? {} : { pid: attachment.pid }),
      processIdentity: attachment.processIdentity,
      lastActivityAtMs: attachment.lastActivityAtMs ?? existing.lastActivityAtMs,
    }
    this.candidates.set(assignmentId, next)
  }

  /** Record progress from the turn; this is what `no_progress` measures. */
  touch(assignmentId: string, atMs: number): void {
    const existing = this.candidates.get(assignmentId)
    if (existing !== undefined) existing.lastActivityAtMs = atMs
  }

  /** Read one candidate without copying it, for a scanner's synchronous checks. */
  get(assignmentId: string): WorkerProcessCandidate | undefined {
    const existing = this.candidates.get(assignmentId)
    return existing === undefined ? undefined : { ...existing }
  }

  /** All live workers, newest registration order preserved by insertion. */
  list(): readonly WorkerProcessCandidate[] {
    return [...this.candidates.values()].map(candidate => ({ ...candidate }))
  }

  /** Remove a worker only if the lease still matches; a stale finish keeps the newer one. */
  unregister(assignmentId: string, leaseEpoch?: number): boolean {
    const existing = this.candidates.get(assignmentId)
    if (existing === undefined) return false
    if (leaseEpoch !== undefined && existing.leaseEpoch !== leaseEpoch) return false
    this.candidates.delete(assignmentId)
    return true
  }
}
