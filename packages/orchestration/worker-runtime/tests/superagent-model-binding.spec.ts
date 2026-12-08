import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import { Store } from '@tzs/orchestration-store'
import {
  AgentRunStore,
  CODING_TOOL_NAMES,
  ReactLoopWorkerAdapter,
  WorkerRuntime,
  bindSuperAgentTicketModel,
  type BackgroundResourcePort,
  type LaunchTurnContext,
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
    caching: { mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: false },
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
  requests: string[],
): LlmProviderAdapter {
  return {
    id,
    displayName: id,
    routes: [id],
    listModels: () => models,
    resolveModel: modelId => models.find(model => model.id === modelId),
    complete: async () => {
      throw new Error('complete() is not used by ReactLoopAgent')
    },
    stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      requests.push(req.model)
      return (async function* () {
        yield { type: 'text-delta', text: 'model-bound-ok' }
        yield { type: 'finish', finishReason: 'stop' }
      })()
    },
  }
}

it('migrates v2 ticket config and keeps the first permission binding across reopening', () => {
  const directory = makeTempDir('tzs-permission-store-')
  const dbPath = join(directory, 'agent-runs.sqlite')
  const config = { workspaceDir: directory, provider: 'fixture', modelId: 'fixture' }
  const v2 = new AgentRunStore(dbPath)
  try {
    v2.setTicketConfig({ ...config, ticketId: 'legacy' })
    v2.db.exec('ALTER TABLE ticket_execution_config DROP COLUMN permission_preset; PRAGMA user_version = 2')
  } finally {
    v2.close()
  }

  const upgraded = new AgentRunStore(dbPath)
  try {
    expect(upgraded.getTicketConfig('legacy')).toMatchObject(config)
    expect(upgraded.getTicketConfig('legacy')).not.toHaveProperty('permissionPreset')
    expect(upgraded.setTicketConfig({ ...config, ticketId: 'legacy', permissionPreset: 'read-only' }))
      .not.toHaveProperty('permissionPreset')
    upgraded.setTicketConfig({ ...config, ticketId: 'new', permissionPreset: 'read-only' })
  } finally {
    upgraded.close()
  }
  const reopened = new AgentRunStore(dbPath)
  try {
    expect(reopened.getTicketConfig('new')?.permissionPreset).toBe('read-only')
    expect(reopened.setTicketConfig({ ...config, ticketId: 'new', permissionPreset: 'workspace-write' })
      .permissionPreset).toBe('read-only')
    expect(reopened.listTicketConfigs().find(row => row.ticketId === 'new')?.permissionPreset).toBe('read-only')
  } finally {
    reopened.close()
  }
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SuperAgent default and ticket model snapshots', () => {
  it('keeps the SuperAgent default independent from Direct Chat and migrates the shared default once', () => {
    const dir = makeTempDir('tzs-a05-store-')
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    try {
      expect(store.getSuperAgentDefaultLlmConfig()).toBeUndefined()
      expect(store.ensureSuperAgentDefaultLlmConfig(undefined)).toBeUndefined()

      store.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'direct-a' })
      const migrated = store.ensureSuperAgentDefaultLlmConfig(store.getDefaultLlmConfig())
      expect(migrated?.source).toBe('legacy_default')
      expect(migrated?.migrated).toBe(true)
      expect(migrated?.config).toMatchObject({
        provider: 'workbuddy',
        modelId: 'direct-a',
        migratedFrom: 'direct_chat_default',
      })

      // Direct Chat switching later must not move the SuperAgent default.
      store.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'direct-c' })
      expect(store.getDefaultLlmConfig()?.modelId).toBe('direct-c')
      expect(store.getSuperAgentDefaultLlmConfig()?.modelId).toBe('direct-a')
      expect(store.ensureSuperAgentDefaultLlmConfig(store.getDefaultLlmConfig())?.source).toBe('superagent_default')

      store.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'superagent-b' })
      expect(store.getSuperAgentDefaultLlmConfig()).toMatchObject({ modelId: 'superagent-b' })
      expect(store.getSuperAgentDefaultLlmConfig()?.migratedFrom).toBeUndefined()
    } finally {
      store.close()
    }

    // Restart durability.
    const reopened = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    try {
      expect(reopened.getSuperAgentDefaultLlmConfig()?.modelId).toBe('superagent-b')
    } finally {
      reopened.close()
    }
  })

  it('binds override > SuperAgent default, keeps the snapshot on re-submit, and derives legacy rows', () => {
    const dir = makeTempDir('tzs-a05-bind-')
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    try {
      const resolveExact = (selection: { provider: string; modelId: string }) => selection
      store.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'superagent-b' })

      const created = bindSuperAgentTicketModel(store, {
        ticketId: 'ticket-b',
        workspaceDir: 'C:\\ws',
        boundAt: '2026-12-05T03:04:05.006Z',
        resolveExact,
      })
      expect(created.snapshot).toMatchObject({
        provider: 'workbuddy',
        modelId: 'superagent-b',
        source: 'superagent_default',
        boundAt: '2026-12-05T03:04:05.006Z',
      })

      const overridden = bindSuperAgentTicketModel(store, {
        ticketId: 'ticket-c',
        workspaceDir: 'C:\\ws',
        override: { provider: 'workbuddy', modelId: 'ticket-c' },
        boundAt: '2026-12-05T03:04:06.000Z',
        resolveExact,
      })
      expect(overridden.snapshot).toMatchObject({ modelId: 'ticket-c', source: 'ticket_override' })

      const repeated = bindSuperAgentTicketModel(store, {
        ticketId: 'ticket-b',
        workspaceDir: 'C:\\ws',
        boundAt: '2026-12-05T03:04:07.000Z',
        override: { provider: 'other', modelId: 'must-not-rebind' },
        resolveExact,
      })
      expect(repeated.snapshot).toEqual(created.snapshot)
      expect(store.getTicketConfig('ticket-b')?.modelId).toBe('superagent-b')

      // Changing the default only affects tickets created afterwards.
      store.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'superagent-b2' })
      expect(store.getTicketModelSnapshot('ticket-b')?.modelId).toBe('superagent-b')
      const later = bindSuperAgentTicketModel(store, {
        ticketId: 'ticket-b2',
        workspaceDir: 'C:\\ws',
        resolveExact,
      })
      expect(later.snapshot.modelId).toBe('superagent-b2')

      // Pre-35 rows only have ticket_execution_config; they read back as legacy_default.
      const legacy = store.setTicketConfig({
        ticketId: 'ticket-old',
        workspaceDir: 'C:\\ws',
        provider: 'workbuddy',
        modelId: 'direct-a',
      })
      expect(store.getTicketModelSnapshot('ticket-old')).toMatchObject({
        modelId: 'direct-a',
        source: 'legacy_default',
        boundAt: legacy.createdAt,
      })
    } finally {
      store.close()
    }
  })

  it('keeps a fresh SuperAgent default unset, independent of future Direct Chat selections', () => {
    const dir = makeTempDir('tzs-a05-unset-')
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    try {
      store.initializeSuperAgentDefaultLlmConfig()
      expect(store.getSuperAgentDefaultLlmConfig()).toBeUndefined()
      const direct = store.setDefaultLlmConfig({ provider: 'direct', modelId: 'direct-only' })
      expect(store.ensureSuperAgentDefaultLlmConfig(direct)).toBeUndefined()
      const input = { workspaceDir: 'C:\\ws', resolveExact: (selection: { provider: string; modelId: string }) => selection }
      const empty = bindSuperAgentTicketModel(store, { ...input, ticketId: 'empty', legacyDefault: direct })
      expect(empty).toMatchObject({ available: false, snapshot: { provider: '', modelId: '', source: 'system_fallback' } })
      const dynamic = bindSuperAgentTicketModel(store, {
        ...input, ticketId: 'dynamic', legacyDefault: direct,
        systemDefault: { provider: 'plugin', modelId: 'supplied-at-runtime' },
      })
      expect(dynamic).toMatchObject({ available: true, snapshot: {
        provider: 'plugin', modelId: 'supplied-at-runtime', source: 'system_fallback',
      } })
    } finally { store.close() }
  })

  it('flags an unavailable default instead of substituting another model', () => {
    const dir = makeTempDir('tzs-a05-unavailable-')
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    try {
      store.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'deleted-model' })
      const bound = bindSuperAgentTicketModel(store, {
        ticketId: 'ticket-gone',
        workspaceDir: 'C:\\ws',
        resolveExact: () => undefined,
      })
      expect(bound.available).toBe(false)
      expect(bound.snapshot).toMatchObject({ modelId: 'deleted-model', source: 'superagent_default' })
      expect(store.getTicketConfig('ticket-gone')?.modelId).toBe('deleted-model')
    } finally {
      store.close()
    }
  })
})

