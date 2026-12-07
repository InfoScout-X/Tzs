import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  startHost,
  type DirectSessionDetailView,
  type McpServerConfigView,
  type RunningHost,
  type UserPreferencesView,
} from '@tzs/api'
import type { LlmRequest, LlmStreamChunk, ModelDescriptor } from '@tzs/llm'
import { AgentRunStore, type CodingAgentLlmPort } from '@tzs/worker-runtime'
import { DirectChatService } from '../src/direct-chat.ts'
import { createDesktopWorkbench } from '../src/workbench.ts'

const FAKE_MODEL: ModelDescriptor = {
  id: 'hy4-preview',
  provider: 'workbuddy',
  displayName: 'hy4-preview',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  vision: true,
  isFree: true,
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
    mode: 'none',
    accounting: 'inclusive',
    perAccountIsolated: false,
  },
  pricing: { kind: 'free' },
  quirks: {
    disallowDeveloperRole: false,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: false,
  },
}

interface S11Harness {
  readonly tmpDir: string
  readonly stateDir: string
  readonly workspaceDir: string
  readonly host: RunningHost
  readonly directChat: DirectChatService
  readonly runStore: AgentRunStore
  readonly cleanup: () => Promise<void>
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 12_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (predicate(value)) return value
    } catch (err) {
      lastError = err
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  throw lastError instanceof Error ? lastError : new Error('Timed out waiting for condition')
}

