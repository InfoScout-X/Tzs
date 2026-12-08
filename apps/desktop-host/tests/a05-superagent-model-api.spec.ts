import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startHost, type RunningHost, type SuperAgentDefaultModelView } from '@tzs/api'
import { LlmRegistry, type ModelDescriptor } from '@tzs/llm'
import {
  AgentRunStore,
  WorkspaceGuard,
  bindSuperAgentTicketModel,
  resolveExactModel,
} from '@tzs/worker-runtime'

const scratch: string[] = []
const running: RunningHost[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-a05-host-'))
  scratch.push(directory)
  return directory
}

function model(id: string): ModelDescriptor {
  return {
    id,
    provider: 'workbuddy',
    displayName: id,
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

function call(origin: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: {
      'x-tzs-request': '1',
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
  })
}

afterEach(async () => {
  for (const host of running.splice(0)) await host.shutdown()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('POST /api/v1/tasks binds the SuperAgent model at creation', () => {
  it('uses B without an override, C with one, and ignores a later Direct Chat default change', async () => {
    const stateDir = stateDirectory()
    const workspace = mkdtempSync(join(tmpdir(), 'tzs-a05-api-ws-'))
    scratch.push(workspace)
    const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
    const registry = new LlmRegistry()
    registry.registerProvider({
      id: 'workbuddy',
      displayName: 'workbuddy',
      routes: ['workbuddy'],
      listModels: () => [model('direct-a'), model('superagent-b'), model('ticket-c')],
      resolveModel: modelId => [model('direct-a'), model('superagent-b'), model('ticket-c')]
        .find(candidate => candidate.id === modelId),
      complete: async () => {
        throw new Error('not used by this route test')
      },
      stream: () => (async function* () {
        yield { type: 'finish', finishReason: 'stop' }
      })(),
    })

    // Direct Chat default = A. SuperAgent default starts unset and is set to B through the API.
    runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'direct-a' })

    const llmPort = {
      listProviders: () => [{ id: 'workbuddy', displayName: 'workbuddy', routes: ['workbuddy'] }],
      listModels: () => [model('direct-a'), model('superagent-b'), model('ticket-c')],
      resolveModel: (provider: string, modelId: string) => registry.resolveModel(provider, modelId),
      listPoolStatuses: () => ({}),
      getDefaultModel: () => runStore.getDefaultLlmConfig(),
      setDefaultModel: (input: { provider: string; modelId: string }) => {
        runStore.setDefaultLlmConfig({ provider: input.provider, modelId: input.modelId })
        return input
      },
      getSuperAgentDefaultModel: (): SuperAgentDefaultModelView => {
        const saved = runStore.getSuperAgentDefaultLlmConfig()
        if (saved !== undefined) {
          return {
            model: {
              provider: saved.provider,
              modelId: saved.modelId,
              ...(saved.reasoningEffort === undefined ? {} : { reasoningEffort: saved.reasoningEffort }),
            },
            source: saved.migratedFrom === 'direct_chat_default' ? 'legacy_default' : 'superagent_default',
          }
        }
        const legacy = runStore.getDefaultLlmConfig()
        return { model: legacy ?? null, source: legacy === undefined ? 'unset' : 'legacy_default' }
      },
      setSuperAgentDefaultModel: (input: { provider: string; modelId: string }): SuperAgentDefaultModelView => {
        const saved = runStore.setSuperAgentDefaultLlmConfig({
          provider: input.provider,
          modelId: input.modelId,
        })
        return {
          model: {
            provider: saved.provider,
            modelId: saved.modelId,
            ...(saved.reasoningEffort === undefined ? {} : { reasoningEffort: saved.reasoningEffort }),
          },
          source: 'superagent_default',
        }
      },
    }

    const host = await startHost({
      stateDirectory: stateDir,
      llm: llmPort,
      taskRuntime: {
        validateWorkspaceDir: async (dir: string) => await new WorkspaceGuard(dir).ensureRoot(),
        bindTicketExecution: (input) => {
          const legacyDefault = runStore.getDefaultLlmConfig()
          const bound = bindSuperAgentTicketModel(runStore, {
            ticketId: input.ticketId,
            workspaceDir: input.workspaceDir,
            ...(input.provider === undefined || input.modelId === undefined
              ? {}
              : { override: { provider: input.provider, modelId: input.modelId } }),
            ...(input.permissionPreset === undefined ? {} : { permissionPreset: input.permissionPreset }),
            ...(legacyDefault === undefined ? {} : { legacyDefault }),
            resolveExact: (selection) => {
              const exact = resolveExactModel(registry, selection)
              return exact === undefined ? undefined : { provider: exact.provider, modelId: exact.model.id }
            },
          })
          if (input.provider !== undefined && bound.available === false) {
            throw new Error(`model ${input.provider}/${input.modelId} is unavailable`)
          }
          return bound.ticket
        },
        getTicketModelSnapshot: (ticketId) => runStore.getTicketModelSnapshot(ticketId),
        getTicketRunLog: async (ticketId, options) => {
          const config = runStore.getTicketConfig(ticketId)
          return {
            ...(config === undefined ? {} : { config }),
            events: runStore.listEvents(ticketId, options),
          }
        },
        subscribeTicketEvents: (ticketId, listener) => runStore.subscribe(ticketId, listener),
        listTicketBindings: () => runStore.listTicketConfigs(),
      },
      listen: { port: 0 },
    })
    running.push(host)

    try {
      const { origin, token } = host.ready

      // The settings endpoint exists (no 404) and marks the pre-migration shared default.
      const initial = await call(origin, token, '/api/v1/settings/superagent-model')
      expect(initial.status).toBe(200)
      expect(await initial.json()).toMatchObject({
        model: { provider: 'workbuddy', modelId: 'direct-a' },
        source: 'legacy_default',
      })

      // Saving B through the real interface writes only the SuperAgent default.
      const save = await call(origin, token, '/api/v1/settings/superagent-model', {
        method: 'PUT',
        body: JSON.stringify({ provider: 'workbuddy', modelId: 'superagent-b' }),
      })
      expect(save.status).toBe(200)
      expect(await save.json()).toMatchObject({
        model: { provider: 'workbuddy', modelId: 'superagent-b' },
        source: 'superagent_default',
      })
      const afterSave = await call(origin, token, '/api/v1/settings/superagent-model')
      expect(await afterSave.json()).toMatchObject({ model: { modelId: 'superagent-b' } })
      expect(runStore.getDefaultLlmConfig()?.modelId).toBe('direct-a')

      const create = async (body: Record<string, unknown>) => {
        const response = await call(origin, token, '/api/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({
            text: 'Inspect the workspace and report.',
            workspaceDir: workspace,
            ...body,
          }),
        })
        expect(response.status).toBe(202)
        return (await response.json()) as {
          readonly ticketId: string
          readonly execution: { readonly provider: string; readonly modelId: string }
        }
      }

      const defaultTicket = await create({})
      expect(defaultTicket.execution).toHaveProperty('permissionPreset', 'workspace-write')
      expect(defaultTicket.execution).toMatchObject({ provider: 'workbuddy', modelId: 'superagent-b' })
      const defaultSnapshot = runStore.getTicketModelSnapshot(defaultTicket.ticketId)
      expect(defaultSnapshot).toMatchObject({ modelId: 'superagent-b', source: 'superagent_default' })

      // GET /tickets/{id} exposes the same immutable snapshot the Worker reads.
      const firstDetail = await call(origin, token, `/api/v1/tickets/${defaultTicket.ticketId}`)
      expect(firstDetail.status).toBe(200)
      const firstBody = (await firstDetail.json()) as {
        readonly execution?: {
          readonly modelSnapshot?: {
            readonly provider: string
            readonly modelId: string
            readonly source: string
            readonly boundAt: string
          }
        }
      }
      expect(firstBody.execution?.modelSnapshot).toMatchObject({
        provider: 'workbuddy',
        modelId: 'superagent-b',
        source: 'superagent_default',
        boundAt: defaultSnapshot?.boundAt,
      })
      expect(Number.isNaN(Date.parse(firstBody.execution?.modelSnapshot?.boundAt ?? ''))).toBe(false)

      const identity = { thread: 'permission-immutability', externalId: 'permission-task' }
      const overrideTicket = await create({
        ...identity, permissionPreset: 'read-only', provider: 'workbuddy', modelId: 'ticket-c',
      })
      expect(overrideTicket.execution).toHaveProperty('permissionPreset', 'read-only')
      const repeated = await create({ ...identity, permissionPreset: 'workspace-write' })
      expect(repeated.ticketId).toBe(overrideTicket.ticketId)
      expect(repeated.execution).toHaveProperty('permissionPreset', 'read-only')

      const configsBeforeRejection = runStore.listTicketConfigs().length
      for (const preset of [null, false, 3, {}, 'unknown', ' read-only', 'auto-review', 'full-access']) {
        const response = await call(origin, token, '/api/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({ text: 'Inspect.', workspaceDir: workspace, permissionPreset: preset }),
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          error: {
            code: 'invalid-params',
            details: {
              field: 'permissionPreset',
              ...(preset === 'auto-review' || preset === 'full-access'
                ? { reason: 'unsupported-worker-permission-preset' } : {}),
            },
          },
        })
      }
      expect(runStore.listTicketConfigs().length).toBe(configsBeforeRejection)
      expect(overrideTicket.execution.modelId).toBe('ticket-c')
      expect(runStore.getTicketModelSnapshot(overrideTicket.ticketId))
        .toMatchObject({ modelId: 'ticket-c', source: 'ticket_override' })

      const runLog = await call(origin, token, `/api/v1/tickets/${defaultTicket.ticketId}/run-log`)
      expect(runLog.status).toBe(200)
      const logBody = (await runLog.json()) as { readonly config?: { readonly modelId: string } }
      expect(logBody.config?.modelId).toBe('superagent-b')
      expect(logBody.config).toHaveProperty('permissionPreset', 'workspace-write')

      // Direct Chat moves to C: the next ticket still binds the SuperAgent default B.
      runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'ticket-c' })
      const afterChange = await create({})
      expect(afterChange.execution.modelId).toBe('superagent-b')
      expect(runStore.getTicketModelSnapshot(defaultTicket.ticketId)?.modelId).toBe('superagent-b')

      // Moving the SuperAgent default too leaves the already-created ticket's snapshot intact.
      const saveAgain = await call(origin, token, '/api/v1/settings/superagent-model', {
        method: 'PUT',
        body: JSON.stringify({ provider: 'workbuddy', modelId: 'ticket-c' }),
      })
      expect(saveAgain.status).toBe(200)
      const lastDetail = await call(origin, token, `/api/v1/tickets/${defaultTicket.ticketId}`)
      const lastBody = (await lastDetail.json()) as {
        readonly execution?: { readonly modelSnapshot?: Record<string, unknown> }
      }
      expect(lastBody.execution?.modelSnapshot).toStrictEqual(firstBody.execution?.modelSnapshot)
    } finally {
      runStore.close()
    }
  }, 60_000)
})
