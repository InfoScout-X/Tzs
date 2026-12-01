/**
 * `§12.1` golden samples A, B, C, D, F and G, driven through the socket.
 *
 * The samples are the acceptance evidence `§13` T4 names, so they are written the way a
 * caller meets them: an HTTP request in, a status and a body out, backed by real SQLite
 * tables, `Engine`, `EffectQueue`, `WatchdogService`, `recover`, and on-disk spill files.
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EffectQueue,
  Engine,
  Queries,
  WatchdogService,
  recover,
  recoveryOrder,
  type CommandContext,
} from '@tzs/core'
import { ApiError, workerSessionId } from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { listen, type Bound, type Principal } from '../src/index.ts'

const TOKEN = 'golden-token'
const AT = '2026-11-26T08:30:00.000Z'

const scratch: string[] = []
const stores: Store[] = []
const bounds: Bound[] = []

afterEach(async () => {
  for (const bound of bounds.splice(0)) await bound.close()
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

interface Harness {
  readonly directory: string
  readonly spillDirectory: string
  readonly store: Store
  readonly engine: Engine
  readonly effects: EffectQueue
  readonly watchdog: WatchdogService
  readonly origin: string
  call(path: string, init?: RequestInit): Promise<Response>
}

let counter = 0
function command(): CommandContext {
  counter += 1
  const suffix = String(counter).padStart(12, '0')
  return {
    commandId: `00000000-0000-4000-8000-${suffix}`,
    traceId: `trace-${suffix}`,
    causationId: `cause-${suffix}`,
    actor: { source: 'local', id: 'root_user' },
    principal: 'root_user',
  }
}

let clock = Date.parse(AT)
async function harness(): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-golden-'))
  const spillDirectory = join(directory, 'spill')
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  const engine = new Engine(store, { now: () => clock, listed: () => true, mode: () => 'auto' })
  const effects = new EffectQueue(
    store,
    {
      launch: (task) => {
        const assignmentId = String(task.payload['assignmentId'])
        engine.assignmentStarted(assignmentId, command())
      },
    },
    { now: () => clock },
  )
  const watchdog = new WatchdogService(store, { now: () => clock })
  const queries = new Queries(store, {
    version: '0.0.0-test',
    build: 'build-test',
    startedAt: '2026-11-26T08:00:00.000Z',
  })
  const tokens: ReadonlyMap<string, Principal> = new Map([[TOKEN, 'root_user']])
  const bound = await listen({ engine, queries, tokens, spillDirectory })
  bounds.push(bound)
  return {
    directory,
    spillDirectory,
    store,
    engine,
    effects,
    watchdog,
    origin: bound.origin,
    call: (path, init = {}) =>
      fetch(`${bound.origin}/api/v1${path}`, {
        ...init,
        headers: {
          'x-tzs-request': '1',
          authorization: `Bearer ${TOKEN}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
      }),
  }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

/** Move the injected clock, so a lifecycle can be read in order afterwards. */
function tick(instant: string): void {
  clock = Date.parse(instant)
}

