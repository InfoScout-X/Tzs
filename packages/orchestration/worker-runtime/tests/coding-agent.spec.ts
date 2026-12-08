import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AmeMemoryStore, createConsolidateEffectHandler } from '@tzs/ame-memory'
import { EffectQueue, Engine, HealthBoard, WatchdogService, WorkerSlots } from '@tzs/core'
import {
  LlmRegistry,
  type LlmCompletionResult,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import { Store } from '@tzs/orchestration-store'
import {
  AgentRunStore,
  CODING_TOOL_NAMES,
  CodingAgentSessionAdapter,
  WorkerRuntime,
  resolvePreferredModel,
  type BackgroundResourcePort,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeModel(provider: string, id: string, contextWindow = 128_000): ModelDescriptor {
  return {
    id,
    provider,
    displayName: id,
    wire: 'openai-chat',
    contextWindow,
    maxOutputTokens: 8_192,
    vision: false,
    wireOverheadTokens: 500,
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
      perAccountIsolated: true,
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
  streamHandler: (req: LlmRequest, callIndex: number, signal?: AbortSignal) => AsyncIterable<LlmStreamChunk>,
): LlmProviderAdapter {
  let calls = 0
  return {
    id,
    displayName: id,
    routes: [id],
    listModels: () => models,
    resolveModel: (modelId) => models.find((m) => m.id === modelId),
    async complete(): Promise<LlmCompletionResult> {
      throw new Error('complete() should not be called directly when stream() is implemented')
    },
    stream(req, signal) {
      calls += 1
      return streamHandler(req, calls, signal)
    },
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolvePreferredModel', () => {
  it('uses the live catalog order, retains exact legacy aliases and rejects missing explicit models', () => {
    const registry = new LlmRegistry()
    const wbCnModels = [makeModel('workbuddy', 'hy3'), makeModel('workbuddy', 'hy4-flash')]
    const ofmModels = [makeModel('our-free-model', 'qwen3-coder')]

    registry.registerProvider(
      createScriptedProvider('workbuddy', wbCnModels, async function* () {
        yield { type: 'finish', finishReason: 'stop' }
      }),
    )
    registry.registerProvider(
      createScriptedProvider('our-free-model', ofmModels, async function* () {
        yield { type: 'finish', finishReason: 'stop' }
      }),
    )

    // The first visible registered entry wins, regardless of its name.
    const preferred = resolvePreferredModel(registry)
    expect(preferred?.provider).toBe('workbuddy')
    expect(preferred?.model.id).toBe('hy3')
    expect(resolvePreferredModel(registry, { provider: 'missing', modelId: 'missing' })).toBeUndefined()
    expect(resolvePreferredModel(new LlmRegistry())).toBeUndefined()

    // Explicit alias `hy4flash` maps to `hy4-flash`
    const aliased = resolvePreferredModel(registry, { provider: 'workbuddy', modelId: 'hy4flash' })
    expect(aliased?.model.id).toBe('hy4-flash')

    // Explicit switch to second source works seamlessly
    const switched = resolvePreferredModel(registry, {
      provider: 'our-free-model',
      modelId: 'qwen3-coder',
    })
    expect(switched?.provider).toBe('our-free-model')
    expect(switched?.model.id).toBe('qwen3-coder')
  })
})

describe('CodingAgentSessionAdapter end-to-end with WorkerRuntime, Engine, and AME Memory', () => {
  it('executes multi-turn read -> edit -> run_command -> finish, records run events, and captures AME memory', async () => {
    const stateDir = makeTempDir('tzs-agent-state-')
    const workspace = makeTempDir('tzs-agent-ws-')
    writeFileSync(join(workspace, 'App.java'), 'class App { String msg = "old"; }\n', 'utf8')

    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const memory = new AmeMemoryStore(join(stateDir, 'ame.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const healthBoard = new HealthBoard()
    const watchdog = new WatchdogService(store, { healthBoard })
    const engine = new Engine(store)

    const registry = new LlmRegistry()
    const model = makeModel('workbuddy', 'hy4-flash')
    registry.registerProvider(
      createScriptedProvider('workbuddy', [model], async function* (_req, callIndex) {
        if (callIndex === 1) {
          yield { type: 'text-delta', text: 'Inspecting App.java first.\n' }
          yield {
            type: 'tool-call',
            id: 'call-1',
            name: 'read_file',
            arguments: JSON.stringify({ path: 'App.java' }),
          }
          yield {
            type: 'finish',
            finishReason: 'tool-calls',
            usage: {
              inputTokens: 120,
              outputTokens: 30,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalPromptTokens: 120,
              totalTokens: 150,
            },
          }
          return
        }
        if (callIndex === 2) {
          yield {
            type: 'tool-call',
            id: 'call-2',
            name: 'edit_file',
            arguments: JSON.stringify({
              path: 'App.java',
              target: '"old"',
              replacement: '"updated"',
            }),
          }
          yield {
            type: 'tool-call',
            id: 'call-3',
            name: 'run_command',
            arguments: JSON.stringify({
              command: 'node -e "console.log(\'verified-ok\')"',
            }),
          }
          yield { type: 'finish', finishReason: 'tool-calls' }
          return
        }
        yield { type: 'text-delta', text: 'Updated App.java and verified build.' }
        yield { type: 'finish', finishReason: 'stop' }
      }),
    )

    const noOpBg: BackgroundResourcePort = {
      killJobs: async () => [],
      drainDescendants: async () => [],
    }
    const effectHandlers: Record<string, (task: import('@tzs/core').EffectTask) => Promise<void> | void> = {}
    const effects = new EffectQueue(store, effectHandlers)

    const adapter = new CodingAgentSessionAdapter({
      llm: registry,
      runStore,
      memory,
      enqueueMemoryConsolidate: (episodeId, scope) => {
        effects.enqueue('memory-consolidate', `memory-consolidate:${episodeId}`, { episodeId, scope })
      },
    })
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
        thread: 'java-test',
        externalId: 'ext-1',
        text: 'Update App.java greeting from old to updated and verify.',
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
    expect(intake.ticketId).toBeDefined()
    const ticketId = intake.ticketId as string

    runStore.setTicketConfig({
      ticketId,
      workspaceDir: workspace,
      provider: 'workbuddy',
      modelId: 'hy4-flash',
    })

    const observedEvents: string[] = []
    const unsub = runStore.subscribe(ticketId, (ev) => {
      observedEvents.push(ev.kind)
    })

    try {
      // The launch effect admits the Worker; terminal reap proves its detached turn finished.
      await effects.drain()
      await expect.poll(() => runtime.lastStopResult(ticketId), { timeout: 5_000 }).toBeDefined()
      // The completed turn has now enqueued memory consolidation.
      await effects.drain()
      unsub()
      expect(runStore.subscriberCount(ticketId)).toBe(0)

      expect(readFileSync(join(workspace, 'App.java'), 'utf8')).toContain('"updated"')

      const ticket = engine.ticket(ticketId)
      expect(ticket.assignments.at(-1)?.report?.state).toBe('ready')
      expect(ticket.assignments.at(-1)?.report?.summary).toContain('Updated App.java')

      expect(observedEvents).toContain('run-started')
      expect(observedEvents).toContain('tool-start')
      expect(observedEvents).toContain('tool-end')
      expect(observedEvents).toContain('run-finished')

      const persistedEvents = runStore.listEvents(ticketId)
      expect(persistedEvents.length).toBeGreaterThanOrEqual(6)

      // Verify AME memory captured and consolidated the episode
      const stats = memory.stats()
      expect(stats.episodes).toBe(1)
      expect(stats.active).toBeGreaterThanOrEqual(1)
    } finally {
      unsub()
      runStore.close()
      memory.close()
      store.close()
    }
  })

  it('recovers from 11115 context overflow via ContextForge compaction and supports mid-run steer & cancel', async () => {
    const stateDir = makeTempDir('tzs-agent-rescue-')
    const workspace = makeTempDir('tzs-agent-rescue-ws-')
    writeFileSync(join(workspace, 'notes.txt'), 'initial\n', 'utf8')

    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const healthBoard = new HealthBoard()
    const watchdog = new WatchdogService(store, { healthBoard })
    const engine = new Engine(store)

    const registry = new LlmRegistry()
    const smallModel = makeModel('workbuddy', 'hy4-flash', 32_768)
    let sawSteeredText = false
    let overflowTriggered = false

    registry.registerProvider(
      createScriptedProvider('workbuddy', [smallModel], async function* (req, callIndex) {
        const serialized = JSON.stringify(req.messages)
        if (serialized.includes('Please mention steer-token')) {
          sawSteeredText = true
        }
        if (callIndex === 1) {
          yield {
            type: 'tool-call',
            id: 'c1',
            name: 'read_file',
            arguments: JSON.stringify({ path: 'notes.txt' }),
          }
          yield { type: 'finish', finishReason: 'tool-calls' }
          return
        }
        if (callIndex === 2 && !overflowTriggered) {
          overflowTriggered = true
          const err = Object.assign(new Error('prompt is too long (upstream code 11115)'), {
            providerCode: 11115,
            status: 400,
          })
          throw err
        }
        yield { type: 'text-delta', text: 'Recovered after compaction.' }
        yield { type: 'finish', finishReason: 'stop' }
      }),
    )

    const adapter = new CodingAgentSessionAdapter({ llm: registry, runStore })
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
        thread: 'rescue-thread',
        externalId: 'ext-rescue',
        text: 'Read notes and finish. ' + 'padding '.repeat(200),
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
    const ticketId = intake.ticketId as string
    runStore.setTicketConfig({
      ticketId,
      workspaceDir: workspace,
      provider: 'workbuddy',
      modelId: 'hy4-flash',
    })

    // Add a steer right when tool-start fires
    const unsub = runStore.subscribe(ticketId, (ev) => {
      if (ev.kind === 'tool-start') {
        void adapter.steer({
          ticketId,
          assignmentId: ev.assignmentId,
          sessionId: `worker-${ticketId}`,
          inputId: 'inp-1',
          seq: 1,
          attempt: 1,
          text: 'Please mention steer-token',
        })
      }
    })

    try {
      const assignment = engine.ticket(ticketId).assignments[0]
      expect(assignment).toBeDefined()
      await runtime.start(assignment!)
      unsub()

      expect(overflowTriggered).toBe(true)
      expect(sawSteeredText).toBe(true)
      expect(engine.ticket(ticketId).assignments.at(-1)?.report?.state).toBe('ready')

      const events = runStore.listEvents(ticketId)
      expect(events.some((e) => e.kind === 'steer-received')).toBe(true)
      expect(events.some((e) => e.kind === 'compaction')).toBe(true)
    } finally {
      unsub()
      runStore.close()
      store.close()
    }
  })
})
