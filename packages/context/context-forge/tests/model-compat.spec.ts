import { describe, expect, it } from 'vitest'
import type { LlmMessage, LlmToolDefinition, ModelDescriptor } from '@tzs/llm'
import {
  OVERFLOW_CHUNK_FRACTION,
  OVERFLOW_MAX_ROUNDS,
  OVERFLOW_TARGET_FRACTION,
  SNAPSHOT_SCHEMA_VERSION,
  SelectionLedger,
  TokenCalibrator,
  buildContextForModel,
  compactForOverflow,
  planModelContextBudget,
  recordModelUsage,
  scaleCategoryRulesForBudget,
  type ContextCandidate,
  type OverflowSummarizerRequest,
} from '../src/index.ts'

const CJK_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u

function makeModel(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: overrides.id ?? 'test-model',
    provider: overrides.provider ?? 'workbuddy',
    displayName: overrides.displayName ?? 'Test Model',
    wire: overrides.wire ?? 'openai-chat',
    contextWindow: overrides.contextWindow ?? 128_000,
    maxOutputTokens: overrides.maxOutputTokens ?? 8_192,
    vision: overrides.vision ?? true,
    wireOverheadTokens: overrides.wireOverheadTokens ?? 0,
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
    ...(overrides.lane !== undefined ? { lane: overrides.lane } : {}),
    ...(overrides.modelIdentity !== undefined ? { modelIdentity: overrides.modelIdentity } : {}),
    ...(overrides.realServingCeiling !== undefined ? { realServingCeiling: overrides.realServingCeiling } : {}),
    ...(overrides.isFree !== undefined ? { isFree: overrides.isFree } : {}),
    ...(overrides.isHidden !== undefined ? { isHidden: overrides.isHidden } : {}),
    ...(overrides.regionSensitive !== undefined ? { regionSensitive: overrides.regionSensitive } : {}),
  }
}

const JEV_32K_OPENCODE_FREE: ModelDescriptor = makeModel({
  id: 'jev-1.13-free',
  provider: 'our-free-model',
  lane: 'opencode-free',
  displayName: 'JEV 1.13 Free (32K)',
  wire: 'openai-chat',
  contextWindow: 32_768,
  maxOutputTokens: 16_384,
  wireOverheadTokens: 4_500,
  isFree: true,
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
  quirks: {
    disallowDeveloperRole: true,
    requireSystemHead: false,
    disallowToolChoiceNone: true,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: true,
    rtkDefaultOn: true,
  },
})

const MIMO_FREE_OPENCODE: ModelDescriptor = makeModel({
  id: 'mimo-v2.6-flash-free',
  provider: 'our-free-model',
  lane: 'opencode-free',
  displayName: 'MiMo v2.6 Flash Free',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  wireOverheadTokens: 4_500,
  isFree: true,
  reasoning: {
    supported: true,
    canDisable: false,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    dialect: 'reasoning_effort',
    alwaysThinkingFactor: 2,
  },
  caching: {
    mode: 'none',
    accounting: 'disjoint',
    perAccountIsolated: false,
  },
  quirks: {
    disallowDeveloperRole: true,
    requireSystemHead: false,
    disallowToolChoiceNone: true,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: true,
    rtkDefaultOn: true,
  },
})

const WORKBUDDY_REFUSES_OFF: ModelDescriptor = makeModel({
  id: 'wb-opus-4-6-thinking',
  provider: 'workbuddy',
  modelIdentity: 'wb-opus-family',
  displayName: 'WorkBuddy Opus 4.6 (Always Thinking)',
  wire: 'openai-chat',
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  wireOverheadTokens: 500,
  reasoning: {
    supported: true,
    canDisable: false,
    efforts: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'high',
    dialect: 'output_config',
    alwaysThinkingFactor: 2,
  },
  caching: {
    mode: 'implicit-prefix',
    accounting: 'inclusive',
    perAccountIsolated: true,
  },
  quirks: {
    disallowDeveloperRole: true,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    singleRequestThrottleTokens: 25_000,
    maxNonMaxOutputTokens: 8_192,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: true,
  },
})

const ZCODE_GLM_53: ModelDescriptor = makeModel({
  id: 'GLM-5.3-Air',
  provider: 'our-free-model',
  lane: 'zcode',
  displayName: 'ZCode GLM-5.3',
  wire: 'messages-v1',
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  wireOverheadTokens: 1_000,
  reasoning: {
    supported: true,
    canDisable: false,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    dialect: 'token_ladder',
    alwaysThinkingFactor: 2,
  },
  caching: {
    mode: 'explicit-breakpoints',
    accounting: 'disjoint',
    perAccountIsolated: true,
    maxSystemBlocks: 3,
    cacheBreakpoints: 4,
  },
  quirks: {
    disallowDeveloperRole: true,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: true,
  },
})

