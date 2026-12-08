/**
 * The Engine against a real store.
 *
 * These cases do not mock the database: the guarantee under test is that one command
 * leaves the rows consistent with each other *and* with their indexes, and a fake store
 * cannot fail that way. The clock is injected so an ordering assertion can name an instant
 * instead of racing one.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApiError,
  DeliveryRecord,
  DispositionRecord,
  FindingRecord,
  InterventionRecord,
  OutboxRecord,
  TicketRecord,
  TriggerRecord,
  launchEffectKey,
  valueColumn,
} from '@tzs/contracts'
import { DATABASE_FILE, Store, type EffectKind } from '@tzs/orchestration-store'
import { Engine, type CommandContext, type EnginePorts, type TriggerInput } from '@tzs/core'

const scratch: string[] = []
const stores: Store[] = []

afterEach(() => {
  // Close before removing: an open SQLite handle keeps the file locked, and Windows reports
  // that as EPERM from rmSync rather than as "the store is still open".
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-engine-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

let counter = 0
function command(overrides: Partial<CommandContext> = {}): CommandContext {
  counter += 1
  const suffix = String(counter).padStart(12, '0')
  return {
    commandId: `00000000-0000-4000-8000-${suffix}`,
    traceId: `trace-${suffix}`,
    causationId: `00000000-0000-4000-8000-${suffix}`,
    actor: { source: 'local', id: 'u1' },
    ...overrides,
  }
}

function trigger(overrides: Partial<TriggerInput> = {}): TriggerInput {
  return {
    source: 'local',
    thread: 'thread-1',
    externalId: `msg-${String((counter += 1))}`,
    text: 'please summarize the issue',
    actor: { source: 'local', id: 'u1' },
    human: true,
    addressed: 'mention',
    at: '2026-11-26T08:30:00.000Z',
    ...overrides,
  }
}

/**
 * The same trigger with no `addressed` field at all.
 *
 * Not `{ addressed: undefined }`: `exactOptionalPropertyTypes` treats an absent property and
 * one holding `undefined` as different, and so does the admission matrix — "nobody addressed
 * the agent" is a fact about the message, not a present-but-empty one.
 */
function unaddressed(input: TriggerInput): TriggerInput {
  const { addressed: _dropped, ...rest } = input
  return rest
}

function engineWith(stores: { store: Store }, ports: EnginePorts = {}): Engine {
  return new Engine(stores.store, {
    now: () => Date.parse('2026-11-26T08:30:00.000Z'),
    listed: () => true,
    mode: () => 'auto',
    ...ports,
  })
}

function effectKinds(store: Store): string[] {
  return store.all<{ kind: string }>('SELECT kind FROM effect ORDER BY kind').map(row => row.kind)
}

function wakes(enginePorts: { seen: EffectKind[] }): EnginePorts {
  return { wake: kind => { enginePorts.seen.push(kind) } }
}

/** Return the initial attempt id created atomically by `intake` (`§10.3`). */
function firstAttemptId(engine: Engine, ticketId: string): string {
  const first = engine.ticket(ticketId).assignments[0]
  if (first === undefined) throw new Error(`ticket ${ticketId} has no initial assignment`)
  return first.id
}

describe('intake', () => {
  it('opens one ticket and files the trigger it came from', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const result = engine.intake(trigger(), command())

    expect(result.disposition).toBe('accepted')
    expect(result.ticketId).toBeDefined()
    const stored = opened.store.one<{ value: string; status: string }>('SELECT value, status FROM trigger WHERE id = ?', result.triggerId)
    expect(stored?.status).toBe('processed')
    const record = TriggerRecord.parse(JSON.parse(String(stored?.value)))
    expect(record.text).toBe('please summarize the issue')
    expect(record.addressed).toBe('mention')
  })

  it('answers a replay with merged instead of opening a second ticket', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const first = engine.intake(trigger({ externalId: 'msg-fixed' }), command())
    const second = engine.intake(trigger({ externalId: 'msg-fixed' }), command())

    expect(second.triggerId).toBe(first.triggerId)
    expect(second.disposition).toBe('merged')
    expect(second.ticketId).toBe(first.ticketId)
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM ticket')?.n).toBe(1)
  })

  it('reports a replay of an ignored trigger as ignored, not merged', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened, { listed: () => false, mode: () => 'off' })
    const first = engine.intake(trigger({ externalId: 'msg-off' }), command())
    const second = engine.intake(trigger({ externalId: 'msg-off' }), command())

    expect(first.disposition).toBe('ignored')
    expect(second.disposition).toBe('ignored')
    expect(second.ticketId).toBeUndefined()
  })

  it('records an observe-mode trigger without opening a ticket', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened, { mode: () => 'observe' })
    const result = engine.intake(trigger(), command())

    expect(result.disposition).toBe('ignored')
    expect(result.admission.admission).toBe('inferred')
    expect(result.ticketId).toBeUndefined()
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM ticket')?.n).toBe(0)
    const disposition = DispositionRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM disposition')?.value)),
    )
    expect(disposition.value).toBe('ignored')
  })

  it('files the trigger under every thread it arrived on', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const result = engine.intake(trigger({ thread: 'main', threads: ['follow-1', 'main'] }), command())
    const threads = opened.store
      .all<{ thread: string }>('SELECT thread FROM trigger_thread WHERE trigger_id = ? ORDER BY thread', result.triggerId)
      .map(row => row.thread)
    expect(threads).toStrictEqual(['follow-1', 'main'])
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM thread')?.n).toBe(2)
  })

  it('files a mandate that names the cell the admission came through', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened, { listed: () => false, mode: () => 'auto' })
    const result = engine.intake(unaddressed(trigger()), command())

    expect(result.disposition).toBe('ignored')
    const accepted = engine.intake(trigger({ addressed: 'mention' }), command())
    expect(accepted.disposition).toBe('accepted')
    const ticket = TicketRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', String(accepted.ticketId))?.value)),
    )
    // `unlisted + addressed` is the cell whose `auto` decision is explicit, and the mandate
    // has to record which cell produced it: `§9.1.3` revalidates the basis, not the strength.
    expect(ticket.mandate.strength).toBe('explicit')
    expect(ticket.mandate.basis.via).toBe('admission')
    expect(ticket.mandate.basis).toMatchObject({ cell: 'unlistedAddressed' })
  })
})

