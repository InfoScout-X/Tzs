/**
 * The order the panel puts tickets in, which is not the order the wire sends them.
 *
 * `§8.2` answers newest first, because a list of everything is what a person wants when they
 * are looking for something they remember. The queue of things waiting on a person is the
 * opposite question: `00-specification.md:246` asks for "person stage first, oldest first", so
 * the ticket that has been waiting longest sits at the top.
 *
 * Ordering happens here rather than on the Host for a reason worth stating: the Host pages by
 * `(createdAt, id)` and a re-sort by a different key cannot be paginated by that key. Doing it
 * in the panel keeps one honest page order and makes the re-sort the panel's own business.
 * @module @tzs/panel/order
 */

import type { TicketSummary } from '@tzs/contracts'

/**
 * Turn a newest-first page into an oldest-first one.
 *
 * Only within the page it was given: `§8.2` pages by `(createdAt, id)` descending, so a later
 * page holds older tickets. Reversing each page is exact; concatenating pages is the caller's
 * job if it wants more than one.
 * @param tickets - a page in the order the Host sent it.
 * @returns the same tickets, oldest first.
 */
export function oldestFirst(tickets: readonly TicketSummary[]): readonly TicketSummary[] {
  return [...tickets].reverse()
}

/**
 * Whether this ticket is waiting on a person.
 *
 * Reads the stage, not `waitsForPerson`. The two answer different questions: `§9.1.1` sets
 * `waitsForPerson` only for a `blocked` or `failed` report, while a ticket sitting in
 * `person/review` is also waiting for somebody to press a button. The queue asks the wider
 * question — "is this mine to move" — and the flag answers the narrower one.
 * @param ticket - one row from `§8.2`.
 * @returns true when the ticket cannot progress without a person.
 */
export function needPerson(ticket: TicketSummary): boolean {
  return ticket.stage.stage === 'person'
}

/**
 * The list a person should work through, in the order `:246` asks for.
 * @param tickets - one page from `§8.2`, newest first.
 * @returns tickets needing a person first (oldest first), then the rest (oldest first).
 */
export function personQueue(tickets: readonly TicketSummary[]): readonly TicketSummary[] {
  const oldest = oldestFirst(tickets)
  return [...oldest.filter(needPerson), ...oldest.filter(ticket => !needPerson(ticket))]
}

/**
 * How many tickets on this page are waiting for a person.
 * @param tickets - one page from `§8.2`.
 * @returns the count shown beside the queue heading.
 */
export function personCount(tickets: readonly TicketSummary[]): number {
  return tickets.filter(needPerson).length
}
