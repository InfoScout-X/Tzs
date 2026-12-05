import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startHost, type RunningHost } from '@tzs/api'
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

    // Direct Chat default = A; SuperAgent default = B.
    runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'direct-a' })
    runStore.setSuperAgentDefaultLlmConfig({ provider: 'workbuddy', modelId: 'superagent-b' })

    const host = await startHost({
      stateDirectory: stateDir,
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
      expect(defaultTicket.execution).toMatchObject({ provider: 'workbuddy', modelId: 'superagent-b' })
      const defaultSnapshot = runStore.getTicketModelSnapshot(defaultTicket.ticketId)
      expect(defaultSnapshot).toMatchObject({ modelId: 'superagent-b', source: 'superagent_default' })

      const overrideTicket = await create({ provider: 'workbuddy', modelId: 'ticket-c' })
      expect(overrideTicket.execution.modelId).toBe('ticket-c')
      expect(runStore.getTicketModelSnapshot(overrideTicket.ticketId))
        .toMatchObject({ modelId: 'ticket-c', source: 'ticket_override' })

      const runLog = await call(origin, token, `/api/v1/tickets/${defaultTicket.ticketId}/run-log`)
      expect(runLog.status).toBe(200)
      const logBody = (await runLog.json()) as { readonly config?: { readonly modelId: string } }
      expect(logBody.config?.modelId).toBe('superagent-b')

      // Direct Chat moves to C: the next ticket still binds the SuperAgent default B.
      runStore.setDefaultLlmConfig({ provider: 'workbuddy', modelId: 'ticket-c' })
      const afterChange = await create({})
      expect(afterChange.execution.modelId).toBe('superagent-b')
      expect(runStore.getTicketModelSnapshot(defaultTicket.ticketId)?.modelId).toBe('superagent-b')
    } finally {
      runStore.close()
    }
  }, 60_000)
})