describe('ticket lifecycle', () => {
  it('atomically creates attempt 1, initial delivery, launch effect, and accepted outbox on intake (§10.3)', () => {
    const opened = { store: openStore() }
    const seen: EffectKind[] = []
    const engine = engineWith(opened, wakes({ seen }))
    const { triggerId, ticketId } = engine.intake(trigger({ text: 'fix the retry loop' }), command())

    const ticket = TicketRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', String(ticketId))?.value)),
    )
    expect(ticket.assignments).toHaveLength(1)
    const assignmentId = ticket.assignments[0]!.id
    expect(ticket.assignments[0]?.state).toBe('pending')
    expect(ticket.assignments[0]?.attempt).toBe(1)
    expect(ticket.assignments[0]?.leaseEpoch).toBe(1)

    const initialDelivery = opened.store.one<{
      assignment_id: string | null
      attempt: number
      seq: number
      state: string
      value: string
    }>('SELECT assignment_id, attempt, seq, state, value FROM delivery WHERE ticket_id = ? AND seq = 1', String(ticketId))
    expect(initialDelivery?.assignment_id).toBe(assignmentId)
    expect(initialDelivery?.attempt).toBe(1)
    expect(initialDelivery?.state).toBe('queued')
    const deliveryJson = JSON.parse(String(initialDelivery?.value)) as { triggerId?: string; text?: string }
    expect(deliveryJson.triggerId).toBe(triggerId)
    expect(deliveryJson.text).toBe('fix the retry loop')

    const launchRow = opened.store.one<{ kind: string; key: string; state: string }>(
      'SELECT kind, key, state FROM effect WHERE kind = ? AND key = ?',
      'launch',
      launchEffectKey(assignmentId),
    )
    expect(launchRow?.state).toBe('pending')
    expect(effectKinds(opened.store)).toStrictEqual(['launch'])
    // The poke happens after commit, so it can only be observed once intake returned.
    expect(seen).toStrictEqual(['launch'])

    const outboxRow = opened.store.one<{ channel: string; external_id: string; status: string; value: string }>(
      'SELECT channel, external_id, status, value FROM outbox WHERE ticket_id = ?',
      String(ticketId),
    )
    expect(outboxRow?.channel).toBe('local')
    expect(outboxRow?.external_id).toBe(`accepted:${String(ticketId)}`)
    expect(outboxRow?.status).toBe('pending')
    const outbox = OutboxRecord.parse(JSON.parse(String(outboxRow?.value)))
    expect(outbox.attempts).toBe(0)
  })

  it('numbers attempts and raises the lease epoch with each one', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(first, command())
    engine.turnEnded(first, 'ready', 'done', command())
    const second = engine.beginAttempt(String(ticketId), command())

    const ticket = TicketRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', String(ticketId))?.value)),
    )
    expect(second).not.toBe(first)
    expect(ticket.assignments.map(a => a.attempt)).toStrictEqual([1, 2])
    expect(ticket.assignments[1]?.leaseEpoch).toBe(2)
    expect(ticket.assignments[1]?.state).toBe('pending')
  })

  it('refuses a second live attempt on one ticket', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())

    expect(() => engine.beginAttempt(String(ticketId), command())).toThrow(/already has a live attempt/u)
  })

  it('refuses to grow a full assignment queue on both intake and beginAttempt', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(first, command())
    engine.turnEnded(first, 'blocked', 'need help', command())

    // Seed the queue directly: how it got full is not what this case is about, and driving a
    // thousand tickets through `intake` would test the clock rather than the ceiling.
    opened.store.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO ticket (id, ended, revision, created_at, updated_at, value)
       SELECT 'filler-' || i, 0, 1, '2026-11-26T08:00:00.000Z', '2026-11-26T08:00:00.000Z', '{}' FROM n`,
    )
    opened.store.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO assignment (id, ticket_id, attempt, state, created_at, value)
       SELECT 'filler-a-' || i, 'filler-' || i, 1, 'pending', '2026-11-26T08:00:00.000Z', '{}' FROM n`,
    )

    // `§9.4` `maxQueuedAssignments` = 1000. Both `beginAttempt` and `intake` refuse when full.
    expect(() => engine.beginAttempt(String(ticketId), command())).toThrow(/queue is full/u)
    expect(() => engine.intake(trigger({ externalId: 'overflow-trigger' }), command())).toThrow(/queue is full/u)
    expect(
      opened.store.one<{ n: number }>(`SELECT count(*) AS n FROM trigger WHERE external_id = 'overflow-trigger'`)?.n,
    ).toBe(0)
  })

  it('refuses to start an attempt twice', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())

    expect(() => engine.assignmentStarted(assignmentId, command())).toThrow(/already running/u)
  })

  it('records the report and ends the attempt', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'need the log', command())

    const row = opened.store.one<{ state: string; report_state: string; ended_at: string | null }>(
      'SELECT state, report_state, ended_at FROM assignment WHERE id = ?',
      assignmentId,
    )
    expect(row?.state).toBe('ended')
    expect(row?.report_state).toBe('blocked')
    expect(row?.ended_at).toBe('2026-11-26T08:30:00.000Z')
  })

  it('refuses to report a turn twice', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'done', command())

    expect(() => engine.turnEnded(assignmentId, 'ready', 'again', command())).toThrow(/already ended/u)
  })

  it('marks the ticket waiting for an answer when the worker asks', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'blocked on a missing token', command(), {
      question: 'which token should I use?',
    })

    const ticket = TicketRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM ticket WHERE id = ?', String(ticketId))?.value)),
    )
    expect(ticket.attention?.question).toBe('which token should I use?')
  })

  it('keeps one question id when the worker asks the same thing again', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(first, command())
    engine.turnEnded(first, 'blocked', 'blocked', command(), { question: 'which token?' })
    const asked = engine.ticket(String(ticketId)).attention?.id

    const second = engine.beginAttempt(String(ticketId), command())
    engine.assignmentStarted(second, command())
    engine.turnEnded(second, 'blocked', 'blocked again', command(), { question: 'which token?' })

    // A new id would read as a new question, and the notice already sent about it would be
    // withdrawn and sent again for the same words.
    expect(engine.ticket(String(ticketId)).attention?.id).toBe(asked)
  })

  it('clears the question when the worker hands back a result', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(first, command())
    engine.turnEnded(first, 'blocked', 'blocked', command(), { question: 'which token?' })

    const second = engine.beginAttempt(String(ticketId), command())
    engine.assignmentStarted(second, command())
    engine.turnEnded(second, 'ready', 'here it is', command())

    expect(engine.ticket(String(ticketId)).attention).toBeUndefined()
  })

  it('refuses a question attached to a ready result', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())

    // `§10.3` gives `ready` the meaning "the result is here for a person to review". A
    // question beside it would leave that person unsure which of the two they are shown.
    expect(() =>
      engine.turnEnded(assignmentId, 'ready', 'done', command(), { question: 'is this ok?' }),
    ).toThrow(/cannot also ask/u)
  })

  it('ends the ticket with by=executor when the worker drops it', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'dropped', 'not actionable', command())

    const ticket = engine.ticket(String(ticketId))
    expect(ticket.ended?.outcome).toBe('dropped')
    expect(ticket.ended?.by).toBe('executor')
    const queued = opened.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM delivery WHERE ticket_id = ? AND state = 'queued'`,
      String(ticketId),
    )
    expect(queued?.n).toBe(0)
  })
})

describe('people', () => {
  it('stops a ticket once, cancels queued work, enqueues stopped outbox, and is idempotent', () => {
    const opened = { store: openStore() }
    let now = Date.parse('2026-11-26T08:30:00.000Z')
    const engine = engineWith(opened, { now: () => now })
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))

    const stopped = engine.stopTicket(String(ticketId), 'wrong repo', command())
    expect(stopped.ended?.outcome).toBe('stopped')
    expect(stopped.ended?.by).toBe('human')
    expect(stopped.assignments[0]?.state).toBe('ended')
    expect(stopped.assignments[0]?.endedReason).toBe('stopped')

    // Queued deliveries transition to `cancelled` (both SQL column and JSON) rather than being deleted.
    const deliveryRow = opened.store.one<{ state: string; value: string }>(
      'SELECT state, value FROM delivery WHERE ticket_id = ? AND seq = 1',
      String(ticketId),
    )
    expect(deliveryRow?.state).toBe('cancelled')
    expect((JSON.parse(String(deliveryRow?.value)) as { state: string }).state).toBe('cancelled')

    // Pending launch effect for the cancelled attempt is removed.
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM effect WHERE kind = 'launch' AND key = ?`,
        launchEffectKey(assignmentId),
      )?.n,
    ).toBe(0)

    // Stopped outbox row is enqueued.
    const stoppedOutbox = opened.store.one<{ status: string; external_id: string }>(
      `SELECT status, external_id FROM outbox WHERE external_id = ?`,
      `stopped:${String(ticketId)}`,
    )
    expect(stoppedOutbox?.status).toBe('pending')

    now = Date.parse('2026-11-26T09:00:00.000Z')
    const again = engine.stopTicket(String(ticketId), 'wrong repo', command())
    expect(again.ended?.at).toBe(stopped.ended?.at)
  })

  it('refuses input on an ended ticket', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), undefined, command())

    expect(() => engine.input(String(ticketId), 'still there?', command())).toThrow(ApiError)
    expect(() => engine.input(String(ticketId), 'still there?', command())).toThrow(/has ended/u)
  })

  it('queues input against the live attempt once the prior delivery is applied', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    const initial = opened.store.one<{ id: string }>(
      'SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1',
      String(ticketId),
    )
    engine.markDeliveryDelivered(String(initial?.id), 'host-msg-1', command())
    engine.markDeliveryConsumed(String(initial?.id), command())
    engine.markDeliveryApplied(String(initial?.id), 'ckpt-1', command())

    const deliveryId = engine.input(String(ticketId), 'also check the tests', command())

    const delivery = DeliveryRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM delivery WHERE id = ?', deliveryId)?.value)),
    )
    expect(delivery.state).toBe('queued')
    expect(delivery.assignmentId).toBe(assignmentId)
    expect(delivery.attempt).toBe(1)
    expect(delivery.seq).toBe(2)
    expect(delivery.text).toBe('also check the tests')
  })

  it('files input that arrives after an attempt ended under the next attempt', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'need input', command())
    const deliveryId = engine.input(String(ticketId), 'here it is', command())

    const row = opened.store.one<{ attempt: number; assignment_id: string | null }>(
      'SELECT attempt, assignment_id FROM delivery WHERE id = ?',
      deliveryId,
    )
    // No assignment: the attempt that will read it does not exist yet, and claiming one that
    // ended would point the executor at a worker nobody is running.
    expect(row?.attempt).toBe(2)
    expect(row?.assignment_id).toBeNull()
  })

  it('numbers deliveries so the page cursor cannot repeat', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.input(String(ticketId), 'one', command())
    engine.input(String(ticketId), 'two', command())

    const seqs = opened.store
      .all<{ seq: number }>('SELECT seq FROM delivery ORDER BY seq')
      .map(row => row.seq)
    expect(seqs).toStrictEqual([1, 2, 3])
  })

  it('moves the revision when it files an input', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const before = engine.ticket(String(ticketId)).revision

    engine.input(String(ticketId), 'one more thing', command())

    // The token `§8.4` compares against has to cover the content of the ticket, and the input
    // is now part of that content.
    expect(engine.ticket(String(ticketId)).revision).toBe(before + 1)
  })

  it('refuses an input typed against a view somebody else already moved', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const seen = engine.ticket(String(ticketId)).revision
    engine.input(String(ticketId), 'one more thing', command())

    // `§8.4` names `stale-revision` for this, not `conflict`: nobody is contending for the
    // ticket, the caller simply read it before it changed.
    expect(() => engine.input(String(ticketId), 'and another', command(), seen)).toThrow(/State has changed/u)
  })
})

