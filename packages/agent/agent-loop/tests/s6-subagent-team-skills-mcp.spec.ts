import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import Loader from '@tzs/cordis-plugin-loader'
import AgentRegistry from '@tzs/agent'
import AgentLoop from '@tzs/agent-loop'
import AgentPresetRegistry from '@tzs/agent-preset-registry'
import TeamService, { type TeamTaskId } from '@tzs/agent-team'
import { HealthBoard } from '@tzs/core'
import LocalFileSystem from '@tzs/fs-local'
import LlmService, {
  createUserMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import * as LlmRetryModule from '@tzs/llm-retry'
import * as McpClientModule from '@tzs/mcp-client'
import McpServerManager from '@tzs/mcp-manager'
import { McpCredentialError, presetToMcpClientConfig, type McpPresetEntry } from '@tzs/mcp-presets'
import { McpResourceRuntime } from '@tzs/mcp-resources'
import SandboxPolicyService from '@tzs/sandbox-policy'
import SessionStore, { SessionId, SessionLogOffset } from '@tzs/session'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import SessionProjectionRegistry from '@tzs/session-projection'
import * as SkillFilesystemModule from '@tzs/skill-filesystem'
import SkillService, {
  GOLDFISH_ISOLATION_VIOLATED,
  GoldfishIsolationError,
  SkillRegistry,
} from '@tzs/skills'
import SubagentRuntime, {
  SubagentDepthError,
  dispatchGoldfishReview,
} from '@tzs/subagent'
import * as ForkInProcessModule from '@tzs/subagent-fork-in-process'
import * as SpawnInProcessModule from '@tzs/subagent-spawn-in-process'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import * as ToolAgentTeam from '@tzs/tool-agent-team'
import * as NativeExecutorModule from '@tzs/tool-executor-native'
import * as ToolSkill from '@tzs/tool-skill'
import * as ToolSubagent from '@tzs/tool-subagent'
import * as ToolSubagentControl from '@tzs/tool-subagent-control'
import { ToolRuntime, defineTool } from '@tzs/tools'
import WorkingDirectoryService from '@tzs/working-directory'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))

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

function registerDynamicScriptedProvider(
  ctx: Context,
  provider: string,
  modelId: string,
  responder: (req: LlmRequest, callIndex: number) => LlmStreamChunk[],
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
      const callIdx = index
      index += 1
      for (const chunk of responder(req, callIdx)) {
        yield chunk
      }
    },
  }
  ctx.llm.registerProvider(adapter)
  return { getCallCount: () => index, observed }
}

function flattenText(req: LlmRequest): string {
  return req.messages
    .map(m =>
      Array.isArray(m.content)
        ? m.content
            .map(part => (part.type === 'text' ? part.text : JSON.stringify(part)))
            .join('\n')
        : String(m.content),
    )
    .join('\n')
}

async function setupCoreContext(
  rootDir: string,
  cleanups: Array<() => Promise<void> | void>,
): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(LocalFileSystem, { cwd: rootDir })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SqlitePersistenceModule, {
    root: join(rootDir, 'sessions'),
    compression: 'none',
    listConcurrency: 2,
    frameEvents: 64,
  })
  await ctx.plugin(WorkingDirectoryService)
  await ctx.plugin(LlmService)
  await ctx.plugin(LlmRetryModule)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeExecutorModule)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: rootDir })
  await ctx.plugin(SkillService)
  await ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 6 })
  await ctx.plugin(SpawnInProcessModule, { providerName: 'spawn' })
  await ctx.plugin(ForkInProcessModule, { providerName: 'fork' })
  return ctx
}

