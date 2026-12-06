/**
 * The read models against a real store.
 *
 * Seeded through the `Engine` wherever a query has to agree with how a write actually shapes
 * the rows; seeded with raw inserts only where no writer exists yet (findings, residuals),
 * because a fixture that invents a shape the writer would never produce would let the
 * projection pass a test it would fail in production.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApiError,
  EffectRecord,
  FindingRecord,
  ResidualRecord,
  TicketRecord,
  decodeCursor,
  encodeCursor,
  valueColumn,
} from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { Engine, Queries, type CommandContext, type QueryOptions, type TriggerInput } from '@tzs/core'
import { HealthBoard } from '../src/health.ts'
import { OutboxService } from '../src/outbox.ts'
import type { WatchdogHeartbeat } from '../src/watchdog-service.ts'

const scratch: string[] = []
const stores: Store[] = []

afterEach(() => {
  // Close before removing: an open SQLite handle keeps the file locked, and Windows reports
  // that as EPERM from rmSync rather than as "the store is still open".
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-queries-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

const OPTIONS: QueryOptions = {
  version: '0.0.0-test',
  build: 'build-test',
  startedAt: '2026-11-26T08:00:00.000Z',
}

let counter = 0
function command(): CommandContext {
  counter += 1
  const suffix = String(counter).padStart(12, '0')
  return {
    commandId: `00000000-0000-4000-8000-${suffix}`,
    traceId: `trace-${suffix}`,
    causationId: `00000000-0000-4000-8000-${suffix}`,
    actor: { source: 'local', id: 'u1' },
  }
}

function trigger(overrides: Partial<TriggerInput> = {}): TriggerInput {
  counter += 1
  const n = String(counter).padStart(12, '0')
  return {
    source: 'local',
    thread: 'thread-1',
    externalId: `msg-${n}`,
    text: `ticket ${n}`,
    actor: { source: 'local', id: 'u1' },
    human: true,
    addressed: 'mention',
    at: '2026-11-26T08:30:00.000Z',
    ...overrides,
  }
}

/** An engine whose clock never moves, so a `createdAt` assertion can name an instant. */
function harness(at = '2026-11-26T08:30:00.000Z'): {
  store: Store
  engine: Engine
  queries: Queries
  tick: (next: string) => void
} {
  const store = openStore()
  let now = at
  const engine = new Engine(store, {
    now: () => Date.parse(now),
    listed: () => true,
    mode: () => 'auto',
  })
  return {
    store,
    engine,
    queries: new Queries(store, OPTIONS),
    tick: next => {
      now = next
    },
  }
}

/** Open `count` tickets at one instant each, oldest first. */
function seedTickets(test: ReturnType<typeof harness>, instants: readonly string[]): string[] {
  const ids: string[] = []
  for (const instant of instants) {
    test.tick(instant)
    const opened = test.engine.intake(trigger({ at: instant }), command())
    ids.push(String(opened.ticketId))
  }
  return ids
}

/** Return the ticket's first assignment (created atomically with the ticket per `§10.3`). */
function firstAssignmentOf(store: Store, ticketId: string): string {
  const row = store.one<{ id: string }>(
    'SELECT id FROM assignment WHERE ticket_id = ? ORDER BY attempt ASC LIMIT 1',
    ticketId,
  )
  if (row === undefined) throw new Error(`Expected initial assignment for ticket ${ticketId}`)
  return row.id
}