describe('§12.1 sample A — the full life of one local request', () => {
  it('walks a trigger from accepted to a review a person can decide and drains effects', async () => {
    const test = await harness()
    tick('2026-11-26T09:00:00.000Z')

    const created = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'demo',
        externalId: 'm1',
        text: '修复 webhook 重试',
      }),
    })
    expect(created.status).toBe(202)
    const opened = await json(created)
    // `disposition=accepted`
    expect(opened['disposition']).toBe('accepted')
    const ticketId = String(opened['ticketId'])

    // `§10.3`: `POST /triggers` atomically creates Ticket + initial Input + pending attempt 1 + launch effect.
    const queued = await json(await test.call(`/tickets/${ticketId}`))
    expect(queued['stage']).toStrictEqual({ stage: 'working', action: 'queued' })
    const initialAssignments = queued['assignments'] as Record<string, unknown>[]
    expect(initialAssignments).toHaveLength(1)
    expect(initialAssignments[0]).toMatchObject({ state: 'pending', attempt: 1 })
    const attempt = String(initialAssignments[0]?.['assignmentId'])
    expect(test.effects.stats().pending).toBe(1)

    // `workerSessionId=worker-<ticketId>`: verified against the contract helper.
    expect(workerSessionId(ticketId)).toBe(`worker-${ticketId}`)

    // Drain the launch effect so the executor starts attempt 1.
    tick('2026-11-26T09:01:00.000Z')
    const drained = await test.effects.drain()
    expect(drained).toBe(1)
    expect(test.effects.stats().pending).toBe(0)

    const running = await json(await test.call(`/tickets/${ticketId}`))
    // `working/queued→working`
    expect(running['stage']).toStrictEqual({ stage: 'working' })
    const assignments = running['assignments'] as Record<string, unknown>[]
    expect(assignments).toHaveLength(1)
    expect(assignments[0]).toMatchObject({ state: 'running', attempt: 1 })

    // The turn ends with a result.
    tick('2026-11-26T09:05:00.000Z')
    test.engine.turnEnded(attempt, 'ready', 'Retry logic fixed', command())
    const review = await json(await test.call(`/tickets/${ticketId}`))
    // `→person/review`
    expect(review['stage']).toStrictEqual({ stage: 'person', action: 'review' })
    expect(review['latestReport']).toStrictEqual({ state: 'ready', at: '2026-11-26T09:05:00.000Z' })
    expect(review['waitsForPerson']).toBe(false)

    // The list shows the same ticket under the same stage, which is what the panel renders.
    const list = await json(await test.call('/tickets?stage=person'))
    const items = list['items'] as Record<string, unknown>[]
    expect(items).toHaveLength(1)
    expect(items[0]?.['ticketId']).toBe(ticketId)

    // A person accepts, and the ticket is done with zero pending effects remaining.
    tick('2026-11-26T09:06:00.000Z')
    const decided = await json(
      await test.call(`/tickets/${ticketId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ action: 'accept' }),
      }),
    )
    expect(decided['decision']).toBe('accept')
    expect(decided['ticketStage']).toStrictEqual({ stage: 'ended' })

    const ended = await json(await test.call(`/tickets/${ticketId}`))
    expect(ended['outcome']).toBe('completed')
    expect(test.effects.stats().pending).toBe(0)
  })

  it('withdraws the mandate when the ticket ends and transitions queued deliveries to cancelled', async () => {
    const test = await harness()
    tick('2026-11-26T09:00:00.000Z')
    const opened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'm1', text: '修复 webhook 重试' }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const attempt = test.engine.ticket(ticketId).assignments[0]!.id
    await test.effects.drain()
    test.engine.turnEnded(attempt, 'ready', 'done', command())

    // A follow-up typed while the ticket waits for review sits in the delivery queue.
    const inputResp = await test.call(`/tickets/${ticketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'one more thing' }),
    })
    expect(inputResp.status).toBe(202)

    const queuedBefore = test.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM delivery WHERE ticket_id = ? AND state = 'queued'`,
      ticketId,
    )
    expect(queuedBefore?.n).toBeGreaterThanOrEqual(1)

    await test.call(`/tickets/${ticketId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'accept' }),
    })
    // `§10.3`, `§10.5`: accepting withdraws the Mandate and transitions queued deliveries to `cancelled`.
    const queuedAfter = test.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM delivery WHERE ticket_id = ? AND state = 'queued'`,
      ticketId,
    )
    const cancelledAfter = test.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM delivery WHERE ticket_id = ? AND state = 'cancelled'`,
      ticketId,
    )
    expect(queuedAfter?.n).toBe(0)
    expect(cancelledAfter?.n).toBe(queuedBefore?.n)
    expect(test.effects.stats().pending).toBe(0)
    expect((await json(await test.call('/state')))['tickets']).toStrictEqual({
      byStage: { working: 0, person: 0, idle: 0, ended: 1 },
    })
  })
})

describe('§12.1 sample B — idempotency', () => {
  it('answers a resend of the same message with merged and opens no second ticket', async () => {
    const test = await harness()
    tick('2026-11-26T10:00:00.000Z')
    const body = JSON.stringify({ source: 'local', thread: 'demo', externalId: 'm1', text: '修复 webhook 重试' })
    const first = await json(await test.call('/triggers', { method: 'POST', body }))
    const second = await json(await test.call('/triggers', { method: 'POST', body }))
    // `disposition=merged`, one ticket.
    expect(first['disposition']).toBe('accepted')
    expect(second['disposition']).toBe('merged')
    expect(second['ticketId']).toBe(first['ticketId'])
    const tickets = await json(await test.call('/tickets'))
    expect(tickets['items']).toHaveLength(1)
  })

  it('answers a resend under an idempotency key with the first body, not a merge', async () => {
    const test = await harness()
    tick('2026-11-26T10:00:00.000Z')
    const body = JSON.stringify({
      source: 'local',
      thread: 'demo',
      externalId: 'm2',
      text: '修复 webhook 重试',
      idempotencyKey: 'retry-key',
    })
    const first = await json(await test.call('/triggers', { method: 'POST', body }))
    const second = await json(await test.call('/triggers', { method: 'POST', body }))
    // The ledger answers before the dedupe check runs, so the second answer is the *first*
    // answer verbatim — including `accepted`, which is what the caller's retry is entitled to.
    expect(second).toStrictEqual(first)
    const triggerRows = test.store.one<{ n: number }>('SELECT count(*) AS n FROM trigger')
    expect(triggerRows?.n).toBe(1)
  })
})

