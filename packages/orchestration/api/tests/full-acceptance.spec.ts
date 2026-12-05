/**
 * T6 full end-to-end acceptance suite (`§12.1` Golden Samples A–H, `§11.3` Concurrency &
 * Consistency Race Matrix, and `§12.4` item 3 full `traceId` audit chain).
 *
 * Every test boots a real {@link startHost} wired with real `@tzs/worker-runtime`
 * (`WorkerRuntime` + `createEffectHandlers`), real `@tzs/ame-memory` (`AmeMemoryStore` +
 * `createMemorySearchHandler`), real `@tzs/compat` (`PluginInstaller` +
 * `createPluginInstallHandler`), real `@tzs/sources` (`LocalSource` / `GitHubSource`),
 * real `HealthBoard`, real `WatchdogService`, real `OutboxService`, and an on-disk
 * `spillDirectory`.
 * @module @tzs/api/tests/full-acceptance
 */

import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AmeMemoryStore, createMemorySearchHandler } from '@tzs/ame-memory'
import { PluginInstaller, createPluginInstallHandler } from '@tzs/compat'
import { ApiError, workerSessionId } from '@tzs/contracts'
import {
  WorkerSlots,
  type CommandContext,
  type EffectHandlers,
  type InterventionDecideOptions,
  type OutboxTransport,
  type ReapOutcome,
} from '@tzs/core'
import { DirectoryLockedError } from '@tzs/orchestration-store'
import {
  GITHUB_HEALTH_CHECK,
  GitHubSource,
  LocalSource,
  SourceCliError,
  type GhCliPort,
  type GitHubPullRequest,
} from '@tzs/sources'
import {
  WorkerRuntime,
  listResiduals,
  type BackgroundResourcePort,
  type LaunchTurnContext,
  type SteerContext,
  type SteerReceipt,
  type WorkerCommandRequest,
  type WorkerSessionAdapter,
  type WorkerTurnResult,
} from '@tzs/worker-runtime'
import { startHost, type RunningHost } from '../src/index.ts'

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface ControllableAdapter {
  readonly adapter: WorkerSessionAdapter
  readonly launched: LaunchTurnContext[]
  readonly cancelled: string[]
  readonly liveSessions: Set<string>
  holdTurns(enabled: boolean): void
  setDefaultResult(result: WorkerTurnResult): void
  waitForLaunch(ticketId: string, attempt?: number): Promise<LaunchTurnContext>
  completeTurn(ticketId: string, result: WorkerTurnResult): void
  failTurn(ticketId: string, error: Error): void
  releaseAllHeld(): void
}

function createControllableAdapter(): ControllableAdapter {
  let hold = false
  let defaultResult: WorkerTurnResult = { report: 'ready', summary: 'Task completed' }
  const launched: LaunchTurnContext[] = []
  const cancelled: string[] = []
  const liveSessions = new Set<string>()
  const launchWaiters = new Map<string, Deferred<LaunchTurnContext>>()
  const turnGates = new Map<string, Deferred<WorkerTurnResult>>()

  const waiterKey = (ticketId: string, attempt?: number): string =>
    attempt === undefined ? ticketId : `${ticketId}#${String(attempt)}`

  const adapter: WorkerSessionAdapter = {
    async launchTurn(context: LaunchTurnContext): Promise<WorkerTurnResult> {
      launched.push(context)
      liveSessions.add(context.sessionId)
      for (const key of [waiterKey(context.ticketId, context.attempt), waiterKey(context.ticketId)]) {
        const waiter = launchWaiters.get(key)
        if (waiter !== undefined) {
          launchWaiters.delete(key)
          waiter.resolve(context)
        }
      }
      if (!hold) {
        return defaultResult
      }
      let gate = turnGates.get(context.ticketId)
      if (gate === undefined) {
        gate = createDeferred<WorkerTurnResult>()
        turnGates.set(context.ticketId, gate)
      }
      try {
        return await gate.promise
      } finally {
        turnGates.delete(context.ticketId)
      }
    },
    async steer(context: SteerContext): Promise<SteerReceipt> {
      return {
        hostMessageId: `steer-${context.inputId}`,
        consumed: true,
        applied: true,
        checkpointRef: `checkpoint:${context.inputId}`,
      }
    },
    async cancelTurn(sessionId: string): Promise<void> {
      cancelled.push(sessionId)
    },
    hasLiveSession(sessionId: string): boolean {
      return liveSessions.has(sessionId)
    },
  }

  return {
    adapter,
    launched,
    cancelled,
    liveSessions,
    holdTurns(enabled: boolean): void {
      hold = enabled
    },
    setDefaultResult(result: WorkerTurnResult): void {
      defaultResult = result
    },
    waitForLaunch(ticketId: string, attempt?: number): Promise<LaunchTurnContext> {
      const existing = launched.findLast(
        (item) => item.ticketId === ticketId && (attempt === undefined || item.attempt === attempt),
      )
      if (existing !== undefined) return Promise.resolve(existing)
      const key = waiterKey(ticketId, attempt)
      let waiter = launchWaiters.get(key)
      if (waiter === undefined) {
        waiter = createDeferred<LaunchTurnContext>()
        launchWaiters.set(key, waiter)
      }
      return waiter.promise
    },
    completeTurn(ticketId: string, result: WorkerTurnResult): void {
      let gate = turnGates.get(ticketId)
      if (gate === undefined) {
        gate = createDeferred<WorkerTurnResult>()
        turnGates.set(ticketId, gate)
      }
      gate.resolve(result)
    },
    failTurn(ticketId: string, error: Error): void {
      let gate = turnGates.get(ticketId)
      if (gate === undefined) {
        gate = createDeferred<WorkerTurnResult>()
        turnGates.set(ticketId, gate)
      }
      gate.reject(error)
    },
    releaseAllHeld(): void {
      hold = false
      for (const gate of turnGates.values()) {
        gate.resolve(defaultResult)
      }
      turnGates.clear()
    },
  }
}

interface FullHarnessOptions {
  readonly stateDirectory?: string
  readonly holdLaunchGate?: boolean
  readonly holdTurns?: boolean
  readonly interventionOptions?: () => InterventionDecideOptions
  readonly traceIdForTicket?: (ticketId: string) => string | undefined
}

interface FullHarness {
  readonly rootDirectory: string
  readonly stateDirectory: string
  readonly spillDirectory: string
  readonly host: RunningHost
  readonly runtime: WorkerRuntime
  readonly memoryStore: AmeMemoryStore
  readonly pluginInstaller: PluginInstaller
  readonly localSource: LocalSource
  readonly workerAdapter: ControllableAdapter
  readonly sentOutboxIds: string[]
  readonly backgroundReaps: string[]
  releaseLaunchGate(): void
  tick(instant: string): void
  call(path: string, init?: RequestInit): Promise<Response>
  close(): Promise<void>
}