let findingCounter = 0
function seedFinding(store: Store, overrides: { assignmentId: string | null; at: string; status?: string }): string {
  // A counter, not a fixed id: three findings in one test is the normal case, and a helper
  // that minted the same row twice would fail on the primary key instead of on the query.
  findingCounter += 1
  const record = FindingRecord.parse({
    id: `00000000-0000-4000-8000-${String(findingCounter).padStart(12, '0')}`,
    fingerprint: `no_progress:${overrides.assignmentId ?? 'none'}`,
    kind: 'no_progress',
    status: overrides.status ?? 'open',
    severity: 'warning',
    ...(overrides.assignmentId === null ? {} : { assignmentId: overrides.assignmentId }),
    leaseEpoch: 1,
    statusRevision: 1,
    occurrenceCount: 3,
    openedAt: overrides.at,
    updatedAt: overrides.at,
    evidence: [{ note: 'nothing moved', at: overrides.at }],
  })
  store.run(
    `INSERT INTO finding (id, fingerprint, kind, status, severity, assignment_id, lease_epoch,
                          status_revision, occurrence_count, opened_at, updated_at, value)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.id,
    record.fingerprint,
    record.kind,
    record.status,
    record.severity,
    overrides.assignmentId,
    record.leaseEpoch,
    record.statusRevision,
    record.occurrenceCount,
    record.openedAt,
    record.updatedAt,
    valueColumn(FindingRecord, 'finding', record),
  )
  return record.id
}

describe('listTickets', () => {
  it('returns the newest ticket first', () => {
    const test = harness()
    const ids = seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z', '2026-11-26T10:00:00.000Z'])
    const page = test.queries.listTickets({})
    expect(page.items.map(item => item.ticketId)).toStrictEqual([...ids].reverse())
    expect(page.nextCursor).toBeNull()
  })

  it('pages by cursor without repeating or skipping a ticket', () => {
    const test = harness()
    seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z', '2026-11-26T10:00:00.000Z'])
    const first = test.queries.listTickets({ limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).not.toBeNull()
    const second = test.queries.listTickets({ limit: 2, cursor: String(first.nextCursor) })
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect([...first.items, ...second.items].map(item => item.ticketId)).toStrictEqual(
      test.queries.listTickets({}).items.map(item => item.ticketId),
    )
  })

  it('separates two tickets created in the same millisecond by id', () => {
    const test = harness('2026-11-26T08:30:00.000Z')
    const ids = seedTickets(test, ['2026-11-26T08:30:00.000Z', '2026-11-26T08:30:00.000Z'])
    const page = test.queries.listTickets({ limit: 1 })
    expect(page.items).toHaveLength(1)
    const next = test.queries.listTickets({ limit: 1, cursor: String(page.nextCursor) })
    expect(next.items).toHaveLength(1)
    expect(new Set([...page.items, ...next.items].map(item => item.ticketId))).toStrictEqual(new Set(ids))
  })

  it('filters by stage without spending the page budget on rows it skips', () => {
    const test = harness()
    const [working] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    // End the first ticket, then open two more that stay in `working`.
    test.tick('2026-11-26T09:00:00.000Z')
    test.engine.decide(String(working), { action: 'drop', text: 'closed' }, command())
    seedTickets(test, ['2026-11-26T10:00:00.000Z', '2026-11-26T11:00:00.000Z'])
    const page = test.queries.listTickets({ stage: 'working', limit: 2 })
    expect(page.items).toHaveLength(2)
    expect(page.items.every(item => item.stage.stage === 'working')).toBe(true)
  })

  it('answers a stage with no tickets with an empty page, not a refusal', () => {
    const test = harness()
    const page = test.queries.listTickets({ stage: 'person' })
    expect(page).toStrictEqual({ items: [], nextCursor: null })
  })

  it('refuses a limit past the ceiling with the field the caller has to fix', () => {
    const test = harness()
    expect(() => test.queries.listTickets({ limit: 201 })).toThrow(/limit must not exceed 200/u)
    try {
      test.queries.listTickets({ limit: 201 })
      expect.unreachable('a limit of 201 has to be refused')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).details).toStrictEqual({ field: 'limit' })
      expect((error as ApiError).status).toBe(400)
    }
  })

  it('refuses a cursor this host never issued', () => {
    const test = harness()
    expect(() => test.queries.listTickets({ cursor: 'not-a-cursor' })).toThrow(
      /Invalid cursor: not issued by this service/u,
    )
  })

  it('reports a queued attempt as working with the queued action', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    // A ticket whose first attempt has not started is `working/queued` — `§12.1` sample A
    // spells the stage out that way, and the panel needs the action to distinguish "waiting
    // for a slot" from "a worker is on it".
    const page = test.queries.listTickets({})
    expect(page.items[0]?.stage).toStrictEqual({ stage: 'working', action: 'queued' })
    expect(ticketId).toBeDefined()
  })

  it('drops the queued action once a worker has picked the attempt up', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    test.engine.assignmentStarted(attempt, command())
    const page = test.queries.listTickets({})
    expect(page.items[0]?.stage).toStrictEqual({ stage: 'working' })
  })
})

describe('ticketDetail', () => {
  it('reports the mandate, the attempts and the asking stage of one ticket', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    test.engine.assignmentStarted(attempt, command())
    test.tick('2026-11-26T09:00:00.000Z')
    test.engine.turnEnded(attempt, 'ready', 'here it is', command())

    const detail = test.queries.ticketDetail(String(ticketId))
    expect(detail.stage).toStrictEqual({ stage: 'person', action: 'review' })
    expect(detail.mandate).toStrictEqual({ strength: 'explicit', revalidatedAt: '2026-11-26T08:00:00.000Z' })
    expect(detail.assignments).toStrictEqual([
      {
        assignmentId: attempt,
        state: 'ended',
        attempt: 1,
        startedAt: '2026-11-26T08:00:00.000Z',
        endedAt: '2026-11-26T09:00:00.000Z',
      },
    ])
    expect(detail.latestReport).toStrictEqual({ state: 'ready', at: '2026-11-26T09:00:00.000Z' })
    expect(detail.waitsForPerson).toBe(false)
    expect(detail.artifacts).toStrictEqual([])
    expect(detail.traceId).toMatch(/^trace-/u)
  })

  it('lists the inputs in the order they were filed', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    test.tick('2026-11-26T09:00:00.000Z')
    const first = test.engine.input(String(ticketId), 'one more thing', command())
    test.tick('2026-11-26T10:00:00.000Z')
    const second = test.engine.input(String(ticketId), 'and another', command())

    const detail = test.queries.ticketDetail(String(ticketId))
    // `§10.3`: intake records the initial input at seq 1, followed by the two follow-up inputs.
    expect(detail.inputs).toHaveLength(3)
    expect(detail.inputs[0]?.at).toBe('2026-11-26T08:00:00.000Z')
    expect(detail.inputs.slice(1)).toStrictEqual([
      { inputId: first, deliveryStatus: 'queued', at: '2026-11-26T09:00:00.000Z' },
      { inputId: second, deliveryStatus: 'queued', at: '2026-11-26T10:00:00.000Z' },
    ])
  })

  it('still answers for a ticket that has ended', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    test.tick('2026-11-26T09:00:00.000Z')
    test.engine.decide(String(ticketId), { action: 'drop', text: 'not needed' }, command())

    const detail = test.queries.ticketDetail(String(ticketId))
    expect(detail.stage.stage).toBe('ended')
    expect(detail.outcome).toBe('dropped')
  })

  it('refuses an unknown ticket with not-found', () => {
    const test = harness()
    expect(() => test.queries.ticketDetail('00000000-0000-4000-8000-0000000000ff')).toThrow(/no ticket/u)
  })

  it('reports the interruption in the attempt list without inventing a report', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    test.engine.assignmentStarted(attempt, command())
    test.tick('2026-11-26T09:00:00.000Z')
    test.engine.assignmentInterrupted(attempt, command())

    const detail = test.queries.ticketDetail(String(ticketId))
    expect(detail.latestReport).toBeUndefined()
    expect(detail.assignments[0]?.endedAt).toBe('2026-11-26T09:00:00.000Z')
  })
})

describe('stageOf', () => {
  it('classifies a ticket without building the whole detail', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    expect(test.queries.stageOf(String(ticketId))).toStrictEqual({ stage: 'working', action: 'queued' })
  })

  it('refuses an unknown ticket with not-found', () => {
    const test = harness()
    expect(() => test.queries.stageOf('00000000-0000-4000-8000-0000000000ff')).toThrow(/no ticket/u)
  })
})

describe('listFindings', () => {
  it('attributes a finding to the ticket its assignment belongs to', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    seedFinding(test.store, { assignmentId: attempt, at: '2026-11-26T09:00:00.000Z' })

    const page = test.queries.listFindings({ ticketId: String(ticketId) })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]?.ticketId).toBe(ticketId)
    expect(page.items[0]?.assignmentId).toBe(attempt)
    expect(page.items[0]?.kind).toBe('no_progress')
    expect(page.items[0]?.occurrenceCount).toBe(3)
    // Evidence is structured; the view names each entry as the JSON a reader can search for.
    expect(page.items[0]?.evidenceRefs).toStrictEqual([JSON.stringify({ note: 'nothing moved', at: '2026-11-26T09:00:00.000Z' })])
  })

  it('leaves out findings belonging to another ticket', () => {
    const test = harness()
    const [first, second] = seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z'])
    const mine = firstAssignmentOf(test.store, String(first))
    const theirs = firstAssignmentOf(test.store, String(second))
    seedFinding(test.store, { assignmentId: mine, at: '2026-11-26T10:00:00.000Z' })
    seedFinding(test.store, { assignmentId: theirs, at: '2026-11-26T11:00:00.000Z' })

    const page = test.queries.listFindings({ ticketId: String(second) })
    expect(page.items.map(item => item.assignmentId)).toStrictEqual([theirs])
  })

  it('filters by status and pages through the rest', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    seedFinding(test.store, { assignmentId: attempt, at: '2026-11-26T09:00:00.000Z', status: 'open' })
    seedFinding(test.store, { assignmentId: attempt, at: '2026-11-26T10:00:00.000Z', status: 'resolved' })

    const open = test.queries.listFindings({ status: 'open' })
    expect(open.items).toHaveLength(1)
    expect(open.items[0]?.status).toBe('open')
    expect(open.nextCursor).toBeNull()

    const all = test.queries.listFindings({ limit: 1 })
    expect(all.items).toHaveLength(1)
    expect(all.nextCursor).not.toBeNull()
    const rest = test.queries.listFindings({ limit: 1, cursor: String(all.nextCursor) })
    expect(rest.items).toHaveLength(1)
    expect(rest.nextCursor).toBeNull()
  })

  it('answers an empty table with an empty page rather than a refusal', () => {
    const test = harness()
    expect(test.queries.listFindings({})).toStrictEqual({ items: [], nextCursor: null })
  })
})

describe('health', () => {
  it('reports ok when nothing is stuck', () => {
    const test = harness()
    const health = test.queries.health()
    expect(health.status).toBe('ok')
    expect(health.checks.map(check => check.name)).toStrictEqual(['store', 'effects', 'outbox'])
  })

  it('degrades when an effect is waiting for a retry', () => {
    const test = harness()
    const record = EffectRecord.parse({
      kind: 'launch',
      key: 'launch/00000000-0000-4000-8000-0000000000a1',
      seq: 1,
      state: 'failed',
      attempts: 1,
      due: Date.parse('2026-11-26T08:30:00.000Z'),
      since: '2026-11-26T08:30:00.000Z',
      error: 'worker did not start',
      payload: {},
    })
    test.store.run(
      `INSERT INTO effect (kind, key, seq, state, attempts, due, since, error, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.kind,
      record.key,
      record.seq,
      record.state,
      record.attempts,
      record.due,
      record.since,
      record.error,
      valueColumn(EffectRecord, 'effect', record),
    )

    const health = test.queries.health()
    expect(health.status).toBe('degraded')
    const effects = health.checks.find(check => check.name === 'effects')
    expect(effects?.status).toBe('degraded')
    expect(effects?.detail).toContain('waiting for a retry')
  })

  it('degrades when a message has been given up on', () => {
    const test = harness()
    test.store.run(
      `INSERT INTO outbox (id, channel, external_id, status, attempts, created_at, value)
       VALUES (?, ?, ?, 'dead', 8, ?, '{}')`,
      '00000000-0000-4000-8000-0000000000b1',
      'local',
      'msg-1',
      '2026-11-26T08:30:00.000Z',
    )
    const outbox = test.queries.health().checks.find(check => check.name === 'outbox')
    expect(outbox?.status).toBe('degraded')
    expect(outbox?.detail).toContain('could not be delivered')
  })

  it('merges HealthBoard entries without duplicating core check names', () => {
    const store = openStore()
    const board = new HealthBoard({ now: () => Date.parse('2026-11-26T08:30:00.000Z') })
    board.report('github', 'degraded', 'gh CLI is not installed')
    board.report('outbox', 'ok')
    const queries = new Queries(store, { ...OPTIONS, healthBoard: board })

    const health = queries.health()
    expect(health.status).toBe('degraded')
    expect(health.checks.map(check => check.name)).toStrictEqual(['store', 'effects', 'outbox', 'github'])
    expect(health.checks.find(check => check.name === 'github')?.detail).toBe('gh CLI is not installed')
  })
})

