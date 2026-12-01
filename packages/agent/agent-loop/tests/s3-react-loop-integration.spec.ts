import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import AgentRegistry from '@tzs/agent'
import AgentLoop, { ContextForgeCalibratorBridge } from '@tzs/agent-loop'
import AgentDefaultModelConfig from '@tzs/agent-default-model'
import { AmeMemoryStore, formatContextSnippet, type MemorySearchable } from '@tzs/ame-memory'
import { SelectionLedger, TokenCalibrator, estimateMessageTokens, estimateMessagesTokens, planModelContextBudget } from '@tzs/context-forge'
import BasicCompactionEngine from '@tzs/compaction-basic'
import LlmService, {
  LlmAdapter,
  LlmError,
  createSystemMessage,
  createUserMessage,
  resolveDualSourceModelSelection,
  type GenerateOptions,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
  type StreamChunk,
} from '@tzs/llm'
import * as LlmRetryModule from '@tzs/llm-retry'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@tzs/session'
import SessionProjectionRegistry from '@tzs/session-projection'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import { ToolRuntime, defineTool } from '@tzs/tools'
import * as NativeExecutorModule from '@tzs/tool-executor-native'

function makeDescriptor(
  provider: string,
  id: string,
  overrides: Partial<ModelDescriptor> = {},
): ModelDescriptor {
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
    pricing: {
      kind: 'free',
    },
    quirks: {
      disallowDeveloperRole: false,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
    ...overrides,
  }
}

async function setupLoopStack(rootDir: string, options: { compactionAuto?: boolean; ledger?: SelectionLedger } = {}) {
  const ctx = new Context()
  const calibrator = new TokenCalibrator()
  ctx.provide('contextForge', { calibrator, ...options.ledger && { ledger: options.ledger } })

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
  await ctx.plugin(NativeExecutorModule)
  await ctx.plugin(LlmService)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRetryModule)
  await ctx.plugin(BasicCompactionEngine, { auto: options.compactionAuto ?? false })
  await ctx.plugin(AgentLoop, { maxParallelToolCalls: 2, agents: [] })

  return { ctx, calibrator }
}

