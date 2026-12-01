/**
 * What the window asks the Host, in an order that survives a slow answer.
 *
 * Kept out of the React hook on purpose: these are the rules — which slot a failure lands in,
 * whether one refresh may start while another is in flight, which calls are safe to repeat —
 * and a rule that can only be checked by rendering is a rule nobody checks.
 * @module @tzs/panel/controller
 */

import type { TicketListQueryValue } from '@tzs/contracts'
import type { DecideAction, PanelClient, PanelError } from './client.ts'
import type { PanelEvent, PanelState } from './store.ts'

/** The two things a controller needs from its surroundings. */
export interface ControllerDeps {
  readonly client: Pick<
    PanelClient,
    'listTickets' | 'ticketDetail' | 'health' | 'state' | 'sendInput' | 'stopTicket' | 'decideTicket'
  >
  /** Receives every state change; in React this is the reducer's dispatch. */
  readonly dispatch: (event: PanelEvent) => void
  /** The state as it stands, read at the moment a write begins. */
  readonly peek: () => PanelState
}

/** One request, and the two events it can produce. */
async function load<T>(
  deps: ControllerDeps,
  slot: 'tickets' | 'detail' | 'health' | 'state',
  ask: () => Promise<T>,
): Promise<T | undefined> {
  deps.dispatch(loadingEvent(slot))
  try {
    return await ask()
  } catch (error) {
    // A failure here is already a `PanelError` from the client; anything else (a bug in a
    // projection, say) is rethrown rather than dressed as a network problem, because the
    // panel showing "the host is down" for its own exception sends the reader to the wrong
    // place.
    if (!isPanelError(error)) throw error
    deps.dispatch({ type: 'failed', slot, error })
    return undefined
  }
}

/** The loading event for one slot. */
function loadingEvent(slot: 'tickets' | 'detail' | 'health' | 'state'): PanelEvent {
  switch (slot) {
    case 'tickets':
      return { type: 'tickets-loading' }
    case 'detail':
      return { type: 'detail-loading' }
    case 'health':
      return { type: 'health-loading' }
    case 'state':
      return { type: 'state-loading' }
  }
}

/** Whether the value thrown out of the client is one of its own failures. */
function isPanelError(error: unknown): error is PanelError {
  return error instanceof Error && error.name === 'PanelError'
}

/** Refresh the ticket list (`§8.2`). */
export async function loadTickets(deps: ControllerDeps, query: TicketListQueryValue = {}): Promise<void> {
  const page = await load(deps, 'tickets', async () => await deps.client.listTickets(query))
  if (page !== undefined) deps.dispatch({ type: 'tickets-loaded', page })
}

/** Refresh one ticket's detail (`§8.3`). */
export async function loadDetail(deps: ControllerDeps, ticketId: string): Promise<void> {
  const detail = await load(deps, 'detail', async () => await deps.client.ticketDetail(ticketId))
  if (detail !== undefined) deps.dispatch({ type: 'detail-loaded', detail })
}

/** Refresh `/health`. */
export async function loadHealth(deps: ControllerDeps): Promise<void> {
  const health = await load(deps, 'health', async () => await deps.client.health())
  if (health !== undefined) deps.dispatch({ type: 'health-loaded', health })
}

/** Refresh `/state`. */
export async function loadState(deps: ControllerDeps): Promise<void> {
  const state = await load(deps, 'state', async () => await deps.client.state())
  if (state !== undefined) deps.dispatch({ type: 'state-loaded', state })
}

/** What a write did, so a caller can decide whether to refresh. */
export type WriteOutcome = { readonly ok: true } | { readonly ok: false; readonly error: PanelError }

/**
 * Run one write with the busy flag held around it.
 *
 * The flag is set before the call and cleared in a `finally`, so an exception on the way out
 * cannot leave every button in the window disabled forever. A write that fails dispatches the
 * failure into the `detail` slot, which is where the button that issued it lives.
 * @param deps - the client, the dispatch, and the state peek.
 * @param write - the command to issue.
 * @returns whether it landed, and the failure when it did not.
 */
export async function runWrite(deps: ControllerDeps, write: () => Promise<unknown>): Promise<WriteOutcome> {
  deps.dispatch({ type: 'busy', busy: true })
  try {
    await write()
    return { ok: true }
  } catch (error) {
    if (!isPanelError(error)) throw error
    deps.dispatch({ type: 'failed', slot: 'detail', error })
    return { ok: false, error }
  } finally {
    deps.dispatch({ type: 'busy', busy: false })
  }
}

/**
 * Send typed text to a ticket, carrying the revision the person was looking at.
 *
 * The revision comes from the loaded detail rather than from a fresh read: the point of
 * `§8.4`'s check is to catch a view the person formed before somebody else changed the ticket,
 * and re-reading first would silently accept the change they never saw.
 * @param deps - the client, the dispatch, and the state peek.
 * @param ticketId - which ticket.
 * @param text - what the person typed.
 * @returns the write outcome.
 */
export async function submitInput(deps: ControllerDeps, ticketId: string, text: string): Promise<WriteOutcome> {
  const revision = loadedRevision(deps)
  return await runWrite(deps, async () => await deps.client.sendInput(ticketId, text, revision))
}

/**
 * Record a verdict (`§8.6`), carrying the revision the person was looking at.
 * @param deps - the client, the dispatch, and the state peek.
 * @param ticketId - which ticket.
 * @param action - the verb the button stands for.
 * @param text - optional accompanying text (required when `action` is `'answer'`).
 * @returns the write outcome.
 */
export async function submitDecision(
  deps: ControllerDeps,
  ticketId: string,
  action: DecideAction,
  text?: string,
): Promise<WriteOutcome> {
  const revision = loadedRevision(deps)
  // The key names the ticket, the verb, the view it was formed against, and any text — not a
  // random value. A double click therefore carries the same key twice and the Host answers the
  // second with the first result (`§7.7`), which is what a person pressing twice means.
  const parts =
    text === undefined
      ? ['decide', ticketId, action, revision ?? '']
      : ['decide', ticketId, action, revision ?? '', text]
  const key = parts.map(String).join(':')
  return await runWrite(
    deps,
    async () => await deps.client.decideTicket(ticketId, {
      action,
      idempotencyKey: key,
      ...(text === undefined ? {} : { text }),
      ...(revision === undefined ? {} : { expectedRevision: revision }),
    }),
  )
}

/**
 * Ask the Host to stop a ticket (`§8.5`).
 * @param deps - the client, the dispatch, and the state peek.
 * @param ticketId - which ticket.
 * @returns the write outcome.
 */
export async function submitStop(deps: ControllerDeps, ticketId: string): Promise<WriteOutcome> {
  return await runWrite(deps, async () => await deps.client.stopTicket(ticketId))
}

/**
 * The revision a loaded detail was built from.
 *
 * `TicketDetail.revision` is the domain's own token, so this is a read and not a derivation.
 * It is absent until the detail has loaded, and a write without it is an unconditional one —
 * which is allowed (`§8.4` only checks when the caller offers a view) and is exactly what a
 * panel that has not loaded the ticket yet should send.
 * @param detail - the loaded detail.
 * @returns the revision, or `undefined` when nothing is loaded.
 */
function revisionOf(detail: { readonly revision: number }): number {
  return detail.revision
}

/** The revision carried by the detail slot, when it has one. */
function loadedRevision(deps: ControllerDeps): number | undefined {
  const detail = deps.peek().detail
  return detail.status === 'ready' ? revisionOf(detail.value) : undefined
}
