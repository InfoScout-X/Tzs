/**
 * Which events are worth interrupting a person for (`§9.6`).
 *
 * The default is silence. A ticket that reaches the review stage, or a worker that reports
 * being blocked, is visible in the panel and does not need a second channel telling the
 * person what their own screen already says. What does earn a notification is a question
 * that only the person can answer, and a critical finding whose whole point is that nobody
 * is watching (`§9.6`).
 *
 * Modelling the decision as a function keeps it testable and keeps the delivery channel out
 * of the domain: the caller decides how to reach the person, this decides whether to try.
 * @module @tzs/core/notify
 */

import type { Severity } from '@tzs/orchestration-store'
import type { TicketStage } from './stage.ts'

/** Why a notification would be sent. Absence of one means silence. */
export type NoticeReason = 'person' | 'critical-finding'

/** What the caller knows about the moment. */
export interface NoticeInput {
  /** Stage the ticket is in, as `ticketStage` computed it. */
  readonly stage: TicketStage
  /** Severity of the finding being reported, when this is a Watchdog observation. */
  readonly severity?: Severity
}

/**
 * Decide whether an event earns a notification.
 * @param input - the stage and, for findings, its severity.
 * @returns the reason to notify, or undefined to stay silent.
 */
export function noticeReason(input: NoticeInput): NoticeReason | undefined {
  // A critical finding outranks the stage: it can arrive while the ticket sits in `idle`,
  // where the stage alone would say nothing is happening. That is exactly the case the
  // notification exists for.
  if (input.severity === 'critical') return 'critical-finding'
  // Every `person` action is a question waiting on a human — review, answer, delivery, and
  // the two failure reports that also hand the ticket back. One notification per question;
  // the panel shows the rest.
  if (input.stage.stage === 'person') return 'person'
  return undefined
}
