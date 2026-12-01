/**
 * The panel's one piece of client state: what the window is currently showing.
 *
 * A reducer rather than hooks inside components, so the rule "one load, one error" is testable
 * without a DOM and without React. The components below render these values; nothing else
 * decides what an empty list means or when a spinner replaces it.
 * @module @tzs/panel/store
 */

import type { HealthResponse, Page, StateResponse, TicketDetail, TicketSummary } from '@tzs/contracts'
import { PanelError } from './client.ts'

/** What one loaded thing looks like: not asked yet, being asked, answered, or failed. */
export type Loaded<T> =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'failed'; readonly error: PanelError }

/** Everything the window shows. */
export interface PanelState {
  readonly tickets: Loaded<Page<TicketSummary>>
  readonly detail: Loaded<TicketDetail>
  readonly health: Loaded<HealthResponse>
  readonly state: Loaded<StateResponse>
  /** True while a write is in flight, so the buttons that issued it can disable themselves. */
  readonly busy: boolean
}

/** Fresh state: nothing has been asked yet, and nothing is in flight. */
export const INITIAL: PanelState = {
  tickets: { status: 'idle' },
  detail: { status: 'idle' },
  health: { status: 'idle' },
  state: { status: 'idle' },
  busy: false,
}

/** Every event the window can receive. */
export type PanelEvent =
  | { readonly type: 'tickets-loading' }
  | { readonly type: 'tickets-loaded'; readonly page: Page<TicketSummary> }
  | { readonly type: 'detail-loading' }
  | { readonly type: 'detail-loaded'; readonly detail: TicketDetail }
  | { readonly type: 'health-loading' }
  | { readonly type: 'health-loaded'; readonly health: HealthResponse }
  | { readonly type: 'state-loading' }
  | { readonly type: 'state-loaded'; readonly state: StateResponse }
  | { readonly type: 'failed'; readonly slot: 'tickets' | 'detail' | 'health' | 'state'; readonly error: PanelError }
  | { readonly type: 'busy'; readonly busy: boolean }

/**
 * Fold one event into the state.
 *
 * A failure lands in the slot that was being loaded and nowhere else: a failed ticket refresh
 * must not blank the health board, because a window that forgets what it knew reports an
 * outage of everything.
 * @param state - the state before the event.
 * @param event - what just happened.
 * @returns the state after it.
 */
export function reduce(state: PanelState, event: PanelEvent): PanelState {
  switch (event.type) {
    case 'tickets-loading':
      return { ...state, tickets: { status: 'loading' } }
    case 'tickets-loaded':
      return { ...state, tickets: { status: 'ready', value: event.page } }
    case 'detail-loading':
      return { ...state, detail: { status: 'loading' } }
    case 'detail-loaded':
      return { ...state, detail: { status: 'ready', value: event.detail } }
    case 'health-loading':
      return { ...state, health: { status: 'loading' } }
    case 'health-loaded':
      return { ...state, health: { status: 'ready', value: event.health } }
    case 'state-loading':
      return { ...state, state: { status: 'loading' } }
    case 'state-loaded':
      return { ...state, state: { status: 'ready', value: event.state } }
    case 'failed':
      return { ...state, [event.slot]: { status: 'failed', error: event.error } }
    case 'busy':
      return { ...state, busy: event.busy }
  }
}

/**
 * The value in a slot, or `undefined` when there is not one yet.
 * @param slot - one of the loaded slots.
 * @returns the value when the slot is ready.
 */
export function valueOf<T>(slot: Loaded<T>): T | undefined {
  return slot.status === 'ready' ? slot.value : undefined
}

/**
 * The error in a slot, or `undefined` when the slot is not failed.
 * @param slot - one of the loaded slots.
 * @returns the failure when the slot is failed.
 */
export function errorOf<T>(slot: Loaded<T>): PanelError | undefined {
  return slot.status === 'failed' ? slot.error : undefined
}

/**
 * Whether a slot has never been asked.
 * @param slot - one of the loaded slots.
 * @returns true before the first request.
 */
export function isIdle<T>(slot: Loaded<T>): boolean {
  return slot.status === 'idle'
}

/**
 * Whether a slot is being asked right now.
 * @param slot - one of the loaded slots.
 * @returns true while in flight.
 */
export function isLoading<T>(slot: Loaded<T>): boolean {
  return slot.status === 'loading'
}