describe('Slice S3: Unified ReactLoopAgent + Tool Pipeline + ContextForge / AME / Dual-Source LLM', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('executes multi-step native tool calls through bridged LlmProviderAdapter, recalls AME memory non-destructively, persists Session v4 ownerKind=direct, and calibrates TokenCalibrator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s3-loop-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const ame = new AmeMemoryStore(join(dir, 'ame.sqlite'))
    cleanups.push(() => ame.close())
    const scopedMemory = ame.applyOperation({
      opType: 'create',
      candidate: {
        type: 'fact',
        scope: 'workspace:demo',
        excerpt: 'Production deployment uses SQLite WAL journaling mode for concurrency',
        evidenceRefs: [{ sessionId: 'sess-prior', seqRange: [0, 1] }],
      },
      actor: 'consolidator',
      reason: 'Seed deployment WAL convention',
    })
    ame.applyOperation({
      opType: 'conflict',
      memoryId: scopedMemory.entry.id,
      expectedVersion: scopedMemory.entry.version,
      actor: 'consolidator',
      reason: 'Exercise a disputed fact',
    })
    for (const scope of ['workspace:other', 'session:other']) {
      ame.applyOperation({
        opType: 'create',
        candidate: {
          type: 'fact', scope,
          excerpt: `Unauthorized ${scope} journaling concurrency policy`,
          evidenceRefs: [{ sessionId: 'unauthorized-evidence', seqRange: [0, 1] }],
        },
        actor: 'consolidator',
        reason: 'Seed unrelated recall',
      })
    }

    const ledger = new SelectionLedger()
    cleanups.push(() => ledger.close())
    const { ctx, calibrator } = await setupLoopStack(dir, { ledger })
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('ameMemory', ame)
    let canRecall = true
    ctx.provide('ameScopes', () => canRecall ? ['workspace:demo', 'session:sess-s3-direct-1'] : [])

    const observedRequests: LlmRequest[] = []
    let turnCall = 0
    const workbuddyMock: LlmProviderAdapter = {
      id: 'workbuddy',
      displayName: 'WorkBuddy CN',
      routes: ['workbuddy'],
      listModels: () => [makeDescriptor('workbuddy', 'hy4flash')],
      resolveModel: id => (id === 'hy4flash' ? makeDescriptor('workbuddy', 'hy4flash') : undefined),
      complete: async () => {
        throw new Error('unused')
      },
      async * stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
        observedRequests.push(req)
        turnCall += 1
        if (turnCall === 1) {
          canRecall = false
          yield { type: 'reasoning-delta', text: 'Need to inspect WAL setting via lookup_config tool.' }
          yield {
            type: 'tool-call',
            id: 'call-wal-1',
            name: 'lookup_config',
            arguments: JSON.stringify({ key: 'journal_mode' }),
          }
          yield {
            type: 'finish',
            finishReason: 'tool-calls',
            usage: {
              inputTokens: 120,
              outputTokens: 35,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 10,
              totalPromptTokens: 120,
              totalTokens: 155,
            },
          }
          return
        }
        yield { type: 'text-delta', text: 'Confirmed: SQLite WAL journaling mode is active.' }
        yield {
          type: 'finish',
          finishReason: 'stop',
          usage: {
            inputTokens: 180,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalPromptTokens: 180,
            totalTokens: 200,
          },
        }
      },
    }
    ctx.llm.registerProvider(workbuddyMock)

    ctx.tools.register(
      defineTool({
        name: 'lookup_config',
        description: 'Look up runtime configuration values',
        parameters: {
          key: { type: 'string', description: 'Config key', required: true },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              key: { type: 'string', required: true },
              value: { type: 'string', required: true },
            },
            additionalProperties: false,
          },
          render: (_args, val) => [{ type: 'text', text: `${val.key}=${val.value}` }],
        },
        async execute(args) {
          return { key: args.key, value: 'WAL' }
        },
      }),
    )

    const sessionId = SessionId('sess-s3-direct-1')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { ownerKind: 'direct' },
      agentOptions: { provider: 'workbuddy', model: 'hy4flash' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Check journaling concurrency policy via lookup_config' }],
        source: { kind: 'user' },
      }),
    )
    await handle.agent.whenIdle()

    expect(turnCall).toBe(2)
    expect(observedRequests).toHaveLength(2)
    expect(ledger.queryBySession(sessionId)).toHaveLength(2)
    expect(observedRequests[1]!.messages.map(message => message.role)).toContain('tool')

    // Verify AME memory recall reached the model via runtime context
    const serializedFirst = JSON.stringify(observedRequests[0]!.messages)
    expect(serializedFirst).toContain('Production deployment uses SQLite WAL journaling mode')
    expect(serializedFirst).toContain('CONFLICTED')
    expect(serializedFirst).not.toContain('Unauthorized')
    expect(serializedFirst).not.toContain('unauthorized-evidence')
    expect(JSON.stringify(observedRequests[1]!.messages)).not.toContain('Production deployment uses SQLite WAL journaling mode')
    const memoryCandidates = ledger.queryBySession(sessionId).flatMap(row =>
      row.candidates.filter(candidate => candidate.category === 'memory'),
    )
    expect(memoryCandidates.length).toBeGreaterThan(0)

    // Verify ContextForge TokenCalibrator recorded live prompt usage empirically
    const allStats = calibrator.getAllStats()
    const totalSamples = allStats.ascii.sampleCount + allStats.cjk.sampleCount + allStats.json.sampleCount
    expect(totalSamples).toBeGreaterThanOrEqual(2)

    // Verify Session v4 persistence kept ownerKind='direct', tool/result, and final assistant message
    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    cleanups.push(() => reader.close())
    const log = await reader.read(SessionLogOffset(0))
    expect(reader.header.ownerKind).toBe('direct')
    expect(log.events.some(e => e.type === 'tool/result')).toBe(true)
    expect(
      log.events.some(
        e =>
          e.type === 'assistant/message'
          && JSON.stringify(e.data.message.content).includes('Confirmed: SQLite WAL journaling mode is active'),
      ),
    ).toBe(true)
  })

  it.each([1024, 400])('F-2 reserves %i AME tokens from anchors despite oversized history', budget => {
    const ctx = new Context()
    const ledger = new SelectionLedger()
    cleanups.push(() => ledger.close())
    ctx.provide('contextForge', { calibrator: new TokenCalibrator(), ledger })
    const bridge = new ContextForgeCalibratorBridge(ctx)
    const model = makeDescriptor('workbuddy', 'recall-boundary')
    const session = Session.create(SessionId('f2-recall-boundary'))
    const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const query = 'Find journaling policy for this project'
    const current = user(query)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', current, { surfaceOp: 'append' })
    const scopes = ['workspace:trusted', `session:${session.id}`]
    const seen: Parameters<MemorySearchable['search']>[0][] = []
    const item = (memoryId: string, tokens: number, status: 'active' | 'conflicted' | 'archived' = 'active') => {
      const prefix = `Long-term memory: ${formatContextSnippet(memoryId, 'fact', status === 'archived' ? 'active' : status, 1, '')}`
      const framing = estimateMessageTokens({ role: 'user', content: '' })
      const excerpt = 'x'.repeat(4 * (tokens - framing) - prefix.length)
      expect(estimateMessageTokens({ role: 'user', content: prefix + excerpt })).toBe(tokens)
      return { memoryId, type: 'fact' as const, status, version: 1, excerpt, evidenceRefs: [], createdAt: new Date().toISOString() }
    }
    ctx.provide('ameScopes', () => scopes)
    ctx.provide('ameMemory', {
      search(params) {
        seen.push(params)
        return {
          items: params.q === 'journaling' ? [item('archived', 100, 'archived'), item('over', budget + 1),
            item('exact', budget, 'conflicted'), item('extra', 100)] : [],
        }
      },
    })
    const ceiling = planModelContextBudget(model).totalBudget
    const required = estimateMessageTokens({ role: 'user', content: query })
    const system = 's'.repeat(4 * (ceiling - required - budget - estimateMessageTokens({ role: 'system', content: '' })))
    const request = { provider: model.provider, model: model.id, sessionId: session.id, system,
      messages: [user('obsolete '.repeat(1000)), current] }
    const outbound = bridge.assembleOutboundContext(request, model, session)
    expect(seen[0]?.q).toBe(query)
    expect(seen.some(call => call.q === 'journaling')).toBe(true)
    expect(seen.every(call => call.scopes === scopes)).toBe(true)
    const formatted = JSON.stringify(outbound.messages)
    expect(formatted).toContain('memory:exact')
    expect(formatted).toContain('CONFLICTED')
    expect(formatted).not.toMatch(/memory:(archived|extra|over)|obsolete/)
    const row = ledger.queryBySession(session.id)[0]!
    expect(row.candidates.filter(candidate => candidate.category === 'memory')
      .map(({ id, calibratedTokens }) => ({ id, calibratedTokens })))
      .toEqual([{ id: 'memory:exact:v1', calibratedTokens: budget }])
    expect(row.selectedIds).toContain('memory:exact:v1')
  })

  it('F-1 keeps a prompt that fits, excludes complete old turns over budget, and refuses unsendable anchors', () => {
    const ctx = new Context()
    const ledger = new SelectionLedger()
    cleanups.push(() => ledger.close())
    ctx.provide('contextForge', { calibrator: new TokenCalibrator(), ledger })
    const bridge = new ContextForgeCalibratorBridge(ctx)
    const model = makeDescriptor('workbuddy', 'boundary', {
      contextWindow: 1024,
      maxOutputTokens: 128,
      wireOverheadTokens: 16,
    })
    const sessionId = SessionId('s18-f1-boundary')
    const system = createSystemMessage('System instructions')
    const current = createUserMessage({ content: [{ type: 'text', text: 'Current request' }], source: { kind: 'user' } })
    const old = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const budget = planModelContextBudget(model).totalBudget
    const anchors = estimateMessagesTokens([
      { role: 'system', content: 'System instructions' },
      { role: 'user', content: 'Current request' },
      { role: 'user', content: '' },
    ])
    const exact = old('a'.repeat(4 * (budget - anchors)))
    const request = { provider: model.provider, model: model.id, sessionId, messages: [system, exact, current] }
    expect(bridge.assembleOutboundContext(request, model).messages).toEqual(request.messages)
    const oversized = old('a'.repeat(4 * (budget - anchors + 1)))
    expect(bridge.assembleOutboundContext({ ...request, messages: [system, oversized, current] }, model).messages)
      .toEqual([system, current])
    expect(ledger.replaySession(sessionId)).toHaveLength(2)
    const unsendable = old('a'.repeat(4 * (budget + 1)))
    expect(() => bridge.assembleOutboundContext({ ...request, messages: [system, unsendable] }, model)).toThrow()
    expect(ledger.replaySession(sessionId)).toHaveLength(2)
  })

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
    'does not calibrate a request with invalid input usage %s',
    (inputTokens) => {
      const ctx = new Context()
      const calibrator = new TokenCalibrator()
      ctx.provide('contextForge', { calibrator })
      const bridge = new ContextForgeCalibratorBridge(ctx)
      const request = { provider: 'test', model: 'test', messages: [createSystemMessage('Test budget')] }
      bridge.observeAssistantUsage(request, inputTokens === undefined ? undefined : { inputTokens, outputTokens: 1 })
      expect(calibrator.getStats('ascii').sampleCount).toBe(0)
    },
  )

  it('enforces §7.3 dual-source fallback priority across WorkBuddy CN, WorkBuddy Global, and Our-Free-Model and retries transient RATE_LIMIT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s3-dual-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const { ctx } = await setupLoopStack(dir)
    cleanups.push(() => ctx.fiber.dispose())

    const disposeWbCn = ctx.llm.registerProvider({
      id: 'workbuddy',
      displayName: 'WorkBuddy CN',
      routes: ['workbuddy'],
      listModels: () => [
        makeDescriptor('workbuddy', 'glm-5'),
        makeDescriptor('workbuddy', 'hy4flash'),
      ],
      resolveModel: id => makeDescriptor('workbuddy', id),
      complete: async req => ({
        model: req.model,
        provider: 'workbuddy',
        content: [{ type: 'text', text: 'ok' }],
        text: 'ok',
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 10,
          totalTokens: 12,
        },
      }),
    })
    const disposeWbGlobal = ctx.llm.registerProvider({
      id: 'workbuddy-global',
      displayName: 'WorkBuddy Global',
      routes: ['workbuddy-global'],
      listModels: () => [makeDescriptor('workbuddy-global', 'hy4-preview')],
      resolveModel: id => makeDescriptor('workbuddy-global', id),
      complete: async req => ({
        model: req.model,
        provider: 'workbuddy-global',
        content: [{ type: 'text', text: 'ok-global' }],
        text: 'ok-global',
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 10,
          totalTokens: 12,
        },
      }),
    })
    ctx.llm.registerProvider({
      id: 'our-free-model',
      displayName: 'Our-Free-Model',
      routes: ['our-free-model'],
      listModels: () => [makeDescriptor('our-free-model', 'ofm-chat-free')],
      resolveModel: id => makeDescriptor('our-free-model', id),
      complete: async req => ({
        model: req.model,
        provider: 'our-free-model',
        content: [{ type: 'text', text: 'ok-ofm' }],
        text: 'ok-ofm',
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 10,
          totalTokens: 12,
        },
      }),
    })

    // Priority verification: WorkBuddy CN hy4flash -> WorkBuddy Global hy4-preview -> Our-Free-Model
    expect(await resolveDualSourceModelSelection(ctx.llm)).toEqual({
      provider: 'workbuddy',
      model: 'hy4flash',
    })
    disposeWbCn()
    expect(await resolveDualSourceModelSelection(ctx.llm)).toEqual({
      provider: 'workbuddy-global',
      model: 'hy4-preview',
    })
    disposeWbGlobal()
    expect(await resolveDualSourceModelSelection(ctx.llm)).toEqual({
      provider: 'our-free-model',
      model: 'ofm-chat-free',
    })

    // Verify AgentDefaultModelConfig.resolveSelection falls back cleanly when configured provider is absent
    await ctx.plugin(AgentDefaultModelConfig, {
      provider: 'unregistered-provider',
      model: 'missing-model',
    })
    expect(await ctx.agentDefaultModel.resolveSelection()).toEqual({
      provider: 'our-free-model',
      model: 'ofm-chat-free',
    })

    // Verify LlmRetry recovers automatically on transient RATE_LIMIT error
    let attempts = 0
    class FlakyRetryAdapter extends LlmAdapter {
      override providerInfo(provider: string) {
        return { id: provider, name: 'Flaky Provider' }
      }
      override providerRetryPolicy() {
        return {
          mode: 'normal' as const,
          maxRetries: 2,
          retryableCodes: ['RATE_LIMIT' as const],
          initialDelayMs: 5,
          maxDelayMs: 10,
          jitterRatio: 0,
        }
      }
      override async * stream(_opts: GenerateOptions): AsyncIterable<StreamChunk> {
        attempts += 1
        if (attempts === 1) {
          throw new LlmError('Rate limit hit', 'RATE_LIMIT', { status: 429 })
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Recovered after rate limit.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Recovered after rate limit.' } }
        yield { type: 'usage', usage: { inputTokens: 15, outputTokens: 6 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['flaky'], new FlakyRetryAdapter())

    const retryHandle = await ctx.agents.create({
      sessionId: SessionId('sess-s3-retry'),
      meta: { ownerKind: 'direct' },
      agentOptions: { provider: 'flaky', model: 'm1' },
    })
    cleanups.push(() => retryHandle.dispose())

    retryHandle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Hello after retry' }],
        source: { kind: 'user' },
      }),
    )
    await retryHandle.agent.whenIdle()
    expect(attempts).toBe(2)
    const retryText = JSON.stringify(retryHandle.agent.session.deriveMessages())
    expect(retryText).toContain('Recovered after rate limit.')
  })

  it('supports abort cancellation with interrupted partial message settlement and BasicCompactionEngine checkpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s3-abort-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const { ctx } = await setupLoopStack(dir)
    cleanups.push(() => ctx.fiber.dispose())

    let streamStartedResolve: (() => void) | undefined
    const streamStarted = new Promise<void>((resolve) => {
      streamStartedResolve = resolve
    })

    class SlowAbortAdapter extends LlmAdapter {
      override providerInfo(provider: string) {
        return { id: provider, name: 'Slow Provider' }
      }
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Partial output before cancel' }
        streamStartedResolve?.()
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve()
            return
          }
          options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    }
    ctx.llm.registerAdapter(['slow'], new SlowAbortAdapter())

    const handle = await ctx.agents.create({
      sessionId: SessionId('sess-s3-abort'),
      meta: { ownerKind: 'direct' },
      agentOptions: { provider: 'slow', model: 'slow-1' },
    })
    cleanups.push(() => handle.dispose())

    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Start slow generation' }],
        source: { kind: 'user' },
      }),
    )
    await streamStarted
    handle.agent.cancel({ kind: 'user' })
    await handle.agent.whenIdle()

    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(SessionId('sess-s3-abort'), 'read')
    cleanups.push(() => reader.close())
    const log = await reader.read(SessionLogOffset(0))
    const endEvent = [...log.events].reverse().find(e => e.type === 'turn/end')
    expect(endEvent?.type).toBe('turn/end')
    if (endEvent?.type === 'turn/end') {
      expect(endEvent.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    }
    expect(
      log.events.some(
        e => e.type === 'assistant/message' && e.data.interrupted === true,
      ),
    ).toBe(true)

    // Verify BasicCompactionEngine summarizes a multi-turn session into a compact-checkpoint node
    ctx.llm.registerProvider({
      id: 'workbuddy',
      displayName: 'WorkBuddy CN',
      routes: ['workbuddy'],
      listModels: () => [makeDescriptor('workbuddy', 'hy4flash')],
      resolveModel: id => makeDescriptor('workbuddy', id),
      complete: async () => ({
        model: 'hy4flash',
        provider: 'workbuddy',
        content: [{
          type: 'text',
          text: reqSummaryText(),
        }],
        text: reqSummaryText(),
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 100,
          totalTokens: 130,
        },
      }),
    })

    const compactHandle = await ctx.agents.create({
      sessionId: SessionId('sess-s3-compact'),
      meta: { ownerKind: 'direct' },
      agentOptions: { provider: 'workbuddy', model: 'hy4flash' },
    })
    cleanups.push(() => compactHandle.dispose())

    for (let turn = 1; turn <= 3; turn += 1) {
      compactHandle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: `Turn ${String(turn)}: detailed log item `.repeat(20) }],
          source: { kind: 'user' },
        }),
      )
      await compactHandle.agent.whenIdle()
    }
    const controller = new AbortController()
    const compacted = await ctx.compaction.compactNow(compactHandle.agent, controller.signal)
    expect(compacted).not.toBeNull()
    expect(compacted?.shadowedSeqs.length).toBeGreaterThan(0)
  })
})

function reqSummaryText(): string {
  return 'Compacted summary: turns 1-2 discussed detailed log items cleanly.'
}
