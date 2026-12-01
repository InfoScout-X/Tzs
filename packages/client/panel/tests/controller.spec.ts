import { describe, expect, it } from 'vitest'
import type {
  HealthResponse,
  Page,
  StateResponse,
  TicketDecideResponse,
  TicketDetail,
  TicketInputResponse,
  TicketStopResponse,
  TicketSummary,
} from '@tzs/contracts'
import { PanelError } from '../src/client.ts'
import {
  loadDetail,
  loadHealth,
  loadState,
  loadTickets,
  runWrite,
  submitDecision,
  submitInput,
  submitStop,
  type ControllerDeps,
  type WriteOutcome,
} from '../src/controller.ts'
import { INITIAL, reduce, type PanelEvent, type PanelState } from '../src/store.ts'

const AT = '2026-11-26T08:30:00.000Z'

const PAGE: Page<TicketSummary> = { items: [], nextCursor: null }

const DETAIL: TicketDetail = {
  ticketId: 't-1',
  title: 'ticket t-1',
  stage: { stage: 'person', action: 'review' },
  waitsForPerson: true,
  revision: 7,
  mandate: { strength: 'explicit', revalidatedAt: AT },
  assignments: [],
  inputs: [],
  artifacts: [],
  traceId: 'trace-1',
}

const HEALTH: HealthResponse = { status: 'ok', checks: [] }

const STATE: StateResponse = {
  version: '0.0.0-test',
  build: 'build-test',
  startedAt: AT,
  sessions: { active: 0 },
  tickets: { byStage: { working: 0, person: 0, idle: 0, ended: 0 } },
  queueDepth: 0,
  effects: { pending: 0, running: 0, failed: 0 },
  watchdog: { status: 'healthy', activeFindings: 0 },
  memory: { episodes: 0, operations: 0 },
  residuals: [],
}

/** One recorded call on the fake client. */
interface Recorded {
  readonly method: string
  readonly args: readonly unknown[]
}

/**
 * A client that answers from a scripted outcome and records what it was asked.
 *
 * Built by hand rather than with a mocking library so the assertions below read as the calls the
 * controller makes — the whole point of the spec is the order and the arguments.
 */
class FakeClient {
  readonly calls: Recorded[] = []
  private readonly replay: () => unknown

  constructor(replay: () => unknown = () => undefined) {
    this.replay = replay
  }

  private record(method: string, args: readonly unknown[]): void {
    this.calls.push({ method, args })
  }

  async listTickets(query: unknown): Promise<Page<TicketSummary>> {
    this.record('listTickets', [query])
    this.replay()
    return PAGE
  }

  async ticketDetail(ticketId: string): Promise<TicketDetail> {
    this.record('ticketDetail', [ticketId])
    this.replay()
    return DETAIL
  }

  async health(): Promise<HealthResponse> {
    this.record('health', [])
    this.replay()
    return HEALTH
  }

  async state(): Promise<StateResponse> {
    this.record('state', [])
    this.replay()
    return STATE
  }

  async sendInput(ticketId: string, text: string, expectedRevision?: number): Promise<TicketInputResponse> {
    this.record('sendInput', [ticketId, text, expectedRevision])
    this.replay()
    return { inputId: 'i-1', delivered: false }
  }

  async stopTicket(...args: [ticketId: string, reason?: string]): Promise<TicketStopResponse> {
    this.record('stopTicket', args)
    this.replay()
    return { stopped: true, stopRequestedAt: AT }
  }

  async decideTicket(ticketId: string, args: unknown): Promise<TicketDecideResponse> {
    this.record('decideTicket', [ticketId, args])
    this.replay()
    return { decision: 'reopen', ticketStage: { stage: 'working' } }
  }
}

/**
 * Wire a fake client to a real reducer and collect the events on the way through.
 *
 * The state is folded as events arrive, which is what lets the spec assert both the events
 * dispatched and the state a reader would see — a controller that dispatches the right events in
 * the wrong order passes one and fails the other.
 */
