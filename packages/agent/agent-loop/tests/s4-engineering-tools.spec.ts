import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import AgentRegistry from '@tzs/agent'
import AgentLoop from '@tzs/agent-loop'
import LocalAttachmentStore from '@tzs/attachment-local'
import CommandRuntime from '@tzs/commands'
import BasicCompactionEngine from '@tzs/compaction-basic'
import { TokenCalibrator } from '@tzs/context-forge'
import LocalFileSystem from '@tzs/fs-local'
import * as FsObservationPolicy from '@tzs/fs-observation-policy'
import GoalService from '@tzs/goal'
import * as ToolGoal from '@tzs/tool-goal'
import LocalJobRegistry from '@tzs/jobs-local'
import * as ToolJobs from '@tzs/tool-jobs'
import LlmService, {
  createUserMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import * as LlmRetryModule from '@tzs/llm-retry'
import PlanModeController from '@tzs/plan-mode'
import PwshLocalExecutor from '@tzs/pwsh-local'
import * as ToolPwsh from '@tzs/tool-pwsh'
import SandboxPolicyService from '@tzs/sandbox-policy'
import ScheduleService from '@tzs/schedule'
import * as ToolSchedule from '@tzs/tool-schedule'
import SessionStore, { SessionId, SessionLogOffset } from '@tzs/session'
import SessionProjectionRegistry from '@tzs/session-projection'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import { ShellEnvRegistry } from '@tzs/shell-env'
import LocalSpillStore from '@tzs/spill-local'
import * as SpillPolicy from '@tzs/spill-policy'
import Storage from '@tzs/storage'
import * as StorageDomain from '@tzs/storage-domain'
import * as StorageSqlite from '@tzs/storage-sqlite'
import LocalSubprocessRuntime from '@tzs/subprocess-local'
import SystemPrompt from '@tzs/system-prompt'
import TerminalSessionService from '@tzs/terminal'
import * as TerminalBash from '@tzs/terminal-bash'
import * as ToolCallTimeoutPolicy from '@tzs/tool-call-timeout-policy'
import * as ToolFs from '@tzs/tool-fs'
import * as ToolFsSearch from '@tzs/tool-fs-search'
import * as ToolTodo from '@tzs/tool-todo'
import * as ToolWeb from '@tzs/tool-web'
import TokenMeter from '@tzs/token-meter'
import { ToolRuntime } from '@tzs/tools'
import * as NativeExecutorModule from '@tzs/tool-executor-native'
import UserQuestionService from '@tzs/user-questions'
import WebRuntime from '@tzs/web'
import * as WebFetchHttp from '@tzs/web-fetch-http'
import WorkingDirectoryService from '@tzs/working-directory'

function makeDescriptor(provider: string, id: string): ModelDescriptor {
  return {
    id,
    provider,
    displayName: `${provider}/${id}`,
    wire: 'openai-chat',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    vision: false,
    isFree: true,
    wireOverheadTokens: 512,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
    caching: {
      mode: 'implicit-prefix',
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
}

function makeUsage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalPromptTokens: inputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

function registerScriptedProvider(
  ctx: Context,
  provider: string,
  modelId: string,
  steps: ReadonlyArray<(req: LlmRequest) => LlmStreamChunk[]>,
): { getCallCount: () => number; observed: LlmRequest[] } {
  let index = 0
  const observed: LlmRequest[] = []
  const descriptor = makeDescriptor(provider, modelId)
  const adapter: LlmProviderAdapter = {
    id: provider,
    displayName: `Scripted (${provider})`,
    routes: [provider],
    listModels: () => [descriptor],
    resolveModel: id => (id === modelId ? descriptor : undefined),
    complete: async () => {
      throw new Error('unused')
    },
    async * stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      observed.push(req)
      const fn = steps[index]
      index += 1
      if (!fn) {
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'finish', finishReason: 'stop', usage: makeUsage(20, 5) }
        return
      }
      for (const chunk of fn(req)) {
        yield chunk
      }
    },
  }
  ctx.llm.registerProvider(adapter)
  return { getCallCount: () => index, observed }
}

async function bootCoreLoop(rootDir: string, workDir: string) {
  const ctx = new Context()
  ctx.provide('contextForge', { calibrator: new TokenCalibrator() })

  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SqlitePersistenceModule, {
    root: join(rootDir, 'sessions'),
    compression: 'none',
    listConcurrency: 2,
    frameEvents: 64,
  })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ToolCallTimeoutPolicy)
  await ctx.plugin(NativeExecutorModule)
  await ctx.plugin(LlmService)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRetryModule)
  await ctx.plugin(BasicCompactionEngine, { auto: false })
  await ctx.plugin(AgentLoop, { maxParallelToolCalls: 2, agents: [] })
  await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: workDir })
  await ctx.plugin(LocalFileSystem, { cwd: workDir })
  await ctx.plugin(WorkingDirectoryService)
  return ctx
}

