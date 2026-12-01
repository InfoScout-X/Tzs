/**
 * The React binding: one reducer, one client, and the handful of callbacks a window needs.
 *
 * Everything worth testing already lives in `store.ts` and `controller.ts`. What is left here is
 * the wiring — `useReducer`, a memoised client, callbacks that do not change identity on every
 * render — and that is deliberately all, so a bug in the panel is a bug in a rule rather than in
 * a hook.
 * @module @tzs/panel/usePanel
 */

import { useCallback, useMemo, useReducer, useRef } from 'react'
import type { TicketListQueryValue } from '@tzs/contracts'
import { PanelClient, type DecideAction, type PanelClientOptions } from './client.ts'
import type { ControllerDeps, WriteOutcome } from './controller.ts'
import { loadDetail, loadHealth, loadState, loadTickets, submitDecision, submitInput, submitStop } from './controller.ts'
import { INITIAL, reduce, type PanelEvent, type PanelState } from './store.ts'

/** What a component gets back from {@link usePanel}. */
export interface Panel {
  readonly state: PanelState
  readonly client: PanelClient
  readonly refreshTickets: (query?: TicketListQueryValue) => Promise<void>
  readonly refreshDetail: (ticketId: string) => Promise<void>
  readonly refreshHealth: () => Promise<void>
  readonly refreshState: () => Promise<void>
  readonly decide: (ticketId: string, action: DecideAction, text?: string) => Promise<WriteOutcome>
  readonly answer: (ticketId: string, text: string) => Promise<WriteOutcome>
  readonly stop: (ticketId: string) => Promise<WriteOutcome>
  readonly say: (ticketId: string, text: string) => Promise<WriteOutcome>
}

/**
 * Wire a panel to a Host.
 *
 * `stateRef` exists because the controller reads the loaded detail's revision at the moment a
 * write starts, and a callback closed over a render's `state` would read a view from before the
 * last refresh — sending a revision the person never saw.
 * @param options - origin, token, and optionally the fetch and sleep implementations.
 * @returns the state and the callbacks that move it.
 */
export function usePanel(options: PanelClientOptions): Panel {
  const client = useMemo(
    () => new PanelClient(options),
    // Deliberately keyed on the two values that name a Host. A new `fetch` or `sleep` on a later
    // render is a test's business, not a reason to rebuild a client that holds no connection.
    [options.origin, options.token],
  )
  const [state, dispatch] = useReducer(reduce, INITIAL)
  const stateRef = useRef(state)
  stateRef.current = state

  const deps = useMemo<ControllerDeps>(
    () => ({
      client,
      dispatch: (event: PanelEvent) => {
        dispatch(event)
      },
      peek: () => stateRef.current,
    }),
    [client],
  )

  const refreshTickets = useCallback(
    async (query: TicketListQueryValue = {}) => {
      await loadTickets(deps, query)
    },
    [deps],
  )
  const refreshDetail = useCallback(
    async (ticketId: string) => {
      await loadDetail(deps, ticketId)
    },
    [deps],
  )
  const refreshHealth = useCallback(async () => {
    await loadHealth(deps)
  }, [deps])
  const refreshState = useCallback(async () => {
    await loadState(deps)
  }, [deps])

  const decide = useCallback(
    async (ticketId: string, action: DecideAction, text?: string) =>
      await submitDecision(deps, ticketId, action, text),
    [deps],
  )
  const answer = useCallback(
    async (ticketId: string, text: string) => await submitDecision(deps, ticketId, 'answer', text),
    [deps],
  )
  const stop = useCallback(async (ticketId: string) => await submitStop(deps, ticketId), [deps])
  const say = useCallback(
    async (ticketId: string, text: string) => await submitInput(deps, ticketId, text),
    [deps],
  )

  return { state, client, refreshTickets, refreshDetail, refreshHealth, refreshState, decide, answer, stop, say }
}