function harness(options: { replay?: () => unknown; detail?: TicketDetail } = {}) {
  const client = new FakeClient(options.replay)
  const events: PanelEvent[] = []
  let current: PanelState = options.detail === undefined
    ? INITIAL
    : reduce(INITIAL, { type: 'detail-loaded', detail: options.detail })
  const deps: ControllerDeps = {
    client,
    dispatch: (event: PanelEvent) => {
      events.push(event)
      current = reduce(current, event)
    },
    peek: () => current,
  }
  return {
    client,
    deps,
    events,
    get state(): PanelState {
      return current
    },
  }
}

/** The failure the client hands back for one code. */
function failure(code: 'stale-revision' | 'ticket-ended'): PanelError {
  return new PanelError(code, 'the host said so', 409, 'trace-9')
}

describe('a load', () => {
  it('announces the request before it makes it', async () => {
    const test = harness()
    const pending = loadTickets(test.deps)
    expect(test.events).toStrictEqual([{ type: 'tickets-loading' }])
    await pending
    expect(test.events).toStrictEqual([
      { type: 'tickets-loading' },
      { type: 'tickets-loaded', page: PAGE },
    ])
  })

  it('passes the query through and defaults it to no filter', async () => {
    const test = harness()
    await loadTickets(test.deps)
    await loadTickets(test.deps, { stage: 'person', limit: 10 })
    expect(test.client.calls).toStrictEqual([
      { method: 'listTickets', args: [{}] },
      { method: 'listTickets', args: [{ stage: 'person', limit: 10 }] },
    ])
  })

  it('puts a failure in its own slot', async () => {
    const test = harness({ replay: () => { throw failure('stale-revision') } })
    await loadTickets(test.deps)
    expect(test.events).toStrictEqual([
      { type: 'tickets-loading' },
      { type: 'failed', slot: 'tickets', error: failure('stale-revision') },
    ])
    expect(test.state.tickets.status).toBe('failed')
  })

  it('rethrows anything that is not the client talking', async () => {
    // A projection bug shown as "the host is down" sends the reader to the wrong place, and hides
    // the bug from whoever reads the log.
    const test = harness({ replay: () => { throw new TypeError('cannot read properties of undefined') } })
    await expect(loadTickets(test.deps)).rejects.toThrow(TypeError)
    expect(test.events).toStrictEqual([{ type: 'tickets-loading' }])
  })

  it('loads each of the four slots into its own place', async () => {
    const test = harness()
    await loadTickets(test.deps)
    await loadDetail(test.deps, 't-1')
    await loadHealth(test.deps)
    await loadState(test.deps)
    expect(test.state.tickets.status).toBe('ready')
    expect(test.state.detail.status).toBe('ready')
    expect(test.state.health.status).toBe('ready')
    expect(test.state.state.status).toBe('ready')
    expect(test.client.calls.map(call => call.method)).toStrictEqual([
      'listTickets',
      'ticketDetail',
      'health',
      'state',
    ])
  })
})

