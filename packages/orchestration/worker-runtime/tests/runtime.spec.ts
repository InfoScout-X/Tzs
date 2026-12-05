import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { workerSessionId, type AssignmentRecordValue } from '@tzs/contracts'
import {
  EffectQueue,
  Engine,
  HealthBoard,
  THRESHOLDS,
  WatchdogService,
  WorkerSlots,
  ticketStage,
  type CommandContext,
} from '@tzs/core'
import { Store } from '@tzs/orchestration-store'
import {
  WORKER_FORBIDDEN_TOOLS,
  WorkerCapacityError,
  WorkerRuntime,
  buildWorkerToolSurface,
  listResiduals,
  type BackgroundResourcePort,
  type LaunchTurnContext,
  type SteerContext,
  type WorkerSessionAdapter,
  type WorkerTurnResult,
} from '../src/index.ts'

function openTempStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-worker-rt-'))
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

function workerCmdFactory() {
  return () => {
    const id = randomUUID()
    return {
      commandId: id,
      traceId: randomUUID(),
      causationId: id,
      actor: { source: 'system', id: 'worker-runtime' },
      principal: 'worker' as const,
    }
  }
}

function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (predicate()) { resolve(); return }
      if (Date.now() >= deadline) { reject(new Error('condition not reached')); return }
      setTimeout(poll, 5)
    }
    poll()
  })
}

function cleanBackgroundPort(log?: string[]): BackgroundResourcePort {
  return {
    async killJobs(ticketId) {
      log?.push(`killJobs:${ticketId}`)
      return []
    },
    async drainDescendants(ticketId) {
      log?.push(`drainDescendants:${ticketId}`)
      return []
    },
  }
}

describe('worker tool surface trimming (06 §2, §9.1.2)', () => {
  it('physically removes forbidden worker tools and denied tools while preserving allowed and ask tools', () => {
    const available = [
      'fs_read',
      'fs_write',
      'shell_exec',
      'ask_user',
      'plan_mode',
      'plugin_install',
      'session_send',
      'git_push',
    ]

    const result = buildWorkerToolSurface(available, {
      managed: { git_push: 'deny' },
      user: { git_push: 'allow', shell_exec: 'ask' },
      workspace: { fs_write: 'allow' },
    })

    for (const forbidden of WORKER_FORBIDDEN_TOOLS) {
      expect(result.tools).not.toContain(forbidden)
      expect(result.removedForbidden).toContain(forbidden)
    }
    expect(result.tools).not.toContain('git_push')
    expect(result.removedDenied).toEqual(['git_push'])
    expect(result.tools).toEqual(['fs_read', 'fs_write', 'shell_exec'])
    expect(result.askRequired).toEqual(['shell_exec'])
    expect(result.decisions.git_push).toEqual({ verdict: 'deny', decidedBy: 'managed' })
    expect(result.decisions.shell_exec).toEqual({ verdict: 'ask', decidedBy: 'user' })
  })
})