describe('state', () => {
  it('counts tickets by the stage the classifier gives them', () => {
    const test = harness()
    const [working, ended] = seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z'])
    test.tick('2026-11-26T10:00:00.000Z')
    test.engine.decide(String(ended), { action: 'drop', text: 'closed' }, command())
    const attempt = firstAssignmentOf(test.store, String(working))
    test.engine.assignmentStarted(attempt, command())

    const state = test.queries.state()
    expect(state.tickets.byStage).toStrictEqual({ working: 1, person: 0, idle: 0, ended: 1 })
  })

  it('reports every stage even when the installation is empty', () => {
    const test = harness()
    expect(test.queries.state().tickets.byStage).toStrictEqual({ working: 0, person: 0, idle: 0, ended: 0 })
  })

  it('reports the queue depth and the effect counters the panel shows', () => {
    const test = harness()
    seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z'])
    const state = test.queries.state()
    // Two tickets, each with the one pending attempt created atomically at intake (`§10.3`),
    // and the launch effect each of those attempts queues.
    expect(state.queueDepth).toBe(2)
    expect(state.effects).toStrictEqual({ pending: 2, running: 0, failed: 0 })
  })

  it('names the residuals a stop could not clear', () => {
    const test = harness()
    const residual = ResidualRecord.parse({
      id: '00000000-0000-4000-8000-0000000000c1',
      kind: 'kill-refused',
      resourceRef: 'pid:4242',
      observedState: 'EPERM',
      recordedAt: '2026-11-26T08:30:00.000Z',
    })
    test.store.run(
      `INSERT INTO residual (id, kind, resource_ref, observed_state, recorded_at, value)
       VALUES (?, ?, ?, ?, ?, ?)`,
      residual.id,
      residual.kind,
      residual.resourceRef,
      residual.observedState,
      residual.recordedAt,
      valueColumn(ResidualRecord, 'residual', residual),
    )
    expect(test.queries.state().residuals).toStrictEqual(['pid:4242'])
  })

  it('carries the build facts the host was started with', () => {
    const test = harness()
    const state = test.queries.state()
    expect(state.version).toBe('0.0.0-test')
    expect(state.build).toBe('build-test')
    expect(state.startedAt).toBe('2026-11-26T08:00:00.000Z')
  })

  it('counts only active findings while reporting a §7.1 HeartbeatStatus', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const attempt = firstAssignmentOf(test.store, String(ticketId))
    seedFinding(test.store, { assignmentId: attempt, at: '2026-11-26T09:00:00.000Z', status: 'open' })
    seedFinding(test.store, { assignmentId: attempt, at: '2026-11-26T10:00:00.000Z', status: 'resolved' })

    const state = test.queries.state()
    expect(state.watchdog.activeFindings).toBe(1)
    expect(state.watchdog.status).toBe('healthy')
  })

  it('reports healthy watchdog status by default and reflects injected heartbeat or HealthBoard degradation', () => {
    const store = openStore()
    const defaultQueries = new Queries(store, OPTIONS)
    expect(defaultQueries.state().watchdog).toStrictEqual({ status: 'healthy', activeFindings: 0 })

    let heartbeat: WatchdogHeartbeat = { status: 'starting', at: '2026-11-26T08:30:00.000Z' }
    const wired = new Queries(store, {
      ...OPTIONS,
      watchdogHeartbeat: () => heartbeat,
      activeSessions: () => 2,
      memoryStats: () => ({ episodes: 7, operations: 3 }),
      tokenUsage: () => ({ input: 1200, output: 450, estimatedCostUsd: 0.0025 }),
      sessionRecoveries: () => 1,
    })

    expect(wired.state().watchdog.status).toBe('starting')
    expect(wired.state().sessions).toStrictEqual({ active: 2 })
    expect(wired.state().memory).toStrictEqual({ episodes: 7, operations: 3 })
    expect(wired.state().tokenUsage).toStrictEqual({ input: 1200, output: 450, estimatedCostUsd: 0.0025 })
    expect(wired.state().sessionRecoveries).toBe(1)

    heartbeat = { status: 'stopping', at: '2026-11-26T08:35:00.000Z' }
    expect(wired.state().watchdog.status).toBe('stopping')

    const board = new HealthBoard({ now: () => Date.parse('2026-11-26T08:30:00.000Z') })
    board.report('watchdog', 'degraded', 'Scan failed')
    const derived = new Queries(store, { ...OPTIONS, healthBoard: board })
    expect(derived.state().watchdog.status).toBe('degraded')
  })
})