describe('a write', () => {
  it('holds the busy flag around the call and clears it after', async () => {
    const test = harness()
    let duringCall: boolean | undefined
    const outcome = await runWrite(test.deps, async () => {
      duringCall = test.state.busy
    })
    expect(outcome).toStrictEqual({ ok: true })
    expect(duringCall).toBe(true)
    expect(test.state.busy).toBe(false)
  })

  it('clears the flag even when the write throws something unexpected', async () => {
    // The `finally` is the whole reason a bug cannot leave every button in the window disabled.
    const test = harness()
    await expect(runWrite(test.deps, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(test.state.busy).toBe(false)
  })

  it('reports a PanelError instead of throwing it, and lands it on the detail', async () => {
    const test = harness({ replay: () => { throw failure('ticket-ended') } })
    const outcome = await submitStop(test.deps, 't-1')
    expect(outcome).toStrictEqual({ ok: false, error: failure('ticket-ended') })
    expect(test.state.detail).toStrictEqual({ status: 'failed', error: failure('ticket-ended') })
  })

  it('carries the revision the person was looking at', async () => {
    const test = harness({ detail: DETAIL })
    await submitInput(test.deps, 't-1', 'please retry')
    expect(test.client.calls).toStrictEqual([
      { method: 'sendInput', args: ['t-1', 'please retry', 7] },
    ])
  })

  it('sends no revision when nothing is loaded, which is the unconditional write', async () => {
    const test = harness()
    await submitInput(test.deps, 't-1', 'please retry')
    expect(test.client.calls).toStrictEqual([
      { method: 'sendInput', args: ['t-1', 'please retry', undefined] },
    ])
  })

  it('does not re-read the detail before writing, because that would accept a change nobody saw', async () => {
    const test = harness({ detail: DETAIL })
    await submitDecision(test.deps, 't-1', 'accept')
    expect(test.client.calls.map(call => call.method)).toStrictEqual(['decideTicket'])
  })

  it('names the verdict by the ticket, the verb, and the view it was formed against', async () => {
    const test = harness({ detail: DETAIL })
    await submitDecision(test.deps, 't-1', 'rework')
    expect(test.client.calls).toStrictEqual([
      {
        method: 'decideTicket',
        args: ['t-1', { action: 'rework', idempotencyKey: 'decide:t-1:rework:7', expectedRevision: 7 }],
      },
    ])
  })

  it('gives two presses of the same button the same key', async () => {
    // `§7.7`: the second press is answered with the first result, which is what pressing twice
    // means. A random key would make it two commands.
    const test = harness({ detail: DETAIL })
    await submitDecision(test.deps, 't-1', 'accept')
    await submitDecision(test.deps, 't-1', 'accept')
    const keys = test.client.calls.map(call => (call.args[1] as { idempotencyKey: string }).idempotencyKey)
    expect(keys).toStrictEqual(['decide:t-1:accept:7', 'decide:t-1:accept:7'])
  })

  it('gives two different verdicts different keys', async () => {
    const test = harness({ detail: DETAIL })
    await submitDecision(test.deps, 't-1', 'accept')
    await submitDecision(test.deps, 't-1', 'drop')
    const keys = test.client.calls.map(call => (call.args[1] as { idempotencyKey: string }).idempotencyKey)
    expect(keys[0]).not.toBe(keys[1])
  })

  it('stops a ticket without a reason it was never given', async () => {
    const test = harness()
    const outcome: WriteOutcome = await submitStop(test.deps, 't-1')
    expect(outcome).toStrictEqual({ ok: true })
    expect(test.client.calls).toStrictEqual([{ method: 'stopTicket', args: ['t-1'] }])
  })

  it('sends drop and answer decisions with deterministic keys and answer text', async () => {
    const test = harness({ detail: DETAIL })
    await submitDecision(test.deps, 't-1', 'drop')
    await submitDecision(test.deps, 't-1', 'answer', 'use sqlite')
    await submitDecision(test.deps, 't-1', 'answer', 'use sqlite')
    await submitDecision(test.deps, 't-1', 'answer', 'use postgres')
    expect(test.client.calls).toStrictEqual([
      {
        method: 'decideTicket',
        args: ['t-1', { action: 'drop', idempotencyKey: 'decide:t-1:drop:7', expectedRevision: 7 }],
      },
      {
        method: 'decideTicket',
        args: [
          't-1',
          {
            action: 'answer',
            text: 'use sqlite',
            idempotencyKey: 'decide:t-1:answer:7:use sqlite',
            expectedRevision: 7,
          },
        ],
      },
      {
        method: 'decideTicket',
        args: [
          't-1',
          {
            action: 'answer',
            text: 'use sqlite',
            idempotencyKey: 'decide:t-1:answer:7:use sqlite',
            expectedRevision: 7,
          },
        ],
      },
      {
        method: 'decideTicket',
        args: [
          't-1',
          {
            action: 'answer',
            text: 'use postgres',
            idempotencyKey: 'decide:t-1:answer:7:use postgres',
            expectedRevision: 7,
          },
        ],
      },
    ])
  })
})