describe('WorkerRuntime', () => {
  it('dispatches exactly one queued assignment when a slot frees', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T12:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    const launches = new Map<string, number>()
    const resolvers = new Map<string, (result: WorkerTurnResult) => void>()
    const adapter: WorkerSessionAdapter = {
      launchTurn(context) {
        launches.set(context.assignmentId, (launches.get(context.assignmentId) ?? 0) + 1)
        return new Promise<WorkerTurnResult>(resolve => {
          resolvers.set(context.assignmentId, resolve)
        })
      },
      async steer(ctx) {
        return { hostMessageId: `msg:${ctx.inputId}` }
      },
      async cancelTurn() {},
      hasLiveSession() {
        return true
      },
    }
    const runtime = new WorkerRuntime({
      engine, store, slots, healthBoard, watchdog,
      background: cleanBackgroundPort(), adapter, now: () => now,
    })

    try {
      const assignments: AssignmentRecordValue[] = []
      for (let index = 0; index < 5; index += 1) {
        const disposition = engine.intake(
          {
            source: 'local',
            thread: `origin-${String(index)}`,
            externalId: `e${String(index)}`,
            text: `Task ${String(index)}`,
            actor: { source: 'local', id: 'bot' },
            human: false,
            addressed: 'direct',
          },
          rootCmd(),
        )
        assignments.push(engine.ticket(disposition.ticketId!).assignments[0]!)
      }

      const refusals: unknown[] = []
      const starts = assignments.map(assignment => runtime.start(assignment).catch((error: unknown) => {
        refusals.push(error)
      }))
      await until(() => launches.size === THRESHOLDS.maxWorkersGlobal)
      await until(() => refusals.length === 2)
      expect(slots.load().global).toBe(3)
      expect(refusals).toHaveLength(2)
      expect(refusals.every(error => error instanceof WorkerCapacityError)).toBe(true)

      const first = assignments[0]!
      resolvers.get(first.id)!({ report: 'ready', summary: 'first done' })
      await starts[0]
      expect(slots.load().global).toBe(2)

      // Two queued workers both ask now; exactly one may take the free slot.
      const queued = assignments.slice(3)
      const lateRefusals: unknown[] = []
      for (const assignment of queued) {
        void runtime.start(assignment).catch((error: unknown) => { lateRefusals.push(error) })
      }
      await until(() => launches.size === 4)
      await until(() => lateRefusals.length === 1)
      expect(lateRefusals).toHaveLength(1)
      expect(lateRefusals[0]).toBeInstanceOf(WorkerCapacityError)
      expect([...launches.values()].every(count => count === 1)).toBe(true)

      const second = assignments[1]!
      resolvers.get(second.id)!({ report: 'ready', summary: 'second done' })
      await starts[1]
      expect(slots.load().global).toBe(2)

      const pending = queued.find(assignment => !launches.has(assignment.id))!
      const finalStart = runtime.start(pending)
      await until(() => launches.has(pending.id))
      expect(launches.get(pending.id)).toBe(1)
      expect([...launches.values()].every(count => count === 1)).toBe(true)
      resolvers.get(pending.id)!({ report: 'ready', summary: 'last done' })
      await finalStart
    } finally {
      for (const resolve of resolvers.values()) resolve({ report: 'failed', summary: 'test teardown' })
      watchdog.stop('test done')
      cleanup()
    }
  })

  it('releases a stopped or failed turn once for its own lease epoch', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T12:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    let reject!: (error: Error) => void
    const adapter: WorkerSessionAdapter = {
      launchTurn() {
        return new Promise<WorkerTurnResult>((_resolve, deny) => { reject = deny })
      },
      async steer(ctx) {
        return { hostMessageId: `msg:${ctx.inputId}` }
      },
      async cancelTurn() {},
      hasLiveSession() {
        return true
      },
    }
    const runtime = new WorkerRuntime({
      engine, store, slots, healthBoard, watchdog,
      background: cleanBackgroundPort(), adapter, now: () => now,
    })
    try {
      const disposition = engine.intake(
        {
          source: 'local', thread: 'origin-one', externalId: 'e1', text: 'Task',
          actor: { source: 'local', id: 'bot' }, human: false, addressed: 'direct',
        },
        rootCmd(),
      )
      const assignment = engine.ticket(disposition.ticketId!).assignments[0]!
      const running = runtime.start(assignment)
      await Promise.resolve()
      reject(new Error('adapter exploded'))
      await running
      expect(slots.snapshot()).toMatchObject({ running: 0, releases: 1, staleReleases: 0 })
      expect(slots.release(assignment.id, assignment.leaseEpoch)).toBe(false)
      expect(slots.snapshot().releases).toBe(1)
    } finally {
      watchdog.stop('test done')
      cleanup()
    }
  })

  it('enforces WorkerSlots concurrency limits (global 3, per-origin 2, human +1) and releases slot in finally', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T12:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })

    const resolvers = new Map<string, (result: WorkerTurnResult) => void>()
    const adapter: WorkerSessionAdapter = {
      launchTurn(context) {
        return new Promise<WorkerTurnResult>(resolve => {
          resolvers.set(context.assignmentId, resolve)
        })
      },
      async steer(ctx) {
        return { hostMessageId: `msg:${ctx.inputId}` }
      },
      async cancelTurn() {},
      hasLiveSession() {
        return true
      },
    }

    const runtime = new WorkerRuntime({
      engine,
      store,
      slots,
      healthBoard,
      watchdog,
      background: cleanBackgroundPort(),
      adapter,
      now: () => now,
    })

    try {
      const makeTicket = (thread: string, externalId: string, human: boolean) => {
        const disp = engine.intake(
          {
            source: 'local',
            thread,
            externalId,
            text: `Task ${externalId}`,
            actor: { source: 'local', id: human ? 'alice' : 'bot' },
            human,
            addressed: 'direct',
          },
          rootCmd(),
        )
        return engine.ticket(disp.ticketId!).assignments[0]!
      }

      // Two automated jobs on same origin fill perOrigin cap (2)
      const a1 = makeTicket('origin-a', 'e1', false)
      const a2 = makeTicket('origin-a', 'e2', false)
      const a3 = makeTicket('origin-a', 'e3', false)
      const p1 = runtime.start(a1)
      const p2 = runtime.start(a2)

      await expect(runtime.start(a3)).rejects.toBeInstanceOf(WorkerCapacityError)
      await expect(runtime.start(a3)).rejects.toMatchObject({ refusal: 'max-work-for-origin' })

      // A human request on the same origin gets +1 override (perOrigin = 3 <= 2+1, global = 3 <= 3+1)
      const aHuman = makeTicket('origin-a', 'e4', true)
      const pHuman = runtime.start(aHuman)
      expect(slots.running()).toHaveLength(3)

      // Release all running turns and confirm slots drop back to 0
      for (const resolve of resolvers.values()) {
        resolve({ report: 'ready', summary: 'Completed task' })
      }
      await Promise.all([p1, p2, pHuman])
      expect(slots.running()).toHaveLength(0)

      // Global cap (3) across distinct origins
      resolvers.clear()
      const g1 = makeTicket('origin-1', 'g1', false)
      const g2 = makeTicket('origin-2', 'g2', false)
      const g3 = makeTicket('origin-3', 'g3', false)
      const g4 = makeTicket('origin-4', 'g4', false)
      const gp1 = runtime.start(g1)
      const gp2 = runtime.start(g2)
      const gp3 = runtime.start(g3)
      await expect(runtime.start(g4)).rejects.toMatchObject({ refusal: 'max-work-for-global' })
      for (const resolve of resolvers.values()) {
        resolve({ report: 'ready', summary: 'Completed global cap task' })
      }
      await Promise.all([gp1, gp2, gp3])
      expect(slots.running()).toHaveLength(0)

      // Per-repo cap (2) across distinct origins
      resolvers.clear()
      const repoRuntime = new WorkerRuntime({
        engine,
        store,
        slots,
        healthBoard,
        watchdog,
        background: cleanBackgroundPort(),
        adapter,
        resolveSlotRequest: (ticket) => ({
          origin: `origin:${ticket.id}`,
          repo: '/repos/shared-monorepo',
          human: false,
        }),
        now: () => now,
      })
      const r1 = makeTicket('repo-o1', 'r1', false)
      const r2 = makeTicket('repo-o2', 'r2', false)
      const r3 = makeTicket('repo-o3', 'r3', false)
      const rp1 = repoRuntime.start(r1)
      const rp2 = repoRuntime.start(r2)
      await expect(repoRuntime.start(r3)).rejects.toMatchObject({ refusal: 'max-work-for-repo' })
      for (const resolve of resolvers.values()) {
        resolve({ report: 'ready', summary: 'Completed repo cap task' })
      }
      await Promise.all([rp1, rp2])
      expect(slots.running()).toHaveLength(0)

      // Now a3 can start and even if adapter throws, slot is still released in finally
      const failingRuntime = new WorkerRuntime({
        engine,
        store,
        slots,
        healthBoard,
        watchdog,
        background: cleanBackgroundPort(),
        adapter: {
          async launchTurn() {
            throw new Error('simulated worker crash')
          },
          async steer(ctx) {
            return { hostMessageId: `msg:${ctx.inputId}` }
          },
          async cancelTurn() {},
          hasLiveSession() {
            return false
          },
        },
        now: () => now,
      })
      await failingRuntime.start(a3)
      expect(slots.running()).toHaveLength(0)
      const failedAssignment = store.one<{ state: string; report_state: string }>(
        'SELECT state, report_state FROM assignment WHERE id = ?',
        a3.id,
      )
      expect(failedAssignment).toEqual({ state: 'ended', report_state: 'failed' })
    } finally {
      cleanup()
    }
  })

  it('runs Sample A lifecycle: launch -> steer delivery -> ready report -> stopBackground with zero pending effects', async () => {
    const { store, cleanup } = openTempStore()
    let now = Date.parse('2026-11-26T12:10:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    const bgLog: string[] = []
    const launchedContexts: LaunchTurnContext[] = []
    const steeredContexts: SteerContext[] = []

    let finishTurn!: (result: WorkerTurnResult) => void
    let turnStarted!: () => void
    const turnStartedPromise = new Promise<void>(resolve => {
      turnStarted = resolve
    })

    const adapter: WorkerSessionAdapter = {
      async launchTurn(context) {
        launchedContexts.push(context)
        turnStarted()
        return new Promise<WorkerTurnResult>(resolve => {
          finishTurn = resolve
        })
      },
      async steer(context) {
        steeredContexts.push(context)
        return {
          hostMessageId: `host-${context.inputId}`,
          consumed: true,
          applied: true,
          checkpointRef: `ckpt-${context.seq}`,
        }
      },
      async cancelTurn() {},
      hasLiveSession() {
        return true
      },
    }

    const runtime = new WorkerRuntime({
      engine,
      store,
      slots,
      healthBoard,
      watchdog,
      background: cleanBackgroundPort(bgLog),
      adapter,
      availableTools: ['fs_read', 'fs_write', 'ask_user', 'plugin_install'],
      permissionLayers: { managed: { fs_write: 'allow' } },
      now: () => now,
    })

    const effects = new EffectQueue(store, runtime.createEffectHandlers(workerCmdFactory()), {
      now: () => now,
    })

    try {
      const disp = engine.intake(
        {
          source: 'local',
          thread: 'demo',
          externalId: 'm1',
          text: 'Fix webhook retry logic',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      )
      expect(disp.disposition).toBe('accepted')
      const ticketId = disp.ticketId!

      // Before launch: working/queued
      expect(ticketStage(engine.ticket(ticketId), [])).toEqual({ stage: 'working', action: 'queued' })

      // Start draining launch effect
      const drainPromise = effects.drain()
      await turnStartedPromise

      expect(launchedContexts).toHaveLength(1)
      expect(launchedContexts[0]?.sessionId).toBe(workerSessionId(ticketId))
      expect(launchedContexts[0]?.toolSurface).toEqual(['fs_read', 'fs_write'])
      expect(ticketStage(engine.ticket(ticketId), [])).toEqual({ stage: 'working' })

      // Mark initial delivery applied so the follow-up steer clears the §11.3 consumption barrier
      const initialDelivery = store.one<{ id: string }>(
        'SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1',
        ticketId,
      )!
      const wf = workerCmdFactory()
      engine.markDeliveryDelivered(initialDelivery.id, 'host-init', wf())
      engine.markDeliveryConsumed(initialDelivery.id, wf())
      engine.markDeliveryApplied(initialDelivery.id, 'ckpt-init', wf())

      // Inject follow-up human input while turn is running and deliver steer
      now += 1000
      const steerInputId = engine.input(ticketId, 'Include exponential backoff jitter', rootCmd())
      await runtime.deliver(ticketId, steerInputId)

      expect(steeredContexts).toHaveLength(1)
      expect(steeredContexts[0]?.sessionId).toBe(`worker-${ticketId}`)
      expect(steeredContexts[0]?.text).toBe('Include exponential backoff jitter')

      const deliveryRow = store.one<{ state: string; delivered_at: string | null; consumed_at: string | null; applied_at: string | null }>(
        'SELECT state, delivered_at, consumed_at, applied_at FROM delivery WHERE id = ?',
        steerInputId,
      )
      expect(deliveryRow?.state).toBe('applied')
      expect(deliveryRow?.delivered_at).not.toBeNull()
      expect(deliveryRow?.consumed_at).not.toBeNull()
      expect(deliveryRow?.applied_at).not.toBeNull()

      // Finish turn with report=ready
      now += 5000
      finishTurn({ report: 'ready', summary: 'Implemented webhook retry with full jitter' })
      await drainPromise
      await effects.idle()

      // Verify person/review stage, stopBackground executed, zero pending effects
      expect(ticketStage(engine.ticket(ticketId), [])).toEqual({ stage: 'person', action: 'review' })
      expect(bgLog).toEqual([`killJobs:${ticketId}`, `drainDescendants:${ticketId}`])
      expect(effects.stats()).toEqual({ pending: 0, running: 0, failed: 0 })
    } finally {
      cleanup()
    }
  })

  it('records deliveryFailed and degrades HealthBoard when steer fails (§10.3)', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T12:20:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })

    const runtime = new WorkerRuntime({
      engine,
      store,
      slots,
      healthBoard,
      watchdog,
      background: cleanBackgroundPort(),
      adapter: {
        async launchTurn() {
          return { report: 'waiting', summary: 'Waiting' }
        },
        async steer() {
          throw new Error('session inbox unavailable')
        },
        async cancelTurn() {},
        hasLiveSession() {
          return true
        },
      },
      now: () => now,
    })

    try {
      const disp = engine.intake(
        {
          source: 'local',
          thread: 'steer-fail',
          externalId: 'sf-1',
          text: 'Initial task',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      )
      const ticketId = disp.ticketId!
      const deliveryId = store.one<{ id: string }>('SELECT id FROM delivery WHERE ticket_id = ?', ticketId)!.id

      await runtime.deliver(ticketId, deliveryId)

      expect(ticketStage(engine.ticket(ticketId), [])).toEqual({ stage: 'person', action: 'delivery' })
      expect(healthBoard.get('worker-delivery')?.status).toBe('degraded')
      expect(healthBoard.get('worker-delivery')?.detail).toContain('session inbox unavailable')
    } finally {
      cleanup()
    }
  })

  it('persists Residual honestly when stop encounters a stubborn job (§2.3, §8.5, §11.5)', async () => {
    const { store, cleanup } = openTempStore()
    const now = Date.parse('2026-11-26T12:30:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })

    let cancelledSession: string | undefined
    const runtime = new WorkerRuntime({
      engine,
      store,
      slots,
      healthBoard,
      watchdog,
      background: {
        async killJobs() {
          return [{ resourceRef: 'job:stubborn-99', state: 'refused', observedState: 'EPERM on SIGKILL' }]
        },
        async drainDescendants() {
          return []
        },
      },
      adapter: {
        async launchTurn() {
          return { report: 'ready', summary: 'Done' }
        },
        async steer(ctx) {
          return { hostMessageId: `msg:${ctx.inputId}` }
        },
        async cancelTurn(sessionId) {
          cancelledSession = sessionId
        },
        hasLiveSession() {
          return true
        },
      },
      now: () => now,
    })

    try {
      const disp = engine.intake(
        {
          source: 'local',
          thread: 'stop-stubborn',
          externalId: 'st-1',
          text: 'Run long job',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      )
      const ticketId = disp.ticketId!
      engine.stopTicket(ticketId, 'user requested stop', rootCmd())

      const stopReport = await runtime.stopAndReap(ticketId)

      expect(cancelledSession).toBe(workerSessionId(ticketId))
      expect(stopReport.converged).toBe(false)
      expect(stopReport.residuals).toHaveLength(1)
      expect(stopReport.residuals[0]?.kind).toBe('kill-refused')
      expect(stopReport.residuals[0]?.resourceRef).toBe('job:stubborn-99')
      expect(listResiduals(store)).toHaveLength(1)
      expect(healthBoard.get('worker-background')?.status).toBe('degraded')
    } finally {
      cleanup()
    }
  })

  it('recovers interrupted tickets oldest-first, distinguishing resume vs restart with recovery note (§9.1.4, Sample C)', async () => {
    const { store, cleanup } = openTempStore()
    let now = Date.parse('2026-11-26T13:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const slots = new WorkerSlots()
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    const effects = new EffectQueue(store, {}, { now: () => now })

    const liveSessions = new Set<string>()
    const launchedNotes = new Map<string, string | undefined>()
    const steeredDuringRecovery: SteerContext[] = []

    const runtime = new WorkerRuntime({
      engine,
      store,
      slots,
      healthBoard,
      watchdog,
      effects,
      background: cleanBackgroundPort(),
      adapter: {
        async launchTurn(ctx) {
          launchedNotes.set(ctx.assignmentId, ctx.recoveryNote)
          return { report: 'ready', summary: 'Recovered and completed' }
        },
        async steer(ctx) {
          steeredDuringRecovery.push(ctx)
          return { hostMessageId: `msg:${ctx.inputId}` }
        },
        async cancelTurn() {},
        hasLiveSession(sessionId) {
          return liveSessions.has(sessionId)
        },
      },
      now: () => now,
    })

    try {
      // Ticket 1 (oldest): mid-turn with NO report -> must restart with recovery note
      const t1 = engine.intake(
        {
          source: 'local',
          thread: 'rec-1',
          externalId: 'r1',
          text: 'Oldest interrupted ticket',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      ).ticketId!
      const t1a1 = engine.ticket(t1).assignments[0]!.id
      engine.assignmentStarted(t1a1, workerCmdFactory()())

      // Ticket 2 (middle): had a durable 'waiting' report on attempt 1, then attempt 2 started running
      // with a new queued input after the report and a LIVE session -> must resume & enqueue delivery
      now += 60_000
      const t2 = engine.intake(
        {
          source: 'local',
          thread: 'rec-2',
          externalId: 'r2',
          text: 'Resumable ticket',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      ).ticketId!
      const t2a1 = engine.ticket(t2).assignments[0]!.id
      engine.assignmentStarted(t2a1, workerCmdFactory()())
      now += 1_000
      engine.turnEnded(t2a1, 'waiting', 'Waiting for follow-up', workerCmdFactory()())
      now += 1_000
      const t2a2 = engine.beginAttempt(t2, workerCmdFactory()())
      engine.assignmentStarted(t2a2, workerCmdFactory()())
      now += 1_000
      const t2FollowupId = engine.input(t2, 'New guidance after waiting report', rootCmd())
      liveSessions.add(workerSessionId(t2))

      // Ticket 3 (newest): had a durable 'waiting' report, BUT live session is gone -> must restart with note (§11.5)
      now += 60_000
      const t3 = engine.intake(
        {
          source: 'local',
          thread: 'rec-3',
          externalId: 'r3',
          text: 'Lost session ticket',
          actor: { source: 'local', id: 'alice' },
          human: true,
          addressed: 'direct',
        },
        rootCmd(),
      ).ticketId!
      const t3a1 = engine.ticket(t3).assignments[0]!.id
      engine.assignmentStarted(t3a1, workerCmdFactory()())
      now += 1_000
      engine.turnEnded(t3a1, 'waiting', 'Waiting before crash', workerCmdFactory()())
      now += 1_000
      const t3a2 = engine.beginAttempt(t3, workerCmdFactory()())
      engine.assignmentStarted(t3a2, workerCmdFactory()())
      // Deliberately NOT adding t3 to liveSessions

      const outcomes = await runtime.resumeInterrupted(workerCmdFactory())

      // Strict oldest-first order (t1, t2, t3)
      expect(outcomes.map(o => o.ticketId)).toEqual([t1, t2, t3])

      // Ticket 1: restarted with recovery note
      const o1 = outcomes[0]!
      expect(o1.action).toBe('restart')
      if (o1.action === 'restart') {
        expect(o1.note).toContain('without a report')
        const newAssignment = engine.ticket(t1).assignments.find(a => a.id === o1.newAssignmentId)!
        await runtime.start(newAssignment)
        expect(launchedNotes.get(o1.newAssignmentId)).toBe(o1.note)
      }

      // Ticket 2: resumed, kept session, enqueued delivery effect for follow-up input
      const o2 = outcomes[1]!
      expect(o2.action).toBe('resume')
      if (o2.action === 'resume') {
        expect(o2.sessionId).toBe(workerSessionId(t2))
        expect(o2.queuedInputIds).toEqual([t2FollowupId])
        const deliveryEffect = effects.rows().find(
          row => row.kind === 'delivery' && row.key === `delivery:${t2}:${t2FollowupId}`,
        )
        expect(deliveryEffect).toBeDefined()
        expect(deliveryEffect?.payload).toMatchObject({ ticketId: t2, inputId: t2FollowupId })

        // Verify createEffectHandlers().delivery drains the enqueued follow-up cleanly
        const handlers = runtime.createEffectHandlers(workerCmdFactory())
        const t2Initial = store.one<{ id: string }>('SELECT id FROM delivery WHERE ticket_id = ? AND seq = 1', t2)!
        const wf = workerCmdFactory()
        engine.markDeliveryDelivered(t2Initial.id, 'host-t2-init', wf())
        engine.markDeliveryConsumed(t2Initial.id, wf())
        engine.markDeliveryApplied(t2Initial.id, 'ckpt-t2-init', wf())
        await handlers.delivery!({
          kind: 'delivery',
          key: deliveryEffect!.key,
          attempt: 1,
          payload: deliveryEffect!.payload,
        })
        expect(steeredDuringRecovery).toHaveLength(1)
        expect(steeredDuringRecovery[0]?.inputId).toBe(t2FollowupId)
        expect(
          store.one<{ state: string }>('SELECT state FROM delivery WHERE id = ?', t2FollowupId)?.state,
        ).toBe('applied')
      }

      // Ticket 3: session missing -> restarted with missing-session recovery note
      const o3 = outcomes[2]!
      expect(o3.action).toBe('restart')
      if (o3.action === 'restart') {
        expect(o3.note).toContain('no longer available')
      }
    } finally {
      cleanup()
    }
  })
})