describe('decisions', () => {
  it('closes a ticket a person accepted as completed', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'done', command())

    const settled = engine.decide(String(ticketId), { action: 'accept' }, command())

    expect(settled.decision).toBe('accept')
    expect(settled.ticket.ended?.outcome).toBe('completed')
    expect(settled.ticket.ended?.by).toBe('human')
  })

  it('blocks model claims without contract evidence and refuses terminal reports from a stale lease', () => {
    const engine = engineWith({ store: openStore() })
    const { ticketId } = engine.intake(trigger({
      deliveryContract: { revision: 1, checks: [{ kind: 'file', path: 'sa-smoke.txt', expectedText: 'SA-QA-20261204' }] },
    }), command())
    const id = String(ticketId)
    const assignmentId = firstAttemptId(engine, id)
    engine.assignmentStarted(assignmentId, command())
    const leaseEpoch = engine.ticket(id).assignments[0]!.leaseEpoch
    expect(() => engine.turnEnded(assignmentId, 'ready', 'File written', command(), undefined, {
      leaseEpoch: leaseEpoch + 1,
    })).toThrow(expect.objectContaining({ code: 'lease-epoch-mismatch' }))
    expect(engine.ticket(id).assignments[0]?.state).toBe('running')
    engine.turnEnded(assignmentId, 'ready', 'File written', command(), undefined, { leaseEpoch })
    expect(engine.ticket(id).assignments[0]?.report?.state).toBe('blocked')
    expect(() => engine.decide(id, { action: 'accept' }, command())).toThrow(
      expect.objectContaining({ code: 'TICKET_ACCEPTANCE_NOT_READY' }),
    )
    expect(engine.ticket(id).ended).toBeUndefined()
  })

  it('drops a ticket without calling the work completed', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())

    const settled = engine.decide(String(ticketId), { action: 'drop', text: 'not our problem' }, command())

    // `§8.6` calls this verb `drop`, but the outcome it records is `dropped` — not `completed`,
    // which would claim somebody did the work.
    expect(settled.decision).toBe('stop')
    expect(settled.ticket.ended?.outcome).toBe('dropped')
    expect(settled.ticket.ended?.reason).toBe('not our problem')
  })

  it('refuses a verdict on a ticket that already ended', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), undefined, command())

    expect(() => engine.decide(String(ticketId), { action: 'accept' }, command())).toThrow(/has ended/u)
  })

  it('refuses a verdict formed against a revision somebody else already moved', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const seen = engine.ticket(String(ticketId)).revision
    engine.input(String(ticketId), 'one more thing', command())

    // `§9.5`: two people looking at revision N both believe they see the current state, so the
    // second verdict would record a decision about a ticket neither of them was reading.
    expect(() => engine.decide(String(ticketId), { action: 'accept', expectedRevision: seen }, command())).toThrow(
      /newer decision/u,
    )
  })

  it('accepts a verdict formed against the revision the person actually saw', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'Verified report', command())
    const seen = engine.ticket(String(ticketId)).revision

    expect(() => engine.decide(String(ticketId), { action: 'accept', expectedRevision: seen }, command())).not.toThrow()
  })

  it('sends a rework back to work with the note that asked for it', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'done', command())

    const seen = engine.ticket(String(ticketId)).revision
    const input = { action: 'rework' as const, text: 'also cover the error path', expectedRevision: seen }
    const review = command({ idempotencyKey: 'test:reviewed-rework' })
    const settled = engine.decide(String(ticketId), input, review)

    expect(settled.decision).toBe('reopen')
    expect(settled.ticket.ended).toBeUndefined()
    expect(settled.ticket.revision).toBe(seen + 1)
    expect(settled.ticket.assignments).toMatchObject([
      { id: assignmentId, attempt: 1, leaseEpoch: 1, state: 'ended' },
      { attempt: 2, leaseEpoch: 2, state: 'pending' },
    ])
    const next = settled.ticket.assignments[1]!
    expect(opened.store.one<{ state: string }>('SELECT state FROM effect WHERE kind = ? AND key = ?', 'launch', launchEffectKey(next.id))?.state)
      .toBe('pending')
    expect(engine.decide(String(ticketId), input, review)).toStrictEqual(settled)
    expect(() => engine.decide(String(ticketId), input, command())).toThrow(/newer decision/u)
    expect(engine.ticket(String(ticketId)).assignments).toHaveLength(2)
    expect(effectKinds(opened.store).filter(kind => kind === 'launch')).toHaveLength(2)
    const delivery = opened.store.one<{ state: string; attempt: number }>(
      'SELECT state, attempt FROM delivery ORDER BY seq DESC LIMIT 1',
    )
    expect(delivery?.state).toBe('queued')
    // The reviewed input is queued against the same transactionally reserved next attempt.
    expect(delivery?.attempt).toBe(2)
  })

  it('refuses an answer when the ticket is not waiting for one', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())

    expect(() => engine.decide(String(ticketId), { action: 'answer', text: 'use the red token' }, command())).toThrow(
      /not waiting for an answer/u,
    )
  })

  it('refuses an answer with nothing in it', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'blocked', command(), { question: 'which token?' })

    expect(() => engine.decide(String(ticketId), { action: 'answer', text: '   ' }, command())).toThrow(
      /answer requires non-empty text/u,
    )
  })

  it('clears the question once it is answered', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'blocked', command(), { question: 'which token?' })

    const settled = engine.decide(String(ticketId), { action: 'answer', text: 'the red one' }, command())

    // Leaving the mark would keep the ticket in `person/answer` and ask the same question
    // again the next time anybody looked at the stage.
    expect(settled.ticket.attention).toBeUndefined()
  })

  it('keeps the question when the work is merely sent back', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'blocked', 'blocked', command(), { question: 'which token?' })
    const asked = engine.ticket(String(ticketId)).attention?.id

    const settled = engine.decide(String(ticketId), { action: 'rework', text: 'try again' }, command())

    // Rework says "do it differently", not "here is your answer": the worker still needs it.
    expect(settled.ticket.attention?.id).toBe(asked)
  })

  it('cancels the queued deliveries a stopped ticket was still waiting on (§10.5)', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.input(String(ticketId), 'one more thing', command())

    engine.decide(String(ticketId), { action: 'drop' }, command())

    // Queued deliveries transition to `cancelled` rather than being deleted.
    expect(opened.store.one<{ n: number }>("SELECT count(*) AS n FROM delivery WHERE state = 'queued'")?.n).toBe(0)
    expect(opened.store.one<{ n: number }>("SELECT count(*) AS n FROM delivery WHERE state = 'cancelled'")?.n).toBe(2)
  })
})