describe('§12.1 sample C — crash recovery', () => {
  it('interrupts a running attempt, evaluates §9.1.4 recovery verdicts, and orders recovery oldest-first', async () => {
    const test = await harness()

    // Ticket 1 (older): dies mid-turn without a report -> must `restart` with recovery note.
    tick('2026-11-26T10:10:00.000Z')
    const firstOpened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'crash-1', text: 'older task' }),
      }),
    )
    const olderTicketId = String(firstOpened['ticketId'])
    const olderAttemptId = test.engine.ticket(olderTicketId).assignments[0]!.id
    await test.effects.drain()

    // Ticket 2 (newer): reached a resumable `waiting` report before crash, with a queued follow-up input.
    tick('2026-11-26T10:15:00.000Z')
    const secondOpened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'crash-2', text: 'newer task' }),
      }),
    )
    const newerTicketId = String(secondOpened['ticketId'])
    const newerAttemptId = test.engine.ticket(newerTicketId).assignments[0]!.id
    await test.effects.drain()
    tick('2026-11-26T10:16:00.000Z')
    test.engine.turnEnded(newerAttemptId, 'waiting', 'Need clarification', command())
    tick('2026-11-26T10:17:00.000Z')
    await test.call(`/tickets/${newerTicketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'here is the clarification' }),
    })

    // Simulate Host crash while olderTicket's attempt 1 was running.
    tick('2026-11-26T10:18:00.000Z')
    test.engine.assignmentInterrupted(olderAttemptId, command())

    const olderTicket = test.engine.ticket(olderTicketId)
    const newerTicket = test.engine.ticket(newerTicketId)
    expect(olderTicket.assignments[0]?.state).toBe('ended')
    expect(olderTicket.assignments[0]?.endedReason).toBe('interrupted')

    // §9.1.4 verdicts: no report -> restart; resumable report with unreached post-report input -> resume.
    const restartVerdict = recover(olderTicket, [])
    expect(restartVerdict.action).toBe('restart')
    if (restartVerdict.action === 'restart') {
      expect(restartVerdict.note).toContain('host stopped')
    }

    const resumeVerdict = recover(newerTicket, [
      { at: '2026-11-26T10:15:00.000Z', human: true, reachedWorker: true },
      { at: '2026-11-26T10:17:00.000Z', human: true, reachedWorker: false },
    ])
    expect(resumeVerdict.action).toBe('resume')
    if (resumeVerdict.action === 'resume') {
      expect(resumeVerdict.inputs).toHaveLength(1)
      expect(resumeVerdict.inputs[0]?.at).toBe('2026-11-26T10:17:00.000Z')
    }

    // §9.1.4 recovery order: oldest createdAt first, preventing starvation.
    const ordered = recoveryOrder([newerTicket, olderTicket])
    expect(ordered.map((ticket) => ticket.id)).toStrictEqual([olderTicketId, newerTicketId])
  })
})

describe('§12.1 sample D — watchdog escalation ladder', () => {
  it('opens finding, requests request_status at 5th hit, escalates to pause after grace, and observes only when userActive', async () => {
    const test = await harness()
    tick('2026-11-26T10:30:00.000Z')

    const opened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'wd-1', text: 'stuck tool loop' }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const assignmentId = test.engine.ticket(ticketId).assignments[0]!.id
    await test.effects.drain()

    // 1..4: Finding recorded in `open` state, zero interventions requested.
    for (let step = 1; step <= 4; step += 1) {
      tick(new Date(Date.parse('2026-11-26T10:31:00.000Z') + step * 1_000).toISOString())
      const findings = test.watchdog.observe({
        ticketId,
        assignmentId,
        leaseEpoch: 1,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
      })
      expect(findings).toHaveLength(1)
      expect(findings[0]?.status).toBe('open')
      expect(findings[0]?.occurrenceCount).toBe(step)
    }
    expect(test.store.one<{ n: number }>('SELECT count(*) AS n FROM intervention')?.n).toBe(0)

    // 5th hit: triggers non-destructive `request_status` intervention.
    tick('2026-11-26T10:31:10.000Z')
    const [fifth] = test.watchdog.observe({
      ticketId,
      assignmentId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
    })
    expect(fifth?.occurrenceCount).toBe(5)

    const findingsPage = await json(await test.call(`/watchdog/findings?ticketId=${ticketId}`))
    const findingItems = findingsPage['items'] as Record<string, unknown>[]
    expect(findingItems).toHaveLength(1)
    expect(findingItems[0]).toMatchObject({ status: 'open', occurrenceCount: 5, kind: 'repeated_tool' })

    const statusReq = test.store.one<{ request_id: string; action: string; state: string }>(
      `SELECT request_id, action, state FROM intervention WHERE finding_id = ?`,
      fifth!.id,
    )
    expect(statusReq).toMatchObject({ action: 'request_status', state: 'requested' })

    // Decide `request_status` via HTTP (`approve: false` keeps finding open so the ladder can advance).
    const statusDecision = await test.call(`/watchdog/interventions/${statusReq!.request_id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: false }),
    })
    expect(statusDecision.status).toBe(200)
    expect(await json(statusDecision)).toStrictEqual({ executed: false, findingStatus: 'open' })

    // Advance past the 60s grace window with no progress -> escalates to `pause`.
    tick('2026-11-26T10:32:15.000Z')
    test.watchdog.observe({
      ticketId,
      assignmentId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
    })
    const pauseReq = test.store.one<{ request_id: string; action: string; state: string }>(
      `SELECT request_id, action, state FROM intervention WHERE finding_id = ? AND action = 'pause'`,
      fifth!.id,
    )
    expect(pauseReq).toMatchObject({ action: 'pause', state: 'requested' })

    // Approve `pause` via HTTP -> executed and finding transitions to `mitigating`.
    const pauseDecision = await test.call(`/watchdog/interventions/${pauseReq!.request_id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(pauseDecision.status).toBe(200)
    expect(await json(pauseDecision)).toStrictEqual({ executed: true, findingStatus: 'mitigating' })

    // User active window: watchdog observes and counts, but creates zero interventions.
    const activeTicketOpened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'wd-user-active', text: 'user typing' }),
      }),
    )
    const activeTicketId = String(activeTicketOpened['ticketId'])
    const activeAssignmentId = test.engine.ticket(activeTicketId).assignments[0]!.id
    await test.effects.drain()

    let activeFindingId = ''
    for (let step = 1; step <= 6; step += 1) {
      tick(new Date(Date.parse('2026-11-26T10:35:00.000Z') + step * 70_000).toISOString())
      const [obs] = test.watchdog.observe({
        ticketId: activeTicketId,
        assignmentId: activeAssignmentId,
        leaseEpoch: 1,
        userActive: true,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/user-active' },
      })
      activeFindingId = obs!.id
    }
    const activeInterventions = test.store.one<{ n: number }>(
      'SELECT count(*) AS n FROM intervention WHERE finding_id = ?',
      activeFindingId,
    )
    expect(activeInterventions?.n).toBe(0)
  })
})

describe('§12.1 sample F — illegal transitions and refusal audit', () => {
  it('refuses POST /tickets/{endedId}/input with 409 ticket-ended, logs refusal audit event, and mutates nothing', async () => {
    const test = await harness()
    tick('2026-11-26T10:40:00.000Z')

    const opened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'illegal-1', text: 'to be ended' }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    await test.call(`/tickets/${ticketId}/stop`, { method: 'POST', body: '{}' })

    const beforeTicket = test.engine.ticket(ticketId)
    const beforeDeliveries = test.store.one<{ n: number }>(
      'SELECT count(*) AS n FROM delivery WHERE ticket_id = ?',
      ticketId,
    )?.n

    const response = await test.call(`/tickets/${ticketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'after ticket ended' }),
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'ticket-ended' })

    // Zero domain mutation.
    const afterTicket = test.engine.ticket(ticketId)
    const afterDeliveries = test.store.one<{ n: number }>(
      'SELECT count(*) AS n FROM delivery WHERE ticket_id = ?',
      ticketId,
    )?.n
    expect(afterTicket.revision).toBe(beforeTicket.revision)
    expect(afterDeliveries).toBe(beforeDeliveries)

    // Refusal audit event recorded in `domain_event`.
    const refusalEvent = test.store.one<{ reason: string; from_state: string; to_state: string }>(
      `SELECT reason, from_state, to_state FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:ticket-ended'`,
      ticketId,
    )
    expect(refusalEvent).toEqual({
      reason: 'refused:ticket-ended',
      from_state: 'ended',
      to_state: 'ended',
    })
  })

  it('refuses assignmentStarted on an ended assignment, logs refusal audit event, and mutates nothing', async () => {
    const test = await harness()
    tick('2026-11-26T10:45:00.000Z')

    const opened = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'illegal-2', text: 'completed attempt' }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const assignmentId = test.engine.ticket(ticketId).assignments[0]!.id
    await test.effects.drain()
    test.engine.turnEnded(assignmentId, 'ready', 'finished', command())

    let thrown: unknown
    try {
      test.engine.assignmentStarted(assignmentId, command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('conflict')

    // Assignment stays `ended` with zero mutation.
    const assignmentRow = test.store.one<{ state: string }>(
      'SELECT state FROM assignment WHERE id = ?',
      assignmentId,
    )
    expect(assignmentRow?.state).toBe('ended')

    // Refusal audit event recorded in `domain_event`.
    const refusalEvent = test.store.one<{ reason: string; from_state: string; to_state: string }>(
      `SELECT reason, from_state, to_state FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:conflict'`,
      assignmentId,
    )
    expect(refusalEvent).toEqual({
      reason: 'refused:conflict',
      from_state: 'ended',
      to_state: 'ended',
    })
  })
})