const QODER_DMODEL_850K: ModelDescriptor = makeModel({
  id: 'dmodel',
  provider: 'our-free-model',
  lane: 'qoder-cn',
  displayName: 'Qoder CN dmodel (1M / 850K ceiling)',
  wire: 'qoder-sse',
  contextWindow: 1_000_000,
  realServingCeiling: 850_000,
  maxOutputTokens: 32_768,
  wireOverheadTokens: 1_500,
  reasoning: {
    supported: true,
    canDisable: true,
    efforts: ['off', 'low', 'medium', 'high'],
    defaultEffort: 'medium',
    dialect: 'qoder_effort',
    alwaysThinkingFactor: 1,
  },
  caching: {
    mode: 'implicit-prefix',
    accounting: 'disjoint',
    perAccountIsolated: true,
  },
})

const QODER_QFMODEL_980K: ModelDescriptor = makeModel({
  id: 'qfmodel',
  provider: 'our-free-model',
  lane: 'qoder-cn',
  displayName: 'Qoder CN qfmodel (1M / 980K ceiling)',
  wire: 'qoder-sse',
  contextWindow: 1_000_000,
  realServingCeiling: 980_000,
  maxOutputTokens: 32_768,
  wireOverheadTokens: 1_500,
  reasoning: {
    supported: true,
    canDisable: false,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    dialect: 'qoder_effort',
    alwaysThinkingFactor: 2,
  },
  caching: {
    mode: 'implicit-prefix',
    accounting: 'disjoint',
    perAccountIsolated: true,
  },
})

const ULTRA_2M_MODEL: ModelDescriptor = makeModel({
  id: 'gemini-2.5-pro-2m',
  provider: 'workbuddy',
  displayName: 'Ultra 2M Window Model',
  wire: 'openai-chat',
  contextWindow: 2_000_000,
  maxOutputTokens: 65_536,
  wireOverheadTokens: 2_000,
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
})

const KILO_AUTO_FREE: ModelDescriptor = makeModel({
  id: 'kilo-auto/free',
  provider: 'our-free-model',
  lane: 'kilo-free',
  displayName: 'Kilo Auto Free',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  wireOverheadTokens: 500,
  isFree: true,
  caching: {
    mode: 'none',
    accounting: 'disjoint',
    perAccountIsolated: false,
  },
  quirks: {
    disallowDeveloperRole: true,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    sanitizeInflatedUsage: true,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: true,
  },
})

