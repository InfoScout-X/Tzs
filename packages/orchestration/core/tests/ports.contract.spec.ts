/**
 * `§8.12` narrow role contract suite.
 *
 * Pins the architectural boundary contracts between the orchestration roles:
 * - `WatchdogService` is strictly read-only over `ticket`, `assignment`, `delivery`, and `effect`.
 * - `Engine` role methods (`EngineForSources`, `EngineForExecutor`, `EngineForPeople`) are
 *   synchronous (non-Promise) and transactional.
 * - `EffectQueue` only touches `effect` rows and never mutates domain tickets or assignments.
 * - `OutboxService` enforces the `OUTBOX` state machine (`§10.7`) and never mutates domain tickets.
 * @module @tzs/core/tests/ports.contract
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import {
  EffectQueue,
  Engine,
  OUTBOX,
  OutboxService,
  THRESHOLDS,
  WatchdogService,
  advance,
  type CommandContext,
  type EngineForExecutor,
  type EngineForPeople,
  type EngineForSources,
  type OutboxSendResult,
  type OutboxTransport,
} from '../src/index.ts'

type AuditedTable = 'ticket' | 'assignment' | 'delivery' | 'effect' | 'trigger'

const scratchDirs: string[] = []
const openStores: Store[] = []

afterEach(() => {
  for (const store of openStores.splice(0)) store.close()
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let cmdCounter = 0
function command(principal: 'root_user' | 'worker' = 'root_user'): CommandContext {
  cmdCounter += 1
  const suffix = String(cmdCounter).padStart(12, '0')
  const commandId = `00000000-0000-4000-8000-${suffix}`
  return {
    commandId,
    traceId: `contract-trace-${suffix}`,
    causationId: commandId,
    actor: { source: 'local', id: principal },
    principal,
  }
}

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-ports-contract-'))
  scratchDirs.push(dir)
  const store = new Store(join(dir, DATABASE_FILE))
  openStores.push(store)
  return store
}

function snapshotTableChecksums(
  store: Store,
  tables: readonly AuditedTable[],
): Readonly<Record<string, string>> {
  const checksums: Record<string, string> = {}
  for (const table of tables) {
    const orderColumn = table === 'effect' ? 'kind, key' : 'id'
    const rows = store.all<Record<string, unknown>>(
      `SELECT * FROM ${table} ORDER BY ${orderColumn}`,
    )
    const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex')
    checksums[table] = `${String(rows.length)}:${digest}`
  }
  return checksums
}

function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return false
  }
  return typeof (value as { then?: unknown }).then === 'function'
}

function seedOpenTicketWithRunningAttempt(
  store: Store,
  clock: () => number,
): { engine: Engine; ticketId: string; assignmentId: string; deliveryId: string } {
  const engine = new Engine(store, {
    now: clock,
    listed: () => true,
    mode: () => 'auto',
  })
  const disposition = engine.intake(
    {
      source: 'local',
      thread: 'contract-thread',
      externalId: `seed-${String(cmdCounter + 1)}`,
      text: 'Seed ticket for contract test',
      actor: { source: 'local', id: 'root_user' },
      human: true,
      addressed: 'direct',
    },
    command('root_user'),
  )
  const ticketId = disposition.ticketId!
  const assignmentId = engine.ticket(ticketId).assignments[0]!.id
  engine.assignmentStarted(assignmentId, command('worker'))
  const deliveryId = store.one<{ id: string }>(
    'SELECT id FROM delivery WHERE ticket_id = ? ORDER BY seq ASC LIMIT 1',
    ticketId,
  )!.id
  return { engine, ticketId, assignmentId, deliveryId }
}

describe('§8.12 Watchdog read-only domain contract', () => {
  it('WatchdogService.observe, requestIntervention, and markProgress never mutate ticket, assignment, delivery, or effect rows', () => {
    let clock = Date.parse('2026-11-26T09:00:00.000Z')
    const store = createTempStore()
    const { engine, ticketId, assignmentId } = seedOpenTicketWithRunningAttempt(store, () => clock)
    const watchdog = new WatchdogService(store, { now: () => clock })

    const protectedTables: readonly AuditedTable[] = ['ticket', 'assignment', 'delivery', 'effect']
    const before = snapshotTableChecksums(store, protectedTables)

    // Exercise 5x repeated_tool observations -> opens finding and requests `request_status`.
    let findingId = ''
    for (let step = 1; step <= 5; step += 1) {
      clock += 2_000
      const [finding] = watchdog.observe({
        ticketId,
        assignmentId,
        leaseEpoch: 1,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/contract' },
      })
      findingId = finding!.id
    }

    // Exercise heartbeat stall + manual requestIntervention on a second finding.
    clock += 10_000
    const [hbFinding] = watchdog.observe({
      ticketId,
      assignmentId,
      leaseEpoch: 1,
      noHeartbeatMs: THRESHOLDS.noHeartbeatWarningMs + 1_000,
    })
    const pauseReq = watchdog.requestIntervention(hbFinding!.id, 'pause', {
      reason: 'Contract test pause request',
    })
    expect(pauseReq.state).toBe('requested')

    // Exercise lease-epoch rotation (retires epoch 1 findings to `stale`) and markProgress.
    clock += 10_000
    watchdog.observe({
      ticketId,
      assignmentId,
      leaseEpoch: 2,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/epoch2' },
    })
    watchdog.markProgress(assignmentId)

    // Confirm Watchdog DID write to its own tables.
    const findingCount = store.one<{ n: number }>('SELECT count(*) AS n FROM finding')?.n ?? 0
    const interventionCount =
      store.one<{ n: number }>('SELECT count(*) AS n FROM intervention')?.n ?? 0
    expect(findingId.length).toBeGreaterThan(0)
    expect(findingCount).toBeGreaterThanOrEqual(3)
    expect(interventionCount).toBeGreaterThanOrEqual(2)

    // Confirm protected domain tables are byte-for-byte identical.
    const after = snapshotTableChecksums(store, protectedTables)
    expect(after).toStrictEqual(before)

    // Sanity check: domain ticket is still intact and readable through Engine.
    expect(engine.ticket(ticketId).assignments[0]?.state).toBe('running')
  })
})

describe('§8.12 Engine synchronous and transactional role contract', () => {
  it('all EngineForSources, EngineForExecutor, and EngineForPeople methods return synchronously (non-Promise)', () => {
    let clock = Date.parse('2026-11-26T10:00:00.000Z')
    const store = createTempStore()
    const engine = new Engine(store, {
      now: () => clock,
      listed: () => true,
      mode: () => 'auto',
    })

    // Narrow role interface assignability checks (§8.12).
    const asSource: EngineForSources = engine
    const asExecutor: EngineForExecutor = engine
    const asPeople: EngineForPeople = engine

    // 1. EngineForSources.intake
    const disp = asSource.intake(
      {
        source: 'local',
        thread: 'sync-check',
        externalId: 'sync-1',
        text: 'Verify synchronous engine contract',
        actor: { source: 'local', id: 'root_user' },
        human: true,
        addressed: 'direct',
      },
      command('root_user'),
    )
    expect(isThenable(disp)).toBe(false)
    const ticketId = disp.ticketId!
    const attempt1 = engine.ticket(ticketId).assignments[0]!.id

    // 2. EngineForExecutor.assignmentStarted & deliveryFailed & turnEnded
    clock += 1_000
    const startedRet: unknown = asExecutor.assignmentStarted(attempt1, command('worker'))
    expect(isThenable(startedRet)).toBe(false)

    clock += 1_000
    const failedDeliveryRet: unknown = asExecutor.deliveryFailed(
      attempt1,
      'temporary disconnect',
      command('worker'),
    )
    expect(isThenable(failedDeliveryRet)).toBe(false)

    clock += 1_000
    const turnEndedRet: unknown = asExecutor.turnEnded(
      attempt1,
      'ready',
      'Completed work',
      command('worker'),
    )
    expect(isThenable(turnEndedRet)).toBe(false)

    // 3. EngineForPeople.input & decide & stopTicket
    clock += 1_000
    const inputRet = asPeople.input(ticketId, 'Additional context', command('root_user'))
    expect(typeof inputRet).toBe('string')
    expect(isThenable(inputRet)).toBe(false)

    clock += 1_000
    const decideRet = asPeople.decide(
      ticketId,
      { action: 'rework', text: 'Please refine output' },
      command('root_user'),
    )
    expect(isThenable(decideRet)).toBe(false)
    expect(decideRet.decision).toBe('reopen')

    // Begin attempt 2 and test synchronous assignmentInterrupted + stopTicket.
    clock += 1_000
    const attempt2 = engine.beginAttempt(ticketId, command('worker'))
    expect(isThenable(attempt2)).toBe(false)
    asExecutor.assignmentStarted(attempt2, command('worker'))
    const interruptedRet: unknown = asExecutor.assignmentInterrupted(attempt2, command('worker'))
    expect(isThenable(interruptedRet)).toBe(false)

    clock += 1_000
    const stopRet = asPeople.stopTicket(ticketId, 'Operator stop', command('root_user'))
    expect(isThenable(stopRet)).toBe(false)
    expect(stopRet.ended?.outcome).toBe('stopped')
  })

  it('rolls back domain tables atomically when an Engine command is refused', () => {
    let clock = Date.parse('2026-11-26T10:30:00.000Z')
    const store = createTempStore()
    const { engine, ticketId, assignmentId } = seedOpenTicketWithRunningAttempt(store, () => clock)

    const domainTables: readonly AuditedTable[] = ['ticket', 'assignment', 'delivery', 'effect']

    // Refusal 1: `turnEnded` with `ready` + `ask` question must roll back cleanly.
    const beforeReadyAsk = snapshotTableChecksums(store, domainTables)
    expect(() =>
      engine.turnEnded(assignmentId, 'ready', 'Done', command('worker'), {
        question: 'Illegal question on ready report',
      }),
    ).toThrow(ApiError)
    expect(snapshotTableChecksums(store, domainTables)).toStrictEqual(beforeReadyAsk)

    // End the attempt legitimately, then refuse a stale `decide` revision.
    clock += 1_000
    engine.turnEnded(assignmentId, 'ready', 'Finished', command('worker'))
    const currentRevision = engine.ticket(ticketId).revision
    const beforeStaleDecide = snapshotTableChecksums(store, domainTables)
    expect(() =>
      engine.decide(
        ticketId,
        { action: 'accept', expectedRevision: currentRevision + 99 },
        command('root_user'),
      ),
    ).toThrow(ApiError)
    expect(snapshotTableChecksums(store, domainTables)).toStrictEqual(beforeStaleDecide)

    // End ticket, then refuse input on ended ticket with zero domain mutation.
    clock += 1_000
    engine.stopTicket(ticketId, 'Done', command('root_user'))
    const beforeEndedInput = snapshotTableChecksums(store, domainTables)
    expect(() => engine.input(ticketId, 'Must not land', command('root_user'))).toThrow(ApiError)
    expect(snapshotTableChecksums(store, domainTables)).toStrictEqual(beforeEndedInput)
  })
})

describe('§8.12 EffectQueue isolation contract', () => {
  it('enqueues, merges duplicates, drains, retries, cancels, and reclaims effects without mutating ticket or assignment tables', async () => {
    let clock = Date.parse('2026-11-26T11:00:00.000Z')
    const store = createTempStore()
    seedOpenTicketWithRunningAttempt(store, () => clock)

    const domainTables: readonly AuditedTable[] = ['ticket', 'assignment', 'delivery', 'trigger']
    const before = snapshotTableChecksums(store, domainTables)

    let failOnce = true
    const executedKeys: string[] = []
    const queue = new EffectQueue(
      store,
      {
        reply: (task) => {
          executedKeys.push(`${task.key}#${String(task.attempt)}`)
          if (failOnce && task.key === 'reply:flaky') {
            failOnce = false
            throw new Error('transient send failure')
          }
        },
        launch: () => {
          // Intentionally no-op handler to isolate EffectQueue's own SQL mutations.
        },
      },
      { now: () => clock },
    )

    // Enqueue + idempotent payload merge on duplicate `(kind, key)` (§9.2).
    queue.enqueue('reply', 'reply:flaky', { step: 1 })
    queue.enqueue('reply', 'reply:flaky', { step: 2 })
    queue.enqueue('reply', 'reply:to-cancel', { step: 1 })
    const flakyRows = queue.rows().filter((row) => row.key === 'reply:flaky')
    expect(flakyRows).toHaveLength(1)
    expect(flakyRows[0]?.payload).toStrictEqual({ step: 2 })

    // Cancel pending row removes it cleanly.
    expect(queue.cancel('reply', 'reply:to-cancel')).toBe('deleted')

    // Drain runs `reply:flaky` (fails with backoff) and drains the seeded `launch` row.
    await queue.drain()
    await queue.idle()
    expect(executedKeys).toContain('reply:flaky#1')

    // Advance past max backoff window so retry becomes due and succeeds.
    clock += 120_000
    await queue.drain()
    await queue.idle()
    expect(executedKeys).toContain('reply:flaky#2')

    // Simulate stale `running` row left by crash -> reclaimStale moves it to `failed` due now.
    queue.enqueue('reply', 'reply:crashed', { step: 1 })
    const [claimed] = queue.claim(1)
    expect(claimed?.task.key).toBe('reply:crashed')
    expect(queue.reclaimStale()).toBe(1)
    expect(queue.cancel('reply', 'reply:crashed')).toBe('deleted')

    // Confirm domain tables were never touched by any EffectQueue operation.
    expect(snapshotTableChecksums(store, domainTables)).toStrictEqual(before)
  })
})

describe('§8.12 & §10.7 OutboxService state-machine and domain isolation contract', () => {
  it('enforces the OUTBOX state machine and never mutates domain tickets, assignments, deliveries, or effects', async () => {
    let clock = Date.parse('2026-11-26T12:00:00.000Z')
    const store = createTempStore()
    const { ticketId } = seedOpenTicketWithRunningAttempt(store, () => clock)

    const domainTables: readonly AuditedTable[] = ['ticket', 'assignment', 'delivery', 'effect']
    const before = snapshotTableChecksums(store, domainTables)

    // Verify canonical OUTBOX state-machine edges directly.
    expect(advance(OUTBOX, 'pending', 'sending').ok).toBe(true)
    expect(advance(OUTBOX, 'sending', 'sent').ok).toBe(true)
    expect(advance(OUTBOX, 'sending', 'retry_wait').ok).toBe(true)
    expect(advance(OUTBOX, 'sending', 'outcome_unknown').ok).toBe(true)
    expect(advance(OUTBOX, 'sending', 'unroutable').ok).toBe(true)
    expect(advance(OUTBOX, 'sending', 'dead').ok).toBe(true)
    expect(advance(OUTBOX, 'sent', 'pending').ok).toBe(false)
    expect(advance(OUTBOX, 'dead', 'sending').ok).toBe(false)

    const scriptedResults = new Map<string, OutboxSendResult[]>()
    const reconcileVerdicts = new Map<string, 'sent' | 'unsent' | 'dead'>()

    const transport: OutboxTransport = {
      async send(row): Promise<OutboxSendResult> {
        const list = scriptedResults.get(row.externalId)
        if (list !== undefined && list.length > 0) {
          return list.shift()!
        }
        return { status: 'sent', externalId: `ack-${row.externalId}` }
      },
      async reconcile(row): Promise<'sent' | 'unsent' | 'dead'> {
        return reconcileVerdicts.get(row.externalId) ?? 'sent'
      },
    }

    const outbox = new OutboxService(store, transport, { now: () => clock })

    // 1. Happy path + `(channel, externalId)` idempotency.
    const okRow = outbox.enqueue('local:demo', 'msg-ok', { text: 'Hello' }, { ticketId })
    const dupRow = outbox.enqueue('local:demo', 'msg-ok', { text: 'Ignored duplicate' }, { ticketId })
    expect(dupRow.id).toBe(okRow.id)
    await outbox.drain()
    expect(outbox.get(okRow.id)?.status).toBe('sent')

    // 2. `outcome_unknown` -> reconciled to `sent`.
    scriptedResults.set('msg-unknown', [{ status: 'outcome_unknown', reason: 'socket closed' }])
    reconcileVerdicts.set('msg-unknown', 'sent')
    const unknownRow = outbox.enqueue('local:demo', 'msg-unknown', { text: 'Maybe sent' }, { ticketId })
    await outbox.drain()
    expect(outbox.get(unknownRow.id)?.status).toBe('outcome_unknown')
    expect(await outbox.reconcileUnknown()).toBe(1)
    expect(outbox.get(unknownRow.id)?.status).toBe('sent')

    // 3. `unroutable` -> terminal, can be manually requeued onto a new row while leaving original intact.
    scriptedResults.set('msg-unroutable', [{ status: 'unroutable', reason: 'origin deleted' }])
    const unroutableRow = outbox.enqueue('local:gone', 'msg-unroutable', { text: 'Lost origin' }, { ticketId })
    await outbox.drain()
    expect(outbox.get(unroutableRow.id)?.status).toBe('unroutable')

    const requeued = outbox.requeueDead(unroutableRow.id, { channel: 'local:demo' })
    expect(requeued.id).not.toBe(unroutableRow.id)
    expect(requeued.status).toBe('pending')
    expect(outbox.get(unroutableRow.id)?.status).toBe('unroutable')
    await outbox.drain()
    expect(outbox.get(requeued.id)?.status).toBe('sent')

    // Non-terminal row cannot be requeued (`not-terminal`).
    expect(() => outbox.requeueDead(okRow.id)).toThrow(ApiError)

    // 4. Exhaustion to `dead` after `THRESHOLDS.outboxMaxAttempts` (8) failed attempts.
    scriptedResults.set(
      'msg-dead',
      Array.from({ length: THRESHOLDS.outboxMaxAttempts }, (_, idx) => ({
        status: 'failed' as const,
        reason: `downstream 503 #${String(idx + 1)}`,
      })),
    )
    const deadRow = outbox.enqueue('local:demo', 'msg-dead', { text: 'Will exhaust' }, { ticketId })
    for (let attempt = 1; attempt <= THRESHOLDS.outboxMaxAttempts; attempt += 1) {
      await outbox.drain()
      if (attempt < THRESHOLDS.outboxMaxAttempts) {
        expect(outbox.get(deadRow.id)?.status).toBe('retry_wait')
        clock += 120_000
      }
    }
    expect(outbox.get(deadRow.id)?.status).toBe('dead')
    expect(outbox.get(deadRow.id)?.attempts).toBe(THRESHOLDS.outboxMaxAttempts)

    // 5. Confirm zero domain table mutations across the entire OutboxService lifecycle.
    expect(snapshotTableChecksums(store, domainTables)).toStrictEqual(before)
  })
})