describe('traceChain', () => {
  it('returns the full chronological domain_event chain for a traceId (§12.4 item 3)', async () => {
    const test = harness('2026-11-26T08:00:00.000Z')
    const sharedTrace = 'trace-chain-0001'
    const cmd1: CommandContext = {
      commandId: '00000000-0000-4000-8000-000000001001',
      traceId: sharedTrace,
      causationId: '00000000-0000-4000-8000-000000001001',
      actor: { source: 'local', id: 'u1' },
    }
    const opened = test.engine.intake(trigger({ at: '2026-11-26T08:00:00.000Z' }), cmd1)

    const attempt = firstAssignmentOf(test.store, String(opened.ticketId))
    test.tick('2026-11-26T08:02:00.000Z')
    test.engine.assignmentStarted(attempt, {
      ...cmd1,
      commandId: '00000000-0000-4000-8000-000000001003',
    })

    const outbox = new OutboxService(
      test.store,
      { async send() { return { status: 'sent' } } },
      { now: () => Date.parse('2026-11-26T08:03:00.000Z') },
    )
    outbox.enqueue('local', 'reply-1', { text: 'Accepted', traceId: sharedTrace }, {
      ticketId: String(opened.ticketId),
      traceId: sharedTrace,
    })
    await outbox.drain()

    const chain = test.queries.traceChain(sharedTrace)
    expect(chain.length).toBeGreaterThanOrEqual(5)
    expect(chain.every(event => event.traceId === sharedTrace)).toBe(true)
    expect(chain.map(event => event.aggregate)).toContain('trigger')
    expect(chain.map(event => event.aggregate)).toContain('ticket')
    expect(chain.map(event => event.aggregate)).toContain('assignment')
    expect(chain.map(event => event.aggregate)).toContain('outbox')
    // Chronological order: every timestamp is non-decreasing.
    for (let i = 1; i < chain.length; i += 1) {
      expect(chain[i]!.at >= chain[i - 1]!.at).toBe(true)
    }

    expect(test.queries.traceChain('trace-unknown')).toStrictEqual([])
    expect(() => test.queries.traceChain('   ')).toThrow(/traceId must not be empty/u)
  })
})