describe('planModelContextBudget across extreme context windows', () => {
  it('handles tiny 32K always-thinking model (jev-1.13-free) without overflow even with 128K custom rules', () => {
    const plan = planModelContextBudget(JEV_32K_OPENCODE_FREE)

    expect(plan.profile.effectiveContextWindow).toBe(32_768)
    expect(plan.profile.wireOverheadTokens).toBe(4_500)
    expect(plan.totalBudget).toBeGreaterThan(10_000)
    expect(plan.totalBudget).toBeLessThan(32_768 - 4_500)
    expect(plan.budgetPlan.overflow).toBe(false)
    expect(plan.budgetPlan.totalAllocated).toBe(plan.totalBudget)
    expect(plan.profile.compactionEffort).toBe('minimal')
    expect(plan.rtkActive).toBe(true)
    expect(plan.skipToolOutputPreCompaction).toBe(true)

    // Rules authored for a 128K model (sum(min) = 45,000 > 32K budget) MUST proportionally scale down.
    const scaledPlan = planModelContextBudget(JEV_32K_OPENCODE_FREE, {
      categories: [
        { category: 'system', min: 10_000, max: 20_000 },
        { category: 'history', min: 25_000, max: 60_000 },
        { category: 'memory', min: 10_000, max: 20_000 },
        { category: 'document', min: 0, max: 30_000 },
        { category: 'tool_result', min: 0, max: 20_000 },
      ],
    })

    expect(scaledPlan.budgetPlan.overflow).toBe(false)
    expect(scaledPlan.budgetPlan.totalAllocated).toBeLessThanOrEqual(scaledPlan.totalBudget)
    for (const grant of scaledPlan.budgetPlan.grants) {
      expect(grant.minShortfall).toBe(0)
    }
    expect(scaledPlan.budgetPlan.byCategory.history.min).toBeGreaterThan(
      scaledPlan.budgetPlan.byCategory.system.min,
    )
  })

  it('exposes WorkBuddy 6004 advisoryThrottleTokens warning without artificially clamping full window', () => {
    const plan = planModelContextBudget(WORKBUDDY_REFUSES_OFF)

    // 200_000 - 500 overhead - 32_768 (16_384 * alwaysThinkingFactor 2) = 166_732 -> * 0.9 = 150_058
    expect(plan.profile.reservedOutputTokens).toBe(32_768)
    expect(plan.totalBudget).toBe(150_058)
    expect(plan.advisoryThrottleTokens).toBe(25_000)
    expect(plan.exceedsAdvisoryThrottle).toBe(true)
    expect(plan.totalBudget).toBeGreaterThan(25_000) // Full window NOT artificially clamped!
    expect(plan.warnings.length).toBeGreaterThanOrEqual(1)
    expect(plan.warnings[0]).toContain('25000')
    expect(plan.warnings[0]).toContain('full context window remains unlocked')
    for (const warning of plan.warnings) {
      expect(CJK_REGEX.test(warning)).toBe(false)
    }
    expect(plan.budgetPlan.overflow).toBe(false)
    expect(plan.profile.compactionEffort).toBe('low')
  })

  it('respects real serving ceilings on 1M Qoder CN models (dmodel 850K, qfmodel 980K)', () => {
    const dmodelPlan = planModelContextBudget(QODER_DMODEL_850K)
    expect(dmodelPlan.profile.effectiveContextWindow).toBe(850_000)
    expect(dmodelPlan.totalBudget).toBeLessThan(850_000)
    expect(dmodelPlan.totalBudget).toBeGreaterThan(700_000)
    expect(dmodelPlan.budgetPlan.overflow).toBe(false)
    expect(dmodelPlan.warnings.some(w => w.includes('850000'))).toBe(true)

    const qfmodelPlan = planModelContextBudget(QODER_QFMODEL_980K)
    expect(qfmodelPlan.profile.effectiveContextWindow).toBe(980_000)
    // alwaysThinkingFactor = 2 doubles 32_768 -> 65_536 reserved output
    expect(qfmodelPlan.profile.reservedOutputTokens).toBe(65_536)
    expect(qfmodelPlan.totalBudget).toBeGreaterThan(dmodelPlan.totalBudget)
    expect(qfmodelPlan.totalBudget).toBeLessThan(980_000)
    expect(qfmodelPlan.budgetPlan.overflow).toBe(false)
    expect(qfmodelPlan.profile.compactionEffort).toBe('low')
  })

  it('scales category rules safely for 2M ultra-large windows without bloating system floor', () => {
    const plan = planModelContextBudget(ULTRA_2M_MODEL)

    expect(plan.profile.effectiveContextWindow).toBe(2_000_000)
    expect(plan.totalBudget).toBeGreaterThan(1_700_000)
    expect(plan.budgetPlan.overflow).toBe(false)
    expect(plan.budgetPlan.totalAllocated).toBe(plan.totalBudget)

    // System floor/ceiling stay practically bounded while history/document/tool_result absorb capacity.
    expect(plan.budgetPlan.byCategory.system.min).toBeLessThanOrEqual(16_000)
    expect(plan.budgetPlan.byCategory.system.max).toBeLessThanOrEqual(64_000)
    expect(plan.budgetPlan.byCategory.history.allocated).toBeGreaterThan(500_000)
    expect(plan.budgetPlan.byCategory.document.allocated).toBeGreaterThan(300_000)
    expect(plan.budgetPlan.byCategory.tool_result.allocated).toBeGreaterThan(200_000)
  })

  it('handles zero totalBudget cleanly in scaleCategoryRulesForBudget', () => {
    const rules = scaleCategoryRulesForBudget(0)
    expect(rules).toHaveLength(5)
    for (const rule of rules) {
      expect(rule.min).toBe(0)
      expect(rule.max).toBe(0)
    }
  })
})