describe('SuperAgent worker executes the ticket snapshot, not the Direct Chat model', () => {
  it('runs B and C while Direct Chat is A, survives a default change and restart, and fails a removed model', async () => {
    const stateDir = makeTempDir('tzs-a05-state-')
    const workspace = makeTempDir('tzs-a05-ws-')
    const store = new Store(join(stateDir, 'orchestrator.sqlite'))
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const registry = new LlmRegistry()
    const requests: string[] = []
    const models = [
      makeModel('workbuddy', 'direct-a'),
      makeModel('workbuddy', 'superagent-b'),
      makeModel('workbuddy', 'ticket-c'),
    ]
    registry.registerProvider(createScriptedProvider('workbuddy', models, requests))

    const healthBoard = new HealthBoard()
    const watchdog = new WatchdogService(store, { healthBoard })
    const engine = new Engine(store)
    const effectHandlers: Record<string, (task: EffectTask) => Promise<void> | void> = {}
    const effects = new EffectQueue(store, effectHandlers)
    const adapter = new ReactLoopWorkerAdapter({
      llm: registry,
      runStore,
      stateDir,
    })
    const noOpBackground: BackgroundResourcePort = {
      killJobs: async () => [],
      drainDescendants: async () => [],
    }
    const runtime = new WorkerRuntime({
      engine,
      store,
      slots: new WorkerSlots(),
      healthBoard,
      watchdog,
      background: noOpBackground,
      adapter,
      effects,
      availableTools: [...CODING_TOOL_NAMES],
    })
    Object.assign(effectHandlers, runtime.createEffectHandlers())

    const resolveExact = (selection: { provider: string; modelId: string }) => {
      const model = registry.resolveModel(selection.provider, selection.modelId)
      return model === undefined ? undefined : { provider: selection.provider, modelId: model.id }
    }
    const intake = (text: string): string => {
      const commandId = randomUUID()
      const result = engine.intake(
        {
          source: 'local',
          thread: `a05-${commandId}`,
          externalId: `a05-${commandId}`,
          text,
          actor: { source: 'local', id: 'root_user' },
          human: true,
          addressed: 'direct',
        },
        {
          commandId,
          traceId: commandId,
          causationId: commandId,
          actor: { source: 'local', id: 'root_user' },
          principal: 'root_user',
        },
      )
      return result.ticketId as string
    }

    try {
      // Direct Chat default = A; SuperAgent default = B.
      runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'direct-a' })
      runStore.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'superagent-b' })

      const ticketB = intake('SuperAgent ticket bound to the SuperAgent default.')
      const boundB = bindSuperAgentTicketModel(runStore, {
        ticketId: ticketB,
        workspaceDir: workspace,
        resolveExact,
      })
      expect(boundB.snapshot).toMatchObject({ modelId: 'superagent-b', source: 'superagent_default' })

      const ticketC = intake('SuperAgent ticket with a single-ticket override.')
      const boundC = bindSuperAgentTicketModel(runStore, {
        ticketId: ticketC,
        workspaceDir: workspace,
        override: { provider: 'workbuddy', modelId: 'ticket-c' },
        resolveExact,
      })
      expect(boundC.snapshot).toMatchObject({ modelId: 'ticket-c', source: 'ticket_override' })

      await effects.drain()
      await effects.drain()
      // The admission effect now returns before the concurrent Worker turns settle.
      await expect.poll(() => [
        engine.ticket(ticketB).assignments.at(-1)?.report?.state,
        engine.ticket(ticketC).assignments.at(-1)?.report?.state,
      ], { timeout: 5000 }).toEqual(['ready', 'ready'])
      expect(requests.toSorted()).toEqual(['superagent-b', 'ticket-c'])
      expect(runStore.listEvents(ticketB).find(event => event.kind === 'run-started')?.payload)
        .toMatchObject({ value: { modelId: 'superagent-b', modelSource: 'superagent_default' } })
      expect(runStore.listEvents(ticketC).find(event => event.kind === 'run-started')?.payload)
        .toMatchObject({ value: { modelId: 'ticket-c', modelSource: 'ticket_override' } })

      // Direct Chat moves to C; the next ticket still binds B, and ticket B stays B.
      runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'ticket-c' })
      const ticketB2 = intake('Ticket created after Direct Chat changed model.')
      const boundB2 = bindSuperAgentTicketModel(runStore, {
        ticketId: ticketB2,
        workspaceDir: workspace,
        resolveExact,
      })
      expect(boundB2.snapshot.modelId).toBe('superagent-b')
      expect(runStore.getTicketModelSnapshot(ticketB)?.modelId).toBe('superagent-b')

      // A deleted model fails the turn with an explainable error and issues no request.
      runStore.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'deleted-model' })
      const ticketGone = intake('Ticket bound to a removed model.')
      const boundGone = bindSuperAgentTicketModel(runStore, {
        ticketId: ticketGone,
        workspaceDir: workspace,
        resolveExact,
      })
      expect(boundGone.available).toBe(false)
      const before = requests.length
      const launchContext = {
        ticketId: ticketGone,
        assignmentId: 'assignment-gone',
        attempt: 1,
        leaseEpoch: 1,
        sessionId: `worker-${ticketGone}`,
        ticket: { title: 'removed model', origin: { triggerId: 'trigger-gone' }, answers: [] },
        inputs: [],
        toolSurface: [...CODING_TOOL_NAMES],
      } as unknown as LaunchTurnContext
      const failed = await adapter.launchTurn(launchContext)
      expect(failed.report).toBe('failed')
      expect(failed.summary).toContain('deleted-model')
      expect(requests.length).toBe(before)
      const failure = runStore.listEvents(ticketGone).find(event => event.kind === 'run-failed')
      expect(failure?.payload).toMatchObject({
        value: {
          errorCode: 'MODEL_ROUTE_INVALID',
          provider: 'workbuddy',
          modelId: 'deleted-model',
          modelSource: 'superagent_default',
        },
      })

      // Restart: a fresh store reads the same snapshot and the same SuperAgent default.
      runStore.close()
      const reopened = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
      expect(reopened.getTicketModelSnapshot(ticketB)?.modelId).toBe('superagent-b')
      expect(reopened.getSuperAgentDefaultLlmConfig()?.modelId).toBe('deleted-model')
      reopened.close()
    } finally {
      await adapter.dispose()
      runStore.close()
      store.close()
    }
  }, 120_000)
})