describe('cursors', () => {
  it('round-trips the position it hands out', () => {
    const test = harness()
    const ids = seedTickets(test, ['2026-11-26T08:00:00.000Z', '2026-11-26T09:00:00.000Z'])
    const page = test.queries.listTickets({ limit: 1 })
    const position = { at: '2026-11-26T09:00:00.000Z', id: ids[1] ?? '' }
    expect(decodeCursor(String(page.nextCursor))).toStrictEqual(position)
    expect(encodeCursor(position)).toBe(String(page.nextCursor))
  })

  it('answers a cursor that sits before every ticket with an empty page', () => {
    const test = harness()
    seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    // A well-formed cursor pointing past the oldest ticket: there is nothing older to serve,
    // and an empty page is the honest answer — not a repeat of rows the client already saw.
    const page = test.queries.listTickets({ cursor: encodeCursor({ at: '2000-01-01T00:00:00.000Z', id: 'zzz' }) })
    expect(page).toStrictEqual({ items: [], nextCursor: null })
  })
})

describe('the read path', () => {
  it('never writes to the store', () => {
    const test = harness()
    seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const before = test.store.one<{ n: number }>('SELECT count(*) AS n FROM domain_event')?.n
    const tickets = test.store.one<{ n: number }>('SELECT count(*) AS n FROM ticket')?.n

    test.queries.listTickets({})
    test.queries.listFindings({})
    test.queries.health()
    test.queries.state()

    expect(test.store.one<{ n: number }>('SELECT count(*) AS n FROM domain_event')?.n).toBe(before)
    expect(test.store.one<{ n: number }>('SELECT count(*) AS n FROM ticket')?.n).toBe(tickets)
  })

  it('reads back the ticket the engine wrote, not a shape of its own', () => {
    const test = harness()
    const [ticketId] = seedTickets(test, ['2026-11-26T08:00:00.000Z'])
    const row = test.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', String(ticketId))
    const stored = TicketRecord.parse(JSON.parse(String(row?.value)))
    expect(test.queries.ticketDetail(String(ticketId)).title).toBe(stored.title)
  })
})
