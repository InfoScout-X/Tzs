import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  Engine,
  HealthBoard,
  WatchdogService,
  type CommandContext,
} from '@tzs/core'
import { Store } from '@tzs/orchestration-store'
import {
  WatchdogScanner,
  WorkerInterventionExecutor,
  WorkerProcessRegistry,
  type MonitoredWorkerProcess,
  type ProcessInspectionResult,
} from '../src/index.ts'

function openTempStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-watchdog-scan-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  return {
    store,
    cleanup: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function rootCmd(): CommandContext {
  const id = randomUUID()
  return {
    commandId: id,
    traceId: randomUUID(),
    causationId: id,
    actor: { source: 'local', id: 'alice' },
    principal: 'root_user',
  }
}

interface Harness {
  readonly store: Store
  readonly engine: Engine
  readonly watchdog: WatchdogService
  readonly registry: WorkerProcessRegistry
  readonly scanner: WatchdogScanner
  readonly control: { interrupts: number; statusRequests: number }
  readonly ticketId: string
  readonly assignmentId: string
  advance(ms: number): void
  cleanup(): void
}

function harness(): Harness {
  const { store, cleanup } = openTempStore()
  let now = Date.parse('2026-12-01T00:00:00.000Z')
  const engine = new Engine(store, { now: () => now })
  const healthBoard = new HealthBoard({ now: () => now })
  const watchdog = new WatchdogService(store, { now: () => now, healthBoard, graceWindowMs: 0 })
  const registry = new WorkerProcessRegistry()
  const control = { interrupts: 0, statusRequests: 0 }
  const detector = {
    async inspect(candidate: MonitoredWorkerProcess): Promise<ProcessInspectionResult> {
      void candidate
      return {
        status: 'active',
        silentMs: 0,
        sample: undefined,
        findings: [],
      } as unknown as ProcessInspectionResult
    },
  }
  const scanner = new WatchdogScanner({
    store,
    watchdog,
    processes: registry,
    detector,
    now: () => now,
    userActiveWindowMs: 60_000,
  })

  const disposition = engine.intake(
    {
      source: 'local',
      thread: 'origin-one',
      externalId: 'e1',
      text: 'Slow task',
      actor: { source: 'local', id: 'bot' },
      human: false,
      addressed: 'direct',
    },
    rootCmd(),
  )
  const ticketId = disposition.ticketId!
  const assignmentId = engine.ticket(ticketId).assignments[0]!.id
  engine.assignmentStarted(assignmentId, rootCmd())
  registry.register({
    assignmentId,
    ticketId,
    leaseEpoch: engine.ticket(ticketId).assignments[0]!.leaseEpoch,
    mode: 'in-process',
    processIdentity: 'host:4242',
    lastActivityAtMs: now - 21 * 60_000,
  })
  return {
    store,
    engine,
    watchdog,
    registry,
    scanner,
    control,
    ticketId,
    assignmentId,
    advance(ms) {
      now += ms
    },
    cleanup,
  }
}

function interventionRows(store: Store): { request_id: string; action: string; state: string }[] {
  return store.all('SELECT request_id, action, state FROM intervention ORDER BY created_at ASC')
}

function receiptEvents(store: Store): { value: string }[] {
  return store.all("SELECT value FROM domain_event WHERE reason = 'intervention-receipt' ORDER BY aggregate_seq ASC")
}

describe('WatchdogScanner', () => {
  it('writes an empty-scan heartbeat with zero active leases', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-12-01T00:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now })
    const scanner = new WatchdogScanner({
      store,
      watchdog,
      processes: new WorkerProcessRegistry(),
      detector: { inspect: async () => { throw new Error('must not inspect') } },
      now: () => now,
    })
    void engine
    try {
      const report = await scanner.scanOnce()
      expect(report).toMatchObject({ result: 'healthy', activeCount: 0, observedCount: 0, errors: [] })
      expect(watchdog.heartbeat()).toMatchObject({ status: 'healthy', activeCount: 0, scanTotal: 1 })
      expect(watchdog.heartbeat().lastScanAt).toBe('2026-12-01T00:00:00.000Z')
      expect(watchdog.scanStats()).toMatchObject({ scanTotal: 1, overlapSkipped: 0, activeCount: 0 })
    } finally {
      watchdog.stop('test done')
      cleanup()
    }
  })

  it('records skipped overlaps instead of queueing a second scan', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-12-01T00:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now })
    const registry = new WorkerProcessRegistry()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const scanner = new WatchdogScanner({
      store,
      watchdog,
      processes: registry,
      detector: {
        async inspect() {
          await gate
          return { status: 'active', silentMs: 0, sample: undefined, findings: [] } as unknown as ProcessInspectionResult
        },
      },
      now: () => now,
    })
    try {
      const disposition = engine.intake(
        {
          source: 'local', thread: 'origin-one', externalId: 'e1', text: 'Task',
          actor: { source: 'local', id: 'bot' }, human: false, addressed: 'direct',
        },
        rootCmd(),
      )
      const ticketId = disposition.ticketId!
      const assignmentId = engine.ticket(ticketId).assignments[0]!.id
      engine.assignmentStarted(assignmentId, rootCmd())
      registry.register({
        assignmentId, ticketId, leaseEpoch: 1, mode: 'process', pid: 1234,
        processIdentity: '1234@start', lastActivityAtMs: now,
      })
      const first = scanner.scanOnce()
      const skipped = await scanner.scanOnce()
      expect(skipped).toMatchObject({ result: 'skipped', overlapSkipped: 1 })
      expect(watchdog.scanStats()).toMatchObject({ overlapSkipped: 1 })
      release()
      await first
      expect(watchdog.scanStats().scanTotal).toBe(1)
    } finally {
      watchdog.stop('test done')
      cleanup()
    }
  })

  it('escalates a silent worker to request_status, then pause, and saves receipts', async () => {
    const h = harness()
    try {
      for (let index = 0; index < 4; index += 1) {
        h.advance(1_000)
        await h.scanner.scanOnce()
      }
      expect(interventionRows(h.store)).toHaveLength(0)
      h.advance(1_000)
      const fifth = await h.scanner.scanOnce()
      expect(fifth.assignments[0]).toMatchObject({ classification: 'stalled', assignmentId: h.assignmentId })
      const requested = interventionRows(h.store)
      expect(requested).toHaveLength(1)
      expect(requested[0]).toMatchObject({ action: 'request_status', state: 'requested' })

      const executor = new WorkerInterventionExecutor({
        store: h.store,
        watchdog: h.watchdog,
        processes: h.registry,
        runtime: {
          interrupt: () => { h.control.interrupts += 1; return { sessionId: 's', ticketId: h.ticketId } },
          requestStatus: () => { h.control.statusRequests += 1; return { sessionId: 's', ticketId: h.ticketId, dispatched: true } },
        },
        now: () => Date.parse('2026-12-01T00:00:10.000Z'),
      })
      const decision = h.engine.decideIntervention(requested[0]!.request_id, true, rootCmd(), {
        execute: request => executor.execute(request),
      })
      expect(decision.executed).toBe(true)
      expect(h.control.statusRequests).toBe(1)
      expect(receiptEvents(h.store)).toHaveLength(1)
      expect(JSON.parse(receiptEvents(h.store)[0]!.value)).toMatchObject({ outcome: 'status-requested', leaseEpoch: 1 })

      h.advance(1_000)
      await h.scanner.scanOnce()
      const pause = interventionRows(h.store).find(row => row.action === 'pause')
      expect(pause).toBeDefined()
      const pauseDecision = h.engine.decideIntervention(pause!.request_id, true, rootCmd(), {
        execute: request => executor.execute(request),
      })
      expect(pauseDecision.executed).toBe(true)
      expect(h.control.interrupts).toBe(1)
      expect(receiptEvents(h.store).map(row => JSON.parse(row.value).outcome)).toStrictEqual([
        'status-requested', 'cancel-dispatched',
      ])
    } finally {
      h.watchdog.stop('test done')
      h.cleanup()
    }
  })

  it('observes but never requests while a person is active', async () => {
    const h = harness()
    try {
      const input = h.engine.input(h.ticketId, 'I am looking at it', rootCmd())
      void input
      h.store.run("UPDATE trigger SET human = 1 WHERE thread = 'origin-one'")
      for (let index = 0; index < 6; index += 1) {
        h.advance(1_000)
        await h.scanner.scanOnce()
      }
      expect(interventionRows(h.store)).toHaveLength(0)
      const finding = h.store.one<{ status: string; occurrence_count: number }>(
        'SELECT status, occurrence_count FROM finding',
      )
      expect(finding?.occurrence_count).toBeGreaterThanOrEqual(5)
      expect(h.watchdog.scanStats().scanTotal).toBe(6)
    } finally {
      h.watchdog.stop('test done')
      h.cleanup()
    }
  })

  it('classifies an unreadable lease without opening a finding', async () => {
    const h = harness()
    try {
      h.registry.unregister(h.assignmentId, h.engine.ticket(h.ticketId).assignments[0]!.leaseEpoch)
      const report = await h.scanner.scanOnce()
      expect(report.unreadableCount).toBe(1)
      expect(report.findingCount).toBe(0)
      expect(interventionRows(h.store)).toHaveLength(0)
      expect(h.watchdog.scanStats().lastResult).toBe('healthy')
    } finally {
      h.watchdog.stop('test done')
      h.cleanup()
    }
  })

  it('classifies a changed process identity without observing a finding', async () => {
    const h = harness()
    try {
      await h.scanner.scanOnce()
      h.registry.attach(h.assignmentId, { pid: 9999, processIdentity: '9999@replacement', mode: 'process' })
      const report = await h.scanner.scanOnce()
      expect(report.changedCount).toBe(1)
      expect(report.findingCount).toBe(0)
      expect(interventionRows(h.store)).toHaveLength(0)
    } finally {
      h.watchdog.stop('test done')
      h.cleanup()
    }
  })

  it('rejects an approved pause when the process identity changed after the finding', async () => {
    const h = harness()
    try {
      for (let index = 0; index < 5; index += 1) {
        h.advance(1_000)
        await h.scanner.scanOnce()
      }
      const status = interventionRows(h.store).find(row => row.action === 'request_status')
      expect(status).toBeDefined()
      const executor = new WorkerInterventionExecutor({
        store: h.store,
        watchdog: h.watchdog,
        processes: h.registry,
        runtime: {
          interrupt: () => { h.control.interrupts += 1; return { sessionId: 's', ticketId: h.ticketId } },
          requestStatus: () => { h.control.statusRequests += 1; return { sessionId: 's', ticketId: h.ticketId, dispatched: true } },
        },
        now: () => Date.parse('2026-12-01T00:00:10.000Z'),
      })
      h.engine.decideIntervention(status!.request_id, true, rootCmd(), {
        execute: request => executor.execute(request),
      })
      h.advance(1_000)
      await h.scanner.scanOnce()
      const pause = interventionRows(h.store).find(row => row.action === 'pause')
      expect(pause).toBeDefined()
      h.registry.attach(h.assignmentId, { pid: 9999, processIdentity: '9999@replacement', mode: 'process' })
      const storedPause = h.store.one<{ value: string }>(
        'SELECT value FROM intervention WHERE request_id = ?',
        pause!.request_id,
      )
      expect(JSON.parse(storedPause!.value).expectedProcessIdentity).toBe('host:4242')
      expect(h.registry.get(h.assignmentId)?.processIdentity).toBe('9999@replacement')
      expect(() => h.engine.decideIntervention(pause!.request_id, true, rootCmd(), {
        execute: request => executor.execute(request),
      })).toThrow(/identity changed/u)
      expect(h.control.interrupts).toBe(0)
      expect(interventionRows(h.store).find(row => row.request_id === pause!.request_id)?.state).toBe('rejected')
    } finally {
      h.watchdog.stop('test done')
      h.cleanup()
    }
  })
})
