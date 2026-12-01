/**
 * `§9.1.4` crash recovery: what happens to an attempt that was running when the host stopped.
 *
 * The host may die at any point, so this rule is asked after the fact about an assignment whose
 * process is gone. It has exactly two answers — keep the worker's session and feed it what it
 * missed, or start over with a note explaining the gap — and one ordering rule, so a stuck
 * ticket cannot starve the rest.
 * @module @tzs/core/recovery
 */

import type { TicketRecordValue } from '@tzs/contracts'
import { latestReport, type InputMarker } from './stage.ts'

/** Report states after which a session is worth keeping (`§9.1.4` row 1). */
const RESUMABLE_REPORTS: ReadonlySet<string> = new Set(['waiting', 'ready', 'blocked', 'failed'])

/** What to do with an attempt the host lost. */
export type RecoveryAction =
/** The worker's session survives; it only needs the inputs that arrived after its report. */
  | { readonly action: 'resume'; readonly inputs: readonly InputMarker[] }
  /** The worker's session cannot be trusted to continue, so a new attempt starts with a note. */
  | { readonly action: 'restart'; readonly note: string }

/**
 * Decide how to recover an attempt that was running when the host stopped (`§9.1.4`).
 *
 * A report of `waiting`, `ready`, `blocked` or `failed` means the worker had put its state
 * somewhere durable — a question, a result, a reason it stopped — so keeping the session and
 * delivering what arrived since costs nothing and keeps the person's context. Anything else
 * means the worker died mid-turn with no record of where it was: continuing would replay a turn
 * against a half-written state, so a new attempt starts and is told why.
 *
 * The inputs returned for a resume are only those that arrived after the report; earlier ones
 * the worker already saw, and delivering them again would duplicate work the ticket has already
 * accounted for.
 * @param ticket - the ticket whose attempt was running.
 * @param inputs - every input that reached the ticket, in arrival order.
 * @returns the recovery action and, for a resume, the inputs still to deliver.
 */
export function recover(ticket: TicketRecordValue, inputs: readonly InputMarker[]): RecoveryAction {
  const report = latestReport(ticket)
  if (report !== undefined && RESUMABLE_REPORTS.has(report.state)) {
    const afterReport = inputs.filter(input => input.at > report.at)
    if (!afterReport.some(input => input.reachedWorker === true)) {
      return { action: 'resume', inputs: afterReport }
    }
    return {
      action: 'restart',
      note: `An input reached the worker after its last report (state: ${report.state}) before the host stopped. Continue the work from what the ticket records; do not assume what that attempt had done.`,
    }
  }
  return {
    action: 'restart',
    note: report === undefined
      ? 'The previous attempt ended without a report because the host stopped. Continue the work from what the ticket records; do not assume what that attempt had done.'
      : `The previous attempt ended without a usable report (last state: ${report.state}) because the host stopped. Continue the work from what the ticket records; do not assume what that attempt had done.`,
  }
}

/**
 * Order tickets for recovery, oldest first (`§9.1.4` order row).
 *
 * Restarting newest-first would let a steady arrival of new work keep pushing the ticket that
 * has been waiting longest out of every pass, which is the one case where "no starvation" has
 * to be an explicit ordering rather than an outcome.
 * @param tickets - the tickets to order.
 * @returns a new array, oldest `createdAt` first, ties broken by `id` so the order is stable.
 */
export function recoveryOrder(tickets: readonly TicketRecordValue[]): readonly TicketRecordValue[] {
  return [...tickets].sort((left, right) => left.createdAt === right.createdAt
    ? left.id.localeCompare(right.id)
    : left.createdAt < right.createdAt ? -1 : 1)
}