describe('buildContextForModel universal wire compatibility', () => {
  it('enforces ZCode 3-system-block hard cap (5+ blocks merged into <= 3 system blocks, 0 developer)', () => {
    const ledger = new SelectionLedger()
    try {
      const candidates: readonly ContextCandidate[] = [
        { id: 'sys-1', source: 'document', category: 'system', content: 'System policy block A.', priority: 1 },
        { id: 'sys-2', source: 'document', category: 'system', content: 'System policy block B.', priority: 0.9 },
        { id: 'hist-1', source: 'message', content: 'Initial user question.', timestamp: '2026-11-26T08:00:00.000Z', metadata: { role: 'user' } },
        { id: 'hist-2', source: 'message', content: 'Assistant initial answer.', timestamp: '2026-11-26T08:01:00.000Z', metadata: { role: 'assistant' } },
        { id: 'mem-1', source: 'memory', content: 'AME memory fact #1: user prefers strict TS.', priority: 0.95 },
        { id: 'mem-2', source: 'memory', content: 'AME memory fact #2: workspace is Windows PowerShell.', priority: 0.9 },
        { id: 'doc-1', source: 'document', content: 'Architecture spec excerpt for ZCode.', priority: 0.85 },
      ]

      const built = buildContextForModel({
        sessionId: 'sess-zcode-1',
        model: ZCODE_GLM_53,
        staticSystemPrompts: [
          'Caller root persona instructions.',
          { role: 'developer', content: 'Caller developer-role rule that must fold to system.' },
        ],
        candidates,
        volatileContext: ['Turn timestamp: 2026-11-26T09:00:00Z'],
        requestedEffort: 'off', // Must NOT emit 'off' on GLM-5.3 (canDisable: false)!
        ledger,
      })

      expect(built.systemBlockCount).toBeLessThanOrEqual(3)
      expect(built.developerRoleCount).toBe(0)
      expect(built.messages.some(m => m.role === 'developer')).toBe(false)

      // Verify all content survived merging into the <= 3 system blocks.
      const allSystemText = built.messages
        .filter(m => m.role === 'system')
        .map(m => (typeof m.content === 'string' ? m.content : ''))
        .join('\n')
      expect(allSystemText).toContain('Caller root persona instructions.')
      expect(allSystemText).toContain('Caller developer-role rule that must fold to system.')
      expect(allSystemText).toContain('AME memory fact #1')
      expect(allSystemText).toContain('Architecture spec excerpt for ZCode.')

      // Prefix stability on ZCode explicit-breakpoints: static system precedes history, volatile memory/doc sit after history.
      const firstUserIdx = built.messages.findIndex(m => m.role === 'user')
      const lastSystemIdx = built.messages.map(m => m.role).lastIndexOf('system')
      expect(firstUserIdx).toBeGreaterThan(0)
      expect(lastSystemIdx).toBeGreaterThan(firstUserIdx)
      const tailSystem = built.messages[lastSystemIdx]
      expect(typeof tailSystem?.content === 'string' && tailSystem.content.includes('AME memory fact #1')).toBe(true)

      // Explicit breakpoint cacheControl set on leading static prefix.
      const headSystems = built.messages.slice(0, firstUserIdx).filter(m => m.role === 'system')
      expect(headSystems.some(m => m.cacheControl === 'ephemeral')).toBe(true)

      // Reasoning effort clamped away from 'off' for always-thinking ZCode GLM-5.3.
      expect(built.reasoning.effort).toBe('low')
      expect(built.reasoning.wirePayload).toEqual({
        thinking: { type: 'enabled', budget_tokens: 2048 },
      })

      // M1 selection ledger recorded the build cleanly.
      expect(ledger.queryBySession('sess-zcode-1')).toHaveLength(1)
    } finally {
      ledger.close()
    }
  })

  it('maintains WorkBuddy implicit-prefix cache stability, strips foreign thinking, repairs tools, lifts images, and enforces REFUSES_OFF', () => {
    const staticPrompts = ['You are Tzs, a rigorous engineering assistant.']
    const sharedConversation: readonly LlmMessage[] = [
      { role: 'user', content: 'Inspect the failing test output and screenshot.' },
      {
        role: 'assistant',
        content: [
          // Unsigned foreign reasoning from OpenAI o3-mini -> MUST be stripped!
          {
            type: 'reasoning',
            text: 'Foreign unsigned chain of thought that would cause 1.94x token bloat.',
            originProvider: 'openai',
            originModel: 'o3-mini',
            signed: false,
          },
          // Signed reasoning -> MUST be preserved!
          {
            type: 'reasoning',
            text: 'Signed native reasoning trace.',
            originProvider: 'wb-opus-family',
            signed: true,
            signature: 'sig_valid_abc123',
          },
          { type: 'tool-call', id: 'call-img', name: 'capture_screen', arguments: '{}' },
          // Dangling tool-call with no result -> MUST be repaired with synthetic error!
          { type: 'tool-call', id: 'call-orphan', name: 'read_log', arguments: '{"path":"app.log"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call-img',
        name: 'capture_screen',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-img',
            name: 'capture_screen',
            content: [
              { type: 'text', text: 'Captured screenshot.' },
              { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
            ],
          },
        ],
      },
      // Orphan tool message with no matching tool-call -> MUST be dropped!
      {
        role: 'tool',
        toolCallId: 'call-nonexistent',
        name: 'ghost_tool',
        content: 'Stale orphan output',
      },
    ]

    const buildTurn1 = buildContextForModel({
      sessionId: 'sess-wb-prefix',
      model: WORKBUDDY_REFUSES_OFF,
      staticSystemPrompts: staticPrompts,
      conversationMessages: sharedConversation,
      candidates: [
        { id: 'mem-t1', source: 'memory', content: 'Turn 1 volatile memory: checking auth bug.', priority: 0.9 },
        { id: 'doc-t1', source: 'document', content: 'Turn 1 retrieved doc excerpt.', priority: 0.8 },
      ],
      requestedEffort: 'off',
      purpose: 'compaction',
    })

    const buildTurn2 = buildContextForModel({
      sessionId: 'sess-wb-prefix',
      model: WORKBUDDY_REFUSES_OFF,
      staticSystemPrompts: staticPrompts,
      conversationMessages: sharedConversation,
      candidates: [
        { id: 'mem-t2', source: 'memory', content: 'Turn 2 volatile memory: switched to cache optimization.', priority: 0.9 },
        { id: 'doc-t2', source: 'document', content: 'Turn 2 different retrieved doc excerpt.', priority: 0.8 },
      ],
      requestedEffort: 'off',
      purpose: 'compaction',
    })

    // 1. Implicit-prefix byte stability: everything before the tail volatile blocks is byte-identical!
    const prefixEndIndex = buildTurn1.messages.findIndex(
      m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('Turn 1 volatile memory'),
    )
    expect(prefixEndIndex).toBeGreaterThan(2)
    expect(JSON.stringify(buildTurn1.messages.slice(0, prefixEndIndex))).toBe(
      JSON.stringify(buildTurn2.messages.slice(0, prefixEndIndex)),
    )

    // 2. Foreign unsigned thinking stripped; signed thinking preserved.
    expect(buildTurn1.foreignReasoningStrippedCount).toBe(1)
    const assistantMsg = buildTurn1.messages.find(m => m.role === 'assistant')
    expect(Array.isArray(assistantMsg?.content)).toBe(true)
    if (Array.isArray(assistantMsg?.content)) {
      const reasoningParts = assistantMsg.content.filter(p => p.type === 'reasoning')
      expect(reasoningParts).toHaveLength(1)
      expect(reasoningParts[0]?.text).toContain('Signed native reasoning trace.')
    }

    // 3. Orphan tool-call repaired + orphan tool-result dropped + tool image lifted to follow-up user turn.
    const toolMessages = buildTurn1.messages.filter(m => m.role === 'tool')
    expect(toolMessages.some(m => m.toolCallId === 'call-orphan')).toBe(true)
    expect(toolMessages.some(m => m.toolCallId === 'call-nonexistent')).toBe(false)
    const liftedImageUserMsg = buildTurn1.messages.find(
      m =>
        m.role === 'user'
        && Array.isArray(m.content)
        && m.content.some(p => p.type === 'image'),
    )
    expect(liftedImageUserMsg).toBeDefined()

    // 4. REFUSES_OFF model NEVER receives 'off' (uses lowest non-'off' effort 'low') and clamps maxNonMaxOutputTokens.
    expect(buildTurn1.reasoning.effort).toBe('low')
    expect(buildTurn1.reasoning.wirePayload).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    })
    expect(buildTurn1.maxOutputTokens).toBe(8_192)
    expect(buildTurn1.developerRoleCount).toBe(0)
  })

  it('handles OpenCode free lane wire overhead, strips tool_choice: none, and coordinates RTK', () => {
    const tools: readonly LlmToolDefinition[] = [
      {
        name: 'search_files',
        description: 'Search workspace files.',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ]

    const built = buildContextForModel({
      sessionId: 'sess-opencode-free',
      model: MIMO_FREE_OPENCODE,
      candidates: [
        { id: 'c1', source: 'message', content: 'Explain the build failure.', metadata: { role: 'user' } },
        { id: 't1', source: 'tool_result', content: 'Raw verbose compiler output...', priority: 0.7 },
      ],
      tools,
      toolChoice: 'none',
      requestedEffort: 'off',
    })

    // wireOverheadTokens (4_500) + alwaysThinkingFactor (2 * 16_384 = 32_768) respected.
    expect(built.budget.profile.wireOverheadTokens).toBe(4_500)
    expect(built.budget.profile.reservedOutputTokens).toBe(32_768)
    // OpenCode free lane MUST NOT receive tool_choice: 'none'.
    expect(built.toolConfig.tools).toBeUndefined()
    expect(built.toolConfig.toolChoice).toBeUndefined()
    // RTK coordination enabled automatically from model.quirks.rtkDefaultOn.
    expect(built.rtkActive).toBe(true)
    expect(built.skipToolOutputPreCompaction).toBe(true)
    // Mandatory thinking model never receives 'off'.
    expect(built.reasoning.effort).toBe('low')
    expect(built.developerRoleCount).toBe(0)

    // Explicit caller override can disable RTK coordination when downstream RTK is off.
    const builtNoRtk = buildContextForModel({
      sessionId: 'sess-opencode-free-no-rtk',
      model: MIMO_FREE_OPENCODE,
      candidates: [],
      rtkActive: false,
    })
    expect(builtNoRtk.rtkActive).toBe(false)
    expect(builtNoRtk.skipToolOutputPreCompaction).toBe(false)
  })
})

