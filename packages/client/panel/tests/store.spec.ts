import { describe, expect, it } from 'vitest'
import type {
  FindingView,
  HealthResponse,
  Page,
  StateResponse,
  TicketDetail,
  TicketSummary,
} from '@tzs/contracts'
import { PanelError } from '../src/client.ts'
import {
  INITIAL,
  errorOf,
  isIdle,
  isLoading,
  reduce,
  valueOf,
  type PanelState,
} from '../src/store.ts'

/** A summary with only the fields the store looks at. */
function summary(id: string): TicketSummary {
  return { ticketId: id, title: `ticket ${id}`, stage: { stage: 'working' }, waitsForPerson: false }
}

const PAGE: Page<TicketSummary> = { items: [summary('a')], nextCursor: null }

const DETAIL: TicketDetail = {
  ticketId: 'a',
  title: 'ticket a',
  stage: { stage: 'working' },
  waitsForPerson: false,
  revision: 3,
  mandate: { strength: 'explicit', revalidatedAt: '2026-11-26T08:30:00.000Z' },
  assignments: [],
  inputs: [],
  artifacts: [],
  traceId: 'trace-1',
}

const HEALTH: HealthResponse = {
  status: 'ok',
  checks: [{ name: 'store', status: 'ok', at: '2026-11-26T08:30:00.000Z' }],
}

const STATE: StateResponse = {
  version: '0.0.0-test',
  build: 'build-test',
  startedAt: '2026-11-26T08:00:00.000Z',
  sessions: { active: 0 },
  tickets: { byStage: { working: 1, person: 0, idle: 0, ended: 0 } },
  queueDepth: 0,
  effects: { pending: 0, running: 0, failed: 0 },
  watchdog: { status: 'healthy', activeFindings: 0 },
  memory: { episodes: 0, operations: 0 },
  residuals: [],
}

const FINDINGS: readonly FindingView[] = []

function failure(code: 'stale-revision' | 'conflict'): PanelError {
  return new PanelError(code, 'the host said so', 409, 'trace-9')
}

/** Fold a list of events over the initial state. */
function fold(...events: Parameters<typeof reduce>[1][]): PanelState {
  return events.reduce(reduce, INITIAL)
}

describe('the initial state', () => {
  it('has asked nothing and is not busy', () => {
    expect(isIdle(INITIAL.tickets)).toBe(true)
    expect(isIdle(INITIAL.detail)).toBe(true)
    expect(isIdle(INITIAL.health)).toBe(true)
    expect(isIdle(INITIAL.state)).toBe(true)
    expect(INITIAL.busy).toBe(false)
  })
})

describe('a load', () => {
  it('is loading between the request and the answer', () => {
    const state = fold({ type: 'tickets-loading' })
    expect(isLoading(state.tickets)).toBe(true)
    expect(valueOf(state.tickets)).toBeUndefined()
  })

  it('holds the answer once it arrives', () => {
    const state = fold({ type: 'tickets-loading' }, { type: 'tickets-loaded', page: PAGE })
    expect(valueOf(state.tickets)).toStrictEqual(PAGE)
    expect(errorOf(state.tickets)).toBeUndefined()
  })

  it('replaces a previous answer rather than adding to it', () => {
    const second: Page<TicketSummary> = { items: [summary('b')], nextCursor: null }
    const state = fold(
      { type: 'tickets-loaded', page: PAGE },
      { type: 'tickets-loaded', page: second },
    )
    expect(valueOf(state.tickets)).toStrictEqual(second)
  })

  it('keeps the revision of the detail it holds, which is what a write is checked against', () => {
    // The controller reads this number when a verdict starts, and nothing else in the panel can
    // produce it: dropping it here would make every write unconditional.
    const state = fold({ type: 'detail-loaded', detail: DETAIL })
    expect(valueOf(state.detail)?.revision).toBe(3)
  })

  it('clears an earlier failure when a retry starts', () => {
    // Otherwise the window shows the old error and a spinner at the same time, and the reader
    // cannot tell whether the second attempt is still running or already gave up.
    const state = fold(
      { type: 'failed', slot: 'tickets', error: failure('conflict') },
      { type: 'tickets-loading' },
    )
    expect(errorOf(state.tickets)).toBeUndefined()
    expect(isLoading(state.tickets)).toBe(true)
  })
})

describe('a failure', () => {
  it('lands in the slot that was being loaded and nowhere else', () => {
    // A window that forgets what it knew reports an outage of everything.
    const state = fold(
      { type: 'tickets-loaded', page: PAGE },
      { type: 'health-loaded', health: HEALTH },
      { type: 'failed', slot: 'detail', error: failure('stale-revision') },
    )
    expect(errorOf(state.detail)?.code).toBe('stale-revision')
    expect(valueOf(state.tickets)).toStrictEqual(PAGE)
    expect(valueOf(state.health)).toStrictEqual(HEALTH)
  })

  it('drops the value the slot used to hold', () => {
    const state = fold(
      { type: 'tickets-loaded', page: PAGE },
      { type: 'failed', slot: 'tickets', error: failure('conflict') },
    )
    expect(valueOf(state.tickets)).toBeUndefined()
    expect(errorOf(state.tickets)?.code).toBe('conflict')
  })

  it('keeps the trace id, which is the only thing a support request can act on', () => {
    const state = fold({ type: 'failed', slot: 'health', error: failure('conflict') })
    expect(errorOf(state.health)?.traceId).toBe('trace-9')
  })
})

describe('the busy flag', () => {
  it('follows the events it is given', () => {
    expect(fold({ type: 'busy', busy: true }).busy).toBe(true)
    expect(fold({ type: 'busy', busy: true }, { type: 'busy', busy: false }).busy).toBe(false)
  })

  it('does not disturb anything loaded', () => {
    const state = fold(
      { type: 'tickets-loaded', page: PAGE },
      { type: 'busy', busy: true },
    )
    expect(valueOf(state.tickets)).toStrictEqual(PAGE)
  })
})

describe('the slot readers', () => {
  it('answer undefined for a slot in the wrong state', () => {
    expect(valueOf(INITIAL.detail)).toBeUndefined()
    expect(errorOf(INITIAL.detail)).toBeUndefined()
    expect(isLoading(INITIAL.detail)).toBe(false)
    expect(isIdle(INITIAL.detail)).toBe(true)
  })

  it('report each state exactly once', () => {
    const loading = fold({ type: 'state-loading' })
    const ready = fold({ type: 'state-loaded', state: STATE })
    const failed = fold({ type: 'failed', slot: 'state', error: failure('conflict') })
    expect([isIdle(loading.state), isLoading(loading.state)]).toStrictEqual([false, true])
    expect([isIdle(ready.state), isLoading(ready.state)]).toStrictEqual([false, false])
    expect(valueOf(ready.state)).toStrictEqual(STATE)
    expect([isIdle(failed.state), isLoading(failed.state)]).toStrictEqual([false, false])
    expect(errorOf(failed.state)?.code).toBe('conflict')
  })
})

describe('the finding list', () => {
  it('is not part of the reducer, because it is not a slot the window keeps', () => {
    // Findings are read on demand and dropped when the view closes; keeping them in `PanelState`
    // would mean deciding when they expire. `FINDINGS` documents that the page type exists and is
    // deliberately unused rather than forgotten.
    expect(FINDINGS).toStrictEqual([])
    expect(Object.keys(INITIAL).toSorted()).toStrictEqual(['busy', 'detail', 'health', 'state', 'tickets'])
  })
})