async function apiJson<T>(
  host: RunningHost,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${host.ready.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${host.ready.token}`,
      'x-tzs-request': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  const data = (text.length > 0 ? JSON.parse(text) : {}) as T
  return { status: res.status, data }
}

async function createS11Harness(
  onLlmTurn: (request: LlmRequest, turnIndex: number) => AsyncIterable<LlmStreamChunk>,
): Promise<S11Harness> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'tzs-s11-'))
  const stateDir = join(tmpDir, 'state')
  const spillDir = join(tmpDir, 'spill')
  const workspaceDir = join(tmpDir, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(spillDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
  const workbench = createDesktopWorkbench({ stateDir, runStore })

  let turnCount = 0
  const fakeLlm: CodingAgentLlmPort = {
    listProviders: () => [{ id: 'workbuddy' }],
    listModels: filter => filter?.provider === undefined || filter.provider === FAKE_MODEL.provider
      ? [FAKE_MODEL] : [],
    resolveModel: (provider, modelId) =>
      provider === 'workbuddy' && modelId === 'hy4-preview' ? FAKE_MODEL : undefined,
    stream: (_provider, request) => {
      turnCount += 1
      return onLlmTurn(request, turnCount)
    },
  }

  const directChat = new DirectChatService({
    stateDir,
    spillDir,
    runStore,
    llm: fakeLlm,
    approvalTimeoutMs: 15_000,
  })

  const host = await startHost({
    stateDirectory: stateDir,
    spillDirectory: spillDir,
    workbench,
    directChat: directChat.port,
    listen: { port: 0 },
  })

  return {
    tmpDir,
    stateDir,
    workspaceDir,
    host,
    directChat,
    runStore,
    cleanup: async () => {
      await directChat.dispose()
      await host.shutdown()
      runStore.close()
      rmSync(tmpDir, { recursive: true, force: true })
    },
  }
}

describe('Slice S11 Dual-Mode Preferences, MCP Servers CRUD, and Golden Sample J', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists Domain C dual-mode preferences and MCP Server configs without touching Domain B orchestrator.sqlite', async () => {
    const h = await createS11Harness(async function* () {
      yield { type: 'finish', finishReason: 'stop' }
    })
    cleanups.push(h.cleanup)

    const defPrefs = await apiJson<{ preferences: UserPreferencesView }>(h.host, 'GET', '/api/v1/preferences')
    expect(defPrefs.status).toBe(200)
    expect(defPrefs.data.preferences.defaultMode).toBe('direct-chat')
    expect(defPrefs.data.preferences.defaultPermissionPreset).toBe('workspace-write')

    const updated = await apiJson<{ preferences: UserPreferencesView }>(h.host, 'PUT', '/api/v1/preferences', {
      defaultMode: 'superagent',
      lastActiveMode: 'superagent',
      defaultPermissionPreset: 'auto-review',
      theme: 'dark',
      locale: 'en',
    })
    expect(updated.status).toBe(200)
    expect(updated.data.preferences).toEqual({
      defaultMode: 'superagent',
      lastActiveMode: 'superagent',
      defaultPermissionPreset: 'auto-review',
      theme: 'dark',
      locale: 'en',
    })

    const badPref = await apiJson<unknown>(h.host, 'PUT', '/api/v1/preferences', {
      defaultMode: 'invalid-mode',
    })
    expect(badPref.status).toBe(400)

    // MCP Servers CRUD
    const stdioCreate = await apiJson<McpServerConfigView>(h.host, 'POST', '/api/v1/mcp/servers', {
      name: 'filesystem-local',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      enabled: true,
    })
    expect(stdioCreate.status).toBe(201)
    expect(stdioCreate.data.name).toBe('filesystem-local')

    const httpCreate = await apiJson<McpServerConfigView>(h.host, 'POST', '/api/v1/mcp/servers', {
      name: 'docs-remote',
      transport: 'streamable-http',
      url: 'https://127.0.0.1:9443/mcp',
    })
    expect(httpCreate.status).toBe(201)

    const badMcp = await apiJson<unknown>(h.host, 'POST', '/api/v1/mcp/servers', {
      name: 'bad server name!',
      transport: 'stdio',
    })
    expect(badMcp.status).toBe(400)

    const listMcp = await apiJson<{ items: McpServerConfigView[] }>(h.host, 'GET', '/api/v1/mcp/servers')
    expect(listMcp.status).toBe(200)
    expect(listMcp.data.items).toHaveLength(2)

    const delMcp = await apiJson<{ deleted: true }>(h.host, 'DELETE', '/api/v1/mcp/servers/docs-remote')
    expect(delMcp.status).toBe(200)
    expect(delMcp.data.deleted).toBe(true)

    // Verify Domain B orchestrator.sqlite untouched
    const db = new DatabaseSync(join(h.stateDir, 'orchestrator.sqlite'))
    try {
      const triggerCount = db.prepare('SELECT COUNT(*) AS c FROM trigger').get() as { c: number }
      const ticketCount = db.prepare('SELECT COUNT(*) AS c FROM ticket').get() as { c: number }
      expect(triggerCount.c).toBe(0)
      expect(ticketCount.c).toBe(0)
    } finally {
      db.close()
    }
  })

  it('Golden Sample J: switches Direct Chat <-> SuperAgent concurrently with zero turn interruption and strict Domain A/B isolation', async () => {
    const h = await createS11Harness(async function* (_req, turnIdx) {
      if (turnIdx === 1) {
        yield {
          type: 'tool-call',
          id: 'cmd-j-1',
          name: 'run_command',
          arguments: JSON.stringify({ command: 'echo GOLDEN_SAMPLE_J' }),
        }
        yield { type: 'finish', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'Direct Chat resumed cleanly after SuperAgent switch.' }
      yield { type: 'finish', finishReason: 'stop' }
    })
    cleanups.push(h.cleanup)

    // 1. Start a Direct Chat turn paused at awaiting_approval
    const dc = await apiJson<DirectSessionDetailView>(h.host, 'POST', '/api/v1/sessions', {
      workspaceDir: h.workspaceDir,
      permissionPreset: 'workspace-write',
    })
    expect(dc.status).toBe(201)
    expect(dc.data).toMatchObject({ provider: FAKE_MODEL.provider, modelId: FAKE_MODEL.id })
    const sid = dc.data.sessionId

    const msg = await apiJson<{ accepted: true }>(
      h.host,
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sid)}/messages`,
      { text: 'Execute echo command', delivery: 'prompt' },
    )
    expect(msg.status).toBe(202)

    const paused = await pollUntil(
      async () =>
        (await apiJson<DirectSessionDetailView>(h.host, 'GET', `/api/v1/sessions/${encodeURIComponent(sid)}`)).data,
      (d) => d.turnState === 'awaiting_approval' && d.pendingApprovals.length === 1,
    )

    // 2. Switch UI mode to SuperAgent and intake a SuperAgent trigger
    const switchToSa = await apiJson<{ preferences: UserPreferencesView }>(h.host, 'PUT', '/api/v1/preferences', {
      lastActiveMode: 'superagent',
    })
    expect(switchToSa.status).toBe(200)
    expect(switchToSa.data.preferences.lastActiveMode).toBe('superagent')

    const triggerRes = await apiJson<{ ticketId?: string }>(h.host, 'POST', '/api/v1/triggers', {
      source: 'local',
      thread: 'golden-j-thread',
      externalId: 'golden-j-1',
      text: 'SuperAgent isolated task from Golden Sample J',
    })
    expect(triggerRes.status).toBe(202)

    const ticketsRes = await apiJson<{ items: Array<{ ticketId: string }> }>(h.host, 'GET', '/api/v1/tickets')
    expect(ticketsRes.status).toBe(200)
    expect(ticketsRes.data.items).toHaveLength(1)

    // 3. Switch back to Direct Chat; mid-flight Direct Chat turn MUST remain untouched and finish after approval
    const switchToDc = await apiJson<{ preferences: UserPreferencesView }>(h.host, 'PUT', '/api/v1/preferences', {
      lastActiveMode: 'direct-chat',
    })
    expect(switchToDc.status).toBe(200)

    const stillPaused = await apiJson<DirectSessionDetailView>(
      h.host,
      'GET',
      `/api/v1/sessions/${encodeURIComponent(sid)}`,
    )
    expect(stillPaused.data.turnState).toBe('awaiting_approval')
    expect(stillPaused.data.pendingApprovals).toHaveLength(1)

    const approve = await apiJson<{ outcome: string }>(
      h.host,
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sid)}/approvals/${encodeURIComponent(paused.pendingApprovals[0]!.approvalId)}`,
      { outcome: 'approve-once' },
    )
    expect(approve.status).toBe(200)

    const finished = await pollUntil(
      async () =>
        (await apiJson<DirectSessionDetailView>(h.host, 'GET', `/api/v1/sessions/${encodeURIComponent(sid)}`)).data,
      (d) => d.turnState === 'idle' && d.events.some((e) => e.kind === 'turn-finished'),
    )
    expect(finished.ownerKind).toBe('direct')

    // 4. Verify strict Domain A / Domain B boundary in SQLite
    const db = new DatabaseSync(join(h.stateDir, 'orchestrator.sqlite'))
    try {
      const triggerCount = db.prepare('SELECT COUNT(*) AS c FROM trigger').get() as { c: number }
      const ticketCount = db.prepare('SELECT COUNT(*) AS c FROM ticket').get() as { c: number }
      expect(triggerCount.c).toBe(1)
      expect(ticketCount.c).toBe(1)
    } finally {
      db.close()
    }
  })
})