const activeHarnesses: FullHarness[] = []
const extraHosts: RunningHost[] = []
const scratchDirs: string[] = []

afterEach(async () => {
  for (const host of extraHosts.splice(0)) {
    await host.shutdown()
  }
  for (const harness of activeHarnesses.splice(0)) {
    await harness.close()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

let commandSeq = 0
function nextCommand(traceId?: string): CommandContext {
  commandSeq += 1
  const suffix = String(commandSeq).padStart(12, '0')
  const commandId = `00000000-0000-4000-8000-${suffix}`
  return {
    commandId,
    traceId: traceId ?? `trace-${suffix}`,
    causationId: commandId,
    actor: { source: 'local', id: 'root_user' },
    principal: 'root_user',
  }
}

async function createFullHarness(options: FullHarnessOptions = {}): Promise<FullHarness> {
  const rootDirectory = options.stateDirectory === undefined
    ? mkdtempSync(join(tmpdir(), 'tzs-full-accept-'))
    : options.stateDirectory
  if (options.stateDirectory === undefined) {
    scratchDirs.push(rootDirectory)
  }
  const stateDirectory = options.stateDirectory ?? join(rootDirectory, 'state')
  const spillDirectory = join(rootDirectory, 'spill')
  const memoryDbPath = join(rootDirectory, 'memory.sqlite')

  let clock = Date.parse('2026-11-26T09:00:00.000Z')
  const now = (): number => clock

  const memoryStore = new AmeMemoryStore(memoryDbPath, { now })
  const pluginInstaller = new PluginInstaller({
    resolver: {
      resolve(spec: string) {
        if (spec === 'tool-todo@1.0.0') {
          return {
            name: 'tool-todo',
            version: '1.0.0',
            manifest: {
              engines: { dsh: '^0.2.0' },
              requiredServices: ['tools'],
            },
          }
        }
        throw new ApiError('not-found', `Package "${spec}" not found`)
      },
    },
    now: () => new Date(clock),
  })

  const sentOutboxIds: string[] = []
  const outboxTransport: OutboxTransport = {
    async send(row) {
      sentOutboxIds.push(row.id)
      return { status: 'sent', externalId: `receipt-${row.id}` }
    },
  }

  let launchGate: Deferred<void> | undefined = options.holdLaunchGate === true
    ? createDeferred<void>()
    : undefined
  let runtimeHandlers: EffectHandlers = {}

  const delegatingHandlers: EffectHandlers = {
    launch: async (task) => {
      if (launchGate !== undefined) {
        await launchGate.promise
      }
      await runtimeHandlers.launch?.(task)
    },
    delivery: async (task) => {
      await runtimeHandlers.delivery?.(task)
    },
  }

  const host = await startHost({
    stateDirectory,
    spillDirectory,
    version: '0.1.0-acceptance',
    build: 't6-acceptance',
    effectHandlers: delegatingHandlers,
    outboxTransport,
    memorySearch: createMemorySearchHandler(memoryStore),
    pluginInstaller: createPluginInstallHandler(pluginInstaller),
    ...(options.interventionOptions === undefined
      ? {}
      : { interventionOptions: options.interventionOptions }),
    passIntervalMs: 60_000,
    now,
  })

  const workerAdapter = createControllableAdapter()
  if (options.holdTurns === true) {
    workerAdapter.holdTurns(true)
  }

  const backgroundReaps: string[] = []
  const background: BackgroundResourcePort = {
    async killJobs(ticketId: string): Promise<readonly ReapOutcome[]> {
      backgroundReaps.push(`killJobs:${ticketId}`)
      return [{ resourceRef: `job:${ticketId}`, state: 'gone', observedState: 'exited' }]
    },
    async drainDescendants(ticketId: string): Promise<readonly ReapOutcome[]> {
      backgroundReaps.push(`drainDescendants:${ticketId}`)
      return [{ resourceRef: `subagent:${ticketId}`, state: 'gone', observedState: 'drained' }]
    },
  }

  const runtime = new WorkerRuntime({
    engine: host.engine,
    store: host.ready.state.store,
    slots: new WorkerSlots(),
    healthBoard: host.healthBoard,
    watchdog: host.watchdog,
    background,
    adapter: workerAdapter.adapter,
    effects: host.effects,
    availableTools: [
      'fs.read',
      'fs.write',
      'shell.exec',
      'ask_user',
      'plan_mode',
      'plugin_install',
      'session_send',
    ],
    commandFactory: (request: WorkerCommandRequest): CommandContext => {
      commandSeq += 1
      const suffix = String(commandSeq).padStart(12, '0')
      const commandId = `00000000-0000-4000-9000-${suffix}`
      const propagatedTrace = options.traceIdForTicket?.(request.ticketId)
      return {
        commandId,
        traceId: propagatedTrace ?? `worker-trace-${suffix}`,
        causationId: commandId,
        actor: { source: 'system', id: `worker-runtime:${request.action}` },
        principal: 'worker',
      }
    },
    now,
  })
  runtimeHandlers = runtime.createEffectHandlers()

  const localSource = new LocalSource(host.engine, { now })

  let closed = false
  const harness: FullHarness = {
    rootDirectory,
    stateDirectory,
    spillDirectory,
    host,
    runtime,
    memoryStore,
    pluginInstaller,
    localSource,
    workerAdapter,
    sentOutboxIds,
    backgroundReaps,
    releaseLaunchGate(): void {
      if (launchGate !== undefined) {
        const current = launchGate
        launchGate = undefined
        current.resolve()
      }
    },
    tick(instant: string): void {
      clock = Date.parse(instant)
    },
    call(path: string, init: RequestInit = {}): Promise<Response> {
      return fetch(`${host.ready.origin}/api/v1${path}`, {
        ...init,
        headers: {
          'x-tzs-request': '1',
          authorization: `Bearer ${host.ready.token}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
      })
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      workerAdapter.releaseAllHeld()
      if (launchGate !== undefined) {
        launchGate.resolve()
        launchGate = undefined
      }
      await host.shutdown()
      memoryStore.close()
    },
  }

  activeHarnesses.push(harness)
  return harness
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

describe('§12.1 Golden Samples A–H through full startHost composition', () => {
  it('Sample A: local trigger -> real WorkerRuntime launch -> turnEnded(ready) -> stopBackground -> person/review -> decide(accept) -> ended/completed with 0 pending effects', async () => {
    const h = await createFullHarness({ holdLaunchGate: true, holdTurns: true })
    h.tick('2026-11-26T09:00:00.000Z')

    const created = await h.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'demo',
        externalId: 'm1',
        text: '修复 webhook 重试',
      }),
    })
    expect(created.status).toBe(202)
    const opened = await readJson(created)
    expect(opened['disposition']).toBe('accepted')
    const ticketId = String(opened['ticketId'])

    // Before launch executes: working/queued with attempt 1 pending.
    const queued = await readJson(await h.call(`/tickets/${ticketId}`))
    expect(queued['stage']).toStrictEqual({ stage: 'working', action: 'queued' })
    const initialAssignments = queued['assignments'] as Record<string, unknown>[]
    expect(initialAssignments).toHaveLength(1)
    expect(initialAssignments[0]).toMatchObject({ state: 'pending', attempt: 1 })

    // Release launch gate so real WorkerRuntime starts attempt 1 on `worker-<ticketId>`.
    h.tick('2026-11-26T09:01:00.000Z')
    h.releaseLaunchGate()
    const launchedCtx = await h.workerAdapter.waitForLaunch(ticketId)
    expect(launchedCtx.sessionId).toBe(workerSessionId(ticketId))
    expect(launchedCtx.sessionId).toBe(`worker-${ticketId}`)
    expect(launchedCtx.attempt).toBe(1)
    // Worker tool surface must physically exclude forbidden orchestration tools (`06 §2`).
    expect(launchedCtx.toolSurface).not.toContain('ask_user')
    expect(launchedCtx.toolSurface).not.toContain('plan_mode')
    expect(launchedCtx.toolSurface).not.toContain('plugin_install')
    expect(launchedCtx.toolSurface).not.toContain('session_send')
    expect(launchedCtx.toolSurface).toContain('fs.read')

    const running = await readJson(await h.call(`/tickets/${ticketId}`))
    expect(running['stage']).toStrictEqual({ stage: 'working' })
    expect((running['assignments'] as Record<string, unknown>[])[0]).toMatchObject({
      state: 'running',
      attempt: 1,
    })

    // Complete turn with `ready` -> WorkerRuntime reports `turnEnded` and runs `stopBackground`.
    h.tick('2026-11-26T09:05:00.000Z')
    h.workerAdapter.completeTurn(ticketId, {
      report: 'ready',
      summary: 'Webhook retry logic fixed and verified',
    })
    await h.host.effects.idle()

    // The completed launch effect records admission, not detached turn completion.
    await expect.poll(() => h.runtime.lastStopResult(ticketId), { timeout: 5_000 }).toBeDefined()
    const stopResult = h.runtime.lastStopResult(ticketId)
    expect(stopResult?.converged).toBe(true)
    expect(stopResult?.residuals).toHaveLength(0)
    expect(h.backgroundReaps).toContain(`killJobs:${ticketId}`)
    expect(h.backgroundReaps).toContain(`drainDescendants:${ticketId}`)

    const review = await readJson(await h.call(`/tickets/${ticketId}`))
    expect(review['stage']).toStrictEqual({ stage: 'person', action: 'review' })
    expect(review['latestReport']).toStrictEqual({
      state: 'ready',
      at: '2026-11-26T09:05:00.000Z',
    })

    // Human accepts -> ended/completed with zero pending effects.
    h.tick('2026-11-26T09:06:00.000Z')
    const decidedResp = await h.call(`/tickets/${ticketId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'accept' }),
    })
    expect(decidedResp.status).toBe(200)
    const decided = await readJson(decidedResp)
    expect(decided['decision']).toBe('accept')
    expect(decided['ticketStage']).toStrictEqual({ stage: 'ended' })

    const ended = await readJson(await h.call(`/tickets/${ticketId}`))
    expect(ended['outcome']).toBe('completed')
    expect(h.host.effects.stats().pending).toBe(0)

    const state = await readJson(await h.call('/state'))
    expect(state['tickets']).toStrictEqual({
      byStage: { working: 0, person: 0, idle: 0, ended: 1 },
    })

    // Also verify wired PluginInstaller route works on the full Host.
    const installResp = await h.call('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: 'tool-todo@1.0.0' }),
    })
    expect(installResp.status).toBe(202)
    expect(await readJson(installResp)).toMatchObject({ status: 'installing' })
  })

  it('Sample B: duplicate externalId merges without opening a second ticket; duplicate Idempotency-Key replays exact first body', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T10:00:00.000Z')

    const dedupeBody = JSON.stringify({
      source: 'local',
      thread: 'demo',
      externalId: 'dup-ext-1',
      text: 'Fix webhook retry',
    })
    const first = await readJson(await h.call('/triggers', { method: 'POST', body: dedupeBody }))
    const second = await readJson(await h.call('/triggers', { method: 'POST', body: dedupeBody }))
    expect(first['disposition']).toBe('accepted')
    expect(second['disposition']).toBe('merged')
    expect(second['ticketId']).toBe(first['ticketId'])

    const listed = await readJson(await h.call('/tickets'))
    expect(listed['items']).toHaveLength(1)

    // Duplicate Idempotency-Key via HTTP header returns verbatim replay.
    const idemBody = JSON.stringify({
      source: 'local',
      thread: 'demo',
      externalId: 'idem-ext-2',
      text: 'Idempotent request',
    })
    const headers = { 'idempotency-key': 'sample-b-retry-key' }
    const replayFirst = await readJson(
      await h.call('/triggers', { method: 'POST', body: idemBody, headers }),
    )
    const replaySecond = await readJson(
      await h.call('/triggers', { method: 'POST', body: idemBody, headers }),
    )
    expect(replayFirst['disposition']).toBe('accepted')
    expect(replaySecond).toStrictEqual(replayFirst)
    await h.host.effects.idle()

    const triggersCount = h.host.ready.state.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM trigger WHERE external_id = 'idem-ext-2'`,
    )
    expect(triggersCount?.n).toBe(1)
  })

  it('Sample C: interrupted running workers recover oldest-first via WorkerRuntime.resumeInterrupted() with zero orphaned trees', async () => {
    const h = await createFullHarness({ holdLaunchGate: true, holdTurns: true })

    // Ticket 1 (older): created first at 10:10.
    h.tick('2026-11-26T10:10:00.000Z')
    const olderOpened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'crash-older',
          text: 'Older running task',
        }),
      }),
    )
    const olderTicketId = String(olderOpened['ticketId'])
    const olderAttempt1 = h.host.engine.ticket(olderTicketId).assignments[0]!

    // Ticket 2 (newer): created second at 10:15, completes attempt 1 with `waiting`, receives follow-up input, starts attempt 2.
    h.tick('2026-11-26T10:15:00.000Z')
    const newerOpened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'crash-newer',
          text: 'Newer resumable task',
        }),
      }),
    )
    const newerTicketId = String(newerOpened['ticketId'])
    const newerAttempt1 = h.host.engine.ticket(newerTicketId).assignments[0]!

    // Run newerAttempt1 to completion (`waiting`) through real WorkerRuntime.
    h.workerAdapter.holdTurns(false)
    h.workerAdapter.setDefaultResult({
      report: 'waiting',
      summary: 'Waiting for user clarification',
    })
    h.tick('2026-11-26T10:16:00.000Z')
    await h.runtime.start(newerAttempt1)
    expect(h.host.engine.ticket(newerTicketId).assignments[0]?.state).toBe('ended')

    h.tick('2026-11-26T10:17:00.000Z')
    const followUpResp = await h.call(`/tickets/${newerTicketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Here is the clarification' }),
    })
    expect(followUpResp.status).toBe(202)
    const followUpInputId = String((await readJson(followUpResp))['inputId'])

    h.tick('2026-11-26T10:18:00.000Z')
    const newerAttempt2Id = h.host.engine.beginAttempt(newerTicketId, nextCommand())
    const newerAttempt2 = h.host.engine.ticket(newerTicketId).assignments[1]!

    // Start both attempts concurrently via real WorkerRuntime and hold mid-turn to simulate host crash.
    h.workerAdapter.holdTurns(true)
    const olderRun = h.runtime.start(olderAttempt1)
    const newerRun = h.runtime.start(newerAttempt2)
    const [olderLaunch] = await Promise.all([
      h.workerAdapter.waitForLaunch(olderTicketId, 1),
      h.workerAdapter.waitForLaunch(newerTicketId, 2),
    ])
    h.workerAdapter.liveSessions.add(workerSessionId(newerTicketId))

    // Run real WorkerRuntime crash recovery.
    h.tick('2026-11-26T10:19:00.000Z')
    const outcomes = await h.runtime.resumeInterrupted()

    // Oldest ticket recovered first (§9.1.4).
    expect(outcomes.map((item) => item.ticketId)).toStrictEqual([olderTicketId, newerTicketId])

    const olderOutcome = outcomes[0]
    expect(olderOutcome?.action).toBe('restart')
    if (olderOutcome?.action === 'restart') {
      expect(olderOutcome.interruptedAssignmentId).toBe(olderLaunch.assignmentId)
      expect(olderOutcome.note).toContain('host stopped')
    }

    const newerOutcome = outcomes[1]
    expect(newerOutcome?.action).toBe('resume')
    if (newerOutcome?.action === 'resume') {
      expect(newerOutcome.interruptedAssignmentId).toBe(newerAttempt2Id)
      expect(newerOutcome.queuedInputIds).toContain(followUpInputId)
    }

    // Interrupted attempts marked `ended` with `endedReason: 'interrupted'`.
    expect(h.host.engine.ticket(olderTicketId).assignments[0]).toMatchObject({
      state: 'ended',
      endedReason: 'interrupted',
    })
    expect(h.host.engine.ticket(newerTicketId).assignments[1]).toMatchObject({
      state: 'ended',
      endedReason: 'interrupted',
    })

    // Unblock held pre-crash promises and release gate so cleanup converges cleanly.
    h.workerAdapter.releaseAllHeld()
    await Promise.all([olderRun, newerRun])
    h.releaseLaunchGate()
    await h.host.effects.idle()

    expect(listResiduals(h.host.ready.state.store)).toHaveLength(0)
    const orphanFindings = h.host.ready.state.store.one<{ n: number }>(
      `SELECT count(*) AS n FROM finding WHERE kind = 'orphaned_tree'`,
    )
    expect(orphanFindings?.n).toBe(0)
  })

  it('Sample D: 5x repeated_tool -> open Finding + request_status -> decide -> grace elapsed -> pause -> userActive observe-only', async () => {
    const h = await createFullHarness({ holdTurns: true })
    h.tick('2026-11-26T10:30:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'wd-sample-d',
          text: 'Stuck tool call loop',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const launch = await h.workerAdapter.waitForLaunch(ticketId)

    // Hits 1..4: finding open, zero interventions.
    for (let step = 1; step <= 4; step += 1) {
      h.tick(new Date(Date.parse('2026-11-26T10:31:00.000Z') + step * 1_000).toISOString())
      const findings = h.host.watchdog.observe({
        ticketId,
        assignmentId: launch.assignmentId,
        leaseEpoch: launch.leaseEpoch,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
      })
      expect(findings).toHaveLength(1)
      expect(findings[0]?.status).toBe('open')
      expect(findings[0]?.occurrenceCount).toBe(step)
    }
    expect(
      h.host.ready.state.store.one<{ n: number }>('SELECT count(*) AS n FROM intervention')?.n,
    ).toBe(0)

    // 5th hit: triggers `request_status`.
    h.tick('2026-11-26T10:31:10.000Z')
    const [fifth] = h.host.watchdog.observe({
      ticketId,
      assignmentId: launch.assignmentId,
      leaseEpoch: launch.leaseEpoch,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
    })
    expect(fifth?.occurrenceCount).toBe(5)

    const findingsPage = await readJson(await h.call(`/watchdog/findings?ticketId=${ticketId}`))
    expect((findingsPage['items'] as Record<string, unknown>[])[0]).toMatchObject({
      status: 'open',
      occurrenceCount: 5,
      kind: 'repeated_tool',
    })

    const statusReq = h.host.ready.state.store.one<{
      request_id: string
      action: string
      state: string
    }>('SELECT request_id, action, state FROM intervention WHERE finding_id = ?', fifth!.id)
    expect(statusReq).toMatchObject({ action: 'request_status', state: 'requested' })

    const decideStatus = await h.call(`/watchdog/interventions/${statusReq!.request_id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: false }),
    })
    expect(decideStatus.status).toBe(200)
    expect(await readJson(decideStatus)).toStrictEqual({
      executed: false,
      findingStatus: 'open',
    })

    // Advance past 60s grace window -> escalates to `pause`.
    h.tick('2026-11-26T10:32:15.000Z')
    h.host.watchdog.observe({
      ticketId,
      assignmentId: launch.assignmentId,
      leaseEpoch: launch.leaseEpoch,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/same-hash' },
    })
    const pauseReq = h.host.ready.state.store.one<{
      request_id: string
      action: string
      state: string
    }>(
      `SELECT request_id, action, state FROM intervention WHERE finding_id = ? AND action = 'pause'`,
      fifth!.id,
    )
    expect(pauseReq).toMatchObject({ action: 'pause', state: 'requested' })

    const decidePause = await h.call(`/watchdog/interventions/${pauseReq!.request_id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(decidePause.status).toBe(200)
    expect(await readJson(decidePause)).toStrictEqual({
      executed: true,
      findingStatus: 'mitigating',
    })

    // Release first ticket's turn so the serial effect queue can launch the next ticket.
    h.workerAdapter.completeTurn(ticketId, { report: 'waiting', summary: 'paused' })
    await h.host.effects.idle()

    // User active window: Watchdog observes only and creates zero interventions.
    const activeOpened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'wd-user-active',
          text: 'User actively editing',
        }),
      }),
    )
    const activeTicketId = String(activeOpened['ticketId'])
    const activeLaunch = await h.workerAdapter.waitForLaunch(activeTicketId)

    let activeFindingId = ''
    for (let step = 1; step <= 6; step += 1) {
      h.tick(new Date(Date.parse('2026-11-26T10:35:00.000Z') + step * 70_000).toISOString())
      const [observed] = h.host.watchdog.observe({
        ticketId: activeTicketId,
        assignmentId: activeLaunch.assignmentId,
        leaseEpoch: activeLaunch.leaseEpoch,
        userActive: true,
        repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/user-active' },
      })
      activeFindingId = observed!.id
    }
    const activeInterventions = h.host.ready.state.store.one<{ n: number }>(
      'SELECT count(*) AS n FROM intervention WHERE finding_id = ?',
      activeFindingId,
    )
    expect(activeInterventions?.n).toBe(0)

    h.workerAdapter.completeTurn(activeTicketId, { report: 'waiting', summary: 'done' })
    await h.host.effects.idle()
  })

  it('Sample E: Chinese memory search via HTTP uses 2-char LIKE and 4-char FTS5 trigram with SQL hard scope isolation and empty-query refusal', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T10:40:00.000Z')

    const epAlpha = h.memoryStore.captureEpisode({
      sessionId: 'worker-alpha',
      seqRange: [1, 4],
      excerpt: '修复 webhook 重试机制与幂等键处理',
      scope: 'scope-alpha',
      sourceOutcome: 'completed',
    })
    const epBeta = h.memoryStore.captureEpisode({
      sessionId: 'worker-beta',
      seqRange: [1, 3],
      excerpt: '独立域的重试机制排查记录',
      scope: 'scope-beta',
      sourceOutcome: 'completed',
    })

    const alphaMem = h.memoryStore.applyOperation({
      opType: 'create',
      actor: 'consolidator',
      reason: 'Capture retry mechanism decision',
      sourceEpisodeId: epAlpha.id,
      candidate: {
        type: 'lesson',
        scope: 'scope-alpha',
        entity: 'webhook',
        attribute: 'retry_policy',
        valueText: 'exponential backoff',
        excerpt: '修复 webhook 重试机制并增加指数退避',
        evidenceRefs: [{ sessionId: 'worker-alpha', seqRange: [1, 4] }],
      },
    })
    h.memoryStore.applyOperation({
      opType: 'create',
      actor: 'consolidator',
      reason: 'Capture isolated beta scope memory',
      sourceEpisodeId: epBeta.id,
      candidate: {
        type: 'fact',
        scope: 'scope-beta',
        entity: 'billing',
        attribute: 'retry_policy',
        valueText: 'manual retry',
        excerpt: '账单服务重试机制由人工确认',
        evidenceRefs: [{ sessionId: 'worker-beta', seqRange: [1, 3] }],
      },
    })

    // Verify diagnostics confirm exact SQL engines: 2-char -> LIKE, 4-char -> FTS5 trigram.
    expect(
      h.memoryStore.searchWithDiagnostics({ q: '重试', scope: 'scope-alpha' }).engine,
    ).toBe('like')
    expect(
      h.memoryStore.searchWithDiagnostics({ q: '重试机制', scope: 'scope-alpha' }).engine,
    ).toBe('fts5-trigram')

    // Live HTTP 2-char LIKE path with hard scope isolation.
    const twoCharResp = await h.call(
      `/memory/search?q=${encodeURIComponent('重试')}&scope=scope-alpha`,
    )
    expect(twoCharResp.status).toBe(200)
    const twoCharBody = await readJson(twoCharResp)
    const twoCharItems = twoCharBody['items'] as Record<string, unknown>[]
    expect(twoCharItems).toHaveLength(1)
    expect(twoCharItems[0]?.['memoryId']).toBe(alphaMem.entry.id)
    expect(String(twoCharItems[0]?.['excerpt'])).toContain('重试')

    // Live HTTP 4-char FTS5 trigram path with hard scope isolation.
    const fourCharResp = await h.call(
      `/memory/search?q=${encodeURIComponent('重试机制')}&scope=scope-alpha`,
    )
    expect(fourCharResp.status).toBe(200)
    const fourCharBody = await readJson(fourCharResp)
    const fourCharItems = fourCharBody['items'] as Record<string, unknown>[]
    expect(fourCharItems).toHaveLength(1)
    expect(fourCharItems[0]?.['memoryId']).toBe(alphaMem.entry.id)
    expect(String(fourCharItems[0]?.['excerpt'])).toContain('重试机制')

    // Scope isolation: searching in scope-beta never returns scope-alpha memory.
    const betaResp = await h.call(
      `/memory/search?q=${encodeURIComponent('重试机制')}&scope=scope-beta`,
    )
    expect(betaResp.status).toBe(200)
    const betaItems = (await readJson(betaResp))['items'] as Record<string, unknown>[]
    expect(betaItems).toHaveLength(1)
    expect(betaItems[0]?.['memoryId']).not.toBe(alphaMem.entry.id)

    // Empty query refused with `empty-query`.
    const emptyResp = await h.call('/memory/search?q=')
    expect(emptyResp.status).toBe(400)
    expect((await readJson(emptyResp))['error']).toMatchObject({ code: 'empty-query' })
  })

  it('Sample F: illegal input on ended ticket and illegal assignmentStarted on ended assignment log refusal audit with zero mutation', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T10:50:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'sample-f-1',
          text: 'Stop and test illegal input',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    await h.host.effects.idle()

    const stopResp = await h.call(`/tickets/${ticketId}/stop`, { method: 'POST', body: '{}' })
    expect(stopResp.status).toBe(202)

    const beforeTicket = h.host.engine.ticket(ticketId)
    const beforeDeliveries = h.host.ready.state.store.one<{ n: number }>(
      'SELECT count(*) AS n FROM delivery WHERE ticket_id = ?',
      ticketId,
    )?.n

    const inputResp = await h.call(`/tickets/${ticketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Late input after stop' }),
    })
    expect(inputResp.status).toBe(409)
    expect((await readJson(inputResp))['error']).toMatchObject({ code: 'ticket-ended' })

    // Zero mutation + refusal audit event recorded.
    expect(h.host.engine.ticket(ticketId).revision).toBe(beforeTicket.revision)
    expect(
      h.host.ready.state.store.one<{ n: number }>(
        'SELECT count(*) AS n FROM delivery WHERE ticket_id = ?',
        ticketId,
      )?.n,
    ).toBe(beforeDeliveries)
    expect(
      h.host.ready.state.store.one<{ reason: string; from_state: string; to_state: string }>(
        `SELECT reason, from_state, to_state FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:ticket-ended'`,
        ticketId,
      ),
    ).toEqual({
      reason: 'refused:ticket-ended',
      from_state: 'ended',
      to_state: 'ended',
    })

    // Illegal `assignmentStarted` on an ended assignment (open ticket, ended attempt 1).
    const opened2 = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'demo',
          externalId: 'sample-f-2',
          text: 'Completed attempt for illegal restart',
        }),
      }),
    )
    const ticket2Id = String(opened2['ticketId'])
    await h.host.effects.idle()
    const endedAssignmentId = h.host.engine.ticket(ticket2Id).assignments[0]!.id
    expect(h.host.engine.ticket(ticket2Id).assignments[0]?.state).toBe('ended')

    let thrown: unknown
    try {
      h.host.engine.assignmentStarted(endedAssignmentId, nextCommand())
    } catch (error: unknown) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).code).toBe('conflict')

    const assignmentRow = h.host.ready.state.store.one<{ state: string }>(
      'SELECT state FROM assignment WHERE id = ?',
      endedAssignmentId,
    )
    expect(assignmentRow?.state).toBe('ended')
    expect(
      h.host.ready.state.store.one<{ reason: string; from_state: string; to_state: string }>(
        `SELECT reason, from_state, to_state FROM domain_event WHERE aggregate_id = ? AND reason = 'refused:conflict'`,
        endedAssignmentId,
      ),
    ).toEqual({
      reason: 'refused:conflict',
      from_state: 'ended',
      to_state: 'ended',
    })
  })

  it('Sample G: limit=201 (400), limit=200 + nextCursor (200), empty text (400), and >1 MiB body spills to disk (400)', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T11:00:00.000Z')

    // limit=201 -> 400 invalid-params
    const tooLarge = await h.call('/tickets?limit=201')
    expect(tooLarge.status).toBe(400)
    expect((await readJson(tooLarge))['error']).toMatchObject({
      code: 'invalid-params',
      details: { field: 'limit' },
    })

    // text='' -> 400 invalid-params
    const emptyText = await h.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'demo',
        externalId: 'empty-text',
        text: '',
      }),
    })
    expect(emptyText.status).toBe(400)
    expect((await readJson(emptyText))['error']).toMatchObject({
      code: 'invalid-params',
      details: { field: 'text' },
    })

    // >1 MiB body -> 400 + real spill file written on disk
    const bigPayload = JSON.stringify({
      source: 'local',
      thread: 'demo',
      externalId: 'oversized-body',
      text: 'x'.repeat(1_048_576),
    })
    const oversizedResp = await h.call('/triggers', {
      method: 'POST',
      body: bigPayload,
    })
    expect(oversizedResp.status).toBe(400)
    const oversizedError = (await readJson(oversizedResp))['error'] as Record<string, unknown>
    expect(oversizedError['code']).toBe('invalid-params')
    const details = oversizedError['details'] as Record<string, unknown>
    expect(details['field']).toBe('body')
    const spillPath = String(details['spillPath'])
    expect(spillPath.startsWith(h.spillDirectory)).toBe(true)
    expect(existsSync(spillPath)).toBe(true)
    expect(statSync(spillPath).size).toBe(Buffer.byteLength(bigPayload, 'utf8'))

    // Create 201 tickets -> limit=200 returns 200 items and non-null nextCursor.
    for (let index = 0; index < 201; index += 1) {
      h.tick(new Date(Date.parse('2026-11-26T11:01:00.000Z') + index * 1_000).toISOString())
      h.localSource.intake({
        thread: 'bulk',
        externalId: `bulk-${String(index)}`,
        text: `Bulk task ${String(index)}`,
      })
    }
    await h.host.effects.idle()
    // Yield one macrotask before the next request. The Host and this client share one process, so
    // this loop blocks the event loop for seconds while `node:http` closes the keep-alive socket it
    // idle-timed out at 5 s; without the yield the FIN is still unread, undici reuses the dead
    // socket, and the next request fails with `ECONNRESET` — a stale-connection artefact rather
    // than a pagination defect. Cheap locally, load-bearing on a 2-core CI runner.
    await new Promise<void>((resolveYield) => { setImmediate(resolveYield) })

    const page1Resp = await h.call('/tickets?limit=200')
    expect(page1Resp.status).toBe(200)
    const page1 = await readJson(page1Resp)
    expect((page1['items'] as unknown[]).length).toBe(200)
    expect(typeof page1['nextCursor']).toBe('string')

    const page2Resp = await h.call(
      `/tickets?limit=200&cursor=${encodeURIComponent(String(page1['nextCursor']))}`,
    )
    expect(page2Resp.status).toBe(200)
    const page2 = await readJson(page2Resp)
    expect((page2['items'] as unknown[]).length).toBe(1)
    expect(page2['nextCursor']).toBeNull()
    // Leave headroom for shared runners to persist all 201 intakes at the production settings.
  }, 60_000)

  it('Sample H: missing gh CLI degrades source-github on /health while local tickets continue; lost PR-create response reconciles unique PR on restart without duplicate', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T11:30:00.000Z')

    // 1. Missing gh CLI degrades source-github on /health, local tickets remain unaffected.
    const missingGhPort: GhCliPort = {
      async probe() {
        return {
          available: false,
          authenticated: false,
          reason: 'missing',
          detail: 'gh CLI binary was not found in PATH',
        }
      },
      async listPullRequests() {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async createPullRequest() {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async listComments() {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async postComment() {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
      async getPullRequest() {
        throw new SourceCliError('gh CLI binary was not found in PATH', 'CLI_MISSING')
      },
    }

    const degradedGitHub = new GitHubSource(h.host.engine, {
      cli: missingGhPort,
      healthBoard: h.host.healthBoard,
      now: () => Date.parse('2026-11-26T11:30:00.000Z'),
    })
    const poll = await degradedGitHub.pollComments('acme/tzs', 42)
    expect(poll.degraded).toBe(true)

    const healthResp = await h.call('/health')
    expect(healthResp.status).toBe(200)
    const health = await readJson(healthResp)
    expect(health['status']).toBe('degraded')
    const checks = health['checks'] as Record<string, unknown>[]
    expect(checks).toContainEqual(
      expect.objectContaining({
        name: GITHUB_HEALTH_CHECK,
        status: 'degraded',
      }),
    )

    // Local tickets continue cleanly despite degraded GitHub source.
    const localDisposition = h.localSource.intake({
      thread: 'local-still-works',
      externalId: 'local-1',
      text: 'Continue local work while gh is missing',
    })
    expect(localDisposition.disposition).toBe('accepted')
    await h.host.effects.idle()

    // 2. Lost PR-create response -> restart -> reconcilePullRequest claims existing unique PR without duplicate.
    const remotePrs: GitHubPullRequest[] = []
    let createCalls = 0
    let dropFirstResponse = true

    const flakyGhPort: GhCliPort = {
      async probe() {
        return { available: true, authenticated: true, version: 'gh version 2.65.0' }
      },
      async listPullRequests(repo, filter) {
        return remotePrs.filter(
          (pr) => pr.repo === repo && pr.head === filter.head && pr.base === filter.base,
        )
      },
      async createPullRequest(repo, params) {
        createCalls += 1
        const pr: GitHubPullRequest = {
          number: 77,
          repo,
          title: params.title,
          head: params.head,
          base: params.base,
          state: 'open',
          merged: false,
          url: `https://github.com/${repo}/pull/77`,
        }
        remotePrs.push(pr)
        if (dropFirstResponse) {
          dropFirstResponse = false
          throw new SourceCliError('Connection reset after remote PR creation', 'CLI_FAILED')
        }
        return pr
      },
      async listComments() {
        return []
      },
      async postComment(_repo, _prNumber, _body) {
        return { id: 'comment-1' }
      },
      async getPullRequest(repo, prNumber) {
        return remotePrs.find((pr) => pr.repo === repo && pr.number === prNumber)
      },
    }

    const beforeRestartGitHub = new GitHubSource(h.host.engine, {
      cli: flakyGhPort,
      healthBoard: h.host.healthBoard,
    })
    await expect(
      beforeRestartGitHub.reconcilePullRequest('acme/tzs', {
        head: 'feat/webhook-retry',
        base: 'main',
        title: 'Fix webhook retry',
      }),
    ).rejects.toBeInstanceOf(SourceCliError)
    expect(createCalls).toBe(1)
    expect(remotePrs).toHaveLength(1)

    // Simulated restart: fresh GitHubSource reconciles by (head, base) and claims PR #77 with zero duplicate creation.
    const afterRestartGitHub = new GitHubSource(h.host.engine, {
      cli: flakyGhPort,
      healthBoard: h.host.healthBoard,
    })
    const reconciled = await afterRestartGitHub.reconcilePullRequest('acme/tzs', {
      head: 'feat/webhook-retry',
      base: 'main',
      title: 'Fix webhook retry',
    })
    expect(reconciled.action).toBe('claimed')
    expect(reconciled.pr.number).toBe(77)
    expect(createCalls).toBe(1)
    expect(remotePrs).toHaveLength(1)
  })
})

describe('§11.3 Concurrency & Consistency Race Matrix', () => {
  it('concurrent POST /decide with identical If-Match revision: one succeeds (200), the second gets 409 conflict', async () => {
    const h = await createFullHarness()
    h.tick('2026-11-26T12:00:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'race',
          externalId: 'race-decide-1',
          text: 'Ready for review race',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    await h.host.effects.idle()

    const detail = await readJson(await h.call(`/tickets/${ticketId}`))
    expect(detail['stage']).toStrictEqual({ stage: 'person', action: 'review' })
    const revision = Number(detail['revision'])

    const [respA, respB] = await Promise.all([
      h.call(`/tickets/${ticketId}/decide`, {
        method: 'POST',
        headers: { 'if-match': String(revision) },
        body: JSON.stringify({ action: 'rework', text: 'First reviewer rework' }),
      }),
      h.call(`/tickets/${ticketId}/decide`, {
        method: 'POST',
        headers: { 'if-match': String(revision) },
        body: JSON.stringify({ action: 'rework', text: 'Second reviewer rework' }),
      }),
    ])

    const statuses = [respA.status, respB.status].sort((a, b) => a - b)
    expect(statuses).toStrictEqual([200, 409])
    const loser = respA.status === 409 ? respA : respB
    expect((await readJson(loser))['error']).toMatchObject({ code: 'conflict' })
  })

  it('dual startHost on the same stateDirectory rejects the second Host with DirectoryLockedError', async () => {
    const h = await createFullHarness()
    await expect(
      startHost({
        stateDirectory: h.stateDirectory,
        passIntervalMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(DirectoryLockedError)
  }, 45_000)

  it('rolled-back store.atomic transaction executes ZERO afterCommit callbacks, while committed transaction executes them', async () => {
    const h = await createFullHarness()
    const store = h.host.ready.state.store
    const fired: string[] = []

    expect(() => {
      store.atomic(() => {
        store.set('race.rollback', 'must-not-persist')
        store.afterCommit(() => {
          fired.push('rolled-back')
        })
        throw new Error('simulated abort')
      })
    }).toThrow('simulated abort')

    expect(fired).toStrictEqual([])
    expect(store.get('race.rollback')).toBeUndefined()

    store.atomic(() => {
      store.set('race.commit', 'persisted')
      store.afterCommit(() => {
        fired.push('committed')
      })
    })

    expect(fired).toStrictEqual(['committed'])
    expect(store.get('race.commit')).toBe('persisted')
  })

  it('consumption barrier blocks a second delivery until the first delivery reaches applied', async () => {
    const h = await createFullHarness({ holdTurns: true })
    h.tick('2026-11-26T12:10:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'barrier',
          externalId: 'barrier-1',
          text: 'Initial task',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    await h.workerAdapter.waitForLaunch(ticketId)

    const initialDelivery = h.host.ready.state.store.one<{ id: string }>(
      'SELECT id FROM delivery WHERE ticket_id = ? ORDER BY seq ASC LIMIT 1',
      ticketId,
    )!
    const secondInputResp = await h.call(`/tickets/${ticketId}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Second ordered instruction' }),
    })
    expect(secondInputResp.status).toBe(202)
    const secondInputId = String((await readJson(secondInputResp))['inputId'])

    // Second delivery is blocked while first is still `queued`.
    expect(() =>
      h.host.engine.markDeliveryDelivered(secondInputId, 'msg-2', nextCommand()),
    ).toThrow(ApiError)

    // Advance first delivery to `delivered`, then `consumed`: second is STILL blocked.
    h.host.engine.markDeliveryDelivered(initialDelivery.id, 'msg-1', nextCommand())
    expect(() =>
      h.host.engine.markDeliveryDelivered(secondInputId, 'msg-2', nextCommand()),
    ).toThrow(ApiError)

    h.host.engine.markDeliveryConsumed(initialDelivery.id, nextCommand())
    expect(() =>
      h.host.engine.markDeliveryDelivered(secondInputId, 'msg-2', nextCommand()),
    ).toThrow(ApiError)

    // Once first delivery reaches `applied`, the consumption barrier lifts and second delivery proceeds.
    h.host.engine.markDeliveryApplied(initialDelivery.id, 'ckpt-1', nextCommand())
    expect(() =>
      h.host.engine.markDeliveryDelivered(secondInputId, 'msg-2', nextCommand()),
    ).not.toThrow()

    const secondState = h.host.ready.state.store.one<{ state: string }>(
      'SELECT state FROM delivery WHERE id = ?',
      secondInputId,
    )?.state
    expect(secondState).toBe('delivered')

    h.workerAdapter.completeTurn(ticketId, { report: 'ready', summary: 'barrier done' })
    await h.host.effects.idle()
  })

  it('stale leaseEpoch is rejected via HTTP POST /watchdog/interventions/{id}/decide with 409 lease-epoch-mismatch', async () => {
    const h = await createFullHarness({ holdTurns: true })
    h.tick('2026-11-26T12:20:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'lease',
          externalId: 'lease-epoch-1',
          text: 'Attempt 1 lease epoch',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const attempt1 = await h.workerAdapter.waitForLaunch(ticketId)
    expect(attempt1.leaseEpoch).toBe(1)

    // Record finding and intervention request on leaseEpoch 1.
    const [finding] = h.host.watchdog.observe({
      ticketId,
      assignmentId: attempt1.assignmentId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/stale' },
    })
    const intervention = h.host.watchdog.requestIntervention(finding!.id, 'pause')

    // End attempt 1 and begin attempt 2 -> bumps leaseEpoch to 2.
    h.workerAdapter.completeTurn(ticketId, { report: 'waiting', summary: 'ended attempt 1' })
    await h.host.effects.idle()
    h.host.engine.beginAttempt(ticketId, nextCommand())
    const attempt2 = await h.workerAdapter.waitForLaunch(ticketId, 2)
    expect(attempt2.leaseEpoch).toBe(2)

    // Deciding the leaseEpoch-1 intervention over HTTP must fail with 409 lease-epoch-mismatch.
    const staleResp = await h.call(`/watchdog/interventions/${intervention.requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(staleResp.status).toBe(409)
    expect((await readJson(staleResp))['error']).toMatchObject({ code: 'lease-epoch-mismatch' })

    h.workerAdapter.completeTurn(ticketId, { report: 'ready', summary: 'attempt 2 done' })
    await h.host.effects.idle()
  })

  it('human decide wins over Watchdog destructive intervention when userActive is true', async () => {
    let userActive = true
    const h = await createFullHarness({
      holdTurns: true,
      interventionOptions: () => ({ userActive }),
    })
    h.tick('2026-11-26T12:30:00.000Z')

    const opened = await readJson(
      await h.call('/triggers', {
        method: 'POST',
        body: JSON.stringify({
          source: 'local',
          thread: 'human-wins',
          externalId: 'human-vs-watchdog',
          text: 'Human priority test',
        }),
      }),
    )
    const ticketId = String(opened['ticketId'])
    const attempt = await h.workerAdapter.waitForLaunch(ticketId)

    // Watchdog records finding & destructive `pause` intervention before user arrives.
    const [finding] = h.host.watchdog.observe({
      ticketId,
      assignmentId: attempt.assignmentId,
      leaseEpoch: attempt.leaseEpoch,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: 'tool:grep/race' },
    })
    const pauseReq = h.host.watchdog.requestIntervention(finding!.id, 'pause')

    // User becomes active: destructive intervention is rejected (`executed: false`, `suppressed`).
    userActive = true
    const watchdogResp = await h.call(`/watchdog/interventions/${pauseReq.requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(watchdogResp.status).toBe(200)
    expect(await readJson(watchdogResp)).toStrictEqual({
      executed: false,
      findingStatus: 'suppressed',
    })

    // Worker completes turn and human `decide('accept')` succeeds cleanly.
    h.workerAdapter.completeTurn(ticketId, { report: 'ready', summary: 'completed for human' })
    await h.host.effects.idle()
    const humanDecide = await h.call(`/tickets/${ticketId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'accept' }),
    })
    expect(humanDecide.status).toBe(200)
    expect(await readJson(humanDecide)).toMatchObject({
      decision: 'accept',
      ticketStage: { stage: 'ended' },
    })
  })
})

describe('§12.4 item 3 Traceability — chronological traceId chain with zero secrets', () => {
  it('returns trigger -> ticket -> assignment -> outbox events in chronological order for a POST /triggers traceId with zero secrets', async () => {
    const traceByTicket = new Map<string, string>()
    const h = await createFullHarness({
      holdLaunchGate: true,
      holdTurns: true,
      traceIdForTicket: (ticketId) => traceByTicket.get(ticketId),
    })

    // 1. Trigger + Ticket opened at T0 via HTTP.
    h.tick('2026-11-26T13:00:00.000Z')
    const triggerResp = await h.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'trace-thread',
        externalId: 'trace-ext-1',
        text: 'Traceable end-to-end work item',
      }),
    })
    expect(triggerResp.status).toBe(202)
    const ticketId = String((await readJson(triggerResp))['ticketId'])
    const detail = await readJson(await h.call(`/tickets/${ticketId}`))
    const traceId = String(detail['traceId'])
    expect(traceId.length).toBeGreaterThan(0)
    traceByTicket.set(ticketId, traceId)

    // 2. WorkerRuntime executes attempt 1 at T1 -> T2 carrying the same traceId.
    h.tick('2026-11-26T13:01:00.000Z')
    h.releaseLaunchGate()
    await h.workerAdapter.waitForLaunch(ticketId)

    h.tick('2026-11-26T13:02:00.000Z')
    h.workerAdapter.completeTurn(ticketId, {
      report: 'ready',
      summary: 'Traceable work item ready for review',
    })
    await h.host.effects.idle()

    // 3. Outbox enqueues and sends notice at T3 -> T4 carrying the same traceId.
    h.tick('2026-11-26T13:03:00.000Z')
    const outbox = h.host.outbox!
    const notice = outbox.enqueue(
      'local:trace-thread',
      `review:${ticketId}`,
      { ticketId, stage: 'person/review', traceId },
      { ticketId, traceId },
    )
    h.tick('2026-11-26T13:04:00.000Z')
    await outbox.drain()
    expect(h.sentOutboxIds).toContain(notice.id)

    // Query full chronological audit chain.
    const chain = h.host.queries.traceChain(traceId)
    expect(chain.length).toBeGreaterThanOrEqual(6)

    // Chronological ordering check (`at` non-decreasing) and traceId consistency.
    for (let index = 0; index < chain.length; index += 1) {
      expect(chain[index]?.traceId).toBe(traceId)
      if (index > 0) {
        expect(chain[index - 1]!.at <= chain[index]!.at).toBe(true)
      }
    }

    // Verify all four lifecycle stages appear in order: trigger & ticket -> assignment -> outbox.
    const aggregates = chain.map((event) => event.aggregate)
    const firstTrigger = aggregates.indexOf('trigger')
    const firstTicket = aggregates.indexOf('ticket')
    const firstAssignment = aggregates.indexOf('assignment')
    const firstOutbox = aggregates.indexOf('outbox')

    expect(firstTrigger).toBeGreaterThanOrEqual(0)
    expect(firstTicket).toBeGreaterThanOrEqual(0)
    expect(firstAssignment).toBeGreaterThan(Math.max(firstTrigger, firstTicket))
    expect(firstOutbox).toBeGreaterThan(firstAssignment)

    // Zero secrets anywhere in the persisted trace chain.
    const serialized = JSON.stringify(chain)
    expect(serialized).not.toContain(h.host.ready.token)
    expect(serialized.toLowerCase()).not.toContain('bearer ')
    expect(serialized.toLowerCase()).not.toContain('authorization')
  })
})