describe('Slice S6: Subagent / Agent Team + Progressive Skills Injection + Real MCP Execution Loop', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('supports subagent presets, spawn vs fork history isolation, maxDepth enforcement, drainDescendants, and strict Goldfish review', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s6-subagent-'))
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const ctx = await setupCoreContext(tempRoot, cleanups)
    await ctx.plugin(AgentPresetRegistry, { default: 'default-agent' })
    const unregisterDefaultPreset = await ctx.agentPresets.register({
      id: 'default-agent',
      name: 'Default Agent',
      description: 'Default read/write engineering preset',
      plugins: [],
    })
    cleanups.push(() => unregisterDefaultPreset())
    const unregisterReadonlyPreset = await ctx.agentPresets.register({
      id: 'readonly-reviewer',
      name: 'Readonly Reviewer',
      description: 'Strict Goldfish review preset',
      plugins: [],
    })
    cleanups.push(() => unregisterReadonlyPreset())

    await ctx.plugin(ToolSubagentControl)
    await ctx.plugin(ToolSubagent, {
      provider: 'spawn',
      toolName: 'subagent',
      maxDepth: 1,
      agentPreset: 'readonly-reviewer',
      allowedAgentPresets: ['default-agent', 'readonly-reviewer'],
    })
    await ctx.plugin(ToolSubagent, {
      provider: 'fork',
      toolName: 'subagent_fork',
      maxDepth: 1,
    })

    ctx.tools.register(defineTool({
      name: 'write_file',
      description: 'Write file contents in writable contexts.',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'wrote file' }],
      },
      async execute() {
        return { ok: true }
      },
    }))
    ctx.tools.register(defineTool({
      name: 'read_file',
      description: 'Read file contents safely.',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { content: { type: 'string', required: true } },
        },
        render: (_args, v) => [{ type: 'text', text: String((v as { content: string }).content) }],
      },
      async execute(args) {
        return { content: `read:${args.path}` }
      },
    }))

    const observedPrompts: string[] = []
    registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-s6-model', (req) => {
      const text = flattenText(req)
      observedPrompts.push(text)

      if (text.includes('GOLDFISH_AUDIT_TASK')) {
        const toolNames = (req.tools ?? []).map(t => t.name)
        expect(toolNames).toContain('read_file')
        expect(toolNames).not.toContain('write_file')
        expect(text).not.toContain('PARENT_SECRET_HISTORY_TOKEN')
        expect(text).toContain('goldfish-spec-reviewer')
        return [
          { type: 'text-delta', text: 'Goldfish verdict: APPROVED (read-only, zero-history)' },
          { type: 'finish', finishReason: 'stop', usage: makeUsage(25, 10) },
        ]
      }

      if (text.includes('SPAWN_CHECK_TASK')) {
        expect(text).not.toContain('PARENT_SECRET_HISTORY_TOKEN')
        return [
          { type: 'text-delta', text: 'SPAWN_CHILD_OK' },
          { type: 'finish', finishReason: 'stop', usage: makeUsage(20, 8) },
        ]
      }

      if (text.includes('FORK_CHECK_TASK')) {
        expect(text).toContain('PARENT_SECRET_HISTORY_TOKEN')
        return [
          { type: 'text-delta', text: 'FORK_CHILD_OK' },
          { type: 'finish', finishReason: 'stop', usage: makeUsage(22, 8) },
        ]
      }

      return [
        { type: 'text-delta', text: 'PARENT_SECRET_HISTORY_TOKEN acknowledged.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(15, 6) },
      ]
    })

    const handle = await ctx.agents.create({
      sessionId: SessionId('sess-s6-parent-1'),
      meta: { cwd: tempRoot, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-s6-model' },
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Remember PARENT_SECRET_HISTORY_TOKEN for fork test.' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(handle.agent.session.seq).toBeGreaterThan(SessionLogOffset(0))

    const spawnRun = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: handle.agent,
      label: 'spawn-check',
      name: 'spawn-worker',
      agentPreset: 'readonly-reviewer',
      prompt: [{ type: 'text', text: 'Execute SPAWN_CHECK_TASK' }],
      delivery: 'caller',
      maxDepth: 1,
      signal: AbortSignal.timeout(10_000),
    })
    const spawnResult = await spawnRun.result
    expect(spawnResult.stopReason).toBe('completed')
    expect(JSON.stringify(spawnResult.output)).toContain('SPAWN_CHILD_OK')

    // Depth cap enforcement: maxDepth 0 rejects child depth 1 deterministically with SubagentDepthError
    await expect(
      ctx.subagents.startActivation({
        provider: 'spawn',
        parent: handle.agent,
        label: 'too-deep',
        prompt: [{ type: 'text', text: 'Should fail depth' }],
        delivery: 'caller',
        maxDepth: 0,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(SubagentDepthError)

    const forkRun = await ctx.subagents.startActivation({
      provider: 'fork',
      parent: handle.agent,
      label: 'fork-check',
      name: 'fork-worker',
      prompt: [{ type: 'text', text: 'Execute FORK_CHECK_TASK' }],
      delivery: 'caller',
      maxDepth: 1,
      signal: AbortSignal.timeout(10_000),
    })
    const forkResult = await forkRun.result
    expect(forkResult.stopReason).toBe('completed')
    expect(JSON.stringify(forkResult.output)).toContain('FORK_CHILD_OK')

    await expect(
      dispatchGoldfishReview(ctx, handle.agent, {
        provider: 'fork',
        persona: 'spec-reviewer',
        prompt: [{ type: 'text', text: 'invalid fork review' }],
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toMatchObject({ code: GOLDFISH_ISOLATION_VIOLATED })

    await expect(
      dispatchGoldfishReview(ctx, handle.agent, {
        provider: 'spawn',
        isolatedSubagent: false,
        prompt: [{ type: 'text', text: 'invalid non-isolated review' }],
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toBeInstanceOf(GoldfishIsolationError)

    await expect(
      dispatchGoldfishReview(ctx, handle.agent, {
        provider: 'spawn',
        readOnly: false,
        prompt: [{ type: 'text', text: 'invalid writable review' }],
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toBeInstanceOf(GoldfishIsolationError)

    const goldfishRun = await dispatchGoldfishReview(ctx, handle.agent, {
      provider: 'spawn',
      persona: 'goldfish-spec-reviewer',
      personaPrompt: 'Act strictly as goldfish-spec-reviewer without modifying workspace state.',
      prompt: [{ type: 'text', text: 'Run GOLDFISH_AUDIT_TASK against recent diff.' }],
      signal: AbortSignal.timeout(10_000),
    })
    const goldfishResult = await goldfishRun.result
    expect(goldfishResult.stopReason).toBe('completed')
    expect(JSON.stringify(goldfishResult.output)).toContain('Goldfish verdict: APPROVED')

    await ctx.subagents.drainDescendants([handle.agent])
    expect(observedPrompts.length).toBeGreaterThanOrEqual(4)
  })

  it('coordinates shared Agent Team task DAG dependencies and inter-agent messaging in ReactLoopAgent turns', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s6-team-'))
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const ctx = await setupCoreContext(tempRoot, cleanups)
    await ctx.plugin(TeamService, { maxTasks: 32, defaultEnabled: false })
    await ctx.plugin(ToolSubagentControl)
    await ctx.plugin(ToolSubagent, { provider: 'spawn', toolName: 'subagent', maxDepth: 1 })
    await ctx.plugin(ToolAgentTeam)

    let leadStep = 0
    let teammateStep = 0
    const taskIds = { a: '' as TeamTaskId, b: '' as TeamTaskId }

    registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-team-model', (req) => {
      const text = flattenText(req)
      if (text.includes('TEAMMATE_EXECUTE')) {
        teammateStep += 1
        if (teammateStep === 1) {
          const revA = ctx.agentTeams.getTask(leadHandle.agent, taskIds.a).revision
          return [
            { type: 'tool-call', id: 'tm-claim-a', name: 'team_task_update', arguments: JSON.stringify({ task_id: taskIds.a, expected_revision: revA, action: 'claim' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
          ]
        }
        if (teammateStep === 2) {
          const revA = ctx.agentTeams.getTask(leadHandle.agent, taskIds.a).revision
          return [
            { type: 'tool-call', id: 'tm-done-a', name: 'team_task_update', arguments: JSON.stringify({ task_id: taskIds.a, expected_revision: revA, action: 'complete' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
          ]
        }
        if (teammateStep === 3) {
          const revB = ctx.agentTeams.getTask(leadHandle.agent, taskIds.b).revision
          return [
            { type: 'tool-call', id: 'tm-claim-b', name: 'team_task_update', arguments: JSON.stringify({ task_id: taskIds.b, expected_revision: revB, action: 'claim' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
          ]
        }
        if (teammateStep === 4) {
          const revB = ctx.agentTeams.getTask(leadHandle.agent, taskIds.b).revision
          return [
            { type: 'tool-call', id: 'tm-done-b', name: 'team_task_update', arguments: JSON.stringify({ task_id: taskIds.b, expected_revision: revB, action: 'complete' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
          ]
        }
        if (teammateStep === 5) {
          return [
            { type: 'tool-call', id: 'tm-report', name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message: 'Both Task A and Task B completed.' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(15, 8) },
          ]
        }
        return [
          { type: 'text-delta', text: 'Teammate finished all DAG tasks.' },
          { type: 'finish', finishReason: 'stop', usage: makeUsage(15, 8) },
        ]
      }

      leadStep += 1
      if (leadStep === 1) {
        return [
          {
            type: 'tool-call',
            id: 'lead-create-a',
            name: 'team_task_create',
            arguments: JSON.stringify({ subject: 'Task A: schema design', description: 'Define schema', write_scopes: ['src/schema.ts'] }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      if (leadStep === 2) {
        const created = ctx.agentTeams.listTasks(leadHandle.agent)
        taskIds.a = created[0]!.id
        return [
          {
            type: 'tool-call',
            id: 'lead-create-b',
            name: 'team_task_create',
            arguments: JSON.stringify({ subject: 'Task B: implementation', description: 'Implement schema', blocked_by: [taskIds.a], write_scopes: ['src/impl.ts'] }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      return [
        { type: 'text-delta', text: 'Lead verified DAG creation.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(15, 8) },
      ]
    })

    const leadHandle = await ctx.agents.create({
      sessionId: SessionId('sess-s6-team-lead'),
      meta: { cwd: tempRoot, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-team-model' },
    })
    await ctx.agentTeams.setEnabled(leadHandle.agent, true)

    leadHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Create Task A and blocked Task B on the team board.' }],
      source: { kind: 'user' },
    }))
    await leadHandle.agent.whenIdle()

    const afterCreate = ctx.agentTeams.listTasks(leadHandle.agent)
    expect(afterCreate).toHaveLength(2)
    taskIds.a = afterCreate[0]!.id
    taskIds.b = afterCreate[1]!.id
    expect(afterCreate[0]!.ready).toBe(true)
    expect(afterCreate[1]!.ready).toBe(false)
    expect(afterCreate[1]!.blockedBy).toEqual([taskIds.a])

    const workerRun = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: leadHandle.agent,
      name: 'teammate-one',
      label: 'execute-team-dag',
      prompt: [{ type: 'text', text: `TEAMMATE_EXECUTE tasks ${taskIds.a} and ${taskIds.b}` }],
      delivery: 'caller',
      maxDepth: 1,
      signal: AbortSignal.timeout(10_000),
    })
    const workerRes = await workerRun.result
    expect(workerRes.stopReason).toBe('completed')
    await leadHandle.agent.whenIdle()

    const finalTasks = ctx.agentTeams.listTasks(leadHandle.agent)
    expect(finalTasks.map(t => t.status)).toEqual(['completed', 'completed'])
    await ctx.subagents.drainDescendants([leadHandle.agent])
  })

  it('progressively injects bundled EGM/MS/Thermos/CP skill summaries first and expands full instructions via tool-skill', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s6-skills-'))
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const bundledDirs = SkillFilesystemModule.resolveBundledSkillDirs(REPO_ROOT)
    expect(bundledDirs.length).toBeGreaterThanOrEqual(4)

    const presetRegistry = new SkillRegistry()
    const summary = presetRegistry.discover(join(REPO_ROOT, 'presets', 'skills'))
    expect(summary.skills).toBeGreaterThanOrEqual(20)
    expect(presetRegistry.listSkills().some(s => s.name === 'advisor')).toBe(true)
    expect(presetRegistry.listSkills().some(s => s.name === 'ralph-loop')).toBe(true)

    const ctx = await setupCoreContext(tempRoot, cleanups)
    await ctx.plugin(SkillFilesystemModule, {
      includeDefaultRoots: false,
      customSkillDirs: bundledDirs,
      watch: false,
    })
    await ctx.plugin(ToolSkill)

    const tddFull = await ctx.skills.get('tdd', { cwd: tempRoot })
    expect(tddFull).toBeDefined()
    const egmFull = await ctx.skills.get('egm-review', { cwd: tempRoot })
    expect(egmFull).toBeDefined()
    expect(egmFull!.invocation.modelInvocable).toBe(false)
    expect(egmFull!.invocation.userInvocable).toBe(true)
    const thermosFull = await ctx.skills.get('thermos', { cwd: tempRoot })
    expect(thermosFull).toBeDefined()
    expect(thermosFull!.invocation.modelInvocable).toBe(false)
    const tddBodyMarker = 'TDD is the red'
    const egmBodyMarker = '# Review, Validation & Automated Remediation'

    let step = 0
    const responderErrors: string[] = []
    let capturedStep1Prompt = ''
    let capturedStep2Prompt = ''
    let capturedStep3Prompt = ''
    registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-skill-model', (req) => {
      step += 1
      const renderedPrompt = flattenText(req)
      if (step === 1) {
        capturedStep1Prompt = renderedPrompt
        return [
          { type: 'tool-call', id: 'load-tdd', name: 'skill', arguments: JSON.stringify({ name: 'tdd' }) },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(30, 12) },
        ]
      }
      if (step === 2) {
        capturedStep2Prompt = renderedPrompt
        if (!renderedPrompt.includes(tddBodyMarker)) {
          responderErrors.push(`step2 missing tddBodyMarker: ${tddBodyMarker}`)
        }
        return [
          { type: 'text-delta', text: 'Loaded tdd skill successfully.' },
          { type: 'finish', finishReason: 'stop', usage: makeUsage(40, 12) },
        ]
      }
      capturedStep3Prompt = renderedPrompt
      if (!renderedPrompt.includes(egmBodyMarker)) {
        responderErrors.push(`step3 missing egmBodyMarker: ${egmBodyMarker}`)
      }
      return [
        { type: 'text-delta', text: 'User-invoked egm-review instructions received.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(45, 12) },
      ]
    })

    const agentHandle = await ctx.agents.create({
      sessionId: SessionId('sess-s6-skills'),
      meta: { cwd: tempRoot, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-skill-model' },
    })

    // Turn 1: model-facing progressive catalog summary -> skill({ name: 'tdd' }) expansion
    agentHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Use TDD workflow for this bug fix.' }],
      source: { kind: 'user' },
    }))
    await agentHandle.agent.whenIdle()
    expect(responderErrors).toEqual([])
    expect(capturedStep1Prompt).toContain('<available_skills>')
    expect(capturedStep1Prompt).toContain('tdd')
    expect(capturedStep1Prompt).toContain('advisor')
    expect(capturedStep1Prompt).toContain('ralph-loop')
    expect(capturedStep1Prompt).not.toContain('egm-review')
    expect(capturedStep1Prompt).not.toContain('thermos')
    expect(capturedStep1Prompt).not.toContain(tddFull!.content)
    expect(capturedStep2Prompt).toContain('skill_content')
    expect(capturedStep2Prompt).toContain('<skill_instructions>')
    expect(capturedStep2Prompt).toContain(tddBodyMarker)
    expect(step).toBe(2)

    // Turn 2: user-explicit /egm-review invocation injects disable-model-invocation skill instructions
    agentHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '/egm-review inspect design doc' }],
      source: { kind: 'user' },
    }))
    await agentHandle.agent.whenIdle()
    expect(responderErrors).toEqual([])
    expect(capturedStep3Prompt).toContain('<skill_content name="egm-review">')
    expect(capturedStep3Prompt).toContain(egmBodyMarker)
    expect(step).toBe(3)
  })

  it('connects a real stdio MCP server, bridges @tzs/mcp-presets with secret redaction, and executes mcp__* tools in ReactLoopAgent', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s6-mcp-'))
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const board = new HealthBoard()
    const secretPreset: McpPresetEntry = {
      id: 'demo-bridge',
      displayName: 'Demo Bridge',
      description: 'Demo preset using credential placeholder',
      version: '1.0.0',
      category: 'dev',
      tags: ['test'],
      hasMcpConfig: true,
      availability: 'configured',
      requiredCredentials: ['DEMO_SECRET'],
      servers: {
        demo: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { API_TOKEN: '${credentials:DEMO_SECRET}' },
        },
      },
      license: { spdx: 'MIT', summary: 'MIT test preset', licenseFile: true, serviceTosIndependent: true },
      sourcePath: 'presets/mcp/catalog.json',
    }
    const secretVal = 'super-secret-mcp-token-xyz'
    const bridged = await presetToMcpClientConfig(
      secretPreset,
      'demo',
      key => (key === 'DEMO_SECRET' ? secretVal : undefined),
      { cwd: tempRoot, healthBoard: board },
    )
    expect(bridged.trackedSecrets).toEqual([secretVal])
    expect(bridged.config.transport).toBe('stdio')
    if (bridged.config.transport === 'stdio') {
      expect(bridged.config.env?.API_TOKEN).toBe(secretVal)
    }

    await expect(
      presetToMcpClientConfig(secretPreset, 'demo', () => undefined, { healthBoard: board }),
    ).rejects.toThrow(McpCredentialError)
    const entry = board.get('mcp:demo-bridge')
    expect(entry?.status).toBe('degraded')
    expect(entry?.detail).not.toContain(secretVal)

    const serverScript = join(tempRoot, 'mcp-calc-server.mjs')
    writeFileSync(serverScript, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.id === null) return;
  let result;
  if (msg.method === 'initialize') {
    result = {
      protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'local-calc-mcp', version: '1.0.0' },
    };
  } else if (msg.method === 'tools/list') {
    result = {
      tools: [{
        name: 'echo_sum',
        description: 'Add two numbers and return their sum.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
          },
          required: ['a', 'b'],
        },
      }],
    };
  } else if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    const sum = Number(args.a) + Number(args.b);
    result = { content: [{ type: 'text', text: String(sum) }] };
  } else {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`, 'utf8')

    expect(typeof McpClientModule.McpClientHost).toBe('function')

    const ctx = await setupCoreContext(tempRoot, cleanups)
    await ctx.plugin(McpResourceRuntime)
    await ctx.plugin(McpServerManager, {
      servers: {
        broken_mcp: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(1)'],
          cwd: tempRoot,
          enabled: true,
          startupTimeoutMs: 2_000,
          toolCallTimeoutMs: 2_000,
          closeTimeoutMs: 1_000,
          reconnect: { enabled: false, initialDelayMs: 50, maxDelayMs: 50, maxAttempts: 1 },
        },
        local_calc: {
          transport: 'stdio',
          command: process.execPath,
          args: [serverScript],
          cwd: tempRoot,
          enabled: true,
          startupTimeoutMs: 10_000,
          toolCallTimeoutMs: 10_000,
          closeTimeoutMs: 3_000,
        },
      },
    })

    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (ctx.tools.get('mcp__local_calc__echo_sum') !== undefined) break
      await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
    }
    expect(ctx.tools.get('mcp__local_calc__echo_sum')).toBeDefined()

    let turnStep = 0
    registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-mcp-model', (req) => {
      turnStep += 1
      const rendered = flattenText(req)
      if (turnStep === 1) {
        const names = (req.tools ?? []).map(t => t.name)
        expect(names).toContain('mcp__local_calc__echo_sum')
        return [
          { type: 'tool-call', id: 'mcp-sum-1', name: 'mcp__local_calc__echo_sum', arguments: JSON.stringify({ a: 17, b: 25 }) },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(25, 10) },
        ]
      }
      expect(rendered).toContain('42')
      return [
        { type: 'text-delta', text: 'MCP sum computed: 42' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(30, 10) },
      ]
    })

    const agentHandle = await ctx.agents.create({
      sessionId: SessionId('sess-s6-mcp'),
      meta: { cwd: tempRoot, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-mcp-model' },
    })

    agentHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Use mcp__local_calc__echo_sum to compute 17 + 25.' }],
      source: { kind: 'user' },
    }))
    await agentHandle.agent.whenIdle()
    expect(turnStep).toBe(2)
  })
})
