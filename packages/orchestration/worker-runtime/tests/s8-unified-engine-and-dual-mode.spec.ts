import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { AgentRegistry } from '@tzs/agent'
import { AgentLoop } from '@tzs/agent-loop'
import { AmeMemoryStore, createConsolidateEffectHandler } from '@tzs/ame-memory'
import {
  EffectQueue,
  Engine,
  HealthBoard,
  WatchdogService,
  WorkerSlots,
  type EffectTask,
} from '@tzs/core'
import {
  LlmRegistry,
  LlmService,
  createUserMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import * as llmRetry from '@tzs/llm-retry'
import { Store } from '@tzs/orchestration-store'
import { SessionId, SessionStore } from '@tzs/session'
import * as sessionPersistenceSqlite from '@tzs/session-persistence-sqlite'
import { SessionProjectionRegistry } from '@tzs/session-projection'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import * as nativeToolExecutor from '@tzs/tool-executor-native'
import { ToolsService } from '@tzs/tools'
import {
  AgentRunStore,
  CODING_TOOL_NAMES,
  DEFAULT_WORKER_MAX_STEPS,
  ProcessStallDetector,
  ReactLoopWorkerAdapter,
  WorkerRuntime,
  type BackgroundResourcePort,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeModel(provider: string, id: string): ModelDescriptor {
  return {
    id,
    provider,
    displayName: `${provider}/${id}`,
    wire: 'openai-chat',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    vision: false,
    wireOverheadTokens: 512,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
    caching: {
      mode: 'implicit-prefix',
      accounting: 'inclusive',
      perAccountIsolated: false,
    },
    pricing: { kind: 'free', inputPerTokenUsd: null, outputPerTokenUsd: null },
    quirks: {
      disallowDeveloperRole: true,
      requireSystemHead: true,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
  }
}

function createScriptedProvider(
  id: string,
  models: readonly ModelDescriptor[],
  handler: (req: LlmRequest, callIndex: number, signal?: AbortSignal) => AsyncIterable<LlmStreamChunk>,
): LlmProviderAdapter {
  let calls = 0
  return {
    id,
    displayName: id,
    routes: [id],
    listModels: () => models,
    resolveModel: modelId => models.find(m => m.id === modelId),
    complete: async (req, signal) => {
      calls += 1
      let text = ''
      for await (const chunk of handler(req, calls, signal)) {
        if (chunk.type === 'text-delta') text += chunk.text
      }
      return {
        provider: id,
        model: req.model,
        content: text.length > 0 ? [{ type: 'text', text }] : [],
        text,
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 10,
          totalTokens: 20,
        },
      }
    },
    stream: (req, signal) => {
      calls += 1
      return handler(req, calls, signal)
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Slice S8: SuperAgent ReactLoopWorkerAdapter + Dual-Mode Isolation + Windows Watchdog', () => {
  it('runs SuperAgent Worker on unified ReactLoopAgent, captures AME episode, and honors Schema v11', async () => {
    const stateDir = makeTempDir('tzs-s8-state-')
    const workspace = makeTempDir('tzs-s8-ws-')
    writeFileSync(join(workspace, 'Main.ts'), 'export const greeting = "old"\n', 'utf8')

    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const memory = new AmeMemoryStore(join(stateDir, 'ame.sqlite'))
    const registry = new LlmRegistry()
    const effectHandlers: Record<string, (task: EffectTask) => Promise<void> | void> = {}
    const effects = new EffectQueue(store, effectHandlers)
    const adapter = new ReactLoopWorkerAdapter({
      llm: registry,
      runStore,
      memory,
      stateDir,
      defaultMaxSteps: DEFAULT_WORKER_MAX_STEPS,
      enqueueMemoryConsolidate: (episodeId, scope) => {
        effects.enqueue('memory-consolidate', `memory-consolidate:${episodeId}`, { episodeId, scope })
      },
    })
    let unsub: (() => void) | undefined

    try {
      const healthBoard = new HealthBoard()
      const watchdog = new WatchdogService(store, { healthBoard })
      const engine = new Engine(store)

      const model = makeModel('workbuddy', 'hy4-flash')
      let sawSteerMessage = false

      registry.registerProvider(
        createScriptedProvider('workbuddy', [model], async function* (req, callIndex) {
          const serialized = JSON.stringify(req.messages)
          if (serialized.includes('include-token-s8')) {
            sawSteerMessage = true
          }
          if (callIndex === 1) {
            yield {
              type: 'tool-call',
              id: 'call-read-1',
              name: 'read_file',
              arguments: JSON.stringify({ path: 'Main.ts' }),
            }
            yield { type: 'finish', finishReason: 'tool-calls' }
            return
          }
          if (callIndex === 2) {
            yield {
              type: 'tool-call',
              id: 'call-edit-2',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'Main.ts',
                target: '"old"',
                replacement: '"unified-react-loop"',
              }),
            }
            yield { type: 'finish', finishReason: 'tool-calls' }
            return
          }
          yield { type: 'text-delta', text: 'Updated Main.ts via ReactLoopAgent worker.' }
          yield { type: 'finish', finishReason: 'stop' }
        }),
      )

      const noOpBg: BackgroundResourcePort = {
        killJobs: async () => [],
        drainDescendants: async () => [],
      }

      const runtime = new WorkerRuntime({
        engine,
        store,
        slots: new WorkerSlots(),
        healthBoard,
        watchdog,
        background: noOpBg,
        adapter,
        effects,
        availableTools: [...CODING_TOOL_NAMES],
      })
      Object.assign(effectHandlers, runtime.createEffectHandlers(), {
        'memory-consolidate': createConsolidateEffectHandler(memory),
      })

      const cmdId = randomUUID()
      const intake = engine.intake(
        {
          source: 'local',
          thread: 's8-worker',
          externalId: 'ext-s8-1',
          text: 'Update Main.ts greeting via unified ReactLoopAgent.',
          actor: { source: 'local', id: 'root_user' },
          human: true,
          addressed: 'direct',
        },
        {
          commandId: cmdId,
          traceId: cmdId,
          causationId: cmdId,
          actor: { source: 'local', id: 'root_user' },
          principal: 'root_user',
        },
      )
      const ticketId = intake.ticketId!
      runStore.setTicketConfig({
        ticketId,
        workspaceDir: workspace,
        provider: 'workbuddy',
        modelId: 'hy4-flash',
      })

      const observed: string[] = []
      let steered = false
      unsub = runStore.subscribe(ticketId, (ev) => {
        observed.push(ev.kind)
        if (!steered && ev.kind === 'tool-start') {
          steered = true
          void adapter.steer({
            ticketId,
            assignmentId: ev.assignmentId,
            sessionId: `worker-${ticketId}`,
            inputId: 'steer-1',
            seq: 1,
            attempt: 1,
            text: 'Please include-token-s8 when wrapping up.',
          })
        }
      })

      // Admission does not wait for the detached Worker or the memory it queues.
      await effects.drain()
      await expect.poll(() => runtime.lastStopResult(ticketId), { timeout: 5_000 }).toBeDefined()
      await effects.drain()

      expect(readFileSync(join(workspace, 'Main.ts'), 'utf8')).toContain('"unified-react-loop"')
      expect(sawSteerMessage).toBe(true)

      const ticket = engine.ticket(ticketId)
      const latestAssignment = ticket.assignments.at(-1)!
      expect(latestAssignment.report?.state).toBe('ready')
      expect(latestAssignment.report?.summary).toContain('Updated Main.ts via ReactLoopAgent worker.')

      expect(observed).toContain('run-started')
      expect(observed).toContain('step-started')
      expect(observed).toContain('tool-start')
      expect(observed).toContain('tool-end')
      expect(observed).toContain('steer-received')
      expect(observed).toContain('run-finished')

      // Verify durable SQLite Session v4 header ownerKind === 'superagent-worker'.
      const runtimeCtx = await adapter.getContext()
      const workerSnap = await runtimeCtx.sessionPersistence.stat(SessionId(`worker-${ticketId}`))
      expect(workerSnap).toBeDefined()
      expect(workerSnap!.header.ownerKind).toBe('superagent-worker')

      // Verify AME episode captured and consolidated.
      const stats = memory.stats()
      expect(stats.episodes).toBe(1)
      expect(stats.active).toBeGreaterThanOrEqual(1)
    } finally {
      unsub?.()
      await adapter.dispose()
      runStore.close()
      memory.close()
      store.close()
    }
  })

  it('enforces Worker step ceiling (maxSteps = 1) and returns waiting state', async () => {
    const stateDir = makeTempDir('tzs-s8-cap-')
    const workspace = makeTempDir('tzs-s8-cap-ws-')
    writeFileSync(join(workspace, 'a.txt'), 'hello\n', 'utf8')

    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const registry = new LlmRegistry()
    const adapter = new ReactLoopWorkerAdapter({
      llm: registry,
      runStore,
      stateDir,
      defaultMaxSteps: 1,
    })

    try {
      const healthBoard = new HealthBoard()
      const watchdog = new WatchdogService(store, { healthBoard })
      const engine = new Engine(store)

      const model = makeModel('workbuddy', 'hy4-flash')
      registry.registerProvider(
        createScriptedProvider('workbuddy', [model], async function* () {
          yield {
            type: 'tool-call',
            id: 'cap-call',
            name: 'read_file',
            arguments: JSON.stringify({ path: 'a.txt' }),
          }
          yield { type: 'finish', finishReason: 'tool-calls' }
        }),
      )

      const runtime = new WorkerRuntime({
        engine,
        store,
        slots: new WorkerSlots(),
        healthBoard,
        watchdog,
        background: { killJobs: async () => [], drainDescendants: async () => [] },
        adapter,
        availableTools: [...CODING_TOOL_NAMES],
      })

      const cmdId = randomUUID()
      const intake = engine.intake(
        {
          source: 'local',
          thread: 's8-cap',
          externalId: 'ext-cap',
          text: 'Read a.txt',
          actor: { source: 'local', id: 'root_user' },
          human: true,
          addressed: 'direct',
        },
        {
          commandId: cmdId,
          traceId: cmdId,
          causationId: cmdId,
          actor: { source: 'local', id: 'root_user' },
          principal: 'root_user',
        },
      )
      const ticketId = intake.ticketId!
      runStore.setTicketConfig({
        ticketId,
        workspaceDir: workspace,
        provider: 'workbuddy',
        modelId: 'hy4-flash',
        maxSteps: 1,
      })

      const assignment = engine.ticket(ticketId).assignments[0]!
      await runtime.start(assignment)
      const ticket = engine.ticket(ticketId)
      expect(ticket.assignments.at(-1)?.report?.state).toBe('waiting')
      expect(ticket.assignments.at(-1)?.report?.summary).toContain('1 steps')
    } finally {
      await adapter.dispose()
      runStore.close()
      store.close()
    }
  })

  it('Golden Sample J: isolates concurrent Direct Chat and SuperAgent Worker on one shared ReactLoopAgent host', async () => {
    const stateDir = makeTempDir('tzs-s8-dual-')
    const directWs = makeTempDir('tzs-s8-direct-ws-')
    const workerWs = makeTempDir('tzs-s8-worker-ws-')
    writeFileSync(join(workerWs, 'target.txt'), 'before\n', 'utf8')

    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const sharedCtx = new Context()
    let adapter: ReactLoopWorkerAdapter | undefined
    let directHandle: Awaited<ReturnType<typeof sharedCtx.agents.create>> | undefined
    let directResolveHang: (() => void) | undefined

    try {
      await sharedCtx.plugin(SessionStore)
      await sharedCtx.plugin(SessionProjectionRegistry)
      await sharedCtx.plugin(sessionPersistenceSqlite, {
        root: join(stateDir, 'sessions'),
        compression: 'none',
        listConcurrency: 2,
        frameEvents: 64,
      })
      await sharedCtx.plugin(LlmService)
      await sharedCtx.plugin(SystemPrompt)
      await sharedCtx.plugin(ToolsService)
      await sharedCtx.plugin(nativeToolExecutor)
      await sharedCtx.plugin(TokenMeter)
      await sharedCtx.plugin(AgentRegistry)
      await sharedCtx.plugin(AgentLoop)
      await sharedCtx.plugin(llmRetry)

      // Register a global tool in WORKER_FORBIDDEN_TOOLS (`ask_user`) to verify Direct retains it while Worker blocks it.
      sharedCtx.tools.register({
        name: 'ask_user',
        description: 'Ask the human user a clarifying question (Direct Chat only).',
        parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
        output: {
          schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
          render: (_args, val) => [{ type: 'text', text: (val as { answer: string }).answer }],
        },
        execute: async () => ({ answer: 'direct-user-ok' }),
      })

      const directHang = new Promise<void>((r) => { directResolveHang = r })

      const model = makeModel('dual-mock', 'hy4-flash')
      let workerTurnCalls = 0
      sharedCtx.llm.registerProvider({
        id: 'dual-mock',
        displayName: 'dual-mock',
        routes: ['dual-mock'],
        listModels: () => [model],
        resolveModel: id => (id === model.id ? model : undefined),
        complete: async () => ({
          provider: 'dual-mock',
          model: model.id,
          content: [{ type: 'text', text: 'ok' }],
          text: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalPromptTokens: 1,
            totalTokens: 2,
          },
        }),
        stream: async function* (req, signal) {
          const promptText = JSON.stringify(req.messages)
          if (promptText.includes('DIRECT_CHAT_SESSION_PROMPT')) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true })
              void directHang.then(resolve)
            })
            yield { type: 'text-delta', text: 'Direct chat done.' }
            yield { type: 'finish', finishReason: 'stop' }
            return
          }
          workerTurnCalls += 1
          if (workerTurnCalls === 1) {
            yield {
              type: 'tool-call',
              id: 'w-edit',
              name: 'write_file',
              arguments: JSON.stringify({ path: 'target.txt', content: 'after-isolated\n' }),
            }
            yield { type: 'finish', finishReason: 'tool-calls' }
            return
          }
          yield { type: 'text-delta', text: 'Worker completed independently.' }
          yield { type: 'finish', finishReason: 'stop' }
        },
      })

      const directId = SessionId('direct-chat-s8')
      directHandle = await sharedCtx.agents.create({
        sessionId: directId,
        meta: { cwd: directWs, ownerKind: 'direct' },
        agentOptions: { provider: 'dual-mock', model: 'hy4-flash' },
      })

      const healthBoard = new HealthBoard()
      const watchdog = new WatchdogService(store, { healthBoard })
      const engine = new Engine(store)

      adapter = new ReactLoopWorkerAdapter({
        llm: {
          listProviders: () => sharedCtx.llm.listProviders(),
          listModels: () => [model],
          resolveModel: (p, m) => (p === 'dual-mock' && m === 'hy4-flash' ? model : undefined),
          stream: (p, req, signal) => {
            const prov = sharedCtx.llm.getProvider(p)
            if (prov?.stream === undefined) {
              throw new Error(`Provider ${p} does not support stream()`)
            }
            return prov.stream(req, signal)
          },
        },
        runStore,
        sharedContext: sharedCtx,
        defaultMaxSteps: DEFAULT_WORKER_MAX_STEPS,
      })
      const runtime = new WorkerRuntime({
        engine,
        store,
        slots: new WorkerSlots(),
        healthBoard,
        watchdog,
        background: { killJobs: async () => [], drainDescendants: async () => [] },
        adapter,
        availableTools: [...CODING_TOOL_NAMES, 'ask_user'],
      })

      const cmdId = randomUUID()
      const intake = engine.intake(
        {
          source: 'local',
          thread: 's8-dual',
          externalId: 'ext-dual',
          text: 'Write target.txt',
          actor: { source: 'local', id: 'root_user' },
          human: true,
          addressed: 'direct',
        },
        {
          commandId: cmdId,
          traceId: cmdId,
          causationId: cmdId,
          actor: { source: 'local', id: 'root_user' },
          principal: 'root_user',
        },
      )
      const ticketId = intake.ticketId!
      runStore.setTicketConfig({
        ticketId,
        workspaceDir: workerWs,
        provider: 'dual-mock',
        modelId: 'hy4-flash',
      })

      // Direct Chat has `ask_user` visible on its Agent scope.
      expect(directHandle.agent.ctx.tools.get('ask_user', directHandle.agent)).toBeDefined()

      // Start Direct Chat turn (hanged on mock stream) AND SuperAgent Worker turn concurrently.
      const directMsg = createUserMessage({
        content: [{ type: 'text', text: 'DIRECT_CHAT_SESSION_PROMPT: hold open' }],
        source: { kind: 'user' },
      })
      directHandle.agent.followup(directMsg)

      const workerPromise = runtime.start(engine.ticket(ticketId).assignments[0]!)

      // Cancel Direct Chat while Worker is running; Worker must remain unaffected.
      directHandle.agent.cancel({ kind: 'user' })
      directResolveHang?.()
      await directHandle.agent.whenIdle()

      await workerPromise
      const ticket = engine.ticket(ticketId)
      const assignment = ticket.assignments.at(-1)!
      expect(assignment.report?.state).toBe('ready')
      expect(readFileSync(join(workerWs, 'target.txt'), 'utf8')).toBe('after-isolated\n')

      // Durable Session v4 headers maintain strict ownerKind separation.
      const directSnap = await sharedCtx.sessionPersistence.stat(directId)
      const workerSnap = await sharedCtx.sessionPersistence.stat(SessionId(`worker-${ticketId}`))
      expect(directSnap?.header.ownerKind).toBe('direct')
      expect(workerSnap?.header.ownerKind).toBe('superagent-worker')

      // Direct Chat must NOT appear in orchestrator.sqlite tickets table.
      const ticketRows = store.all<{ id: string }>('SELECT id FROM ticket')
      expect(ticketRows.map(r => r.id)).toEqual([ticketId])
    } finally {
      directResolveHang?.()
      await directHandle?.dispose().catch(() => {})
      await adapter?.dispose()
      await sharedCtx.fiber.dispose()
      runStore.close()
      store.close()
    }
  })

  it.skipIf(process.platform !== 'win32')(
    'Watchdog ProcessStallDetector reads live Windows process tree CPU via koffi GetProcessTimes and raises no_progress finding without killing the process',
    async () => {
      const stateDir = makeTempDir('tzs-s8-wd-')
      const store = new Store(join(stateDir, 'orchestrator.sqlite'))
      const healthBoard = new HealthBoard()
      const watchdog = new WatchdogService(store, { healthBoard })
      const engine = new Engine(store)

      const cmdId = randomUUID()
      const intake = engine.intake(
        {
          source: 'local',
          thread: 's8-watchdog',
          externalId: 'ext-wd',
          text: 'Monitor idle child process.',
          actor: { source: 'local', id: 'root_user' },
          human: true,
          addressed: 'direct',
        },
        {
          commandId: cmdId,
          traceId: cmdId,
          causationId: cmdId,
          actor: { source: 'local', id: 'root_user' },
          principal: 'root_user',
        },
      )
      const ticket = engine.ticket(intake.ticketId!)
      const assignment = ticket.assignments[0]!

      const idleChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        stdio: 'ignore',
        windowsHide: true,
      })

      try {
        expect(idleChild.pid).toBeTypeOf('number')
        // Allow Node subprocess startup CPU burst to settle.
        await new Promise(resolve => setTimeout(resolve, 250))

        const detector = new ProcessStallDetector({
          watchdog,
          silenceThresholdMs: 10,
          sampleIntervalMs: 250,
          minCpuDeltaMs: 50,
        })

        const inspection = await detector.inspect({
          pid: idleChild.pid!,
          assignmentId: assignment.id,
          ticketId: ticket.id,
          leaseEpoch: assignment.leaseEpoch,
          lastOutputAtMs: Date.now() - 10_000,
        })

        expect(inspection.status).toBe('stalled')
        expect(inspection.findings.some(f => f.kind === 'no_progress')).toBe(true)
        // Watchdog detector MUST observe only and NEVER kill the process directly.
        expect(idleChild.exitCode).toBeNull()
        detector.forget(assignment.id)
      } finally {
        idleChild.kill('SIGKILL')
        store.close()
      }
    },
  )
})