describe('the audit trail', () => {
  it('appends one event per command with a sequence that never repeats', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.input(String(ticketId), 'follow-up', command())

    const events = opened.store.all<{ aggregate_id: string; aggregate_seq: number; to_state: string }>(
      'SELECT aggregate_id, aggregate_seq, to_state FROM domain_event WHERE aggregate_id = ? ORDER BY aggregate_seq',
      String(ticketId),
    )
    const seqs = events.map(event => event.aggregate_seq)
    expect(new Set(seqs).size).toBe(seqs.length)
    expect(seqs[0]).toBe(1)
  })

  it('carries the command identity onto every event it wrote', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const context = command()
    const { ticketId } = engine.intake(trigger(), context)

    const rows = opened.store.all<{ command_id: string; trace_id: string; causation_id: string; actor: string }>(
      'SELECT command_id, trace_id, causation_id, actor FROM domain_event',
    )
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.command_id).toBe(context.commandId)
      expect(row.trace_id).toBe(context.traceId)
      expect(row.causation_id).toBe(context.causationId)
      expect(JSON.parse(row.actor)).toStrictEqual({ source: 'local', id: 'u1' })
    }
    expect(ticketId).toBeDefined()
  })
})

describe('interrupted attempts', () => {
  it('ends an attempt whose host died without inventing a report', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const id = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(id, command())

    engine.assignmentInterrupted(id, command())

    const assignment = engine.ticket(String(ticketId)).assignments.at(-1)
    expect(assignment?.state).toBe('ended')
    // Nothing about the work was learned, so there is no report — a `failed` one would be
    // evidence the recovering process does not have.
    expect(assignment?.report).toBeUndefined()
    expect(assignment?.endedReason).toBe('interrupted')
  })

  it('does not credit the ticket with the report a kill did not produce', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const id = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(id, command())
    engine.assignmentInterrupted(id, command())

    // `§9.1.4` reads `latestReport` to choose resume over restart. A fabricated report would
    // send the next attempt down the resume path with a session that no longer exists.
    const row = opened.store.one<{ report_state: string | null }>(
      'SELECT report_state FROM assignment WHERE id = ?',
      id,
    )
    expect(row?.report_state).toBeNull()
  })

  it('leaves the ticket free to start the next attempt', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const id = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(id, command())
    engine.assignmentInterrupted(id, command())

    const next = engine.beginAttempt(String(ticketId), command())
    expect(next).not.toBe(id)
    const attempts = engine.ticket(String(ticketId)).assignments.map(item => item.attempt)
    expect(attempts).toStrictEqual([1, 2])
  })

  it('takes an interruption that arrives after the turn ended as already accounted for', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const id = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(id, command())
    engine.turnEnded(id, 'ready', 'done', command())

    // Recovering after a crash races the turn's own report; the second one must not throw,
    // or the recovering process would die on the news that its work had already finished.
    expect(() => engine.assignmentInterrupted(id, command())).not.toThrow()
    expect(engine.ticket(String(ticketId)).assignments.at(-1)?.endedReason).toBeUndefined()
  })

  it('records the interruption in the audit trail', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const id = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(id, command())
    const context = command()
    engine.assignmentInterrupted(id, context)

    const row = opened.store.one<{ from_state: string; to_state: string; reason: string }>(
      `SELECT from_state, to_state, reason FROM domain_event
        WHERE aggregate_id = ? AND reason = 'interrupted'`,
      id,
    )
    // Field by field: the driver hands back null-prototype rows, which `toStrictEqual`
    // refuses on the prototype alone even when every value matches.
    expect(row?.from_state).toBe('running')
    expect(row?.to_state).toBe('ended')
    expect(row?.reason).toBe('interrupted')
  })
})