describe('§12.1 sample G — boundary values', () => {
  it('refuses limit=201 and answers limit=200 with a cursor', async () => {
    const test = await harness()
    tick('2026-11-26T11:00:00.000Z')
    const tooBig = await test.call('/tickets?limit=201')
    expect(tooBig.status).toBe(400)
    expect((await json(tooBig))['error']).toMatchObject({
      code: 'invalid-params',
      details: { field: 'limit' },
    })

    // 200 rows is the ceiling, and a full page must still say whether another page exists.
    for (let index = 0; index < 201; index += 1) {
      tick(new Date(Date.parse('2026-11-26T11:00:00.000Z') + index * 1000).toISOString())
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: `bulk-${String(index)}`,
          text: `ticket ${String(index)}`,
        }),
      })
    }
    const full = await json(await test.call('/tickets?limit=200'))
    expect((full['items'] as unknown[]).length).toBe(200)
    expect(typeof full['nextCursor']).toBe('string')
  })

  it('refuses empty text and whitespace-only text with a field hint', async () => {
    const test = await harness()
    for (const badText of ['', '   ']) {
      const response = await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: `empty-${String(badText.length)}`,
          text: badText,
        }),
      })
      expect(response.status).toBe(400)
      const error = (await json(response))['error'] as Record<string, unknown>
      expect(error['code']).toBe('invalid-params')
      expect((error['details'] as Record<string, unknown>)['field']).toBe('text')
    }
  })

  it('refuses a body past a mebibyte and spills the raw payload to disk at details.spillPath', async () => {
    const test = await harness()
    const payload = JSON.stringify({
      source: 'local',
      thread: 'demo',
      externalId: 'big',
      text: 'x'.repeat(1_048_576),
    })
    const response = await test.call('/triggers', {
      method: 'POST',
      body: payload,
    })
    expect([400, 413]).toContain(response.status)
    const error = (await json(response))['error'] as Record<string, unknown>
    expect(error['code']).toBe('invalid-params')
    const details = error['details'] as Record<string, unknown>
    expect(details['field']).toBe('body')
    const spillPath = String(details['spillPath'])
    expect(spillPath.startsWith(test.spillDirectory)).toBe(true)
    expect(existsSync(spillPath)).toBe(true)
    expect(statSync(spillPath).size).toBe(Buffer.byteLength(payload, 'utf8'))
  })

  it('accepts a body that fits, so the ceiling is a boundary and not a wall', async () => {
    const test = await harness()
    const text = 'x'.repeat(900_000)
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({ source: 'local', thread: 'demo', externalId: 'fits', text }),
    })
    expect(response.status).toBe(202)
  })
})
