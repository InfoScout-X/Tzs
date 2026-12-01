/**
 * Ticket stage classification, ported from `§9.1.1` (SA `core/stage.ts:9-21`).
 *
 * The order of the checks *is* the rule: a ticket that matches several rows takes the first,
 * and evaluating the rows in parallel then picking a best answer would give a different
 * result. Each branch below is one row of the table, in table order, and the tests pin the
 * order by constructing tickets that match more than one row.
 * @module @tzs/core/stage
 */

import type { TicketRecord } from '@tzs/contracts'

/** High-level stage of a ticket (`§7.1`). */
export interface TicketStage {
  readonly stage: 'working' | 'person' | 'idle' | 'ended'
  /**
   * Concrete reason the ticket is on a person's desk. Present only on `person`, and
   * `queued` only on `working`: a client that renders one badge needs the coarse stage,
   * and one that shows a next action needs this.
   */
  readonly action?: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' | 'queued'
}

/**
 * What a caller must tell {@link ticketStage} about a ticket's inputs.
 *
 * Inputs live in the `delivery` table rather than in the ticket's own JSON, so the rule
 * receives them instead of reaching for a store. Only the fields the rule reads are here.
 */
export interface InputMarker {
  /** When the input reached the ticket, ISO 8601 UTC. */
  readonly at: string
  /** Whether a person wrote it, as opposed to a bot, CI, or this agent. */
  readonly human: boolean
  /** Whether it reached the ticket only on a thread its executor follows for context. */
  readonly context?: boolean
  /**
   * Whether this input had already been delivered to or consumed by the worker before a crash
   * (`§9.1.4`). When true for an input newer than the latest report, recovery must restart
   * because the worker may have performed unrecorded work.
   */
  readonly reachedWorker?: boolean
}

/**
 * The latest assignment of a ticket, which is the only one whose state decides the stage.
 * @param ticket - ticket record.
 * @returns the last assignment, or undefined when the ticket has none.
 */
export function latestAssignment(ticket: Pick<TicketRecord, 'assignments'>): TicketRecord['assignments'][number] | undefined {
  return ticket.assignments.at(-1)
}

/**
 * The latest report any assignment made, which is what the ticket last said about its work.
 * @param ticket - ticket record.
 * @returns the most recent report, or undefined when no assignment reported yet.
 */
export function latestReport(
  ticket: Pick<TicketRecord, 'assignments'>,
): TicketRecord['assignments'][number]['report'] {
  return ticket.assignments.findLast(assignment => assignment.report !== undefined)?.report
}

/**
 * Whether a ticket waits for a person: its latest assignment reported `blocked` or `failed`,
 * and no person's message has reached it since (`§9.1.1` row 5).
 *
 * A later report that is neither, a person's message, or a retry — which starts a new
 * assignment — all lift the wait.
 * @param ticket - ticket record.
 * @param inputs - the ticket's inputs; only human, non-context ones lift the wait.
 */
export function waitsForPerson(ticket: Pick<TicketRecord, 'assignments'>, inputs: readonly InputMarker[]): boolean {
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  return !inputs.some(input => input.human && input.context !== true && input.at > report.at)
}

/**
 * Classify a ticket's stage by the `§9.1.1` table, first matching row wins.
 * @param ticket - ticket record.
 * @param inputs - the ticket's inputs, used by row 5.
 * @returns the stage and, where one exists, the action a person or worker must take.
 */
export function ticketStage(ticket: TicketRecord, inputs: readonly InputMarker[]): TicketStage {
  // 1. An ended ticket is ended whatever else is true of it, including an open question.
  if (ticket.ended !== undefined) return { stage: 'ended' }
  // 2. A failed delivery is the person's to look at before any other claim on their attention.
  if (ticket.delivery !== undefined) return { stage: 'person', action: 'delivery' }
  // 3. An open question outranks a report: the worker is not the one who can answer it.
  if (ticket.attention !== undefined) return { stage: 'person', action: 'answer' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  // 4. A ready result waits for a person's review.
  if (report === 'ready') return { stage: 'person', action: 'review' }
  // 5. block/failed only asks for a person while nobody has answered since; a human follow-up
  // returns the ticket to the executor, which falls through to the working rows below.
  if ((report === 'blocked' || report === 'failed') && waitsForPerson(ticket, inputs)) {
    return { stage: 'person', action: report }
  }
  // 6. No assignment yet, or one that has not started: the work is queued.
  if (assignment === undefined || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  // 7. A worker that reported waiting, or an attempt that ended, means nothing is running.
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  // 8. Anything else — a running attempt, a progress report — is work in flight.
  return { stage: 'working' }
}

/**
 * Whether a new attempt would help (`§9.1.1`, SA `canRetry`).
 *
 * True when the ticket is open and either waits for a person or has an undelivered input.
 * A ticket whose worker is still busy is excluded on purpose: retrying it would interrupt
 * work that is already making progress.
 * @param ticket - ticket record.
 * @param inputs - the ticket's inputs.
 */
export function canRetry(ticket: TicketRecord, inputs: readonly InputMarker[]): boolean {
  return ticket.ended === undefined && (waitsForPerson(ticket, inputs) || ticket.delivery !== undefined)
}