describe('one command, one transaction', () => {
  it('leaves no partial rows when a command is refused halfway', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), undefined, command())

    // `beginAttempt` refuses after it has read the ticket, so no second attempt or launch row
    // is created after the stop cancelled the initial one.
    expect(() => engine.beginAttempt(String(ticketId), command())).toThrow(ApiError)
    expect(effectKinds(opened.store)).toStrictEqual([])
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM assignment')?.n).toBe(1)
  })

  it('does not poke the effects loop for work it rolled back', () => {
    const opened = { store: openStore() }
    const seen: EffectKind[] = []
    const engine = engineWith(opened, wakes({ seen }))
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), undefined, command())
    seen.splice(0)

    expect(() => engine.beginAttempt(String(ticketId), command())).toThrow(ApiError)
    expect(seen).toStrictEqual([])
  })
})

describe('idempotent writes', () => {
  it('answers a resent trigger with the ticket the first send opened', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const sent = trigger()
    const first = engine.intake(sent, command({ idempotencyKey: 'send-1' }))
    const again = engine.intake(sent, command({ idempotencyKey: 'send-1' }))

    // `§11.1`: the sender retrying after a timeout gets the first answer, not a second ticket.
    // `toEqual` rather than `toStrictEqual`: the answer came back through the ledger as JSON,
    // and JSON has no way to keep a key whose value was `undefined` (`admission.cell` here).
    expect(again).toEqual(first)
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM ticket')?.n).toBe(1)
  })

  it('opens no second ticket when the same key carries the same message twice', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    // The same object, not two calls to `trigger()`: the helper derives a fresh `externalId`
    // each time, which would make the two sends different messages and the case pointless.
    const sent = trigger()
    engine.intake(sent, command({ idempotencyKey: 'send-1' }))
    engine.intake(sent, command({ idempotencyKey: 'send-1' }))
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM trigger')?.n).toBe(1)
  })

  it('refuses a key reused for a different trigger body', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const sent = trigger({ text: 'summarize the issue' })
    engine.intake(sent, command({ idempotencyKey: 'send-1' }))
    // Reusing the key with new words is not a retry: `§9.5` makes it a `conflict`, because
    // answering with the first result would report success for a request nobody made.
    expect(() => engine.intake({ ...sent, text: 'delete the repo' }, command({ idempotencyKey: 'send-1' }))).toThrow(
      /already used for a different request/u,
    )
  })

  it('treats a resend that names a later arrival instant as the same request', () => {
    // The arrival time is not part of what was asked for: every retry carries a new one, and
    // hashing it would answer each retry with `conflict`.
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const sent = trigger({ at: '2026-11-26T08:30:00.000Z' })
    engine.intake(sent, command({ idempotencyKey: 'send-1' }))
    expect(() => engine.intake({ ...sent, at: '2026-11-26T08:31:00.000Z' }, command({ idempotencyKey: 'send-1' }))).not.toThrow()
  })

  it('runs a command with no key every time', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const sent = trigger()
    // Only the wire promises replay safety. A scheduler or a test that sent no key is not
    // making that promise, and swallowing its second call would lose work silently. The
    // second call is still one trigger, because `(source, thread, externalId)` dedupes it on
    // its own — what is being asserted is that nothing threw, not that a second run happened.
    expect(() => {
      engine.intake(sent, command())
      engine.intake(sent, command())
    }).not.toThrow()
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM trigger')?.n).toBe(1)
  })

  it('replays a verdict instead of applying it twice', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'Verified report', command())
    const view = engine.ticket(String(ticketId)).revision
    const verdict = { action: 'accept' as const, expectedRevision: view }
    const first = engine.decide(String(ticketId), verdict, command({ idempotencyKey: 'accept-1' }))
    const again = engine.decide(String(ticketId), verdict, command({ idempotencyKey: 'accept-1' }))

    expect(again).toStrictEqual(first)
    // Without the ledger the second verdict would be refused as `ticket-ended`, which reads to
    // the caller as "somebody else closed it" rather than "your first one landed".
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM domain_event WHERE aggregate_id = ? AND to_state = 'ended'`,
        String(ticketId),
      )?.n,
    ).toBe(1)
  })

  it('refuses a verdict reusing a key with a different action', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'Verified report', command())
    engine.decide(String(ticketId), { action: 'accept' }, command({ idempotencyKey: 'verdict-1' }))
    expect(() => engine.decide(String(ticketId), { action: 'drop' }, command({ idempotencyKey: 'verdict-1' }))).toThrow(
      /already used for a different request/u,
    )
  })

  it('replays a recorded stop rather than moving its instant', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = engine.stopTicket(String(ticketId), undefined, command({ idempotencyKey: 'stop-1' }))
    const again = engine.stopTicket(String(ticketId), undefined, command({ idempotencyKey: 'stop-1' }))
    expect(again.ended?.at).toBe(first.ended?.at)
  })

  it('replays an input instead of filing the same words twice', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const first = engine.input(String(ticketId), 'use the staging token', command({ idempotencyKey: 'note-1' }))
    const again = engine.input(String(ticketId), 'use the staging token', command({ idempotencyKey: 'note-1' }))

    expect(again).toBe(first)
    // 1 initial trigger delivery + 1 user input delivery (not 2 user inputs).
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM delivery')?.n).toBe(2)
  })

  it('leaves no ledger entry behind for a command that rolled back', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), undefined, command())

    // The key is written in the same transaction as the work. A ledger row surviving a refusal
    // would let the caller retry a command that will never succeed and be told it succeeded.
    expect(() => engine.input(String(ticketId), 'too late', command({ idempotencyKey: 'late-1' }))).toThrow(ApiError)
    expect(opened.store.keys('idempotency:')).toStrictEqual([])
  })
})

describe('Sample F — Decider refusals leave audit events with zero state change', () => {
  it('audits a refused input on an ended ticket without changing state', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    engine.stopTicket(String(ticketId), 'done', command())
    const beforeTicket = engine.ticket(String(ticketId))
    const deliveryCountBefore = opened.store.one<{ n: number }>('SELECT count(*) AS n FROM delivery')?.n

    const refusedCmd = command()
    let thrown: unknown
    try {
      engine.input(String(ticketId), 'too late', refusedCmd)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('ticket-ended')
    expect((thrown as ApiError).status).toBe(409)
    expect(engine.ticket(String(ticketId))).toStrictEqual(beforeTicket)
    expect(opened.store.one<{ n: number }>('SELECT count(*) AS n FROM delivery')?.n).toBe(deliveryCountBefore)

    const audit = opened.store.one<{
      from_state: string
      to_state: string
      reason: string
      command_id: string
      trace_id: string
      causation_id: string
      actor: string
    }>(
      `SELECT from_state, to_state, reason, command_id, trace_id, causation_id, actor
         FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:ticket-ended'`,
      String(ticketId),
    )
    expect(audit?.from_state).toBe('ended')
    expect(audit?.to_state).toBe('ended')
    expect(audit?.command_id).toBe(refusedCmd.commandId)
    expect(audit?.trace_id).toBe(refusedCmd.traceId)
    expect(audit?.causation_id).toBe(refusedCmd.causationId)
    expect(JSON.parse(String(audit?.actor))).toStrictEqual(refusedCmd.actor)
  })

  it('audits a refused transition from ended assignment back to running', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())
    engine.turnEnded(assignmentId, 'ready', 'finished', command())
    const before = engine.ticket(String(ticketId))

    const refusedCmd = command()
    let thrown: unknown
    try {
      engine.assignmentStarted(assignmentId, refusedCmd)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('conflict')
    expect(engine.ticket(String(ticketId))).toStrictEqual(before)

    const audit = opened.store.one<{ from_state: string; to_state: string; reason: string; command_id: string }>(
      `SELECT from_state, to_state, reason, command_id FROM domain_event
        WHERE aggregate_id = ? AND reason = 'refused:conflict'`,
      assignmentId,
    )
    expect(audit?.from_state).toBe('ended')
    expect(audit?.to_state).toBe('ended')
    expect(audit?.command_id).toBe(refusedCmd.commandId)
  })

  it('audits unauthorized principal refusals (watchdog cannot write, worker cannot decide)', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const before = engine.ticket(String(ticketId))

    const workerCmd = command({ principal: 'worker' })
    expect(() => engine.decide(String(ticketId), { action: 'accept' }, workerCmd)).toThrow(ApiError)
    const watchdogCmd = command({ principal: 'watchdog' })
    expect(() => engine.stopTicket(String(ticketId), 'halt', watchdogCmd)).toThrow(ApiError)
    expect(engine.ticket(String(ticketId))).toStrictEqual(before)

    const audits = opened.store.all<{ reason: string; command_id: string }>(
      `SELECT reason, command_id FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:unauthorized' ORDER BY aggregate_seq`,
      String(ticketId),
    )
    expect(audits.map(row => row.command_id)).toStrictEqual([workerCmd.commandId, watchdogCmd.commandId])
  })
})