describe('Slice S4: Full Engineering Tool Surface integrated into ReactLoopAgent', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('executes FS write/read/edit, ripgrep glob/grep, observation policy, and spill-policy into spill-local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s4-fs-'))
    const workDir = join(dir, 'workspace')
    const spillDir = join(dir, 'spill')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(spillDir, { recursive: true })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const ctx = await bootCoreLoop(dir, workDir)
    cleanups.push(() => ctx.fiber.dispose())

    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSpillStore, { root: spillDir })
    await ctx.plugin(SpillPolicy, { maxInlineTokens: 120 })
    await ctx.plugin(FsObservationPolicy)
    await ctx.plugin(ToolFs)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })

    // Pre-seed a large file (> 600 tokens) to exercise spill-policy inline budget + spill/ persistence
    const longLines = Array.from({ length: 120 }, (_, i) => `line-${i}: tzs_spill_marker_${i} padding content to exceed inline budget cleanly`)
    writeFileSync(join(workDir, 'large.txt'), longLines.join('\n'), 'utf8')

    const callTool = (id: string, name: string, input: Record<string, unknown>): LlmStreamChunk[] => [
      { type: 'tool-call', id, name, arguments: JSON.stringify(input) },
      { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(80, 25) },
    ]

    const driver = registerScriptedProvider(ctx, 'mock-fs', 'fs-1', [
      () => callTool('c1', 'write', { file_path: join(workDir, 'notes.ts'), content: 'export const mode = "alpha"\n' }),
      () => callTool('c2', 'edit', { file_path: join(workDir, 'notes.ts'), old_string: '"alpha"', new_string: '"beta"' }),
      () => callTool('c3', 'glob', { pattern: '**/*.ts', path: workDir }),
      () => callTool('c4', 'grep', { pattern: 'beta', path: workDir }),
      () => callTool('c5', 'read', { file_path: join(workDir, 'large.txt') }),
      () => callTool('c6', 'grep', { pattern: 'tzs_spill_marker', path: join(workDir, 'large.txt') }),
      () => [
        { type: 'text-delta', text: 'FS pipeline verified.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(150, 10) },
      ],
    ])

    const sessionId = SessionId('sess-s4-fs')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir, ownerKind: 'direct' },
      agentOptions: { provider: 'mock-fs', model: 'fs-1' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run write, edit, glob, grep, read, and spilled grep' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(driver.getCallCount()).toBe(7)
    expect(readFileSync(join(workDir, 'notes.ts'), 'utf8')).toBe('export const mode = "beta"\n')

    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    cleanups.push(() => reader.close())
    const log = await reader.read(SessionLogOffset(0))
    const toolResults = log.events.filter(e => e.type === 'tool/result')
    expect(toolResults).toHaveLength(6)
    expect(toolResults.every(r => !r.data.message.isError)).toBe(true)

    const globText = JSON.stringify(toolResults[2]!.data.message.content)
    const grepText = JSON.stringify(toolResults[3]!.data.message.content)
    const spillGrepText = JSON.stringify(toolResults[5]!.data.message.content)
    expect(globText).toContain('notes.ts')
    expect(grepText).toContain('notes.ts')
    expect(spillGrepText).toContain('Full formatted result stored at:')
  })

  it('executes local pwsh commands with ShellEnv scrubbing, mounts Jobs registry, and initializes TerminalBash PTY backend', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s4-shell-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const ctx = await bootCoreLoop(dir, workDir)
    cleanups.push(() => ctx.fiber.dispose())

    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ShellEnvRegistry, { dshHome: join(dir, 'tzs-home') })
    await ctx.plugin(PwshLocalExecutor, { cwd: workDir })
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolPwsh)
    await ctx.plugin(ToolJobs)
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(TerminalBash, { shellDialect: 'pwsh' })

    const driver = registerScriptedProvider(ctx, 'mock-shell', 'sh-1', [
      () => [
        {
          type: 'tool-call',
          id: 'pwsh-1',
          name: 'pwsh',
          arguments: JSON.stringify({
            command: 'Write-Output "S4-PWSH-OK:$env:DSH_SHELL"',
            description: 'Echo shell env flag in PowerShell',
          }),
        },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(60, 20) },
      ],
      () => [
        { type: 'text-delta', text: 'Shell output confirmed.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(90, 10) },
      ],
    ])

    const sessionId = SessionId('sess-s4-shell')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir, ownerKind: 'direct' },
      agentOptions: { provider: 'mock-shell', model: 'sh-1' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run pwsh echo test' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(driver.getCallCount()).toBe(2)
    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    cleanups.push(() => reader.close())
    const log = await reader.read(SessionLogOffset(0))
    const pwshResult = log.events.find(e => e.type === 'tool/result')
    expect(pwshResult?.type).toBe('tool/result')
    if (pwshResult?.type === 'tool/result') {
      expect(pwshResult.data.message.isError).toBe(false)
      expect(JSON.stringify(pwshResult.data.message.content)).toContain('S4-PWSH-OK:1')
    }

    expect(ctx.get('terminals')).toBeDefined()
    expect(ctx.get('jobs')).toBeDefined()
  })

  it('fetches local HTTP HTML via web-fetch-http + turndown and executes web_search provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s4-web-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><h1>Tzs Web OK</h1><p>Converted markdown paragraph.</p></body></html>')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const port = (server.address() as AddressInfo).port
    const targetUrl = `http://127.0.0.1:${port}/page`

    const ctx = await bootCoreLoop(dir, workDir)
    cleanups.push(() => ctx.fiber.dispose())

    await ctx.plugin(WebRuntime)
    await ctx.plugin(WebFetchHttp)
    await ctx.plugin(ToolWeb)

    ctx.web.registerSearchProvider({
      id: 'local-test-search',
      title: 'Local Test Search',
      available: () => true,
      async search(req) {
        return {
          sources: [{
            title: `Match for ${req.query}`,
            url: targetUrl,
            snippet: 'Local integration search result.',
          }],
          truncated: false,
        }
      },
    })

    const driver = registerScriptedProvider(ctx, 'mock-web', 'web-1', [
      () => [
        { type: 'tool-call', id: 'wf-1', name: 'web_fetch', arguments: JSON.stringify({ url: targetUrl }) },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(50, 20) },
      ],
      () => [
        { type: 'tool-call', id: 'ws-1', name: 'web_search', arguments: JSON.stringify({ queries: ['tzs spec'] }) },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(80, 20) },
      ],
      () => [
        { type: 'text-delta', text: 'Web tools verified.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(100, 10) },
      ],
    ])

    const sessionId = SessionId('sess-s4-web')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir, ownerKind: 'direct' },
      agentOptions: { provider: 'mock-web', model: 'web-1' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Fetch and search local endpoint' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(driver.getCallCount()).toBe(3)
    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    cleanups.push(() => reader.close())
    const log = await reader.read(SessionLogOffset(0))
    const results = log.events.filter(e => e.type === 'tool/result')
    expect(results).toHaveLength(2)
    expect(JSON.stringify(results[0]!.data.message.content)).toContain('Tzs Web OK')
    expect(JSON.stringify(results[0]!.data.message.content)).toContain('Converted markdown paragraph.')
    expect(JSON.stringify(results[1]!.data.message.content)).toContain('Match for tzs spec')
  })

  it('drives PlanMode (/plan + exit_plan_mode), TodoWrite, Goal lifecycle, SQLite Schedule tasks, and LocalAttachmentStore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s4-orch-tools-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const ctx = await bootCoreLoop(dir, workDir)
    cleanups.push(() => ctx.fiber.dispose())

    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: join(dir, 'storage.sqlite') })
    await ctx.plugin(StorageDomain, { backend: 'sqlite' })
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(PlanModeController, { section: 'Produce a structured # Plan before executing.' })
    await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
    await ctx.plugin(GoalService)
    await ctx.plugin(ToolGoal)
    await ctx.plugin(ScheduleService)
    await ctx.plugin(ToolSchedule)
    await ctx.plugin(LocalAttachmentStore, { dshHome: join(dir, 'tzs-home') })

    // Auto-approve plan reviews sent through ctx.userQuestions
    ctx.on('user-questions/request', async (request) => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [q.options?.[0]?.label ?? 'Approve'],
      })),
    }))

    const driver = registerScriptedProvider(ctx, 'mock-workflow', 'wf-1', [
      () => [
        {
          type: 'tool-call',
          id: 'plan-exit-1',
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# S4 Verification Plan\n\n- Step 1: Track todo\n' }),
        },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(80, 25) },
      ],
      () => [
        {
          type: 'tool-call',
          id: 'todo-1',
          name: 'todo_write',
          arguments: JSON.stringify({
            todos: [
              { content: 'Verify plan mode transition', status: 'completed' },
              { content: 'Create scheduled reminder and goal', status: 'in_progress' },
            ],
          }),
        },
        {
          type: 'tool-call',
          id: 'goal-1',
          name: 'create_goal',
          arguments: JSON.stringify({ objective: 'Finish S4 verification suite', max_goal_rounds: 3 }),
        },
        {
          type: 'tool-call',
          id: 'sched-1',
          name: 'schedule_create',
          arguments: JSON.stringify({
            title: 'Hourly Sync',
            prompt: 'Check build status',
            rrule: 'DTSTART:20990101T000000Z\nRRULE:FREQ=HOURLY;INTERVAL=1',
            target: 'this_session',
          }),
        },
        { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(120, 45) },
      ],
      () => [
        { type: 'text-delta', text: 'Plan, todo, goal, and schedule recorded.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(160, 12) },
      ],
    ])

    const sessionId = SessionId('sess-s4-plan')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir, ownerKind: 'direct' },
      agentOptions: { provider: 'mock-workflow', model: 'wf-1' },
    })
    cleanups.push(() => handle.dispose())

    const cmdOutcome = await ctx.commands.execute(handle.agent, '/plan', [], new AbortController().signal)
    expect(cmdOutcome?.result.kind).toBe('success')

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Present the plan then track todo, goal, and schedule' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(driver.getCallCount()).toBe(3)
    expect(ctx.planMode.get(handle.agent).active).toBe(false)
    expect(ctx.goals.get(handle.agent)?.objective).toBe('Finish S4 verification suite')

    const listedSchedules = await ctx.schedule.list({})
    expect(listedSchedules.items.some(t => t.title === 'Hourly Sync')).toBe(true)

    const attStore = ctx.get('attachments')!
    const saved = await attStore.saveFile({
      data: new TextEncoder().encode('tzs-attachment-payload'),
      name: 'notes.txt',
    })
    const chunks: Uint8Array[] = []
    for await (const c of attStore.readFileStream(saved)) chunks.push(c)
    expect(Buffer.concat(chunks).toString('utf8')).toBe('tzs-attachment-payload')
  })
})
