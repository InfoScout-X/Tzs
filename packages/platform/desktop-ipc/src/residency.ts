/**
 * What the desktop shell does when its last window closes (`§11.6`).
 *
 * One row of the runtime-boundary table decides this, and it is easy to get subtly wrong in
 * both directions: quitting while work is running throws away an assignment nobody asked to
 * stop, and staying alive with nothing running leaves a process that the user closed and the
 * operating system still lists. The rule is therefore stated once, here, as a function of the
 * facts rather than as a branch inside a window handler.
 * @module @tzs/desktop-ipc/residency
 */

/** What the shell should do once no window is left open (`§11.6`). */
export type Residency =
  /** Work is running: keep the Host in the tray so it can finish. */
  | { readonly stay: true; readonly reason: 'active-assignment' }
  /** Nothing is running: shut down gracefully. */
  | { readonly stay: false; readonly reason: 'idle' }

/** The state of the installation at the moment the last window closes. */
export interface ResidencyFacts {
  /** Assignments in the `running` state, which is the only one that is doing work. */
  readonly runningAssignments: number
  /**
   * Assignments still queued behind a slot.
   *
   * Counted separately because it is a different answer: a queued assignment has not started,
   * so no work would be lost by stopping — but stopping means it never starts either, and the
   * person who triggered it is waiting for a result they will not get.
   */
  readonly queuedAssignments: number
}

/**
 * Decide whether to stay resident.
 *
 * A queued assignment also keeps the shell alive. `§11.6` names "active Assignment", and a
 * ticket whose first attempt has not started is active in the sense that matters to the
 * person waiting: closing the window is not a reason for their request to silently disappear.
 * @param facts - what the installation is doing at that moment.
 * @returns whether to stay, and why.
 */
export function residencyOnWindowClose(facts: ResidencyFacts): Residency {
  return facts.runningAssignments > 0 || facts.queuedAssignments > 0
    ? { stay: true, reason: 'active-assignment' }
    : { stay: false, reason: 'idle' }
}

/** How a relaunch attempt went, which is what the restart budget counts. */
export interface RestartBudget {
  /** Relaunches already spent. */
  readonly used: number
  /** `§8.13`: three, after which the shell stops trying and says so. */
  readonly limit: number
}

/**
 * The delay before the next relaunch (`§8.13`: exponential backoff).
 *
 * The first relaunch is immediate — a Host that died on a transient lock usually starts on
 * the second try, and making the user wait for that is a worse experience than a fast retry.
 * @param used - relaunches already spent; 0 before the first.
 * @returns milliseconds to wait.
 */
export function restartDelayMs(used: number): number {
  if (!Number.isInteger(used) || used < 0) {
    throw new RangeError(`relaunches already used must be a non-negative integer; got ${String(used)}`)
  }
  return used === 0 ? 0 : Math.min(1_000 * 2 ** (used - 1), 30_000)
}

/**
 * Whether another relaunch is allowed.
 * @param budget - relaunches spent against the limit.
 * @returns whether the shell may try again.
 */
export function mayRestart(budget: RestartBudget): boolean {
  return budget.used < budget.limit
}