describe('openSuccessorTicket (§10.3)', () => {
  it('refuses with not-found when parent ticket does not exist', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    let thrown: unknown
    try {
      engine.openSuccessorTicket(randomUUID(), trigger(), command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('not-found')
  })

  it('refuses with not-terminal and records refusal audit when parent ticket is still open', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const before = engine.ticket(String(ticketId))

    let thrown: unknown
    try {
      engine.openSuccessorTicket(String(ticketId), trigger({ externalId: 'succ-1' }), command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('not-terminal')
    expect(engine.ticket(String(ticketId))).toStrictEqual(before)
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:not-terminal'`,
        String(ticketId),
      )?.n,
    ).toBe(1)
  })

  it('opens a successor ticket linked to an ended parent without modifying the parent', () => {
    const opened = { store: openStore() }
    const seen: EffectKind[] = []
    const engine = engineWith(opened, wakes({ seen }))
    const { ticketId: parentId } = engine.intake(trigger({ text: 'parent work' }), command())
    engine.stopTicket(String(parentId), 'done', command())
    const parentBefore = engine.ticket(String(parentId))
    seen.splice(0)

    const result = engine.openSuccessorTicket(
      String(parentId),
      trigger({ externalId: 'succ-2', text: 'follow-up work' }),
      command(),
    )

    expect(result.disposition).toBe('accepted')
    expect(result.ticketId).toBeDefined()
    expect(result.ticketId).not.toBe(parentId)
    expect(engine.ticket(String(parentId))).toStrictEqual(parentBefore)

    const successor = engine.ticket(String(result.ticketId))
    expect(successor.successorOf).toBe(parentId)
    expect(successor.assignments).toHaveLength(1)
    expect(successor.assignments[0]?.state).toBe('pending')

    const sqlRow = opened.store.one<{ successor_of: string | null }>(
      'SELECT successor_of FROM ticket WHERE id = ?',
      String(result.ticketId),
    )
    expect(sqlRow?.successor_of).toBe(parentId)
    expect(
      opened.store.one<{ n: number }>('SELECT count(*) AS n FROM delivery WHERE ticket_id = ?', String(result.ticketId))?.n,
    ).toBe(1)
    expect(
      opened.store.one<{ external_id: string }>('SELECT external_id FROM outbox WHERE ticket_id = ?', String(result.ticketId))
        ?.external_id,
    ).toBe(`accepted:${String(result.ticketId)}`)
    expect(seen).toStrictEqual(['launch'])
  })
})