describe('recordModelUsage M7 calibration feedback loop', () => {
  it('feeds WorkBuddy inclusive accounting without double-counting cached tokens', () => {
    const calibrator = new TokenCalibrator()

    // Inclusive: prompt_tokens (10_000) ALREADY includes cached_tokens (6_000).
    const res = recordModelUsage({
      calibrator,
      model: WORKBUDDY_REFUSES_OFF,
      rawUsage: {
        prompt_tokens: 10_000,
        completion_tokens: 800,
        prompt_tokens_details: { cached_tokens: 6_000 },
      },
      estimatedPromptTokens: 8_000,
      profile: 'ascii',
    })

    expect(res.recorded).toBe(true)
    expect(res.skippedReason).toBeNull()
    expect(res.usage.inputTokens).toBe(4_000)
    expect(res.usage.cacheReadTokens).toBe(6_000)
    expect(res.usage.totalPromptTokens).toBe(10_000)
    // Calibration factor = 10_000 / 8_000 = 1.25 (NOT 16_000 / 8_000 = 2.0!).
    expect(res.stats.factor).toBeCloseTo(1.25, 6)
    expect(calibrator.getFactor('ascii')).toBeCloseTo(1.25, 6)
  })

  it('feeds OFM/ZCode disjoint accounting summing uncached + cacheRead + cacheWrite accurately', () => {
    const calibrator = new TokenCalibrator()

    // Disjoint: input_tokens (4_000) + cache_read (6_000) + cache_write (500) = 10_500.
    const res = recordModelUsage({
      calibrator,
      model: ZCODE_GLM_53,
      rawUsage: {
        input_tokens: 4_000,
        output_tokens: 500,
        cache_read_input_tokens: 6_000,
        cache_creation_input_tokens: 500,
      },
      estimatedPromptTokens: 7_000,
      profile: 'cjk',
    })

    expect(res.recorded).toBe(true)
    expect(res.usage.totalPromptTokens).toBe(10_500)
    // Calibration factor = 10_500 / 7_000 = 1.5
    expect(res.stats.factor).toBeCloseTo(1.5, 6)
  })

  it('skips kilo-auto/free inflated multimodal usage so M7 calibration factor is never corrupted', () => {
    const calibrator = new TokenCalibrator()

    // Baseline healthy observation first: factor = 1.2
    recordModelUsage({
      calibrator,
      model: KILO_AUTO_FREE,
      rawUsage: { prompt_tokens: 6_000, completion_tokens: 400 },
      estimatedPromptTokens: 5_000,
      profile: 'ascii',
    })
    expect(calibrator.getFactor('ascii')).toBeCloseTo(1.2, 6)

    // Inflated multimodal usage exceeding contextWindow (999_999 > 128_000) -> sanitized & skipped!
    const inflated = recordModelUsage({
      calibrator,
      model: KILO_AUTO_FREE,
      rawUsage: { prompt_tokens: 999_999, completion_tokens: 200 },
      estimatedPromptTokens: 5_000,
      profile: 'ascii',
    })

    expect(inflated.usage.usageSanitized).toBe(true)
    expect(inflated.recorded).toBe(false)
    expect(inflated.skippedReason).toBe('usage-sanitized')
    // Calibration factor remains completely uncorrupted at 1.2!
    expect(calibrator.getFactor('ascii')).toBeCloseTo(1.2, 6)
    expect(calibrator.getStats('ascii').sampleCount).toBe(1)

    // Missing usage payload is also safely skipped.
    const missing = recordModelUsage({
      calibrator,
      model: KILO_AUTO_FREE,
      rawUsage: null,
      estimatedPromptTokens: 5_000,
      profile: 'ascii',
    })
    expect(missing.usage.noUsage).toBe(true)
    expect(missing.recorded).toBe(false)
    expect(missing.skippedReason).toBe('no-usage')
    expect(calibrator.getStats('ascii').sampleCount).toBe(1)
  })
})

