/**
 * Persistent WatchdogService tests (`§8.12`, `§9.1.5`, `§9.2`, `§10.8`, `§10.9`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '@tzs/contracts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { Engine, THRESHOLDS, type CommandContext, type TriggerInput } from '@tzs/core'
import { HealthBoard } from '../src/health.ts'
import { WatchdogService } from '../src/watchdog-service.ts'

const scratch: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-watchdog-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  return store
}

const START = Date.parse('2026-11-26T08:30:00.000Z')
let seq = 0

function command(): CommandContext {
  seq += 1
  const suffix = String(seq).padStart(12, '0')
  return {
    commandId: `00000000-0000-4000-8000-${suffix}`,
    traceId: `trace-${suffix}`,
    causationId: `00000000-0000-4000-8000-${suffix}`,
    actor: { source: 'local', id: 'u1' },
  }
}

function trigger(): TriggerInput {
  seq += 1
  const suffix = String(seq).padStart(12, '0')
  return {
    source: 'local',
    thread: 'thread-1',
    externalId: `msg-${suffix}`,
    text: `work item ${suffix}`,
    actor: { source: 'local', id: 'u1' },
    human: true,
    addressed: 'mention',
    at: new Date(START).toISOString(),
  }
}

function seedAssignment(store: Store, nowRef: () => number): { ticketId: string; assignmentId: string } {
  const engine = new Engine(store, { now: nowRef, listed: () => true, mode: () => 'auto' })
  const opened = engine.intake(trigger(), command())
  const ticketId = String(opened.ticketId)
  // `§10.3`: `intake()` creates the Ticket, its initial Input, and its first pending Assignment atomically.
  const initial = store.one<{ id: string }>(
    'SELECT id FROM assignment WHERE ticket_id = ? ORDER BY attempt ASC LIMIT 1',
    ticketId,
  )
  const assignmentId = initial?.id ?? engine.beginAttempt(ticketId, command())
  engine.assignmentStarted(assignmentId, command())
  return { ticketId, assignmentId }
}

describe('WatchdogService heartbeat and read-only boundary', () => {
  it('transitions heartbeat through starting, healthy, degraded, and stopping', () => {
    let now = START
    const store = openStore()
    const healthBoard = new HealthBoard({ now: () => now })
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })

    expect(watchdog.heartbeat()).toStrictEqual({
      status: 'starting',
      at: '2026-11-26T08:30:00.000Z',
    })

    now = START + 10_000
    watchdog.observe({ assignmentId, ticketId, leaseEpoch: 1 })
    expect(watchdog.heartbeat()).toStrictEqual({
      status: 'healthy',
      at: '2026-11-26T08:30:10.000Z',
      lastScanAt: '2026-11-26T08:30:10.000Z',
    })
    expect(healthBoard.get('watchdog')?.status).toBe('ok')

    now = START + 20_000
    expect(() => watchdog.observe({ assignmentId, ticketId, leaseEpoch: -1 })).toThrow(/leaseEpoch/u)
    expect(watchdog.heartbeat().status).toBe('degraded')
    expect(watchdog.heartbeat().detail).toContain('leaseEpoch')
    expect(healthBoard.get('watchdog')?.status).toBe('degraded')

    now = START + 30_000
    watchdog.stop('Host shutting down')
    expect(watchdog.heartbeat()).toStrictEqual({
      status: 'stopping',
      at: '2026-11-26T08:30:30.000Z',
      lastScanAt: '2026-11-26T08:30:10.000Z',
      detail: 'Host shutting down',
    })
  })

  it('never mutates ticket, assignment, delivery, or effect tables', () => {
    const now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    const beforeTicket = store.all('SELECT * FROM ticket')
    const beforeAssignment = store.all('SELECT * FROM assignment')
    const beforeDelivery = store.all('SELECT * FROM delivery')
    const beforeEffect = store.all('SELECT * FROM effect')

    const [finding] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    watchdog.requestIntervention(String(finding?.id), 'request_status')

    expect(store.all('SELECT * FROM ticket')).toStrictEqual(beforeTicket)
    expect(store.all('SELECT * FROM assignment')).toStrictEqual(beforeAssignment)
    expect(store.all('SELECT * FROM delivery')).toStrictEqual(beforeDelivery)
    expect(store.all('SELECT * FROM effect')).toStrictEqual(beforeEffect)
  })
})

describe('WatchdogService observations and lease epochs', () => {
  it('evaluates thresholded kinds and immediate signals across all eight finding kinds', () => {
    const now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    // Below thresholds produces no findings.
    const quiet = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noHeartbeatMs: THRESHOLDS.noHeartbeatWarningMs - 1,
      noProgressMs: THRESHOLDS.noProgressWarningMs - 1,
      repeatedTool: { count: THRESHOLDS.repeatedToolCount - 1, windowMs: 60_000 },
      repeatedError: { count: THRESHOLDS.repeatedToolCount - 1, windowMs: 60_000 },
    })
    expect(quiet).toStrictEqual([])

    // At thresholds + all 4 immediate kinds produces all 8 finding kinds.
    const findings = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noHeartbeatMs: THRESHOLDS.noHeartbeatWarningMs,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
      repeatedTool: { count: THRESHOLDS.repeatedToolCount, windowMs: 60_000, evidence: 'session:w1/seq-5' },
      repeatedError: { count: THRESHOLDS.repeatedToolCount, windowMs: 60_000, evidence: 'session:w1/err-5' },
      signals: [
        { kind: 'orphaned_tree', evidence: 'pid:9999' },
        { kind: 'budget_exceeded', evidence: 'tokens:999999' },
        { kind: 'scope_deviation', evidence: 'path:/outside' },
        { kind: 'restart_inconsistent', evidence: 'session:missing' },
      ],
    })
    expect(findings.map(item => item.kind)).toStrictEqual([
      'no_heartbeat',
      'no_progress',
      'repeated_tool',
      'repeated_error',
      'orphaned_tree',
      'budget_exceeded',
      'scope_deviation',
      'restart_inconsistent',
    ])
  })

  it('treats unreadable CPU samples as hot and avoids false inactivity stalls (§11.6)', () => {
    const now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    const findings = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noHeartbeatMs: THRESHOLDS.noHeartbeatWarningMs * 2,
      noProgressMs: THRESHOLDS.noProgressWarningMs * 2,
      cpuSampleReadable: false,
    })
    expect(findings).toStrictEqual([])
  })

  it('marks older leaseEpoch findings stale and opens a new finding on a new leaseEpoch (§9.1.5)', () => {
    let now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    const [first] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    expect(first?.leaseEpoch).toBe(1)
    expect(first?.occurrenceCount).toBe(1)

    now = START + 60_000
    const [second] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 2,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    expect(second?.id).not.toBe(first?.id)
    expect(second?.leaseEpoch).toBe(2)
    expect(second?.occurrenceCount).toBe(1)
    expect(second?.status).toBe('open')

    const oldRow = store.one<{ status: string; status_revision: number }>(
      'SELECT status, status_revision FROM finding WHERE id = ?',
      String(first?.id),
    )
    expect({ ...oldRow }).toStrictEqual({ status: 'stale', status_revision: 2 })
  })

  it('resolves mitigating findings on markProgress and reopens them when the fingerprint recurs (§10.8)', () => {
    let now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    const [opened] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    // Simulate Router acknowledging and entering mitigation.
    const mitigating = { ...opened!, status: 'mitigating', statusRevision: 3 }
    store.run(
      `UPDATE finding SET status = 'mitigating', status_revision = 3, value = ? WHERE id = ?`,
      JSON.stringify(mitigating),
      opened!.id,
    )

    now = START + 30_000
    const resolved = watchdog.markProgress(assignmentId)
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.status).toBe('resolved')
    expect(resolved[0]?.statusRevision).toBe(4)

    now = START + 60_000
    const [reopened] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    expect(reopened?.id).toBe(opened?.id)
    expect(reopened?.status).toBe('reopened')
    expect(reopened?.statusRevision).toBe(5)
    expect(reopened?.occurrenceCount).toBe(2)
  })
})

describe('WatchdogService escalation ladder and interventions', () => {
  it('escalates through request_status, pause, interrupt, quarantine, then suppresses (§9.1.5, §9.2)', () => {
    let now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now, graceWindowMs: 60_000 })

    // Occurrences 1-4: record only, no intervention.
    let findingId = ''
    for (let step = 1; step <= 4; step += 1) {
      now = START + step * 10_000
      const [finding] = watchdog.observe({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: `session:w1/seq-${String(step)}` },
      })
      findingId = String(finding?.id)
      expect(finding?.occurrenceCount).toBe(step)
    }
    expect(store.all('SELECT action FROM intervention WHERE finding_id = ?', findingId)).toStrictEqual([])

    // Occurrence 5: creates `request_status` intervention.
    now = START + 50_000
    watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-5' },
    })
    expect(
      store
        .all<{ action: string; state: string }>(
          'SELECT action, state FROM intervention WHERE finding_id = ? ORDER BY created_at ASC',
          findingId,
        )
        .map(row => ({ ...row })),
    ).toStrictEqual([{ action: 'request_status', state: 'requested' }])

    // While open `requested` intervention exists, occurrence 6 must NOT open a second intervention (§9.2).
    now = START + 200_000
    watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-6' },
      graceElapsed: true,
    })
    expect(store.all('SELECT request_id FROM intervention WHERE finding_id = ?', findingId)).toHaveLength(1)

    // Mark request_status executed -> next scan escalates to `pause`.
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE finding_id = ?`, new Date(now).toISOString(), findingId)
    now += 70_000
    watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-7' },
      graceElapsed: true,
    })
    expect(
      store.all<{ action: string }>('SELECT action FROM intervention WHERE finding_id = ? ORDER BY created_at ASC', findingId).map(r => r.action),
    ).toStrictEqual(['request_status', 'pause'])

    // Mark pause executed -> next scan escalates to `interrupt`.
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE finding_id = ? AND state = 'requested'`, new Date(now).toISOString(), findingId)
    now += 70_000
    watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-8' },
      graceElapsed: true,
    })
    expect(
      store.all<{ action: string }>('SELECT action FROM intervention WHERE finding_id = ? ORDER BY created_at ASC', findingId).map(r => r.action),
    ).toStrictEqual(['request_status', 'pause', 'interrupt'])

    // Mark interrupt executed -> 2 destructive attempts spent, next rung is `quarantine`.
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE finding_id = ? AND state = 'requested'`, new Date(now).toISOString(), findingId)
    now += 70_000
    watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-9' },
      graceElapsed: true,
    })
    expect(
      store.all<{ action: string }>('SELECT action FROM intervention WHERE finding_id = ? ORDER BY created_at ASC', findingId).map(r => r.action),
    ).toStrictEqual(['request_status', 'pause', 'interrupt', 'quarantine'])

    // Mark quarantine executed -> ladder exhausted, finding becomes `suppressed` without another intervention.
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE finding_id = ? AND state = 'requested'`, new Date(now).toISOString(), findingId)
    now += 70_000
    const [finalFinding] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'session:w1/seq-10' },
      graceElapsed: true,
    })
    expect(finalFinding?.status).toBe('suppressed')
    expect(store.all('SELECT request_id FROM intervention WHERE finding_id = ?', findingId)).toHaveLength(4)
  })

  it('observes without requesting interventions while a person is active (§9.1.5)', () => {
    let now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    for (let step = 1; step <= 6; step += 1) {
      now = START + step * 10_000
      watchdog.observe({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        userActive: true,
        noProgressMs: THRESHOLDS.noProgressWarningMs,
      })
    }
    expect(store.all('SELECT request_id FROM intervention')).toStrictEqual([])
  })

  it('validates finding existence, single open intervention, and destructive cap in requestIntervention', () => {
    const now = START
    const store = openStore()
    const { ticketId, assignmentId } = seedAssignment(store, () => now)
    const watchdog = new WatchdogService(store, { now: () => now })

    expect(() => watchdog.requestIntervention('00000000-0000-4000-8000-0000000000ff', 'pause')).toThrow(ApiError)
    try {
      watchdog.requestIntervention('00000000-0000-4000-8000-0000000000ff', 'pause')
      expect.unreachable()
    } catch (error) {
      expect((error as ApiError).code).toBe('not-found')
    }

    const [finding] = watchdog.observe({
      assignmentId,
      ticketId,
      leaseEpoch: 3,
      noProgressMs: THRESHOLDS.noProgressWarningMs,
    })
    const first = watchdog.requestIntervention(String(finding?.id), 'pause', {
      expiresInMs: 120_000,
      reason: 'Operator requested pause',
      traceId: 'trace-int-1',
    })
    expect(first.state).toBe('requested')
    expect(first.expiresAt).toBe(new Date(START + 120_000).toISOString())

    // Audit event carries expectedLeaseEpoch.
    const event = store.one<{ value: string }>(
      'SELECT value FROM domain_event WHERE aggregate_id = ?',
      first.requestId,
    )
    expect(JSON.parse(String(event?.value))).toMatchObject({
      aggregate: 'intervention',
      findingId: finding?.id,
      expectedLeaseEpoch: 3,
    })

    // Second open intervention on same finding is refused with `conflict`.
    try {
      watchdog.requestIntervention(String(finding?.id), 'interrupt')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('conflict')
    }

    // Complete first destructive (`pause`), issue second (`interrupt`), complete it -> third destructive is refused.
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE request_id = ?`, new Date(now).toISOString(), first.requestId)
    const second = watchdog.requestIntervention(String(finding?.id), 'interrupt')
    store.run(`UPDATE intervention SET state = 'executed', decided_at = ? WHERE request_id = ?`, new Date(now).toISOString(), second.requestId)
    try {
      watchdog.requestIntervention(String(finding?.id), 'pause')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('conflict')
    }
    // Quarantine remains permitted after 2 destructive attempts.
    const containment = watchdog.requestIntervention(String(finding?.id), 'quarantine')
    expect(containment.action).toBe('quarantine')
  })
})
