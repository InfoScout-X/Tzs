/**
 * Watchdog escalation (`§9.1.5`): what a finding of a given occurrence count permits.
 *
 * The ladder is a pure function of `occurrenceCount` and what has already been requested.
 * Keeping it out of the scanner means a dropped scan or a restart cannot skip a rung: the
 * count is stored on the finding, so the same count always yields the same permission.
 * @module @tzs/core/watchdog
 */

import type { InterventionAction } from '@tzs/orchestration-store'

/**
 * Occurrences at which a finding stops being a note and becomes a request.
 *
 * `§9.1.5` records findings for the first four occurrences and asks for status on the fifth.
 */
export const REQUEST_STATUS_AT = 5

/**
 * Disturbing requests the ladder may make against one worker: `pause`, then `interrupt`.
 *
 * `§9.2` caps cumulative destructive requests at two. `quarantine` is not a third request —
 * it is containment, issued *because* both disturbances failed, so it does not count here.
 */
export const MAX_DESTRUCTIVE_ATTEMPTS = 2

/** What the watchdog may do about a finding right now. */
export interface Escalation {
  /**
   * Action to request, or `undefined` while the finding is only recorded. `request_status`
   * is non-destructive, so it does not consume the disturbance budget.
   */
  readonly action: InterventionAction | undefined
  /** Why no action, when `action` is undefined; recorded so a silent watchdog is explainable. */
  readonly reason?: 'observed' | 'exhausted' | 'user-active'
}

/** The facts the ladder is decided from. */
export interface EscalationInput {
  /** How many times the condition has been observed. */
  readonly occurrenceCount: number
  /** Disturbances (`pause`, `interrupt`) already requested against this finding. */
  readonly destructiveAttempts: number
  /**
   * Whether a person is active on the ticket. `§9.1.5` makes the watchdog observe only while
   * someone is working: interrupting a person's own session is never the watchdog's call.
   */
  readonly userActive: boolean
  /**
   * Whether the window since the last request elapsed without progress. A request is not
   * repeated on every scan, only once the previous one had time to work. The fifth-occurrence
   * status request has no such window because nothing preceded it.
   */
  readonly graceElapsed: boolean
}

/**
 * Decide what the watchdog may do about a finding (`§9.1.5`).
 *
 * Rung by rung: a person's activity outranks everything, then the recorded-only band, then
 * `request_status` on the fifth occurrence, then the rungs that each wait out the previous
 * request's window — `pause`, `interrupt`, and finally `quarantine` once both disturbances
 * have failed. Past containment there is nothing left to ask for.
 * @param input - occurrence count, prior disturbances, activity, and the window.
 * @returns the permitted action, or a reason none is.
 */
export function escalate(input: EscalationInput): Escalation {
  if (!Number.isInteger(input.occurrenceCount) || input.occurrenceCount < 1) {
    throw new RangeError(`occurrenceCount must be a positive integer; got ${String(input.occurrenceCount)}`)
  }
  if (!Number.isInteger(input.destructiveAttempts) || input.destructiveAttempts < 0) {
    throw new RangeError(`destructiveAttempts must be a non-negative integer; got ${String(input.destructiveAttempts)}`)
  }
  // A person working on the ticket is not a stall; intervening would fight them.
  if (input.userActive) return { action: undefined, reason: 'user-active' }
  if (input.occurrenceCount < REQUEST_STATUS_AT) return { action: undefined, reason: 'observed' }
  // The fifth occurrence is where a note becomes a question. It disturbs nothing, so it needs
  // no window and does not consume the budget.
  if (input.occurrenceCount === REQUEST_STATUS_AT) return { action: 'request_status' }
  if (!input.graceElapsed) return { action: undefined, reason: 'observed' }
  switch (input.destructiveAttempts) {
    // The status request went unanswered: ask the worker to pause.
    case 0: return { action: 'pause' }
    // Pause did not take: interrupt the turn itself.
    case 1: return { action: 'interrupt' }
    // Both disturbances failed. §9.1.5's last rung contains the worker instead of disturbing
    // it a third time, which is why it sits outside the two-disturbance cap.
    case MAX_DESTRUCTIVE_ATTEMPTS: return { action: 'quarantine' }
    // Containment was requested and the condition persists: stop asking.
    default: return { action: undefined, reason: 'exhausted' }
  }
}

/**
 * Status a finding takes once the ladder has run out.
 *
 * `escalate` still answers `quarantine` at exactly `MAX_DESTRUCTIVE_ATTEMPTS`, because that is
 * the rung those two failures unlock. Only once containment itself was requested and the
 * condition persisted does the finding stop driving anything — the count then sits past the
 * cap, and this returns `'suppressed'`.
 * @param destructiveAttempts - requests already made against the finding, containment included.
 * @returns `'suppressed'` when the ladder has nothing left to offer, otherwise `'open'`.
 */
export function exhaustedStatus(destructiveAttempts: number): 'suppressed' | 'open' {
  return destructiveAttempts > MAX_DESTRUCTIVE_ATTEMPTS ? 'suppressed' : 'open'
}