describe('delivery lifecycle and consumption barrier (§10.5, §11.3)', () => {
  it('advances a delivery through queued -> delivered -> consumed -> applied and records metadata', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const deliveryId = String(
      opened.store.one<{ id: string }>('SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1', String(ticketId))?.id,
    )

    engine.markDeliveryDelivered(deliveryId, 'host-msg-42', command())
    const delivered = opened.store.one<{ state: string; delivered_at: string | null; value: string }>(
      'SELECT state, delivered_at, value FROM delivery WHERE id = ?',
      deliveryId,
    )
    expect(delivered?.state).toBe('delivered')
    expect(delivered?.delivered_at).toBe('2026-11-26T08:30:00.000Z')
    expect((JSON.parse(String(delivered?.value)) as { hostMessageId?: string }).hostMessageId).toBe('host-msg-42')

    engine.markDeliveryConsumed(deliveryId, command())
    const consumed = opened.store.one<{ state: string; consumed_at: string | null; value: string }>(
      'SELECT state, consumed_at, value FROM delivery WHERE id = ?',
      deliveryId,
    )
    expect(consumed?.state).toBe('consumed')
    expect(consumed?.consumed_at).toBe('2026-11-26T08:30:00.000Z')

    engine.markDeliveryApplied(deliveryId, 'ckpt-step-7', command())
    const applied = opened.store.one<{ state: string; applied_at: string | null; value: string }>(
      'SELECT state, applied_at, value FROM delivery WHERE id = ?',
      deliveryId,
    )
    expect(applied?.state).toBe('applied')
    expect(applied?.applied_at).toBe('2026-11-26T08:30:00.000Z')
    expect((JSON.parse(String(applied?.value)) as { checkpointRef?: string }).checkpointRef).toBe('ckpt-step-7')
  })

  it('enforces the §11.3 consumption barrier until earlier seq on the same attempt is applied', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger(), command())
    const firstId = String(
      opened.store.one<{ id: string }>('SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1', String(ticketId))?.id,
    )
    const secondId = engine.input(String(ticketId), 'second input', command())

    // Blocked while seq 1 is queued, delivered, or consumed.
    expect(() => engine.markDeliveryDelivered(secondId, 'host-2', command())).toThrow(/blocked by earlier delivery/u)
    engine.markDeliveryDelivered(firstId, 'host-1', command())
    expect(() => engine.markDeliveryDelivered(secondId, 'host-2', command())).toThrow(/blocked by earlier delivery/u)
    engine.markDeliveryConsumed(firstId, command())
    expect(() => engine.markDeliveryDelivered(secondId, 'host-2', command())).toThrow(/blocked by earlier delivery/u)

    // Applying seq 1 releases the barrier.
    engine.markDeliveryApplied(firstId, 'ckpt-1', command())
    expect(() => engine.markDeliveryDelivered(secondId, 'host-2', command())).not.toThrow()
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM delivery WHERE id = ?', secondId)?.state,
    ).toBe('delivered')
  })

  it('supersedes a queued delivery with replacement text and refuses superseding non-queued rows', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { ticketId } = engine.intake(trigger({ text: 'initial text' }), command())
    const firstId = String(
      opened.store.one<{ id: string }>('SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1', String(ticketId))?.id,
    )

    const replacementId = engine.supersedeDelivery(firstId, 'revised text', command())
    expect(replacementId).not.toBe(firstId)
    expect(opened.store.one<{ state: string }>('SELECT state FROM delivery WHERE id = ?', firstId)?.state).toBe('superseded')
    const replacement = DeliveryRecord.parse(
      JSON.parse(String(opened.store.one<{ value: string }>('SELECT value FROM delivery WHERE id = ?', replacementId)?.value)),
    )
    expect(replacement.state).toBe('queued')
    expect(replacement.text).toBe('revised text')
    expect(replacement.seq).toBe(2)

    // Superseding a delivered row is refused via `DELIVERY` machine and leaves an audit event.
    engine.markDeliveryDelivered(replacementId, 'host-r1', command())
    expect(() => engine.supersedeDelivery(replacementId, 'too late', command())).toThrow(ApiError)
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:conflict'`,
        replacementId,
      )?.n,
    ).toBe(1)
  })
})

