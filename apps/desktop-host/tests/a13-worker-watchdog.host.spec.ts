// reuse-exempt: Host integration fixture for §9.4 slots and §8.5/§11.6 Watchdog intervention.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { startHost, type RunningHost } from '@tzs/api'
import { WorkerSlots } from '@tzs/core'
import { FindingRecord } from '@tzs/contracts'
import { type CommandContext } from '@tzs/core'
import {
  ProcessStallDetector,
  WatchdogScanner,
  WorkerInterventionExecutor,
  WorkerProcessRegistry,
  WorkerRuntime,
  type LaunchTurnContext,
  type SteerContext,
  type WorkerControlPort,
  type WorkerSessionAdapter,
  type WorkerTurnResult,
} from '@tzs/worker-runtime'
import { workerSessionId } from '@tzs/contracts'

interface TicketHint {
  readonly origin: string
  readonly repo: string
  readonly human: boolean
}

interface TimelinePoint {
  readonly at: string
  readonly running: number
  readonly queued: number
  readonly launches: Record<string, number>
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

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

function artifact(name: string, value: unknown): void {
  const dir = process.env.A13_ARTIFACT_DIR
  if (dir === undefined) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

class FixtureWorkers implements WorkerSessionAdapter {
  readonly children = new Map<string, ChildProcess>()
  readonly turns = new Map<string, { resolve: (result: WorkerTurnResult) => void }>()
  readonly launches = new Map<string, number>()
  readonly cancels: string[] = []
  readonly statusRequests: string[] = []
  readonly byTicket = new Map<string, string>()

  launchTurn(context: LaunchTurnContext): Promise<WorkerTurnResult> {
    this.launches.set(context.assignmentId, (this.launches.get(context.assignmentId) ?? 0) + 1)
    this.byTicket.set(context.ticketId, context.assignmentId)
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    this.children.set(context.assignmentId, child)
    context.onProcess?.({
      pid: child.pid ?? 0,
      processIdentity: `fixture:${String(child.pid)}@${String(Date.now())}`,
      mode: 'process',
    })
    return new Promise<WorkerTurnResult>(resolve => {
      this.turns.set(context.assignmentId, { resolve })
      child.once('exit', () => resolve({ report: 'dropped', summary: 'fixture child exited' }))
    })
  }

  async steer(context: SteerContext): Promise<{ hostMessageId: string }> {
    return { hostMessageId: `msg:${context.inputId}` }
  }

  async cancelTurn(sessionId: string, ticketId: string): Promise<void> {
    const assignmentId = this.byTicket.get(ticketId)
    if (assignmentId === undefined || workerSessionId(ticketId) !== sessionId) return
    this.cancels.push(assignmentId)
    this.children.get(assignmentId)?.kill('SIGTERM')
  }

  hasLiveSession(): boolean {
    return true
  }

  requestStatus(context: { readonly assignmentId: string }): void {
    this.statusRequests.push(context.assignmentId)
  }

  finish(assignmentId: string, report: 'ready' | 'failed' = 'ready'): void {
    this.turns.get(assignmentId)?.resolve({ report, summary: `fixture ${report}` })
    this.children.get(assignmentId)?.kill('SIGTERM')
  }
}

function controlPort(workers: FixtureWorkers): WorkerControlPort {
  const ticketOf = (assignmentId: string): string => {
    const found = [...workers.byTicket.entries()].find(([, id]) => id === assignmentId)
    if (found === undefined) throw new Error(`fixture ticket missing for ${assignmentId}`)
    return found[0]
  }
  return {
    interrupt: (assignmentId, leaseEpoch) => {
      void leaseEpoch
      const ticketId = ticketOf(assignmentId)
      void workers.cancelTurn(workerSessionId(ticketId), ticketId)
      return { sessionId: workerSessionId(ticketId), ticketId }
    },
    requestStatus: (assignmentId, leaseEpoch) => {
      void leaseEpoch
      const ticketId = ticketOf(assignmentId)
      workers.statusRequests.push(assignmentId)
      return { sessionId: workerSessionId(ticketId), ticketId, dispatched: true }
    },
  }
}

it('drives a real Host through saturation, human +1, periodic scans and an approved intervention', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-a13-host-'))
  const stateDirectory = join(dir, 'state')
  const workspace = join(dir, 'workspace')
  mkdirSync(stateDirectory, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  let nowMs = Date.parse('2026-12-05T00:00:00.000Z')
  const clock = (): number => nowMs
  const workers = new FixtureWorkers()
  const hints = new Map<string, TicketHint>()
  let host: RunningHost | undefined
  let registry: WorkerProcessRegistry | undefined
  let scanner: WatchdogScanner | undefined
  let executor: WorkerInterventionExecutor | undefined
  const timeline: TimelinePoint[] = []
  let timer: ReturnType<typeof setInterval> | undefined

  try {
    host = await startHost({
      stateDirectory,
      listen: { port: 0 },
      passIntervalMs: 40,
      now: clock,
      interventionOptions: () => ({
        execute: request => {
          if (executor === undefined) throw new Error('executor not wired')
          executor.execute(request)
        },
      }),
      configureRuntime: ({ store, engine, healthBoard, watchdog, effects }) => {
        const slots = new WorkerSlots()
        const registryLocal = new WorkerProcessRegistry()
        registry = registryLocal
        const runtime = new WorkerRuntime({
          engine,
          store,
          slots,
          healthBoard,
          watchdog,
          background: { killJobs: async () => [], drainDescendants: async () => [] },
          adapter: workers,
          effects,
          processes: registryLocal,
          now: clock,
          resolveSlotRequest: ticket => {
            const hint = hints.get(ticket.id)
            return hint === undefined
              ? { origin: ticket.id, human: false }
              : { origin: hint.origin, repo: hint.repo, human: hint.human }
          },
        })
        const detector = new ProcessStallDetector({
          watchdog,
          silenceThresholdMs: 120,
          sampleIntervalMs: 10,
          minCpuDeltaMs: 50,
          now: clock,
          sleep: async () => undefined,
          sampleTreeCpu: async pid => ({ totalCpuMs: 100, members: [`${String(pid)}@fixture`] }),
        })
        scanner = new WatchdogScanner({
          store,
          watchdog,
          processes: registryLocal,
          detector,
          intervalMs: 40,
          now: clock,
          userActiveWindowMs: 60_000,
        })
        executor = new WorkerInterventionExecutor({
          store,
          watchdog,
          processes: registryLocal,
          runtime: controlPort(workers),
          now: clock,
          userActiveWindowMs: 60_000,
        })
        return {
          effectHandlers: runtime.createEffectHandlers(),
          onTicketStopped: ticketId => runtime.stopAndReap(ticketId).then(() => undefined),
          watchdogScanner: scanner,
        }
      },
    })
    cleanups.push(async () => {
      if (timer !== undefined) clearInterval(timer)
      await host?.shutdown().catch(() => undefined)
      for (const child of workers.children.values()) child.kill('SIGKILL')
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    })

    const call = async (path: string, method = 'GET', body?: unknown): Promise<Response> => fetch(
      host!.ready.origin + '/api/v1' + path,
      {
        method,
        headers: {
          'x-tzs-request': '1',
          authorization: `Bearer ${host!.ready.token}`,
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(5_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    )
    const state = async (): Promise<Record<string, unknown>> => {
      const response = await call('/state')
      expect(response.status).toBe(200)
      return await response.json() as Record<string, unknown>
    }
    const running = async (): Promise<number> => ((await state()).workers as { running: number }).running

    const create = (index: number, human: boolean, hint: TicketHint): { ticketId: string; assignmentId: string } => {
      const disposition = host!.engine.intake(
        {
          source: 'local',
          thread: `origin-${String(index)}`,
          externalId: `e${String(index)}`,
          text: `Long task ${String(index)}`,
          actor: { source: 'local', id: human ? 'alice' : 'bot' },
          human,
          addressed: 'direct',
        },
        rootCmd(),
      )
      const ticketId = disposition.ticketId!
      hints.set(ticketId, hint)
      return { ticketId, assignmentId: host!.engine.ticket(ticketId).assignments[0]!.id }
    }

    const until = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await predicate()) return
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('condition not reached')
    }

    const effectError = (assignmentId: string): string => host!.ready.state.store.one<{ error: string }>(
      'SELECT error FROM effect WHERE key = ?',
      `launch/${assignmentId}`,
    )?.error ?? ''

    const first = create(1, false, { origin: 'origin-a', repo: 'repo-shared', human: false })
    const second = create(2, false, { origin: 'origin-a', repo: 'repo-shared', human: false })
    await until(async () => (await running()) === 2)

    // Same origin at its cap: refused by the per-origin limit, not the global one.
    const sameOrigin = create(7, false, { origin: 'origin-a', repo: 'repo-other', human: false })
    await until(() => effectError(sameOrigin.assignmentId).includes('max-work-for-origin'))

    // Repo already holds two (first, second): refused by the per-repo limit.
    const sameRepo = create(4, false, { origin: 'origin-c', repo: 'repo-shared', human: false })
    await until(() => effectError(sameRepo.assignmentId).includes('max-work-for-repo'))

    const third = create(3, false, { origin: 'origin-b', repo: 'repo-other', human: false })
    await until(async () => (await running()) === 3)

    const overflow = create(5, false, { origin: 'origin-d', repo: 'repo-third', human: false })
    await until(() => effectError(overflow.assignmentId).includes('max-work-for-global'))

    const human = create(6, true, { origin: 'origin-human', repo: 'repo-human', human: true })
    const queuedTasks = [sameOrigin, sameRepo, overflow]

    timer = setInterval(() => {
      void state().then(snapshot => {
        const counters = snapshot.workers as { running: number; queued: number } | undefined
        timeline.push({
          at: new Date(nowMs).toISOString(),
          running: counters?.running ?? -1,
          queued: counters?.queued ?? -1,
          launches: Object.fromEntries(workers.launches),
        })
      }).catch(() => undefined)
    }, 40)
    timer.unref?.()

    await until(async () => (await running()) === 4)
    const saturated = await state()
    expect(saturated.workers).toMatchObject({
      running: 4,
      queued: 3,
      limits: { global: 3, perOrigin: 2, perRepo: 2 },
    })
    expect(saturated.watchdog).toMatchObject({ scanTotal: expect.any(Number) })
    expect((saturated.workers as { queued: number }).queued).toBe(3)
    expect(workers.launches.size).toBe(4)

    const errors = host.ready.state.store.all<{ error: string }>(
      "SELECT error FROM effect WHERE error <> '' ORDER BY since ASC",
    ).map(row => row.error)
    expect(errors.some(error => error.includes('max-work-for-repo'))).toBe(true)
    expect(errors.some(error => error.includes('max-work-for-origin'))).toBe(true)
    expect(errors.some(error => error.includes('max-work-for-global'))).toBe(true)
    const refusalSnapshot = host.ready.state.store.all<{ error: string; n: number }>(
      "SELECT error, count(*) AS n FROM effect WHERE error <> '' GROUP BY error ORDER BY error",
    )

    // Free one slot; advancing the Host clock makes the queued launch due exactly once.
    workers.finish(first.assignmentId)
    await until(async () => (await running()) === 3)
    await scanner!.stop()
    const due = host.ready.state.store.all<{ due: number }>("SELECT due FROM effect WHERE state = 'failed'")
    nowMs = Math.max(nowMs, ...due.map(row => row.due)) + 1
    host.passes.poke()
    await until(async () => (await running()) === 4)
    await until(() => workers.launches.size === 5)
    const dispatched = queuedTasks.filter(task => (workers.launches.get(task.assignmentId) ?? 0) > 0)
    expect(dispatched).toHaveLength(1)
    expect(workers.launches.get(dispatched[0]!.assignmentId)).toBe(1)

    // The clock jump makes every registered run look old; refresh all but the chosen victim.
    for (const task of [second, third, human, dispatched[0]!]) {
      registry!.touch(task.assignmentId, nowMs)
    }

    // Drive the long-running worker into a controlled stall and let the periodic scanner see it.
    const stalled = third
    expect(workers.launches.get(stalled.assignmentId)).toBe(1)
    registry!.touch(stalled.assignmentId, nowMs - 21 * 60_000)
    // Synthetic clock jumps can age the other three workers before their refresh lands; drop
    // those scan artifacts so the evidence reflects only the controlled victim.
    host.ready.state.store.run(
      'DELETE FROM intervention WHERE finding_id IN (SELECT id FROM finding WHERE assignment_id <> ?)',
      stalled.assignmentId,
    )
    host.ready.state.store.run('DELETE FROM finding WHERE assignment_id <> ?', stalled.assignmentId)
    scanner!.start()

    const findings = async (): Promise<Record<string, unknown>[]> => {
      const response = await call('/watchdog/findings?limit=20')
      expect(response.status).toBe(200)
      return ((await response.json()) as { items: Record<string, unknown>[] }).items
    }
    await until(async () => (await findings()).length > 0, 15_000)
    const firstFinding = (await findings())[0]!
    expect(firstFinding.assignmentId).toBe(stalled.assignmentId)
    expect(firstFinding.kind).toBe('no_progress')

    let requestId: string | undefined
    await until(() => {
      const row = host!.ready.state.store.one<{ request_id: string }>(
        `SELECT request_id FROM intervention WHERE finding_id = ? AND action = 'request_status' AND state = 'requested'`,
        String(firstFinding.findingId),
      )
      requestId = row?.request_id
      return requestId !== undefined
    }, 15_000)
    const approved = await call(`/watchdog/interventions/${String(requestId)}/decide`, 'POST', { approve: true })
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({ executed: true })
    expect(workers.statusRequests).toContain(stalled.assignmentId)

    const receipt = host.ready.state.store.one<{ value: string }>(
      "SELECT value FROM domain_event WHERE reason = 'intervention-receipt' ORDER BY rowid DESC LIMIT 1",
    )
    expect(receipt).toBeDefined()
    const receiptValue = JSON.parse(receipt!.value) as Record<string, unknown>
    expect(receiptValue).toMatchObject({
      assignmentId: stalled.assignmentId,
      ticketId: stalled.ticketId,
      action: 'request_status',
      outcome: 'status-requested',
    })
    expect(typeof receiptValue.leaseEpoch).toBe('number')

    // The same finding has had its grace window; the next rung is a real pause.
    await scanner!.stop()
    nowMs += 61_000
    for (const candidate of registry!.list()) {
      if (candidate.assignmentId !== stalled.assignmentId) registry!.touch(candidate.assignmentId, nowMs)
    }
    scanner!.start()
    let pauseId: string | undefined
    await until(() => {
      const row = host!.ready.state.store.one<{ request_id: string }>(
        `SELECT request_id FROM intervention WHERE finding_id = ? AND action = 'pause' AND state = 'requested'`,
        String(firstFinding.findingId),
      )
      pauseId = row?.request_id
      return pauseId !== undefined
    }, 15_000)
    const paused = await call(`/watchdog/interventions/${String(pauseId)}/decide`, 'POST', { approve: true })
    expect(paused.status).toBe(200)
    expect(await paused.json()).toMatchObject({ executed: true })
    expect(workers.cancels).toContain(stalled.assignmentId)
    await until(() => {
      const child = workers.children.get(stalled.assignmentId)
      return child === undefined || child.exitCode !== null || child.signalCode !== null
    }, 10_000)
    const pauseReceipt = JSON.parse(host.ready.state.store.one<{ value: string }>(
      "SELECT value FROM domain_event WHERE reason = 'intervention-receipt' ORDER BY rowid DESC LIMIT 1",
    )!.value) as Record<string, unknown>
    expect(pauseReceipt).toMatchObject({ action: 'pause', outcome: 'cancel-dispatched' })

    const scanning = await state()
    expect(scanning.watchdog).toMatchObject({
      status: 'healthy',
      scanTotal: expect.any(Number),
      lastScanAt: expect.any(String),
    })
    expect((scanning.watchdog as { scanTotal: number }).scanTotal).toBeGreaterThan(3)

    const findingRows = host.ready.state.store.all<{ value: string }>('SELECT value FROM finding')
    const parsed = findingRows.map(row => FindingRecord.parse(JSON.parse(row.value)))
    expect(parsed.length).toBeGreaterThan(0)

    const pauseRow = host.ready.state.store.one<{ state: string }>(
      'SELECT state FROM intervention WHERE request_id = ?',
      String(pauseId),
    )
    expect(pauseRow?.state).toBe('executed')

    timeline.push({
      at: new Date(nowMs).toISOString(),
      running: (scanning.workers as { running: number }).running,
      queued: (scanning.workers as { queued: number }).queued,
      launches: Object.fromEntries(workers.launches),
    })
    const labels = new Map<string, string>([
      [first.assignmentId, 't1-repo-shared'],
      [second.assignmentId, 't2-repo-shared'],
      [sameOrigin.assignmentId, 't7-same-origin-refused'],
      [sameRepo.assignmentId, 't4-same-repo-refused'],
      [third.assignmentId, 't3-stalled-victim'],
      [overflow.assignmentId, 't5-global-refused'],
      [human.assignmentId, 't6-human-plus-one'],
    ])
    artifact('worker-slots-timeline.json', {
      baseline: 'A13',
      tasks: [...labels.entries()].map(([assignmentId, label]) => ({
        assignmentId,
        label,
        launches: workers.launches.get(assignmentId) ?? 0,
      })),
      refusals: refusalSnapshot,
      findings: host.ready.state.store.all<{ assignment_id: string; status: string; n: number }>(
        'SELECT assignment_id, status, count(*) AS n FROM finding GROUP BY assignment_id, status ORDER BY assignment_id',
      ),
      candidates: registry!.list().map(candidate => ({
        assignmentId: candidate.assignmentId,
        mode: candidate.mode,
        lastActivityAtMs: candidate.lastActivityAtMs,
        silentMs: nowMs - candidate.lastActivityAtMs,
      })),
      timeline,
    })
    artifact('watchdog-scan-heartbeat.json', scanning.watchdog)
    artifact('intervention-receipts.json', [receiptValue, pauseReceipt])
  } finally {
    if (timer !== undefined) clearInterval(timer)
    await host?.shutdown().catch(() => undefined)
    for (const child of workers.children.values()) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)