describe('compactForOverflow WorkBuddy/OFM-safe chunked rescue', () => {
  function makeLongMessages(turnCount: number, charsPerMessage: number): LlmMessage[] {
    const messages: LlmMessage[] = [
      { role: 'system', content: 'Core agent system prompt.' },
    ]
    for (let i = 0; i < turnCount; i += 1) {
      messages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${String(i + 1)}: ${'x'.repeat(charsPerMessage)}`,
      })
    }
    return messages
  }

  it('rescues WorkBuddy 11115 overflow in chunks with non-off compactionEffort and M5 validation without account failover', async () => {
    expect(OVERFLOW_CHUNK_FRACTION).toBe(0.35)
    expect(OVERFLOW_TARGET_FRACTION).toBe(0.6)
    expect(OVERFLOW_MAX_ROUNDS).toBe(8)

    // Tiny 32K always-thinking WorkBuddy-style model so test runs fast and exercises multi-round chunking.
    const compactModel = makeModel({
      ...WORKBUDDY_REFUSES_OFF,
      contextWindow: 16_000,
      maxOutputTokens: 4_000,
      wireOverheadTokens: 500,
    })

    const overflowingMessages = makeLongMessages(16, 2_800) // ~11,200+ tokens > target (~4,050 tokens)
    const calls: OverflowSummarizerRequest[] = []

    const result = await compactForOverflow({
      model: compactModel,
      messages: overflowingMessages,
      triggerError: { providerCode: 11115, message: 'WorkBuddy context length exceeded' },
      summarizer: async (req) => {
        calls.push(req)
        return {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          summary: `Compacted round ${String(req.round)} covering ${String(req.chunk.length)} messages.`,
          keyFacts: [`Preserved key findings from round ${String(req.round)}.`],
          openQuestions: [],
          evidenceRefs: [`chunk-round-${String(req.round)}`],
          tokenCount: 48,
        }
      },
    })

    expect(result.status).toBe('target-reached')
    expect(result.compacted).toBe(true)
    expect(result.reachedTarget).toBe(true)
    expect(result.shouldFailoverAccount).toBe(false)
    expect(result.errorDisposition?.kind).toBe('context_overflow')
    expect(result.errorDisposition?.shouldFailoverAccount).toBe(false)
    expect(result.roundsExecuted).toBeGreaterThanOrEqual(2)
    expect(result.roundsExecuted).toBeLessThanOrEqual(OVERFLOW_MAX_ROUNDS)
    expect(result.finalTokens).toBeLessThanOrEqual(result.targetTokens)
    expect(result.snapshots).toHaveLength(result.roundsExecuted)
    expect(result.rejectedSnapshots).toHaveLength(0)

    // CRITICAL: canDisable: false model NEVER receives 'off' during /compact (fixes WorkBuddy 11133 deadlock!).
    expect(result.compactionEffort).toBe('low')
    for (const call of calls) {
      expect(call.reasoningEffort).toBe('low')
      expect(call.reasoningEffort).not.toBe('off')
      expect(call.reasoningWirePayload).toEqual({
        thinking: { type: 'adaptive' },
        output_config: { effort: 'low' },
      })
    }

    // Leading system message and most recent 2 turns survive intact.
    expect(result.messages[0]?.role).toBe('system')
    expect(result.messages[0]?.content).toBe('Core agent system prompt.')
    const lastContent = result.messages[result.messages.length - 1]?.content
    expect(typeof lastContent === 'string' && lastContent.startsWith('Turn 16:')).toBe(true)
    expect(result.messages.some(m => m.role === 'developer')).toBe(false)

    // All compacted summary output is strictly English.
    for (const msg of result.messages) {
      if (typeof msg.content === 'string') {
        expect(CJK_REGEX.test(msg.content)).toBe(false)
      }
    }
  })

  it('refuses invalid snapshots via M5 validateSnapshot before committing on OFM 4026 overflow', async () => {
    const compactModel = makeModel({
      ...ZCODE_GLM_53,
      contextWindow: 16_000,
      maxOutputTokens: 4_000,
      wireOverheadTokens: 1_000,
    })

    const overflowingMessages = makeLongMessages(12, 3_000)

    const result = await compactForOverflow({
      model: compactModel,
      messages: overflowingMessages,
      triggerError: { providerCode: 4026, message: 'Input exceeds maximum context window' },
      summarizer: async (req) => {
        if (req.round === 1) {
          return {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            summary: 'Valid round 1 summary.',
            keyFacts: ['Important retained fact from round 1.'],
            openQuestions: ['Pending verification step.'],
            evidenceRefs: [{ sessionId: 'sess-ofm', seqStart: 0, seqEnd: 4 }],
            tokenCount: 40,
          }
        }
        // Round 2 emits malformed/incomplete snapshot -> M5 MUST refuse commit!
        return {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          summary: '   ',
          keyFacts: [],
          openQuestions: [],
          evidenceRefs: [],
          tokenCount: 0,
        }
      },
    })

    expect(result.status).toBe('snapshot-rejected')
    expect(result.shouldFailoverAccount).toBe(false)
    expect(result.errorDisposition?.kind).toBe('context_overflow')
    // Round 1 valid snapshot committed; Round 2 invalid snapshot rejected before commit!
    expect(result.snapshots).toHaveLength(1)
    expect(result.rejectedSnapshots).toHaveLength(1)
    expect(result.rejectedSnapshots[0]?.round).toBe(2)
    expect(result.rejectedSnapshots[0]?.errors.length).toBeGreaterThanOrEqual(3)
    for (const err of result.rejectedSnapshots[0]?.errors ?? []) {
      expect(CJK_REGEX.test(err)).toBe(false)
    }
    // Resulting ZCode messages still obey <= 3 system blocks cap!
    expect(result.messages.filter(m => m.role === 'system').length).toBeLessThanOrEqual(3)
  })

  it('does not compact on non-overflow errors like ZCode 3012 risk penalty or WorkBuddy 14018 quota', async () => {
    const messages = makeLongMessages(10, 2_000)
    let called = false

    const zcodeRisk = await compactForOverflow({
      model: ZCODE_GLM_53,
      messages,
      triggerError: { providerCode: 3012, message: 'Risk penalty triggered' },
      summarizer: () => {
        called = true
        return {}
      },
    })

    expect(called).toBe(false)
    expect(zcodeRisk.status).toBe('not-overflow-error')
    expect(zcodeRisk.compacted).toBe(false)
    expect(zcodeRisk.roundsExecuted).toBe(0)
    expect(zcodeRisk.errorDisposition?.kind).toBe('risk_penalty')
    expect(zcodeRisk.shouldFailoverAccount).toBe(false)

    const wbQuota = await compactForOverflow({
      model: WORKBUDDY_REFUSES_OFF,
      messages,
      triggerError: { providerCode: 14018, message: 'Quota exhausted' },
      summarizer: () => {
        called = true
        return {}
      },
    })
    expect(called).toBe(false)
    expect(wbQuota.status).toBe('not-overflow-error')
    expect(wbQuota.errorDisposition?.kind).toBe('quota_exhausted')
    expect(wbQuota.shouldFailoverAccount).toBe(true)
  })

  it('uses off compactionEffort for disableable models and keeps tool pairs intact across chunks', async () => {
    const disableableModel = makeModel({
      contextWindow: 12_000,
      maxOutputTokens: 2_000,
      wireOverheadTokens: 500,
      reasoning: {
        supported: true,
        canDisable: true,
        efforts: ['off', 'low', 'medium', 'high'],
        defaultEffort: 'medium',
        dialect: 'reasoning_effort',
        alwaysThinkingFactor: 1,
      },
    })

    const messages: LlmMessage[] = [
      { role: 'system', content: 'System instruction.' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling tool with large context: ' + 'a'.repeat(12_000) },
          { type: 'tool-call', id: 'tc-1', name: 'analyze', arguments: '{"scope":"all"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'tc-1',
        name: 'analyze',
        content: 'Tool analysis result: ' + 'b'.repeat(12_000),
      },
      { role: 'user', content: 'Follow-up turn 1.' },
      { role: 'assistant', content: 'Follow-up reply 1.' },
    ]

    const observedChunks: (readonly LlmMessage[])[] = []
    const observedEfforts: string[] = []

    const result = await compactForOverflow({
      model: disableableModel,
      messages,
      triggerError: { code: 'CONTEXT_WINDOW', message: 'Prompt exceeds context window' },
      summarizer: (req) => {
        observedChunks.push(req.chunk)
        observedEfforts.push(req.reasoningEffort)
        return {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          summary: 'Summarized tool call and result pair cleanly.',
          keyFacts: ['Analysis completed without errors.'],
          openQuestions: [],
          evidenceRefs: ['tool-pair-1'],
          tokenCount: 30,
        }
      },
    })

    expect(result.status).toBe('target-reached')
    expect(result.compactionEffort).toBe('off')
    expect(observedEfforts).toEqual(['off'])
    // Tool-call and matching tool-result stayed together in chunk 1 (never split!).
    expect(observedChunks[0]?.some(m => m.role === 'assistant')).toBe(true)
    expect(observedChunks[0]?.some(m => m.role === 'tool' && m.toolCallId === 'tc-1')).toBe(true)
  })
})