describe('decideIntervention — Router control transaction (§8.8, §10.8, §10.9)', () => {
  interface SeededIntervention {
    readonly ticketId: string
    readonly assignmentId: string
    readonly findingId: string
    readonly requestId: string
  }

  function seedIntervention(
    store: Store,
    engine: Engine,
    overrides: {
      readonly action?: 'request_status' | 'pause' | 'interrupt' | 'requeue' | 'quarantine'
      readonly expiresAt?: string
      readonly findingStatus?: 'open' | 'acknowledged' | 'mitigating' | 'resolved' | 'stale' | 'suppressed' | 'reopened'
      readonly expectedLeaseEpoch?: number
      readonly findingLeaseEpoch?: number
    } = {},
  ): SeededIntervention {
    const at = '2026-11-26T08:30:00.000Z'
    const { ticketId } = engine.intake(trigger(), command())
    const assignmentId = firstAttemptId(engine, String(ticketId))
    engine.assignmentStarted(assignmentId, command())

    const findingId = randomUUID()
    const findingLeaseEpoch = overrides.findingLeaseEpoch ?? 1
    const findingStatus = overrides.findingStatus ?? 'open'
    const findingRecord = {
      id: findingId,
      fingerprint: `no_progress:${assignmentId}`,
      kind: 'no_progress' as const,
      status: findingStatus,
      severity: 'warning' as const,
      assignmentId,
      leaseEpoch: findingLeaseEpoch,
      statusRevision: 1,
      occurrenceCount: 5,
      openedAt: at,
      updatedAt: at,
      evidence: [{ ref: 'session:1/seq-1' }],
    }
    store.run(
      `INSERT INTO finding (id, fingerprint, kind, status, severity, assignment_id, lease_epoch, status_revision, occurrence_count, opened_at, updated_at, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 5, ?, ?, ?)`,
      findingId,
      findingRecord.fingerprint,
      findingRecord.kind,
      findingRecord.status,
      findingRecord.severity,
      assignmentId,
      findingLeaseEpoch,
      at,
      at,
      valueColumn(FindingRecord, 'finding', findingRecord),
    )

    const requestId = randomUUID()
    const action = overrides.action ?? 'pause'
    const expiresAt = overrides.expiresAt ?? '2026-11-26T08:40:00.000Z'
    const coreIntervention = {
      requestId,
      findingId,
      action,
      state: 'requested' as const,
      createdAt: at,
      expiresAt,
      reason: 'no progress observed',
    }
    const serialized =
      overrides.expectedLeaseEpoch === undefined
        ? valueColumn(InterventionRecord, 'intervention', coreIntervention)
        : JSON.stringify({
            ...InterventionRecord.parse(coreIntervention),
            expectedLeaseEpoch: overrides.expectedLeaseEpoch,
          })
    store.run(
      `INSERT INTO intervention (request_id, finding_id, action, state, created_at, expires_at, decided_at, value)
       VALUES (?, ?, ?, 'requested', ?, ?, NULL, ?)`,
      requestId,
      findingId,
      action,
      at,
      expiresAt,
      serialized,
    )
    return { ticketId: String(ticketId), assignmentId, findingId, requestId }
  }


  it('refuses an old status approval after authorized settled rework advanced the lease', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const old = seedIntervention(opened.store, engine, { action: 'request_status', expectedLeaseEpoch: 1 })
    engine.turnEnded(old.assignmentId, 'ready', 'done', command())
    const reviewed = engine.decide(old.ticketId, { action: 'rework', text: 'try a different result' }, command())
    expect(reviewed.ticket.assignments.at(-1)).toMatchObject({ state: 'pending', attempt: 2, leaseEpoch: 2 })
    const callbacks: string[] = []
    expect(() => engine.decideIntervention(old.requestId, true, command(), {
      execute: row => { callbacks.push(row.requestId) },
    })).toThrow(expect.objectContaining({ status: 409, code: 'lease-epoch-mismatch' }))
    expect(callbacks).toEqual([])
    expect(opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', old.requestId)?.state).toBe('requested')
  })

  it.each([false, true])('does not re-launch a reviewed assignment with a pending or approved pause (approved=%s)', approved => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const old = seedIntervention(opened.store, engine, { action: 'pause', expectedLeaseEpoch: 1 })
    if (approved) expect(engine.decideIntervention(old.requestId, true, command()).executed).toBe(true)
    engine.turnEnded(old.assignmentId, 'ready', 'finished during the stop window', command())
    const reviewed = engine.decide(old.ticketId, { action: 'rework', text: 'respect the pause' }, command())
    expect(reviewed.ticket.assignments).toHaveLength(1)
    expect(effectKinds(opened.store).filter(kind => kind === 'launch')).toHaveLength(1)
  })

  it('throws 404 not-found for an unknown requestId', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    let thrown: unknown
    try {
      engine.decideIntervention(randomUUID(), true, command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('not-found')
    expect((thrown as ApiError).status).toBe(404)
  })

  it('approves, advances finding open -> acknowledged -> mitigating, runs execute, and enforces one-shot requestId', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { findingId, requestId } = seedIntervention(opened.store, engine)

    const executedRequests: string[] = []
    const decision = engine.decideIntervention(requestId, true, command(), {
      execute: req => {
        executedRequests.push(req.requestId)
      },
    })

    expect(decision).toStrictEqual({ executed: true, findingStatus: 'mitigating' })
    expect(executedRequests).toStrictEqual([requestId])
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', requestId)?.state,
    ).toBe('executed')
    const finding = opened.store.one<{ status: string; status_revision: number }>(
      'SELECT status, status_revision FROM finding WHERE id = ?',
      findingId,
    )
    expect(finding?.status).toBe('mitigating')
    // 1 -> 2 (acknowledged) -> 3 (mitigating)
    expect(finding?.status_revision).toBe(3)

    // One-shot: a second decide on the same requestId fails with 409 conflict + refusal audit.
    let repeatError: unknown
    try {
      engine.decideIntervention(requestId, true, command())
    } catch (error) {
      repeatError = error
    }
    expect(repeatError).toBeInstanceOf(ApiError)
    expect((repeatError as ApiError).code).toBe('conflict')
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:conflict'`,
        requestId,
      )?.n,
    ).toBe(1)
  })

  it('commits expired state and throws 410 intervention-expired when past expiresAt', () => {
    const opened = { store: openStore() }
    let now = Date.parse('2026-11-26T08:30:00.000Z')
    const engine = engineWith(opened, { now: () => now })
    const { requestId } = seedIntervention(opened.store, engine, { expiresAt: '2026-11-26T08:35:00.000Z' })

    now = Date.parse('2026-11-26T08:36:00.000Z')
    let thrown: unknown
    try {
      engine.decideIntervention(requestId, true, command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('intervention-expired')
    expect((thrown as ApiError).status).toBe(410)

    const row = opened.store.one<{ state: string; decided_at: string | null }>(
      'SELECT state, decided_at FROM intervention WHERE request_id = ?',
      requestId,
    )
    expect(row?.state).toBe('expired')
    expect(row?.decided_at).toBeNull()
  })

  it('refuses with 409 lease-epoch-mismatch and refusal audit when assignment lease epoch changed', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { assignmentId, requestId } = seedIntervention(opened.store, engine, { expectedLeaseEpoch: 1 })
    opened.store.run('UPDATE assignment SET lease_epoch = 2 WHERE id = ?', assignmentId)

    let thrown: unknown
    try {
      engine.decideIntervention(requestId, true, command())
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('lease-epoch-mismatch')
    expect((thrown as ApiError).status).toBe(409)
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', requestId)?.state,
    ).toBe('requested')
    expect(
      opened.store.one<{ n: number }>(
        `SELECT count(*) AS n FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:lease-epoch-mismatch'`,
        requestId,
      )?.n,
    ).toBe(1)
  })

  it('rejects destructive interventions during userActive or cooldown, while allowing request_status', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const destructive = seedIntervention(opened.store, engine, { action: 'pause' })
    const rejected = engine.decideIntervention(destructive.requestId, true, command(), { userActive: true })
    expect(rejected).toStrictEqual({ executed: false, findingStatus: 'suppressed' })
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', destructive.requestId)?.state,
    ).toBe('rejected')

    const statusOnly = seedIntervention(opened.store, engine, { action: 'request_status' })
    const allowed = engine.decideIntervention(statusOnly.requestId, true, command(), {
      userActive: true,
      cooldownActive: true,
    })
    expect(allowed).toStrictEqual({ executed: true, findingStatus: 'mitigating' })
  })

  it('rejects intervention when approve is false without executing', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { requestId } = seedIntervention(opened.store, engine)
    let called = false
    const result = engine.decideIntervention(requestId, false, command(), {
      execute: () => {
        called = true
      },
    })
    expect(called).toBe(false)
    expect(result).toStrictEqual({ executed: false, findingStatus: 'open' })
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', requestId)?.state,
    ).toBe('rejected')
  })

  it('handles execute failure by rolling finding back to open, then suppressed on 2nd destructive failure', () => {
    const opened = { store: openStore() }
    const engine = engineWith(opened)
    const { findingId, requestId: firstReq } = seedIntervention(opened.store, engine, { action: 'pause' })

    let firstErr: unknown
    try {
      engine.decideIntervention(firstReq, true, command(), {
        execute: () => {
          throw new Error('pause IPC timed out')
        },
      })
    } catch (error) {
      firstErr = error
    }
    expect(firstErr).toBeInstanceOf(ApiError)
    expect((firstErr as ApiError).code).toBe('watchdog-action-failed')
    expect((firstErr as ApiError).status).toBe(500)
    expect(
      opened.store.one<{ state: string }>('SELECT state FROM intervention WHERE request_id = ?', firstReq)?.state,
    ).toBe('rejected')
    expect(opened.store.one<{ status: string }>('SELECT status FROM finding WHERE id = ?', findingId)?.status).toBe('open')

    // Second destructive failure on the same finding suppresses the finding (`§9.1.5`, `§10.8`).
    const secondReq = randomUUID()
    const at = '2026-11-26T08:30:00.000Z'
    const secondRecord = {
      requestId: secondReq,
      findingId,
      action: 'interrupt' as const,
      state: 'requested' as const,
      createdAt: at,
      expiresAt: '2026-11-26T08:40:00.000Z',
      reason: 'still stalled',
    }
    opened.store.run(
      `INSERT INTO intervention (request_id, finding_id, action, state, created_at, expires_at, decided_at, value)
       VALUES (?, ?, 'interrupt', 'requested', ?, ?, NULL, ?)`,
      secondReq,
      findingId,
      at,
      secondRecord.expiresAt,
      valueColumn(InterventionRecord, 'intervention', secondRecord),
    )

    let secondErr: unknown
    try {
      engine.decideIntervention(secondReq, true, command(), {
        execute: () => {
          throw new Error('interrupt failed')
        },
      })
    } catch (error) {
      secondErr = error
    }
    expect(secondErr).toBeInstanceOf(ApiError)
    expect((secondErr as ApiError).code).toBe('watchdog-action-failed')
    expect(opened.store.one<{ status: string }>('SELECT status FROM finding WHERE id = ?', findingId)?.status).toBe(
      'suppressed',
    )
  })
})
