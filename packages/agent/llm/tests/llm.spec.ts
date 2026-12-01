/**
 * Comprehensive unit and integration tests for `@tzs/llm`.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import {
  BoundedMap,
  CredentialVault,
  CredentialVaultError,
  DsmlStreamBuffer,
  LlmRegistry,
  LlmRegistryError,
  LlmService,
  classifyLlmError,
  computeModelContextProfile,
  estimateUsageCostUsd,
  normalizeMessagesForModel,
  normalizeReasoningEffort,
  normalizeToolChoiceForModel,
  normalizeUsage,
  redactCredentialDiagnostics,
  validateAccountId,
  type LlmCompletionResult,
  type LlmMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type LlmToolDefinition,
  type ModelDescriptor,
} from '../src/index.ts'

function makeModel(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: overrides.id ?? 'test-model-v1',
    provider: overrides.provider ?? 'workbuddy',
    displayName: overrides.displayName ?? 'Test Model V1',
    wire: overrides.wire ?? 'openai-chat',
    contextWindow: overrides.contextWindow ?? 128_000,
    maxOutputTokens: overrides.maxOutputTokens ?? 8_192,
    vision: overrides.vision ?? true,
    wireOverheadTokens: overrides.wireOverheadTokens ?? 1_000,
    reasoning: overrides.reasoning ?? {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
    caching: overrides.caching ?? {
      mode: 'implicit-prefix',
      accounting: 'inclusive',
      perAccountIsolated: true,
    },
    pricing: overrides.pricing ?? {
      kind: 'free',
      inputPerTokenUsd: null,
      outputPerTokenUsd: null,
    },
    quirks: overrides.quirks ?? {
      disallowDeveloperRole: true,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: true,
    },
    ...(overrides.lane === undefined ? {} : { lane: overrides.lane }),
    ...(overrides.modelIdentity === undefined ? {} : { modelIdentity: overrides.modelIdentity }),
    ...(overrides.realServingCeiling === undefined ? {} : { realServingCeiling: overrides.realServingCeiling }),
    ...(overrides.isFree === undefined ? {} : { isFree: overrides.isFree }),
    ...(overrides.isHidden === undefined ? {} : { isHidden: overrides.isHidden }),
    ...(overrides.regionSensitive === undefined ? {} : { regionSensitive: overrides.regionSensitive }),
  }
}

describe('computeModelContextProfile', () => {
  it('uses realServingCeiling, wireOverheadTokens, and alwaysThinkingFactor', () => {
    const model = makeModel({
      id: 'glm-5.3-always-think',
      provider: 'zcode',
      contextWindow: 200_000,
      realServingCeiling: 128_000,
      maxOutputTokens: 16_384,
      wireOverheadTokens: 1_000,
      reasoning: {
        supported: true,
        canDisable: false,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        dialect: 'reasoning_effort',
        alwaysThinkingFactor: 2,
      },
      caching: {
        mode: 'explicit-breakpoints',
        accounting: 'disjoint',
        perAccountIsolated: true,
        maxSystemBlocks: 3,
      },
      quirks: {
        disallowDeveloperRole: true,
        requireSystemHead: false,
        disallowToolChoiceNone: false,
        singleRequestThrottleTokens: 60_000,
        dsmlRecovery: false,
        requiresStreamIncludeUsage: true,
      },
    })

    const profile = computeModelContextProfile(model)
    expect(profile.effectiveContextWindow).toBe(128_000)
    expect(profile.wireOverheadTokens).toBe(1_000)
    expect(profile.reservedOutputTokens).toBe(32_768)
    // (128_000 - 1_000 - 32_768) * 0.9 = 84_808.8 -> 84_808
    expect(profile.safeInputBudget).toBe(84_808)
    expect(profile.compactionTriggerTokens).toBe(Math.floor(84_808 * 0.8))
    expect(profile.compactionEffort).toBe('low')
    expect(profile.maxSystemBlocks).toBe(3)
    expect(profile.singleRequestThrottleTokens).toBe(60_000)
    expect(profile.preservePrefixStability).toBe(true)
  })

  it('safely clamps output reserve for tiny 32K always-thinking models like jev-1.13-free', () => {
    const tinyFree = makeModel({
      id: 'jev-1.13-free',
      provider: 'our-free-model',
      lane: 'opencode-free',
      contextWindow: 32_768,
      maxOutputTokens: 16_384,
      wireOverheadTokens: 4_500,
      reasoning: {
        supported: true,
        canDisable: false,
        efforts: ['minimal', 'low', 'medium', 'high'],
        defaultEffort: 'medium',
        dialect: 'reasoning_effort',
        alwaysThinkingFactor: 2,
      },
      caching: {
        mode: 'implicit-prefix',
        accounting: 'disjoint',
        perAccountIsolated: false,
        unstableCache: true,
      },
    })

    const profile = computeModelContextProfile(tinyFree)
    expect(profile.effectiveContextWindow).toBe(32_768)
    expect(profile.reservedOutputTokens).toBeLessThan(32_768 - 4_500)
    expect(profile.safeInputBudget).toBeGreaterThan(10_000)
    expect(profile.compactionTriggerTokens).toBeGreaterThan(0)
    expect(profile.compactionTriggerTokens).toBeLessThan(profile.safeInputBudget)
    expect(profile.compactionEffort).toBe('minimal')
    expect(profile.preservePrefixStability).toBe(false)
  })

  it('uses off compaction effort when reasoning can be disabled or is unsupported', () => {
    const disableable = makeModel()
    expect(computeModelContextProfile(disableable).compactionEffort).toBe('off')

    const noReasoning = makeModel({
      reasoning: {
        supported: false,
        canDisable: true,
        efforts: ['off'],
        defaultEffort: 'off',
        dialect: 'none',
        alwaysThinkingFactor: 1,
      },
    })
    expect(computeModelContextProfile(noReasoning).compactionEffort).toBe('off')
  })
})

describe('normalizeMessagesForModel', () => {
  it('folds developer role to system when disallowDeveloperRole is true and prepends system head when required', () => {
    const model = makeModel({
      quirks: {
        disallowDeveloperRole: true,
        requireSystemHead: true,
        disallowToolChoiceNone: false,
        dsmlRecovery: false,
        requiresStreamIncludeUsage: true,
      },
    })

    const normalized = normalizeMessagesForModel(
      [
        { role: 'user', content: 'Hello' },
        { role: 'developer', content: 'Follow policy A' },
      ],
      model,
    )

    expect(normalized[0]?.role).toBe('system')
    expect(normalized[1]?.role).toBe('user')
    expect(normalized[2]?.role).toBe('system')
    expect(normalized[2]?.content).toBe('Follow policy A')
  })

  it('drops unsigned foreign reasoning parts while preserving same-model and signed reasoning parts', () => {
    const model = makeModel({
      id: 'glm-5.3',
      provider: 'zcode',
      modelIdentity: 'glm',
    })

    const messages: LlmMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'foreign deepseek thought',
            originProvider: 'deepseek',
            originModel: 'deepseek-r1',
          },
          {
            type: 'reasoning',
            text: 'same provider different model thought',
            originProvider: 'zcode',
            originModel: 'glm-4.5',
          },
          {
            type: 'reasoning',
            text: 'signed foreign thought',
            originProvider: 'other',
            originModel: 'other-v1',
            signed: true,
            signature: 'sig_abc',
          },
          {
            type: 'reasoning',
            text: 'same model thought',
            originProvider: 'glm',
            originModel: 'glm-5.3',
          },
          { type: 'text', text: 'Final answer' },
        ],
      },
    ]

    const normalized = normalizeMessagesForModel(messages, model)
    const parts = normalized[0]?.content
    expect(Array.isArray(parts)).toBe(true)
    if (Array.isArray(parts)) {
      const reasoningTexts = parts
        .filter(part => part.type === 'reasoning')
        .map(part => part.text)
      expect(reasoningTexts).toEqual(['signed foreign thought', 'same model thought'])
      expect(parts.some(part => part.type === 'text' && part.text === 'Final answer')).toBe(true)
    }
  })

  it('repairs dangling tool calls with synthetic error results and drops orphan tool results', () => {
    const model = makeModel()
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Check files' },
      { role: 'tool', toolCallId: 'orphan-early', content: 'stray output' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.ts"}' },
          { type: 'tool-call', id: 'call-2', name: 'read_file', arguments: '{"path":"b.ts"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'read_file', content: 'file a contents' },
      { role: 'tool', toolCallId: 'orphan-mid', content: 'unmatched output' },
      { role: 'user', content: 'Continue' },
    ]

    const normalized = normalizeMessagesForModel(messages, model)
    const rolesAndIds = normalized.map(m => `${m.role}:${m.toolCallId ?? ''}`)
    expect(rolesAndIds).toEqual([
      'user:',
      'assistant:',
      'tool:call-1',
      'tool:call-2',
      'user:',
    ])
    const synthetic = normalized[3]
    expect(synthetic?.role).toBe('tool')
    expect(Array.isArray(synthetic?.content)).toBe(true)
    if (Array.isArray(synthetic?.content)) {
      const part = synthetic.content[0]
      expect(part?.type).toBe('tool-result')
      if (part?.type === 'tool-result') {
        expect(part.isError).toBe(true)
        expect(part.toolCallId).toBe('call-2')
      }
    }
  })

  it('lifts inline image blocks from tool results into a follow-up user turn on OpenAI wires', () => {
    const openaiModel = makeModel({ wire: 'openai-chat' })
    const messages: LlmMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'call-img', name: 'screenshot', arguments: '{}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call-img',
        name: 'screenshot',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-img',
            name: 'screenshot',
            content: [
              { type: 'text', text: 'Captured screen' },
              { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
            ],
          },
        ],
      },
    ]

    const normalized = normalizeMessagesForModel(messages, openaiModel)
    expect(normalized.map(m => m.role)).toEqual(['assistant', 'tool', 'user'])
    const liftedUser = normalized[2]
    expect(Array.isArray(liftedUser?.content)).toBe(true)
    if (Array.isArray(liftedUser?.content)) {
      expect(liftedUser.content.some(p => p.type === 'image' && p.mimeType === 'image/png')).toBe(true)
    }

    // messages-v1 keeps inline tool-result images in place.
    const messagesV1 = makeModel({ wire: 'messages-v1' })
    const keptInline = normalizeMessagesForModel(messages, messagesV1)
    expect(keptInline.map(m => m.role)).toEqual(['assistant', 'tool'])
  })

  it('enforces ZCode maxSystemBlocks=3 by preserving leading pinned blocks and merging excess blocks into slot 2', () => {
    const zcodeModel = makeModel({
      id: 'glm-5.3',
      provider: 'zcode',
      caching: {
        mode: 'explicit-breakpoints',
        accounting: 'disjoint',
        perAccountIsolated: true,
        maxSystemBlocks: 3,
      },
    })

    const messages: LlmMessage[] = [
      { role: 'system', content: 'Pinned core system prompt', pinned: true },
      { role: 'system', content: 'Pinned tool schemas block', pinned: true },
      { role: 'system', content: 'Dynamic workspace context' },
      { role: 'developer', content: 'Injected memory summary' },
      { role: 'system', content: 'Extra skill instructions' },
      { role: 'user', content: 'Solve task' },
    ]

    const normalized = normalizeMessagesForModel(messages, zcodeModel)
    const systemMsgs = normalized.filter(m => m.role === 'system')
    expect(systemMsgs).toHaveLength(3)
    expect(systemMsgs[0]?.content).toBe('Pinned core system prompt')
    expect(systemMsgs[1]?.content).toBe('Pinned tool schemas block')
    expect(systemMsgs[2]?.content).toBe(
      'Dynamic workspace context\n\nInjected memory summary\n\nExtra skill instructions',
    )
    expect(normalized[normalized.length - 1]?.role).toBe('user')
  })
})

describe('normalizeReasoningEffort', () => {
  it('handles all 7 dialects deterministically', () => {
    const cases: {
      readonly dialect: ModelDescriptor['reasoning']['dialect']
      readonly canDisable: boolean
      readonly requested: 'off' | 'low' | 'medium' | 'high' | 'max'
      readonly expectedEffort: string
      readonly expectedPayload: Record<string, unknown>
    }[] = [
      {
        dialect: 'none',
        canDisable: true,
        requested: 'high',
        expectedEffort: 'off',
        expectedPayload: {},
      },
      {
        dialect: 'reasoning_effort',
        canDisable: true,
        requested: 'high',
        expectedEffort: 'high',
        expectedPayload: { reasoning_effort: 'high' },
      },
      {
        dialect: 'output_config',
        canDisable: true,
        requested: 'max',
        expectedEffort: 'max',
        expectedPayload: { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } },
      },
      {
        dialect: 'reasoning_object',
        canDisable: true,
        requested: 'medium',
        expectedEffort: 'medium',
        expectedPayload: { reasoning: { effort: 'medium' } },
      },
      {
        dialect: 'token_ladder',
        canDisable: true,
        requested: 'low',
        expectedEffort: 'low',
        expectedPayload: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      },
      {
        dialect: 'qoder_effort',
        canDisable: false,
        requested: 'off',
        expectedEffort: 'low',
        expectedPayload: { enable_thinking: true, effort: 'low' },
      },
      {
        dialect: 'trae_effort',
        canDisable: true,
        requested: 'high',
        expectedEffort: 'high',
        expectedPayload: { thinking_mode: 'enabled', thinking_effort: 'high' },
      },
    ]

    for (const c of cases) {
      const model = makeModel({
        maxOutputTokens: 16_384,
        reasoning: {
          supported: c.dialect !== 'none',
          canDisable: c.canDisable,
          efforts: c.canDisable ? ['off', 'low', 'medium', 'high', 'max'] : ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          dialect: c.dialect,
          alwaysThinkingFactor: c.canDisable ? 1 : 2,
        },
      })
      const result = normalizeReasoningEffort(c.requested, model)
      expect(result.effort).toBe(c.expectedEffort)
      expect(result.wirePayload).toEqual(c.expectedPayload)
    }
  })

  it('never sends off or disabled payloads to canDisable=false models during chat, compaction, or title turns', () => {
    const alwaysThinkModels = [
      makeModel({
        id: 'mimo-v2.6-flash-free',
        provider: 'our-free-model',
        reasoning: {
          supported: true,
          canDisable: false,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          dialect: 'reasoning_effort',
          alwaysThinkingFactor: 2,
        },
      }),
      makeModel({
        id: 'smodel',
        provider: 'our-free-model',
        wire: 'qoder-sse',
        reasoning: {
          supported: true,
          canDisable: false,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          dialect: 'qoder_effort',
          alwaysThinkingFactor: 2,
        },
      }),
    ]

    for (const model of alwaysThinkModels) {
      expect(normalizeReasoningEffort('off', model, 'chat').effort).toBe('low')
      expect(normalizeReasoningEffort(undefined, model, 'compaction').effort).toBe('low')
      expect(normalizeReasoningEffort(undefined, model, 'title').effort).toBe('low')
      expect(normalizeReasoningEffort('off', model, 'compaction').wirePayload).not.toEqual({
        reasoning_effort: 'none',
      })
      expect(normalizeReasoningEffort('off', model, 'compaction').wirePayload).not.toEqual({
        enable_thinking: false,
      })
    }
  })
})

describe('normalizeToolChoiceForModel', () => {
  const sampleTools: readonly LlmToolDefinition[] = [
    {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ]

  it('drops tools on none and strips toolChoice when disallowToolChoiceNone is true', () => {
    const opencodeFree = makeModel({
      quirks: {
        disallowDeveloperRole: true,
        requireSystemHead: false,
        disallowToolChoiceNone: true,
        dsmlRecovery: false,
        requiresStreamIncludeUsage: true,
      },
    })
    expect(normalizeToolChoiceForModel('none', sampleTools, opencodeFree)).toEqual({
      tools: undefined,
      toolChoice: undefined,
    })

    const standardModel = makeModel()
    expect(normalizeToolChoiceForModel('none', sampleTools, standardModel)).toEqual({
      tools: undefined,
      toolChoice: 'none',
    })
  })

  it('flattens nested function choice for openai-responses and messages-v1', () => {
    const nestedChoice = { type: 'function' as const, function: { name: 'read_file' } }

    const responsesModel = makeModel({ wire: 'openai-responses' })
    expect(normalizeToolChoiceForModel(nestedChoice, sampleTools, responsesModel).toolChoice).toEqual({
      type: 'function',
      name: 'read_file',
    })

    const messagesModel = makeModel({ wire: 'messages-v1' })
    expect(normalizeToolChoiceForModel(nestedChoice, sampleTools, messagesModel).toolChoice).toEqual({
      type: 'tool',
      name: 'read_file',
    })

    const chatModel = makeModel({ wire: 'openai-chat' })
    expect(normalizeToolChoiceForModel(nestedChoice, sampleTools, chatModel).toolChoice).toEqual({
      type: 'function',
      function: { name: 'read_file' },
    })

    // Unknown tool falls back to auto.
    expect(
      normalizeToolChoiceForModel({ type: 'tool', name: 'missing_tool' }, sampleTools, chatModel).toolChoice,
    ).toBe('auto')
  })
})

describe('normalizeUsage & estimateUsageCostUsd', () => {
  it('handles inclusive accounting (WorkBuddy/OpenAI) vs disjoint accounting (OFM/Channel-Pack)', () => {
    const inclusiveModel = makeModel({
      caching: { mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: true },
    })
    const inc = normalizeUsage(
      {
        prompt_tokens: 10_000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 8_000 },
        completion_tokens_details: { reasoning_tokens: 200 },
        credit: 0.25,
      },
      inclusiveModel,
    )
    expect(inc).toEqual({
      inputTokens: 2_000,
      outputTokens: 500,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      reasoningTokens: 200,
      totalPromptTokens: 10_000,
      totalTokens: 10_500,
      credit: 0.25,
    })

    const disjointModel = makeModel({
      caching: { mode: 'explicit-breakpoints', accounting: 'disjoint', perAccountIsolated: true },
    })
    const disj = normalizeUsage(
      {
        input_tokens: 2_000,
        output_tokens: 500,
        cache_read_input_tokens: 8_000,
        cache_creation_input_tokens: 1_000,
      },
      disjointModel,
    )
    expect(disj).toEqual({
      inputTokens: 2_000,
      outputTokens: 500,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 0,
      totalPromptTokens: 11_000,
      totalTokens: 11_500,
    })
  })

  it('sanitizes inflated multimodal usage on kilo-auto/free and flags missing usage', () => {
    const kiloFree = makeModel({
      id: 'kilo-auto/free',
      provider: 'our-free-model',
      contextWindow: 128_000,
      quirks: {
        disallowDeveloperRole: true,
        requireSystemHead: false,
        disallowToolChoiceNone: false,
        sanitizeInflatedUsage: true,
        dsmlRecovery: false,
        requiresStreamIncludeUsage: true,
      },
    })

    const sanitized = normalizeUsage(
      { prompt_tokens: 950_000, completion_tokens: 400, total_tokens: 950_400 },
      kiloFree,
    )
    expect(sanitized.inputTokens).toBe(0)
    expect(sanitized.outputTokens).toBe(400)
    expect(sanitized.usageSanitized).toBe(true)

    const missing = normalizeUsage(undefined, kiloFree)
    expect(missing.noUsage).toBe(true)
    expect(missing.totalTokens).toBe(0)
  })

  it('estimates USD cost using §7.3 rules (null when unit prices missing, 6-decimal half-up rounding)', () => {
    const freeModel = makeModel()
    const usage = normalizeUsage({ prompt_tokens: 1_000, completion_tokens: 500 }, freeModel)
    expect(estimateUsageCostUsd(usage, freeModel)).toBeNull()

    const meteredModel = makeModel({
      pricing: {
        kind: 'metered',
        inputPerTokenUsd: 0.000003,
        outputPerTokenUsd: 0.000015,
      },
    })
    expect(estimateUsageCostUsd(usage, meteredModel)).toBe(0.0105)
  })
})

describe('DsmlStreamBuffer (4-gate recovery)', () => {
  it('recovers full-width and ASCII DSML blocks split across arbitrary streaming chunks', () => {
    const buf = new DsmlStreamBuffer({
      declaredTools: ['read_file', 'write_file'],
    })

    const payload =
      'Let me check.\n'
      + '<\uFF5CDSML\uFF5Cfunction_calls>'
      + '<\uFF5CDSML\uFF5Cinvoke name="read_file">'
      + '<\uFF5CDSML\uFF5Cparameter name="path" string="true">/repo/a.ts</\uFF5CDSML\uFF5Cparameter>'
      + '<\uFF5CDSML\uFF5Cparameter name="limit" string="false">42</\uFF5CDSML\uFF5Cparameter>'
      + '</\uFF5CDSML\uFF5Cinvoke>'
      + '</\uFF5CDSML\uFF5Cfunction_calls>'
      + '<||DSML||function_calls>'
      + '<||DSML||invoke name="write_file">'
      + '<||DSML||parameter name="path" string="true">/repo/b.ts</||DSML||parameter>'
      + '</||DSML||invoke>'
      + '</||DSML||function_calls>'
      + ' Done.'

    const events = []
    for (let i = 0; i < payload.length; i += 5) {
      events.push(...buf.push(payload.slice(i, i + 5)))
    }
    events.push(...buf.flush())

    const toolCalls = events.filter(e => e.type === 'tool-call')
    const text = events.filter(e => e.type === 'text').map(e => e.text).join('')
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls[0]).toEqual({
      type: 'tool-call',
      id: 'dsml_call_1',
      name: 'read_file',
      arguments: JSON.stringify({ path: '/repo/a.ts', limit: 42 }),
    })
    expect(toolCalls[1]).toEqual({
      type: 'tool-call',
      id: 'dsml_call_2',
      name: 'write_file',
      arguments: JSON.stringify({ path: '/repo/b.ts' }),
    })
    expect(text).toBe('Let me check.\n Done.')
    expect(buf.delivered).toBe(true)
    expect(buf.deliveredCount).toBe(2)
    expect(buf.residueSeen).toBe(true)
  })

  it('enforces Gate 1 (unclosed tag rolls back verbatim on flush)', () => {
    const buf = new DsmlStreamBuffer({ declaredTools: ['read_file'] })
    const raw =
      '<\uFF5CDSML\uFF5Cfunction_calls><\uFF5CDSML\uFF5Cinvoke name="read_file">'
      + '<\uFF5CDSML\uFF5Cparameter name="path" string="true">a.ts</\uFF5CDSML\uFF5Cparameter>'

    const emitted = [...buf.push(raw), ...buf.flush()]
    expect(emitted.every(e => e.type === 'text')).toBe(true)
    expect(emitted.map(e => (e.type === 'text' ? e.text : '')).join('')).toBe(raw)
    expect(buf.delivered).toBe(false)
    expect(buf.residueSeen).toBe(true)
  })

  it('enforces Gate 2 (declared tool check + unambiguous 1-edit-distance repair)', () => {
    const repairBuf = new DsmlStreamBuffer({ declaredTools: ['read_file', 'run_shell'] })
    const repairedEvents = [
      ...repairBuf.push(
        '<|DSML|function_calls><|DSML|invoke name="read_fle">'
        + '<|DSML|parameter name="path" string="true">x.ts</|DSML|parameter>'
        + '</|DSML|invoke></|DSML|function_calls>',
      ),
      ...repairBuf.flush(),
    ]
    expect(repairedEvents).toEqual([
      {
        type: 'tool-call',
        id: 'dsml_call_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'x.ts' }),
      },
    ])

    // Unknown tool rolls back verbatim.
    const unknownBuf = new DsmlStreamBuffer({ declaredTools: ['read_file'] })
    const unknownRaw =
      '<|DSML|function_calls><|DSML|invoke name="delete_everything"></|DSML|invoke></|DSML|function_calls>'
    const unknownEvents = [...unknownBuf.push(unknownRaw), ...unknownBuf.flush()]
    expect(unknownEvents).toEqual([{ type: 'text', text: unknownRaw }])
    expect(unknownBuf.delivered).toBe(false)
    expect(unknownBuf.residueSeen).toBe(true)
  })

  it('enforces Gate 3 (disabled when no tools declared) and Gate 4 (parse ambiguity rollback)', () => {
    // Gate 3
    const disabledBuf = new DsmlStreamBuffer({ declaredTools: [] })
    const raw = '<|DSML|function_calls><|DSML|invoke name="read_file"></|DSML|invoke></|DSML|function_calls>'
    const passThrough = [...disabledBuf.push(raw), ...disabledBuf.flush()]
    expect(passThrough).toEqual([{ type: 'text', text: raw }])
    expect(disabledBuf.residueSeen).toBe(false)
    expect(disabledBuf.delivered).toBe(false)

    // Gate 4: invalid JSON on string="false" rolls back verbatim
    const ambiguousBuf = new DsmlStreamBuffer({ declaredTools: ['read_file'] })
    const badJsonRaw =
      '<|DSML|function_calls><|DSML|invoke name="read_file">'
      + '<|DSML|parameter name="count" string="false">{not-json</|DSML|parameter>'
      + '</|DSML|invoke></|DSML|function_calls>'
    const rolledBack = [...ambiguousBuf.push(badJsonRaw), ...ambiguousBuf.flush()]
    expect(rolledBack).toEqual([{ type: 'text', text: badJsonRaw }])
    expect(ambiguousBuf.delivered).toBe(false)
    expect(ambiguousBuf.residueSeen).toBe(true)

    // Gate 4: empty DSML block flags residueSeen=true and delivered=false for retry detection
    const emptyDsmlBuf = new DsmlStreamBuffer({ declaredTools: ['read_file'] })
    const emptyRaw = '<\uFF5CDSML\uFF5Cfunction_calls>   </\uFF5CDSML\uFF5Cfunction_calls>'
    const emptyOut = [...emptyDsmlBuf.push(emptyRaw), ...emptyDsmlBuf.flush()]
    expect(emptyOut).toEqual([{ type: 'text', text: emptyRaw }])
    expect(emptyDsmlBuf.residueSeen).toBe(true)
    expect(emptyDsmlBuf.delivered).toBe(false)
  })
})

describe('classifyLlmError', () => {
  it('classifies every WorkBuddy business error code accurately', () => {
    expect(classifyLlmError({ providerCode: 14018 })).toMatchObject({
      kind: 'quota_exhausted',
      apiErrorCode: 'budget-exceeded',
      shouldFailoverAccount: true,
      shouldRetrySameAccount: false,
      shouldCompact: false,
    })
    expect(classifyLlmError({ providerCode: 12153 })).toMatchObject({
      kind: 'rate_limited',
      apiErrorCode: 'provider-rate-limited',
      shouldFailoverAccount: true,
      shouldRetrySameAccount: true,
    })
    expect(classifyLlmError({ providerCode: 11140 })).toMatchObject({
      kind: 'auth_failed',
      apiErrorCode: 'unauthorized',
      shouldFailoverAccount: true,
    })
    expect(classifyLlmError({ providerCode: 11128 })).toMatchObject({
      kind: 'invalid_request',
      apiErrorCode: 'invalid-params',
      shouldFailoverAccount: false,
      shouldRetrySameAccount: false,
    })
    expect(classifyLlmError({ providerCode: 14003 })).toMatchObject({
      kind: 'content_refused',
      apiErrorCode: 'content-refused',
      shouldFailoverAccount: false,
      shouldRetrySameAccount: false,
    })
    expect(classifyLlmError({ providerCode: 6020 })).toMatchObject({
      kind: 'auth_failed',
      shouldFailoverAccount: true,
      permanentExclude: false,
    })
    expect(classifyLlmError({ providerCode: 6021 })).toMatchObject({
      kind: 'auth_failed',
      shouldFailoverAccount: true,
      permanentExclude: false,
    })
    expect(classifyLlmError({ providerCode: 6022 })).toMatchObject({
      kind: 'account_disabled',
      shouldFailoverAccount: true,
      permanentExclude: true,
    })
    expect(classifyLlmError({ providerCode: 6004 })).toMatchObject({
      kind: 'provider_unavailable',
      apiErrorCode: 'provider-unavailable',
      shouldRetrySameAccount: true,
    })
    expect(classifyLlmError({ providerCode: 11115 })).toMatchObject({
      kind: 'context_overflow',
      shouldCompact: true,
      shouldFailoverAccount: false,
      shouldRetrySameAccount: false,
      benchAccountMs: 0,
      permanentExclude: false,
    })
    expect(classifyLlmError({ providerCode: 11133 })).toMatchObject({
      kind: 'model_unavailable',
      apiErrorCode: 'provider-unavailable',
      shouldFailoverAccount: true,
    })
  })

  it('classifies every OFM/Channel-Pack/ZCode error code and forbids retrying ZCode 3012', () => {
    expect(classifyLlmError({ body: { code: 10605 } })).toMatchObject({
      kind: 'rate_limited',
      apiErrorCode: 'provider-rate-limited',
    })
    expect(classifyLlmError({ body: { error: { code: 110 } } })).toMatchObject({
      kind: 'auth_failed',
      apiErrorCode: 'unauthorized',
    })
    expect(classifyLlmError({ providerCode: 4026 })).toMatchObject({
      kind: 'context_overflow',
      shouldCompact: true,
      shouldFailoverAccount: false,
      benchAccountMs: 0,
    })
    expect(classifyLlmError({ providerCode: 4008 })).toMatchObject({
      kind: 'quota_exhausted',
      apiErrorCode: 'budget-exceeded',
    })
    expect(classifyLlmError({ providerCode: 4011 })).toMatchObject({
      kind: 'account_restricted',
      permanentExclude: true,
    })
    expect(classifyLlmError({ providerCode: 3007 })).toMatchObject({
      kind: 'rate_limited',
      apiErrorCode: 'provider-rate-limited',
    })
    expect(classifyLlmError({ providerCode: 3009 })).toMatchObject({
      kind: 'quota_exhausted',
      apiErrorCode: 'budget-exceeded',
    })
    expect(classifyLlmError({ providerCode: 3012 })).toMatchObject({
      kind: 'risk_penalty',
      shouldCompact: false,
      shouldFailoverAccount: false,
      shouldRetrySameAccount: false,
      permanentExclude: true,
    })
    expect(classifyLlmError({ providerCode: 1005 })).toMatchObject({
      kind: 'auth_failed',
      apiErrorCode: 'unauthorized',
    })
    expect(classifyLlmError({ providerCode: 1113 })).toMatchObject({
      kind: 'quota_exhausted',
      apiErrorCode: 'budget-exceeded',
    })
    expect(classifyLlmError({ code: 'CONTEXT_WINDOW' })).toMatchObject({
      kind: 'context_overflow',
      shouldCompact: true,
      shouldFailoverAccount: false,
      benchAccountMs: 0,
    })
  })

  it('classifies HTTP 401/402/403/404/405/429/5xx, honors Retry-After, and redacts secrets in details', () => {
    expect(classifyLlmError({ status: 401 })).toMatchObject({ kind: 'auth_failed', apiErrorCode: 'unauthorized' })
    expect(classifyLlmError({ status: 402 })).toMatchObject({ kind: 'quota_exhausted', apiErrorCode: 'budget-exceeded' })
    expect(classifyLlmError({ status: 403 })).toMatchObject({ kind: 'auth_failed', apiErrorCode: 'unauthorized' })
    expect(classifyLlmError({ status: 404 })).toMatchObject({ kind: 'model_unavailable', apiErrorCode: 'not-found' })
    expect(classifyLlmError({ status: 405 })).toMatchObject({ kind: 'invalid_request', apiErrorCode: 'invalid-params' })
    expect(
      classifyLlmError({
        status: 429,
        headers: { 'Retry-After': '12' },
        message: 'Failed with Bearer sk-live-secret1234567890',
      }),
    ).toMatchObject({
      kind: 'rate_limited',
      apiErrorCode: 'provider-rate-limited',
      retryAfterMs: 12_000,
    })
    const redactedDetail = classifyLlmError({
      status: 502,
      message: 'Authorization: Bearer sk-live-supersecret99999 failed',
    }).detail
    expect(redactedDetail).not.toContain('sk-live-supersecret99999')
    expect(redactedDetail).toContain('[REDACTED]')
  })
})

describe('CredentialVault', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  async function makeVault(): Promise<{ vault: CredentialVault; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'tzs-llm-vault-'))
    tempDirs.push(dir)
    let tick = Date.parse('2026-11-26T12:00:00.000Z')
    const vault = new CredentialVault({
      baseDir: dir,
      now: () => {
        tick += 1_000
        return tick
      },
    })
    return { vault, dir }
  }

  it('rejects path-traversal, Windows reserved device names, and malformed account IDs', () => {
    for (const bad of ['', '../escape', 'a/b', 'a\\b', 'acct\0null', '.dismissed', 'foo..bar', 'CON', 'nul', 'COM1', 'lpt9.json']) {
      expect(() => validateAccountId(bad)).toThrow(CredentialVaultError)
    }
    expect(validateAccountId('workbuddy_acct-01.prod')).toBe('workbuddy_acct-01.prod')
  })

  it('recursively redacts sensitive arrays/objects, serializes concurrent save/delete, and supports encrypted backups', async () => {
    const redacted = redactCredentialDiagnostics({
      region: 'cn',
      tokens: ['custom-opaque-1', 'custom-opaque-2'],
      auth: { nested: 'custom-opaque-3', retries: 2 },
    })
    expect(redacted).toEqual({
      region: 'cn',
      tokens: ['[REDACTED]', '[REDACTED]'],
      auth: { nested: '[REDACTED]', retries: '[REDACTED]' },
    })

    const { vault } = await makeVault()
    await vault.save({
      accountId: 'race-acct',
      provider: 'workbuddy',
      data: { accessToken: 'initial-secret' },
    })

    // Concurrent delete + non-resurrect save serialize via file lock; never corrupts disk state.
    const results = await Promise.allSettled([
      vault.delete('race-acct', { reason: 'concurrent delete' }),
      vault.save({
        accountId: 'race-acct',
        provider: 'workbuddy',
        data: { accessToken: 'refresh-write' },
      }),
    ])
    expect(results[0]?.status).toBe('fulfilled')
    const after = await vault.get('race-acct')
    const dismissed = await vault.isDismissed('race-acct')
    // Either delete ran first (account gone + dismissed) or save ran first then delete removed it (still gone + dismissed).
    expect(after).toBeUndefined()
    expect(dismissed).toBe(true)

    // Encrypted backup roundtrip + wrong passphrase rejection.
    await vault.save({
      accountId: 'enc-acct',
      provider: 'zcode',
      data: { apiKey: 'zcode-secret-12345' },
    })
    const encrypted = await vault.exportEncryptedBackup('strong-test-passphrase')
    expect(JSON.stringify(encrypted)).not.toContain('zcode-secret-12345')

    const { vault: freshVault } = await makeVault()
    await expect(freshVault.importEncryptedBackup(encrypted, 'wrong-passphrase')).rejects.toMatchObject({
      code: 'INVALID_BACKUP_PAYLOAD',
    })
    const imported = await freshVault.importEncryptedBackup(encrypted, 'strong-test-passphrase')
    expect(imported.imported).toEqual(['enc-acct'])
    expect((await freshVault.get('enc-acct'))?.data.apiKey).toBe('zcode-secret-12345')
  })

  it('evicts least-recently-used entries cleanly in BoundedMap', () => {
    const lru = new BoundedMap<string, number>(2)
    lru.set('a', 1).set('b', 2)
    expect(lru.get('a')).toBe(1) // refreshes 'a'
    lru.set('c', 3) // evicts 'b'
    expect(lru.has('b')).toBe(false)
    expect(lru.get('a')).toBe(1)
    expect(lru.get('c')).toBe(3)
    expect(lru.size).toBe(2)
  })

  it('persists credentials atomically, enforces .dismissed.json tombstones, exports/imports backups, and redacts diagnostics', async () => {
    const { vault, dir } = await makeVault()

    const saved = await vault.save({
      accountId: 'wb-acct-1',
      provider: 'workbuddy',
      label: 'Primary',
      data: {
        accessToken: 'opaque-secret-token-value',
        refreshToken: 'refresh-secret-999',
        note: 'Authorization: Bearer sk-live-1234567890abcdef',
        region: 'ap-east',
      },
    })
    expect(saved.schemaVersion).toBe(1)
    expect(saved.accountId).toBe('wb-acct-1')

    // On POSIX verify 0o600 permissions; on Windows confirm file exists.
    const fileStat = await stat(join(dir, 'wb-acct-1.json'))
    expect(fileStat.isFile()).toBe(true)
    if (process.platform !== 'win32') {
      expect(fileStat.mode & 0o777).toBe(0o600)
    }

    // Save a second account and then delete it to create a tombstone.
    await vault.save({
      accountId: 'ofm-acct-2',
      provider: 'our-free-model',
      data: { apiKey: 'sk-proj-abcdef12345678' },
    })
    const deleted = await vault.delete('ofm-acct-2', { reason: 'User removed account' })
    expect(deleted).toBe(true)
    expect(await vault.isDismissed('ofm-acct-2')).toBe(true)
    expect(await vault.get('ofm-acct-2')).toBeUndefined()

    // Dismissed account MUST NOT resurrect on syncDiscovered or default save.
    expect(
      await vault.syncDiscovered({
        accountId: 'ofm-acct-2',
        provider: 'our-free-model',
        data: { apiKey: 'sk-proj-newkey123456' },
      }),
    ).toBe(false)
    await expect(
      vault.save({
        accountId: 'ofm-acct-2',
        provider: 'our-free-model',
        data: { apiKey: 'sk-proj-newkey123456' },
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_DISMISSED' })

    // Diagnostics redact all secrets via @tzs/outbound-guard and sensitive key rules.
    const diag = await vault.diagnose()
    expect(diag.accountCount).toBe(1)
    expect(diag.dismissedAccountIds).toEqual(['ofm-acct-2'])
    expect(diag.accounts[0]?.data).toEqual({
      accessToken: '[REDACTED]',
      refreshToken: '[REDACTED]',
      note: 'Authorization: Bearer [REDACTED]',
      region: 'ap-east',
    })

    // Self-contained JSON backup export & import into a fresh vault preserves both accounts and tombstones.
    const backupJson = await vault.exportBackupJson()
    const { vault: restoredVault } = await makeVault()
    const importResult = await restoredVault.importBackup(backupJson)
    expect(importResult.imported).toEqual(['wb-acct-1'])
    expect(importResult.skippedDismissed).toEqual([])
    expect(await restoredVault.isDismissed('ofm-acct-2')).toBe(true)
    expect((await restoredVault.get('wb-acct-1'))?.data.region).toBe('ap-east')

    // Re-importing with allowResurrect clears tombstone explicitly.
    await vault.save(
      {
        accountId: 'ofm-acct-2',
        provider: 'our-free-model',
        data: { apiKey: 'sk-proj-resurrected99' },
      },
      { allowResurrect: true },
    )
    expect(await vault.isDismissed('ofm-acct-2')).toBe(false)
    expect(await vault.get('ofm-acct-2')).toBeDefined()
  })
})

describe('LlmRegistry & Cordis LlmService', () => {
  function makeAdapter(id: string, models: readonly ModelDescriptor[]): LlmProviderAdapter {
    const completion: LlmCompletionResult = {
      id: 'cmp_1',
      model: models[0]?.id ?? 'fallback',
      provider: id,
      content: [{ type: 'text', text: 'Hello from adapter' }],
      text: 'Hello from adapter',
      reasoningText: 'Thinking briefly',
      toolCalls: [],
      finishReason: 'stop',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 2,
        totalPromptTokens: 10,
        totalTokens: 15,
      },
    }
    return {
      id,
      displayName: `Adapter ${id}`,
      routes: [`${id}-default`],
      listModels: () => models,
      resolveModel: modelId => models.find(m => m.id === modelId),
      refreshModels: async () => models,
      complete: async (_request: LlmRequest) => completion,
      poolStatus: () => ({ healthyAccounts: 2, benchedAccounts: 0 }),
    }
  }

  it('publishes ctx.llm on Cordis, emits adapter/model events, filters hidden models, and synthesizes streams', async () => {
    const root = new Context()
    const adapterEvents: number[] = []
    const modelEvents: number[] = []

    root.on('llm/adapters-updated', (providers) => {
      adapterEvents.push(providers.length)
    })
    root.on('llm/models-updated', (models) => {
      modelEvents.push(models.length)
    })

    const fiber = await root.plugin(LlmService)
    expect(root.llm).toBeInstanceOf(LlmService)

    const visibleModel = makeModel({ id: 'wb-pro', provider: 'workbuddy' })
    const hiddenModel = makeModel({ id: 'wb-debug', provider: 'workbuddy', isHidden: true })
    const adapter = makeAdapter('workbuddy', [visibleModel, hiddenModel])

    const dispose = root.llm.registerProvider(adapter)
    expect(root.llm.listProviders()).toHaveLength(1)
    expect(root.llm.listModels().map(m => m.id)).toEqual(['wb-pro'])
    expect(root.llm.listModels({ includeHidden: true }).map(m => m.id)).toEqual(['wb-debug', 'wb-pro'])
    expect(root.llm.resolveModel('workbuddy', 'wb-pro')?.displayName).toBe('Test Model V1')
    expect(root.llm.getContextProfile('workbuddy', 'wb-pro')?.safeInputBudget).toBeGreaterThan(0)
    expect(root.llm.listPoolStatuses()).toEqual({ workbuddy: { healthyAccounts: 2, benchedAccounts: 0 } })

    const refreshed = await root.llm.refreshModels('workbuddy')
    expect(refreshed).toHaveLength(2)

    const result = await root.llm.complete('workbuddy', {
      model: 'wb-pro',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(result.text).toBe('Hello from adapter')

    // Fallback stream synthesized from complete() when adapter omits stream().
    const chunks: LlmStreamChunk[] = []
    for await (const chunk of root.llm.stream('workbuddy', {
      model: 'wb-pro',
      messages: [{ role: 'user', content: 'Hi' }],
    })) {
      chunks.push(chunk)
    }
    expect(chunks.map(c => c.type)).toEqual(['reasoning-delta', 'text-delta', 'usage', 'finish'])

    // Disposer removes provider cleanly and is idempotent.
    dispose()
    dispose()
    expect(root.llm.listProviders()).toHaveLength(0)
    expect(adapterEvents).toEqual([1, 0])
    expect(modelEvents.length).toBeGreaterThanOrEqual(3)

    await expect(
      root.llm.complete('missing', { model: 'x', messages: [] }),
    ).rejects.toThrow(LlmRegistryError)

    // Unloading fiber disposes cleanly and clears remaining registered providers.
    root.llm.registerProvider(adapter)
    expect(root.llm.listProviders()).toHaveLength(1)
    await fiber.dispose()
    expect(adapterEvents[adapterEvents.length - 1]).toBe(0)
  })

  it('supports standalone LlmRegistry usage without Cordis', () => {
    const registry = new LlmRegistry()
    const model = makeModel({ id: 'ofm-free', provider: 'our-free-model' })
    registry.registerProvider(makeAdapter('our-free-model', [model]))
    expect(registry.resolveModel('our-free-model', 'ofm-free')?.id).toBe('ofm-free')
    expect(registry.unregisterProvider('our-free-model')).toBe(true)
    expect(registry.unregisterProvider('our-free-model')).toBe(false)
  })
})
