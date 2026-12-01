import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HealthBoard } from '@tzs/core'
import {
  CredentialVault,
  LlmService,
  computeModelContextProfile,
  normalizeMessagesForModel,
  normalizeUsage,
  type LlmRequest,
  type ModelDescriptor,
} from '@tzs/llm'
import {
  AGGREGATE_PROVIDERS,
  ALL_OUR_FREE_MODEL_ROUTES,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  ChannelPackAccountPool,
  ChannelPackPoolError,
  ChannelPackProviderAdapter,
  ComboRouter,
  DEAD_MODELS_SCHEMA,
  DEAD_MODEL_TTL_MS,
  DEFAULT_REFRESH_INTERVAL_MS,
  EAC_MODELS,
  FreeModelAdapter,
  ModelQueuedError,
  ModelSerialGate,
  OPENCODE_FREE_MODELS,
  OPENCODE_FREE_WIRE_OVERHEAD_TOKENS,
  PERMANENT_LOCKS_SCHEMA,
  QODER_CN_STATIC_MODELS,
  QODER_STATIC_MODELS,
  QueueRotation,
  QueueRotationError,
  REFRESH_EXPIRY_LEAD_MS,
  RefreshScheduler,
  ROUTE_MAIN,
  ROUTE_REGION,
  TRAE_FALLBACK_MODELS,
  TRAE_MAX_ROTATE,
  TRAE_RATE_LIMIT_FALLBACK_MS,
  ZCODE_FALLBACK_MODELS,
  ZCODE_MODEL_GAP_MS,
  ZCODE_WIRE_OVERHEAD_TOKENS,
  buildComboCatalog,
  buildComboModel,
  buildSubscriptionModel,
  buildTraeFallbackModels,
  claimContextWindow,
  clientToolWireName,
  createOpenAiCompatibleTransport,
  createOurFreeModelPlugin,
  credentialRefForAccount,
  isBlockedGatewayModel,
  isFreeLane,
  isModelGoneError,
  nextUtc8DayStartMs,
  normalizeCombos,
  parseAggregateModels,
  parseEacModels,
  parseKiloModels,
  parseOpenCodeModels,
  parseTraeSoloCatalog,
  type AdapterTransport,
  type PreparedLlmDispatch,
  type RawTransportCompletion,
} from '../src/index.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-ofm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

// ---------------------------------------------------------------------------
// 1. Complete 7-Lane Catalog Integrity
// ---------------------------------------------------------------------------

describe('7-lane model catalogs', () => {
  it('exposes all 16 Lane A OpenCode Free models with exact capacities and quirks', () => {
    expect(OPENCODE_FREE_MODELS).toHaveLength(16)
    const byId = new Map(OPENCODE_FREE_MODELS.map(m => [m.id, m]))

    // Verify critical boundary models
    const jev = byId.get('jev-1.13-free')
    expect(jev).toBeDefined()
    expect(jev?.contextWindow).toBe(32_768)
    expect(jev?.maxOutputTokens).toBe(4_096)
    expect(jev?.reasoning.supported).toBe(false)

    const ds41 = byId.get('deepseek-v4.1-flash-free')
    expect(ds41?.contextWindow).toBe(1_048_576)
    expect(ds41?.maxOutputTokens).toBe(384_000)
    expect(ds41?.reasoning.canDisable).toBe(true)

    const glmFree = byId.get('glm-5.3-flash-free')
    expect(glmFree?.contextWindow).toBe(1_048_576)
    expect(glmFree?.maxOutputTokens).toBe(131_072)
    expect(glmFree?.reasoning.canDisable).toBe(false)
    expect(glmFree?.reasoning.alwaysThinkingFactor).toBe(2)

    const bunny = byId.get('space-bunny-free')
    expect(bunny?.contextWindow).toBe(1_048_576)
    expect(bunny?.maxOutputTokens).toBe(524_288)
    expect(bunny?.reasoning.canDisable).toBe(false)

    const mimo26 = byId.get('mimo-v2.6-flash-free')
    expect(mimo26?.reasoning.canDisable).toBe(false)
    expect(mimo26?.reasoning.alwaysThinkingFactor).toBe(2)

    const mimo25 = byId.get('mimo-v2.5-free')
    expect(mimo25?.reasoning.canDisable).toBe(false)
    expect(mimo25?.reasoning.alwaysThinkingFactor).toBe(2)

    const muse13 = byId.get('muse-spark-1.3-contributor-free')
    expect(muse13?.wire).toBe('openai-responses')
    expect(muse13?.regionSensitive).toBe(true)
    expect(muse13?.provider).toBe(ROUTE_REGION)

    const unionAlpha = byId.get('union-alpha')
    expect(unionAlpha?.wire).toBe('messages-v1')
    expect(unionAlpha?.contextWindow).toBe(262_144)

    for (const model of OPENCODE_FREE_MODELS) {
      expect(model.wireOverheadTokens).toBe(OPENCODE_FREE_WIRE_OVERHEAD_TOKENS)
      expect(model.quirks.disallowToolChoiceNone).toBe(true)
      expect(model.quirks.rtkDefaultOn).toBe(true)
      expect(model.isFree).toBe(true)
    }

    // Dynamic parser filters paid IDs and preserves free + -vl vision inference
    expect(isFreeLane('big-pickle')).toBe(true)
    expect(isFreeLane('union-alpha')).toBe(true)
    expect(isFreeLane('paid-only-model')).toBe(false)
    const dynamic = parseOpenCodeModels({
      data: [
        { id: 'deepseek-v4.1-flash-free' },
        { id: 'paid-only-model' },
        { id: 'nemotron-4-mini-vl-free' },
      ],
    })
    expect(dynamic.map(m => m.id)).toEqual(['deepseek-v4.1-flash-free', 'nemotron-4-mini-vl-free'])
    expect(dynamic[1]?.vision).toBe(true)
  })

  it('exposes all 9 Lane B EAC Co-Paid Sealed models and dynamic parseEacModels', () => {
    expect(EAC_MODELS).toHaveLength(9)
    const glm53 = EAC_MODELS.find(m => m.id === 'z-ai/glm-5.3')
    expect(glm53?.reasoning.dialect).toBe('output_config')
    expect(glm53?.reasoning.canDisable).toBe(false)
    expect(glm53?.vision).toBe(false)

    const parsed = parseEacModels({
      data: [{ id: 'z-ai/glm-5.3' }, { id: 'custom-org/new-vl-model' }],
    })
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.reasoning.dialect).toBe('output_config')
    expect(parsed[1]?.vision).toBe(true)
  })

  it('parses Lane C Kilo free pool with sanitizeInflatedUsage and mandatory-reasoning rules', () => {
    const models = parseKiloModels([
      { id: 'paid/model', isFree: false, context_length: 128_000 },
      {
        id: 'kilo-auto/free',
        name: 'Kilo: Auto (free)',
        isFree: true,
        context_length: 200_000,
        supported_parameters: ['reasoning'],
      },
      {
        id: 'stepfun/step-3.5-flash:free',
        name: 'StepFun: Step 3.5 Flash (free)',
        isFree: true,
        context_length: 131_072,
        supported_parameters: ['reasoning'],
      },
      {
        id: 'liquid/lfm-2:free',
        isFree: true,
        supported_parameters: ['reasoning'],
      },
      {
        id: 'thinkingmachines/tm-1:free',
        isFree: true,
        supported_parameters: ['reasoning'],
      },
      {
        id: 'openrouter/free',
        isFree: true,
        supported_parameters: ['reasoning'],
      },
      {
        id: 'nvidia/nemotron-3.5-lightning:free',
        name: 'NVIDIA: Nemotron 3.5 Lightning (free)',
        isFree: true,
        context_length: 128_000,
        architecture: { input_modalities: ['text', 'image'] },
        supported_parameters: ['reasoning'],
      },
    ])

    expect(models.map(m => m.id)).not.toContain('paid/model')
    const byId = new Map(models.map(m => [m.id, m]))
    expect(byId.get('kilo-auto/free')?.quirks.sanitizeInflatedUsage).toBe(true)
    expect(byId.get('kilo-auto/free')?.reasoning.canDisable).toBe(false)
    expect(byId.get('stepfun/step-3.5-flash:free')?.reasoning.canDisable).toBe(false)
    expect(byId.get('liquid/lfm-2:free')?.reasoning.canDisable).toBe(false)
    expect(byId.get('thinkingmachines/tm-1:free')?.reasoning.canDisable).toBe(false)
    expect(byId.get('openrouter/free')?.reasoning.canDisable).toBe(false)
    expect(byId.get('nvidia/nemotron-3.5-lightning:free')?.reasoning.canDisable).toBe(true)
    expect(byId.get('nvidia/nemotron-3.5-lightning:free')?.vision).toBe(true)

    // Verify inflated multimodal usage sanitization via @tzs/llm normalizeUsage
    const kiloAuto = byId.get('kilo-auto/free')!
    const sanitized = normalizeUsage({ prompt_tokens: 999_999, completion_tokens: 50 }, kiloAuto)
    expect(sanitized.usageSanitized).toBe(true)
    expect(sanitized.inputTokens).toBe(0)
  })

  it('exposes clean Lane D aggregate providers including 2M bazaarlink/grok-4.20 and local servers', () => {
    const providerIds = AGGREGATE_PROVIDERS.map(p => p.id)
    for (const required of [
      'ollama',
      'lmstudio',
      'llamacpp',
      'deepseek',
      'baidu',
      'openai_api',
      'glm',
      'minimax-cn',
      'moonshot',
      'qwen',
      'nvidia_nim',
      'bazaarlink',
    ]) {
      expect(providerIds).toContain(required)
    }

    const models = parseAggregateModels({
      enabled: true,
      providers: {
        bazaarlink: { enabled: true, apiKey: 'test-key' },
        ollama: { enabled: true, models: ['qwen3:8b'] },
        deepseek: { enabled: true }, // missing API key -> skipped
      },
    })
    const grok = models.find(m => m.id === 'bazaarlink/grok-4.20')
    expect(grok).toBeDefined()
    expect(grok?.contextWindow).toBe(2_000_000)

    const ollamaModel = models.find(m => m.id === 'ollama/qwen3:8b')
    expect(ollamaModel).toBeDefined()
    expect(ollamaModel?.isFree).toBe(true)
    expect(models.some(m => m.id.startsWith('deepseek/'))).toBe(false)
  })

  it('builds Lane E subscription models and enforces Magpie gateway policy filter', () => {
    const clean = buildSubscriptionModel('my-sub', 'gpt-5.4')
    expect(clean.contextWindow).toBe(131_072)
    expect(clean.maxOutputTokens).toBe(8_192)
    expect(clean.lane).toBe('subscription')

    for (const blocked of [
      'workbuddy',
      'workbuddy-ai',
      'codebuddy',
      'huaweicloud',
      'modelarts',
      'codearts',
    ]) {
      expect(isBlockedGatewayModel(blocked)).toBe(true)
      expect(() => buildSubscriptionModel(blocked, 'glm-5.3')).toThrow(/blocked by gateway policy/i)
    }
    expect(isBlockedGatewayModel({ owned_by: 'Huawei Cloud' })).toBe(true)
    expect(isBlockedGatewayModel({ id: 'clean-model', owned_by: 'deepseek' })).toBe(false)
  })

  it('exposes Lane G Qoder (17), QoderCN (14 + real ceilings), TRAE (31, dev vs Max), and ZCode (2, 3-block cap)', () => {
    // Qoder: 17 static models, all vision=true, disallowDeveloperRole=true
    expect(QODER_STATIC_MODELS).toHaveLength(17)
    for (const model of QODER_STATIC_MODELS) {
      expect(model.vision).toBe(true)
      expect(model.quirks.disallowDeveloperRole).toBe(true)
    }
    const qf = QODER_STATIC_MODELS.find(m => m.id === 'qfmodel')
    expect(qf?.isFree).toBe(true)
    expect(qf?.pricing.priceFactor).toBe(0)
    const q38 = QODER_STATIC_MODELS.find(m => m.id === 'qmodel_38max')
    expect(q38?.pricing.offPeakDiscount).toBe(true)

    // QoderCN: 14 static models, real serving ceilings, mmodel 200K vision=false
    expect(QODER_CN_STATIC_MODELS).toHaveLength(14)
    const cnById = new Map(QODER_CN_STATIC_MODELS.map(m => [m.id, m]))
    expect(cnById.has('q37fmodel')).toBe(true)
    expect(cnById.has('gm51model')).toBe(true)
    expect(cnById.get('mmodel')?.contextWindow).toBe(200_000)
    expect(cnById.get('mmodel')?.vision).toBe(false)
    expect(cnById.get('dmodel')?.realServingCeiling).toBe(850_000)
    expect(cnById.get('qfmodel')?.realServingCeiling).toBe(980_000)
    expect(cnById.get('dfmodel')?.realServingCeiling).toBe(995_000)

    // Verify context profile honors realServingCeiling
    const dmodelProfile = computeModelContextProfile(cnById.get('dmodel')!)
    expect(dmodelProfile.effectiveContextWindow).toBe(850_000)

    // TRAE: 31 clean fallback models, dev 200K vs Max 1M, hidden subagents
    expect(TRAE_FALLBACK_MODELS).toHaveLength(31)
    expect(TRAE_FALLBACK_MODELS.find(m => m.id === 'DeepSeek-V4-Pro')?.contextWindow).toBe(200_000)
    expect(TRAE_FALLBACK_MODELS.find(m => m.id === 'browser_use_subagent')?.isHidden).toBe(true)
    expect(TRAE_FALLBACK_MODELS.find(m => m.id === 'summary')?.isHidden).toBe(true)
    for (const model of TRAE_FALLBACK_MODELS) {
      expect(model.quirks.disallowDeveloperRole).toBe(true)
      expect(model.quirks.maxNonMaxOutputTokens).toBe(64_000)
    }
    const traeMax = buildTraeFallbackModels({ maxMode: true })
    expect(traeMax.find(m => m.id === 'DeepSeek-V4-Pro')?.contextWindow).toBe(1_000_000)
    expect(traeMax.find(m => m.id === 'sagitta')?.contextWindow).toBe(200_000)

    const soloParsed = parseTraeSoloCatalog(
      [
        { id: 'deepseek-v4.1-flash', function: 'chat', context_window_tokens: 200_000 }, // rejected non-callable channel
        {
          id: 'deepseek-v4.1-flash',
          function: 'solo_agent',
          context_window_tokens: 200_000,
          display_config: { max_mode: true },
        },
        { id: 'internal-hidden', function: 'solo_agent', is_invisible_to_user: true },
      ],
      { maxMode: true },
    )
    expect(soloParsed).toHaveLength(1)
    expect(soloParsed[0]?.contextWindow).toBe(1_000_000)

    // ZCode: 2 fallback models, messages-v1, output_config, 3-system-block cap
    expect(ZCODE_FALLBACK_MODELS).toHaveLength(2)
    const zFlash = ZCODE_FALLBACK_MODELS.find(m => m.id === 'GLM-5.3-Flash')!
    const zPro = ZCODE_FALLBACK_MODELS.find(m => m.id === 'GLM-5.3')!
    expect(zFlash.vision).toBe(true)
    expect(zPro.vision).toBe(false)
    for (const model of [zFlash, zPro]) {
      expect(model.contextWindow).toBe(1_000_000)
      expect(model.maxOutputTokens).toBe(128_000)
      expect(model.wire).toBe('messages-v1')
      expect(model.reasoning.dialect).toBe('output_config')
      expect(model.reasoning.canDisable).toBe(false)
      expect(model.reasoning.efforts).toEqual(['low', 'high', 'max'])
      expect(model.reasoning.defaultEffort).toBe('max')
      expect(model.reasoning.alwaysThinkingFactor).toBe(2)
      expect(model.caching.mode).toBe('explicit-breakpoints')
      expect(model.caching.accounting).toBe('disjoint')
      expect(model.caching.perAccountIsolated).toBe(true)
      expect(model.caching.maxSystemBlocks).toBe(3)
      expect(model.caching.cacheBreakpoints).toBe(2)
      expect(model.wireOverheadTokens).toBe(ZCODE_WIRE_OVERHEAD_TOKENS)
      expect(model.quirks.disallowDeveloperRole).toBe(true)
    }

    // Verify 3-system-block cap is enforced by @tzs/llm normalizeMessagesForModel
    const normalizedZcode = normalizeMessagesForModel(
      [
        { role: 'system', content: 'S1' },
        { role: 'system', content: 'S2' },
        { role: 'system', content: 'S3' },
        { role: 'developer', content: 'S4' },
        { role: 'user', content: 'hello' },
      ],
      zFlash,
    )
    expect(normalizedZcode.filter(m => m.role === 'system')).toHaveLength(3)
  })

  it('resolves claimContextWindow across all 3 tiers cleanly', () => {
    const overrides = { 'qodercn/dmodel': 850_000, 'trae/custom': 500_000 }
    // Tier 1 clamps reported value to serving ceiling
    expect(claimContextWindow(overrides, { key: 'qodercn/dmodel', reported: 1_000_000 })).toBe(850_000)
    // Tier 2 keeps smaller reported value
    expect(claimContextWindow(overrides, { key: 'qodercn/dmodel', reported: 200_000 })).toBe(200_000)
    // Tier 1 supplies ceiling when candidate has no numbers
    expect(claimContextWindow(overrides, { key: 'trae/custom' })).toBe(500_000)
    // Tier 3 falls back to 200,000 when neither override nor candidate exists
    expect(claimContextWindow(overrides, { key: 'trae/unknown' })).toBe(200_000)
    expect(claimContextWindow(undefined, undefined, 131_072)).toBe(131_072)
  })
})

// ---------------------------------------------------------------------------
// 2. Lane F — Combo Capability Intersection & All 5 Strategies
// ---------------------------------------------------------------------------

describe('Lane F combos and ComboRouter', () => {
  it('computes strict capability intersection and rejects cyclic combos', () => {
    const ds41 = OPENCODE_FREE_MODELS.find(m => m.id === 'deepseek-v4.1-flash-free')!
    const glmNoOff = OPENCODE_FREE_MODELS.find(m => m.id === 'glm-5.3-flash-free')!
    const jev = OPENCODE_FREE_MODELS.find(m => m.id === 'jev-1.13-free')!

    const combo = buildComboModel(
      { id: 'combo:mixed', name: 'Mixed', strategy: 'fallback', stickyLimit: 1 },
      [ds41, glmNoOff, jev],
    )
    expect(combo.contextWindow).toBe(32_768)
    expect(combo.maxOutputTokens).toBe(4_096)
    expect(combo.vision).toBe(false) // jev lacks vision
    expect(combo.reasoning.supported).toBe(true) // some support reasoning
    expect(combo.reasoning.canDisable).toBe(false) // glm cannot disable
    expect(combo.reasoning.alwaysThinkingFactor).toBe(2)

    const defs = normalizeCombos([
      { id: 'combo:a', name: 'A', models: ['combo:b'], strategy: 'fallback' },
      { id: 'combo:b', name: 'B', models: ['combo:a'], strategy: 'fallback' },
      { id: 'combo:ok', name: 'OK', models: [ds41.id, jev.id], strategy: 'round-robin', stickyLimit: 2 },
    ])
    const built = buildComboCatalog(defs, OPENCODE_FREE_MODELS)
    expect(built.map(c => c.id)).toEqual(['combo:ok'])
  })

  it('routes across all 5 strategies including round-robin stickyLimit', () => {
    const m1 = OPENCODE_FREE_MODELS.find(m => m.id === 'deepseek-v4.1-flash-free')!
    const m2 = OPENCODE_FREE_MODELS.find(m => m.id === 'glm-5.3-flash-free')!
    const m3 = OPENCODE_FREE_MODELS.find(m => m.id === 'big-pickle')!
    const catalog: readonly ModelDescriptor[] = [m1, m2, m3]
    const router = new ComboRouter()

    // 1. fallback
    const fb = buildComboModel({ id: 'combo:fb', name: 'FB', strategy: 'fallback', stickyLimit: 1 }, catalog)
    expect(router.resolveCandidates(fb, catalog).map(m => m.id)).toEqual([m1.id, m2.id, m3.id])

    // 2. round-robin with stickyLimit=2 (cache affinity!)
    const rr = buildComboModel({ id: 'combo:rr', name: 'RR', strategy: 'round-robin', stickyLimit: 2 }, catalog)
    expect(router.resolveCandidates(rr, catalog, { peek: true })[0]?.id).toBe(m1.id)
    expect(router.resolveCandidates(rr, catalog)[0]?.id).toBe(m1.id) // turn 1
    expect(router.resolveCandidates(rr, catalog)[0]?.id).toBe(m1.id) // turn 2 (sticky)
    expect(router.resolveCandidates(rr, catalog)[0]?.id).toBe(m2.id) // turn 3 (rotated)
    expect(router.resolveCandidates(rr, catalog)[0]?.id).toBe(m2.id) // turn 4 (sticky)
    expect(router.resolveCandidates(rr, catalog)[0]?.id).toBe(m3.id) // turn 5 (rotated)

    const now = Date.parse('2026-11-27T10:00:00.000Z')
    const checkedAt = '2026-11-27T09:58:00.000Z'

    // 3. smart (soonest non-exhausted reset wins; exhausted dropped)
    const smart = buildComboModel({ id: 'combo:smart', name: 'Smart', strategy: 'smart', stickyLimit: 1 }, catalog)
    const smartOrder = router.resolveCandidates(smart, catalog, {
      now,
      quota: {
        [m1.id]: { status: 'ok', checkedAt, windows: [{ remainingPercent: 0, resetsAt: '2026-11-27T10:30:00.000Z' }] },
        [m2.id]: { status: 'ok', checkedAt, windows: [{ remainingPercent: 50, resetsAt: '2026-11-27T18:00:00.000Z' }] },
        [m3.id]: { status: 'ok', checkedAt, windows: [{ remainingPercent: 30, resetsAt: '2026-11-27T12:00:00.000Z' }] },
      },
    })
    expect(smartOrder.map(m => m.id)).toEqual([m3.id, m2.id])

    // 4. usage (least-called first)
    const usage = buildComboModel({ id: 'combo:usage', name: 'Usage', strategy: 'usage', stickyLimit: 1 }, catalog)
    const usageOrder = router.resolveCandidates(usage, catalog, {
      now,
      usage: { [m1.id]: 12, [m2.id]: 3, [m3.id]: 7 },
    })
    expect(usageOrder.map(m => m.id)).toEqual([m2.id, m3.id, m1.id])

    // 5. pace (highest remaining%/hour on weekly window first)
    const pace = buildComboModel({ id: 'combo:pace', name: 'Pace', strategy: 'pace', stickyLimit: 1 }, catalog)
    const paceOrder = router.resolveCandidates(pace, catalog, {
      now,
      quota: {
        // 40% / 10h = 4%/h
        [m1.id]: { status: 'ok', checkedAt, windows: [{ kind: 'weekly', remainingPercent: 40, resetsAt: '2026-11-27T20:00:00.000Z' }] },
        // 60% / 2h = 30%/h (highest burn allowance -> first!)
        [m2.id]: { status: 'ok', checkedAt, windows: [{ kind: 'weekly', remainingPercent: 60, resetsAt: '2026-11-27T12:00:00.000Z' }] },
        // 20% / 20h = 1%/h
        [m3.id]: { status: 'ok', checkedAt, windows: [{ kind: 'weekly', remainingPercent: 20, resetsAt: '2026-11-28T06:00:00.000Z' }] },
      },
    })
    expect(paceOrder.map(m => m.id)).toEqual([m2.id, m1.id, m3.id])
  })
})

// ---------------------------------------------------------------------------
// 3. Channel-Pack Account Pool, Persistence, TTL, Bootstrap, Scheduler & Backup
// ---------------------------------------------------------------------------

describe('ChannelPackAccountPool', () => {
  it('honors strict manual priority order, reorderAccounts, and skips disabled accounts', async () => {
    const dir = await makeTempDir()
    const vault = new CredentialVault({ baseDir: join(dir, 'vault') })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault })

    await pool.addAccount({ id: 'q1', provider: 'qoder', credential: { access_token: 'tok-q1' } })
    await pool.addAccount({ id: 't1', provider: 'trae', credential: { access_token: 'tok-t1' } })
    await pool.addAccount({ id: 'q2', provider: 'qoder', credential: { access_token: 'tok-q2' } })
    await pool.addAccount({ id: 'q3', provider: 'qoder', enabled: false, credential: { access_token: 'tok-q3' } })

    expect((await pool.getAvailableAccount('qoder', 'qfmodel'))?.entry.id).toBe('q1')

    await pool.reorderAccounts('qoder', ['q3', 'q2', 'q1'])
    // q3 is disabled -> skipped; q2 is now highest enabled priority
    expect((await pool.getAvailableAccount('qoder', 'qfmodel'))?.entry.id).toBe('q2')
    // TRAE position unaffected (still at global index 1)
    expect(pool.listAllAccounts().map(a => a.id)).toEqual(['q3', 't1', 'q2', 'q1'])

    // Exact set validation rejects mismatched reorder lists
    await expect(pool.reorderAccounts('qoder', ['q1', 'q2'])).rejects.toBeInstanceOf(ChannelPackPoolError)
  })

  it('enforces monotonic-max modelRateLimits, UTC+8 midnight math, and sweepExpiredRateLimits', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.parse('2026-11-27T10:00:00.000Z') // 18:00 UTC+8
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })

    await pool.addAccount({ id: 'q1', provider: 'qoder', credential: { access_token: 't1' } })
    await pool.addAccount({ id: 'q2', provider: 'qoder', credential: { access_token: 't2' } })

    // Next UTC+8 midnight from 18:00+08:00 is 6 hours later (16:00Z)
    const midnight = nextUtc8DayStartMs(nowMs)
    expect(midnight).toBe(Date.parse('2026-11-27T16:00:00.000Z'))
    expect(TRAE_RATE_LIMIT_FALLBACK_MS).toBe(3_600_000)

    // Monotonic-max: 6h limit cannot be shortened by 1h fallback
    expect(await pool.markModelRateLimited('q1', 'qfmodel', midnight)).toBe(true)
    expect(await pool.markModelRateLimited('q1', 'qfmodel', nowMs + 3_600_000)).toBe(false)
    expect(await pool.markModelRateLimited('q1', 'qfmodel', Number.NaN)).toBe(false)
    expect(pool.findAccount('q1')?.modelRateLimits?.qfmodel).toBe(midnight)

    // q1 skipped while rate-limited -> picks q2
    expect((await pool.getAvailableAccount('qoder', 'qfmodel'))?.entry.id).toBe('q2')

    // Advance past midnight and sweep
    nowMs = midnight + 1_000
    expect(await pool.sweepExpiredRateLimits()).toBe(1)
    expect(pool.findAccount('q1')?.modelRateLimits).toBeUndefined()
    expect((await pool.getAvailableAccount('qoder', 'qfmodel'))?.entry.id).toBe('q1')
  })

  it('isolates permanent-locks.json from state.json rewrites and enforces 30-day TTL on dead-models.json', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.parse('2026-11-01T00:00:00.000Z')
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })

    await pool.setPermanentLocked('qoder', true)
    await pool.addAccount({ id: 'q1', provider: 'qoder', credential: { access_token: 't1' } })

    // Verify separate files + schema tags on disk
    const lockDoc = JSON.parse(await readFile(pool.permanentLocksPath, 'utf8')) as Record<string, unknown>
    expect(lockDoc.schema).toBe(PERMANENT_LOCKS_SCHEMA)
    expect((lockDoc.locks as Record<string, boolean>).qoder).toBe(true)

    // Externally rewrite state.json with minimal content (simulating older writer)
    await writeFile(pool.statePath, JSON.stringify({ accounts: [], disabledModels: {} }), 'utf8')
    const poolReloaded = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })
    await poolReloaded.load()
    expect(poolReloaded.permanentLocked('qoder')).toBe(true)

    // Dead models: conservative classifier + 30-day TTL pruning
    expect(isModelGoneError(new Error('model not found'))).toBe(true)
    expect(isModelGoneError(new Error('model rate limit exceeded'))).toBe(false)
    expect(isModelGoneError(new Error('insufficient quota for model'))).toBe(false)

    expect(await poolReloaded.recordDeadModel('qoder', 'obsolete-model', 'model not found')).toBe(true)
    const deadDoc = JSON.parse(await readFile(poolReloaded.deadModelsPath, 'utf8')) as Record<string, unknown>
    expect(deadDoc.schema).toBe(DEAD_MODELS_SCHEMA)
    expect(poolReloaded.deadModelIdsFor('qoder').has('obsolete-model')).toBe(true)

    // Advance 31 days -> automatically pruned
    nowMs += DEAD_MODEL_TTL_MS + 86_400_000
    expect(poolReloaded.deadModelIdsFor('qoder').has('obsolete-model')).toBe(false)
    expect(await poolReloaded.pruneExpiredDeadModels()).toBe(1)
  })

  it('bootstraps accounts from CredentialVault when state.json is absent', async () => {
    const dir = await makeTempDir()
    const vault = new CredentialVault({ baseDir: join(dir, 'vault') })

    await vault.save({
      accountId: credentialRefForAccount('qoder', 'alpha'),
      provider: 'qoder',
      label: 'Alpha',
      data: { access_token: 'tok-a', refresh_token: 'ref-a' },
    })
    await vault.save({
      accountId: credentialRefForAccount('zcode', 'beta'),
      provider: 'zcode',
      data: { zcode_jwt: 'jwt-b' },
    })

    const pool = new ChannelPackAccountPool({ stateDir: dir, vault })
    const recovered = await pool.bootstrapFromVault()
    expect(recovered).toBe(2)
    expect(pool.listAccountsByProvider('qoder').map(a => a.id)).toEqual(['alpha'])
    expect(pool.listAccountsByProvider('zcode').map(a => a.id)).toEqual(['beta'])
    expect((await pool.getAvailableAccount('qoder', 'qfmodel'))?.credential.access_token).toBe('tok-a')
  })

  it('runs background RefreshScheduler including disabled accounts and cleans up timers on stop()', async () => {
    vi.useFakeTimers()
    const dir = await makeTempDir()
    const nowMs = Date.parse('2026-11-27T10:00:00.000Z')
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })

    await pool.addAccount({
      id: 'enabled-expiring',
      provider: 'qoder',
      enabled: true,
      expiresAt: nowMs + 10 * 60_000, // within 1h lead
      credential: { access_token: 'old-1' },
    })
    await pool.addAccount({
      id: 'disabled-expiring',
      provider: 'qoder',
      enabled: false,
      expiresAt: nowMs + 15 * 60_000, // disabled, still refreshed!
      credential: { access_token: 'old-2' },
    })
    await pool.addAccount({
      id: 'fresh-account',
      provider: 'qoder',
      enabled: true,
      expiresAt: nowMs + 5 * REFRESH_EXPIRY_LEAD_MS, // far from expiry -> skipped
      credential: { access_token: 'fresh' },
    })

    const checkedInIds: string[] = []
    const scheduler = new RefreshScheduler({
      pool,
      now: () => nowMs,
      refreshAccount: async (account) => ({
        credential: { access_token: `new-${account.id}` },
        expiresAt: nowMs + 12 * 3_600_000,
      }),
      autoCheckin: async (account) => {
        checkedInIds.push(account.id)
        return true
      },
    })

    const summary = await scheduler.refreshAll()
    expect(summary.refreshed).toEqual(['enabled-expiring', 'disabled-expiring'])
    expect(summary.skipped).toEqual(['fresh-account'])
    expect(checkedInIds).toEqual(['enabled-expiring', 'disabled-expiring', 'fresh-account'])
    expect((await pool.resolveCredentialForAccount('disabled-expiring'))?.access_token).toBe('new-disabled-expiring')

    expect(DEFAULT_REFRESH_INTERVAL_MS).toBe(30 * 60_000)
    scheduler.start()
    expect(scheduler.isRunning()).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    scheduler.stop()
    expect(scheduler.isRunning()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('exports and imports self-contained channel-pack/backup bundles cleanly', async () => {
    const dirA = await makeTempDir()
    const vaultA = new CredentialVault({ baseDir: join(dirA, 'vault') })
    const poolA = new ChannelPackAccountPool({ stateDir: dirA, vault: vaultA })

    await poolA.addAccount({ id: 'q1', provider: 'qoder', nickname: 'Main', credential: { access_token: 'sec-1' } })
    await poolA.setModelDisabled('qoder', 'auto', true)
    await poolA.setPermanentLocked('qoder', true)
    await poolA.setGatewayEnabled(false)
    await poolA.setProviderOrder(['zcode', 'qoder'])

    const exported = await poolA.exportBackup()
    expect(exported.payload.format).toBe(BACKUP_FORMAT)
    expect(exported.payload.version).toBe(BACKUP_VERSION)
    expect(exported.warnings).toHaveLength(0)

    const dirB = await makeTempDir()
    const vaultB = new CredentialVault({ baseDir: join(dirB, 'vault') })
    const poolB = new ChannelPackAccountPool({ stateDir: dirB, vault: vaultB })

    const imported = await poolB.importBackup(JSON.stringify(exported.payload))
    expect(imported.accountsImported).toBe(1)
    expect(imported.credentialsImported).toBe(1)
    expect(imported.missingCredentials).toBe(0)
    expect(poolB.permanentLocked('qoder')).toBe(true)
    expect(poolB.disabledModelsFor('qoder').has('auto')).toBe(true)
    expect(poolB.gatewayEnabled()).toBe(false)
    expect(poolB.providerOrder()).toEqual(['zcode', 'qoder'])
    expect((await poolB.getAvailableAccount('qoder', 'qfmodel'))?.credential.access_token).toBe('sec-1')

    await expect(poolB.importBackup({ format: 'wrong', version: 99 })).rejects.toBeInstanceOf(ChannelPackPoolError)
  })
})

// ---------------------------------------------------------------------------
// 4. QueueRotation & Provider Failover Rules (Qoder, TRAE, ZCode)
// ---------------------------------------------------------------------------

describe('QueueRotation and Channel-Pack failover rules', () => {
  it('rotates Qoder 10605 after 3 queued retries or 20s elapsed WITHOUT writing modelRateLimits, and enforces refresh budget', async () => {
    const dir = await makeTempDir()
    let nowMs = 1_000_000
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })
    await pool.addAccount({ id: 'q1', provider: 'qoder', credential: { access_token: 'tok-1' } })
    await pool.addAccount({ id: 'q2', provider: 'qoder', credential: { access_token: 'tok-2' } })

    const rotation = new QueueRotation({
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms
      },
    })

    const calls: string[] = []
    const answer = await rotation.run(
      {
        provider: 'qoder',
        model: 'qfmodel',
        selectAccount: async (excluded) => {
          const picked = await pool.getAvailableAccount('qoder', 'qfmodel', excluded)
          return picked === null ? null : { accountId: picked.entry.id, credential: picked.credential }
        },
      },
      async (pinned) => {
        calls.push(pinned.accountId)
        if (pinned.accountId === 'q1') {
          // Verify refresh budget: 1 initial + 1 auth per account/turn
          if (calls.length === 1) {
            expect(rotation.consumeRefreshBudget('q1', 'initial')).toBe(true)
            expect(rotation.consumeRefreshBudget('q1', 'initial')).toBe(false)
            expect(rotation.consumeRefreshBudget('q1', 'auth')).toBe(true)
            await expect(
              rotation.withRefreshBudget('q1', 'auth', async () => 'nope'),
            ).rejects.toBeInstanceOf(QueueRotationError)
          }
          throw new ModelQueuedError('qoder', 'queued', { retryAfterMs: 1_000 })
        }
        return `ok-from-${pinned.accountId}`
      },
    )

    expect(answer).toBe('ok-from-q2')
    // 3 queued attempts on q1 -> rotates to q2 on attempt 4
    expect(calls).toEqual(['q1', 'q1', 'q1', 'q2'])
    // Critically: modelRateLimits was NEVER written on q1!
    expect(pool.findAccount('q1')?.modelRateLimits).toBeUndefined()
  })

  it('handles Qoder 110 daily billing reset (UTC+8 midnight + rotate)', async () => {
    const dir = await makeTempDir()
    const nowMs = Date.parse('2026-11-27T10:00:00.000Z')
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })
    await pool.addAccount({ id: 'q1', provider: 'qoder', credential: { access_token: 'tok-1' } })
    await pool.addAccount({ id: 'q2', provider: 'qoder', credential: { access_token: 'tok-2' } })

    const attempted: string[] = []
    const adapter = new ChannelPackProviderAdapter({
      provider: 'qoder',
      pool,
      now: () => nowMs,
      sleep: async () => {},
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          attempted.push(dispatch.accountId ?? '')
          if (dispatch.accountId === 'q1') {
            throw Object.assign(new Error('Billing daily count exceeded'), { providerCode: '110' })
          }
          return { text: 'success-q2', usage: { prompt_tokens: 10, completion_tokens: 5 } }
        },
      },
    })

    const res = await adapter.complete({
      model: 'qfmodel',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.text).toBe('success-q2')
    expect(res.accountId).toBe('q2')
    expect(attempted).toEqual(['q1', 'q2'])
    expect(pool.findAccount('q1')?.modelRateLimits?.qfmodel).toBe(nextUtc8DayStartMs(nowMs))
  })

  it('enforces TRAE 4026 no-rotate/no-cool and TRAE_MAX_ROTATE = 3', async () => {
    const dir = await makeTempDir()
    const nowMs = Date.parse('2026-11-27T10:00:00.000Z')
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })
    for (const id of ['t1', 't2', 't3', 't4']) {
      await pool.addAccount({ id, provider: 'trae', credential: { access_token: `tok-${id}` } })
    }

    // 4026 context overflow MUST NOT rotate or cool t1
    const overflowAttempts: string[] = []
    const overflowAdapter = new ChannelPackProviderAdapter({
      provider: 'trae',
      pool,
      now: () => nowMs,
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          overflowAttempts.push(dispatch.accountId ?? '')
          throw Object.assign(new Error('Context length exceeded'), { providerCode: '4026' })
        },
      },
    })
    await expect(
      overflowAdapter.complete({ model: 'DeepSeek-V4-Pro', messages: [{ role: 'user', content: 'long' }] }),
    ).rejects.toThrow(/Context length exceeded/)
    expect(overflowAttempts).toEqual(['t1'])
    expect(pool.findAccount('t1')?.modelRateLimits).toBeUndefined()

    // Rate-limit rotation caps at TRAE_MAX_ROTATE = 3 (never touches t4)
    expect(TRAE_MAX_ROTATE).toBe(3)
    const rlAttempts: string[] = []
    const rlAdapter = new ChannelPackProviderAdapter({
      provider: 'trae',
      pool,
      now: () => nowMs,
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          rlAttempts.push(dispatch.accountId ?? '')
          throw Object.assign(new Error('Rate limited'), { status: 429 })
        },
      },
    })
    await expect(
      rlAdapter.complete({ model: 'DeepSeek-V4-Pro', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/Rate limited/)
    expect(rlAttempts).toEqual(['t1', 't2', 't3'])
    expect(pool.findAccount('t4')?.modelRateLimits).toBeUndefined()
  })

  it('enforces ZCode serial gap, 3009 same-account retry x2, 3012 no-retry, and 1005 midnight failover', async () => {
    const dir = await makeTempDir()
    let nowMs = Date.parse('2026-11-27T10:00:00.000Z')
    const vault = new CredentialVault({ baseDir: join(dir, 'vault'), now: () => nowMs })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault, now: () => nowMs })
    for (const id of ['z1', 'z2', 'z3', 'z4']) {
      await pool.addAccount({ id, provider: 'zcode', credential: { zcode_jwt: `jwt-${id}` } })
    }

    // Serial gate spacing: GLM-5.3 = 350ms, GLM-5.3-Flash = 0ms
    const sleeps: number[] = []
    const gate = new ModelSerialGate({
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        nowMs += ms
      },
    })
    expect(ZCODE_MODEL_GAP_MS['glm-5.3']).toBe(350)
    expect(ZCODE_MODEL_GAP_MS['glm-5.3-flash']).toBe(0)
    await Promise.all([
      gate.run('GLM-5.3', async () => 'a'),
      gate.run('GLM-5.3', async () => 'b'),
    ])
    expect(sleeps).toEqual([350])

    // 3009 concurrency limit: retries SAME account z1 up to 2x (1500ms, 3000ms) without switching
    const retrySleeps: number[] = []
    const retryAccounts: string[] = []
    const retryAdapter = new ChannelPackProviderAdapter({
      provider: 'zcode',
      pool,
      now: () => nowMs,
      sleep: async (ms) => {
        retrySleeps.push(ms)
      },
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          retryAccounts.push(dispatch.accountId ?? '')
          if (retryAccounts.length <= 2) {
            throw Object.assign(new Error('model concurrency limit exceeded'), { providerCode: '3009' })
          }
          return { text: 'recovered-3009', usage: { input_tokens: 5, output_tokens: 5 } }
        },
      },
    })
    const res3009 = await retryAdapter.complete({
      model: 'GLM-5.3-Flash',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res3009.text).toBe('recovered-3009')
    expect(retryAccounts).toEqual(['z1', 'z1', 'z1'])
    expect(retrySleeps).toEqual([1_500, 3_000])
    expect(pool.findAccount('z1')?.modelRateLimits).toBeUndefined()

    // 3012 risk penalty: NEVER retries and NEVER switches accounts
    const health = new HealthBoard({ now: () => nowMs })
    const penaltyAccounts: string[] = []
    const penaltyAdapter = new ChannelPackProviderAdapter({
      provider: 'zcode',
      pool,
      healthBoard: health,
      now: () => nowMs,
      sleep: async () => {},
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          penaltyAccounts.push(dispatch.accountId ?? '')
          throw Object.assign(new Error('Risk control triggered'), { providerCode: '3012' })
        },
      },
    })
    await expect(
      penaltyAdapter.complete({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/Risk control/)
    expect(penaltyAccounts).toEqual(['z1'])
    expect(health.get('llm:zcode')?.status).toBe('down')

    // 1005 quota exhaustion: marks UTC+8 midnight and switches up to 2 extra accounts (z1 -> z2 -> z3)
    const quotaAccounts: string[] = []
    const quotaAdapter = new ChannelPackProviderAdapter({
      provider: 'zcode',
      pool,
      now: () => nowMs,
      sleep: async () => {},
      transport: {
        async complete(dispatch): Promise<RawTransportCompletion> {
          quotaAccounts.push(dispatch.accountId ?? '')
          if (dispatch.accountId === 'z1') {
            throw Object.assign(new Error('exceed quota limit'), { providerCode: '1005' })
          }
          if (dispatch.accountId === 'z2') {
            return { text: '' } // fast-empty also marks midnight and switches!
          }
          return { text: 'ok-z3', usage: { input_tokens: 10, output_tokens: 4 } }
        },
      },
    })
    const res1005 = await quotaAdapter.complete({
      model: 'GLM-5.3-Flash',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res1005.text).toBe('ok-z3')
    expect(res1005.accountId).toBe('z3')
    expect(quotaAccounts).toEqual(['z1', 'z2', 'z3'])
    expect(pool.findAccount('z1')?.modelRateLimits?.['GLM-5.3-Flash']).toBe(nextUtc8DayStartMs(nowMs))
    expect(pool.findAccount('z2')?.modelRateLimits?.['GLM-5.3-Flash']).toBe(nextUtc8DayStartMs(nowMs))
  })
})

// ---------------------------------------------------------------------------
// 5. FreeModelAdapter (Lane A tool renaming, sessionId, RTK, combo failover)
//    & Cordis Plugin Mount / Zero-Leak Unload across all 6 routes
// ---------------------------------------------------------------------------

describe('FreeModelAdapter and Cordis plugin lifecycle', () => {
  it('renames Lane A tools to clint_<sha256[:12]>, restores inbound calls, propagates sessionId & rtkEnabled, and fails over combos', async () => {
    const dispatches: PreparedLlmDispatch[] = []
    const m1 = OPENCODE_FREE_MODELS.find(m => m.id === 'deepseek-v4.1-flash-free')!
    const m2 = OPENCODE_FREE_MODELS.find(m => m.id === 'big-pickle')!
    const combo = buildComboModel(
      { id: 'combo:primary', name: 'Primary', strategy: 'fallback', stickyLimit: 1 },
      [m1, m2],
    )

    const expectedWireName = clientToolWireName('ReadFile')
    expect(expectedWireName).toMatch(/^clint_[0-9a-f]{12}$/)

    const transport: AdapterTransport = {
      async complete(dispatch): Promise<RawTransportCompletion> {
        dispatches.push(dispatch)
        if (dispatch.model.id === m1.id) {
          throw Object.assign(new Error('Upstream 503'), { status: 503 })
        }
        return {
          text: 'done',
          toolCalls: [{ type: 'tool-call', id: 'c1', name: expectedWireName, arguments: '{"path":"a.ts"}' }],
          finishReason: 'tool-calls',
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }
      },
    }

    const adapter = new FreeModelAdapter({
      id: ROUTE_MAIN,
      models: [m1, m2, combo],
      transport,
    })

    const request: LlmRequest = {
      model: 'combo:primary',
      messages: [{ role: 'user', content: 'read file' }],
      tools: [{ name: 'ReadFile', parameters: { type: 'object' } }],
      toolChoice: { type: 'tool', name: 'ReadFile' },
      metadata: { sessionId: 'sess-42' },
    }

    const result = await adapter.complete(request)
    expect(dispatches).toHaveLength(2)
    expect(dispatches[0]?.model.id).toBe(m1.id)
    expect(dispatches[1]?.model.id).toBe(m2.id)
    expect(dispatches[1]?.tools?.[0]?.name).toBe(expectedWireName)
    expect(dispatches[1]?.sessionId).toBe('sess-42')
    expect(dispatches[1]?.rtkEnabled).toBe(true)
    // Caller's original tool name restored on output!
    expect(result.toolCalls[0]?.name).toBe('ReadFile')
  })

  it('mounts all 6 provider routes onto ctx.llm and unloads cleanly with zero leaked adapters or timers', async () => {
    vi.useFakeTimers()
    const dir = await makeTempDir()
    const vault = new CredentialVault({ baseDir: join(dir, 'vault') })
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault })
    const health = new HealthBoard()
    const scheduler = new RefreshScheduler({
      pool,
      refreshAccount: async () => {},
    })

    const ctx = new Context()
    const llmFiber = await ctx.plugin(LlmService)

    const fork = await ctx.plugin(
      createOurFreeModelPlugin({
        pool,
        refreshScheduler: scheduler,
        healthBoard: health,
      }),
    )

    const registeredIds = ctx.llm.listProviders().map(p => p.id).sort()
    expect(registeredIds).toEqual([...ALL_OUR_FREE_MODEL_ROUTES].sort())
    expect(registeredIds).toHaveLength(6)
    expect(scheduler.isRunning()).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    // Verify models are queryable across routes
    expect(ctx.llm.resolveModel(ROUTE_MAIN, 'jev-1.13-free')?.contextWindow).toBe(32_768)
    expect(ctx.llm.resolveModel(ROUTE_REGION, 'muse-spark-1.3-contributor-free')?.wire).toBe('openai-responses')
    expect(ctx.llm.resolveModel('qoder', 'qfmodel')?.isFree).toBe(true)
    expect(ctx.llm.resolveModel('qodercn', 'dmodel')?.realServingCeiling).toBe(850_000)
    expect(ctx.llm.resolveModel('trae', 'DeepSeek-V4-Pro')?.contextWindow).toBe(200_000)
    expect(ctx.llm.resolveModel('zcode', 'GLM-5.3-Flash')?.caching.maxSystemBlocks).toBe(3)

    // Unload plugin -> zero leaked providers & zero leaked timers
    await fork.dispose()
    expect(ctx.llm.listProviders()).toHaveLength(0)
    expect(scheduler.isRunning()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    await llmFiber.dispose()
  })

  it('isolates identical accountIds across providers, quarantines corrupt state.json, clamps maxNonMaxOutputTokens, and executes real HTTP/SSE transport', async () => {
    const dir = await makeTempDir()
    const vault = new CredentialVault({ baseDir: join(dir, 'vault') })

    // 1. Cross-provider identical accountId ("primary") isolation + Vault bootstrap recovery.
    const pool = new ChannelPackAccountPool({ stateDir: dir, vault })
    await pool.addAccount({ id: 'primary', provider: 'qoder', credential: { token: 'qoder-tok' } })
    await pool.addAccount({ id: 'primary', provider: 'zcode', credential: { apiKey: 'zcode-tok' } })
    expect(pool.listAccountsByProvider('qoder')).toHaveLength(1)
    expect(pool.listAccountsByProvider('zcode')).toHaveLength(1)
    expect((await pool.resolveCredentialForAccount('primary', 'qoder'))?.token).toBe('qoder-tok')
    expect((await pool.resolveCredentialForAccount('primary', 'zcode'))?.apiKey).toBe('zcode-tok')

    // Remove state.json and verify bootstrapFromVault recovers BOTH accounts instead of dropping the second.
    await rm(pool.statePath, { force: true })
    const recoveredPool = new ChannelPackAccountPool({ stateDir: dir, vault })
    const recoveredCount = await recoveredPool.bootstrapFromVault()
    expect(recoveredCount).toBe(2)
    expect(recoveredPool.listAccountsByProvider('qoder')).toHaveLength(1)
    expect(recoveredPool.listAccountsByProvider('zcode')).toHaveLength(1)

    // 2. Corrupt state.json is quarantined to .corrupt.<ts> instead of silently overwritten.
    const corruptDir = await makeTempDir()
    const corruptVault = new CredentialVault({ baseDir: join(corruptDir, 'vault') })
    const corruptReports: string[] = []
    const corruptPool = new ChannelPackAccountPool({
      stateDir: corruptDir,
      vault: corruptVault,
      now: () => 1_700_000_000_000,
      onCorruption: (_file, backupPath) => {
        corruptReports.push(backupPath)
      },
    })
    await mkdir(corruptPool.baseDir, { recursive: true })
    await writeFile(corruptPool.statePath, '{ broken-json', 'utf8')
    await corruptPool.load()
    expect(corruptReports).toHaveLength(1)
    expect(await readFile(corruptReports[0]!, 'utf8')).toBe('{ broken-json')

    // 3. Direct adapter dispatch clamps maxNonMaxOutputTokens & respects AbortSignal in stream().
    const seenMaxOutputs: (number | undefined)[] = []
    const traeModel = buildTraeFallbackModels({ maxMode: false }).find(
      m => m.quirks.maxNonMaxOutputTokens !== undefined,
    )!
    const adapterWithCap = new FreeModelAdapter({
      models: [traeModel],
      transport: {
        async complete(dispatch) {
          seenMaxOutputs.push(dispatch.maxOutputTokens)
          return { text: 'ok', finishReason: 'stop' }
        },
        async *stream() {
          yield { type: 'text-delta', text: 'never' }
        },
      },
    })
    await adapterWithCap.complete({
      model: traeModel.id,
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 200_000,
      reasoningEffort: 'medium',
    })
    expect(seenMaxOutputs[0]).toBe(traeModel.quirks.maxNonMaxOutputTokens)

    const abortController = new AbortController()
    abortController.abort(new Error('cancelled by user'))
    await expect(async () => {
      for await (const _chunk of adapterWithCap.stream(
        { model: traeModel.id, messages: [{ role: 'user', content: 'hi' }] },
        abortController.signal,
      )) {
        // should abort immediately
      }
    }).rejects.toThrow(/cancelled by user/)

    // 4. Real local HTTP/SSE server end-to-end test via createOpenAiCompatibleTransport.
    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk)
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as { stream?: boolean }
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n')
          res.write('data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n')
          res.write('data: [DONE]\n\n')
          res.end()
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'chatcmpl-local',
              choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
            }),
          )
        }
      })
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const addr = server.address() as AddressInfo
      const transport = createOpenAiCompatibleTransport({
        baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
      })
      const httpAdapter = new FreeModelAdapter({ transport })
      const comp = await httpAdapter.complete({
        model: 'jev-1.13-free',
        messages: [{ role: 'user', content: 'ping' }],
      })
      expect(comp.text).toBe('pong')
      expect(comp.usage.totalPromptTokens).toBe(12)

      let streamed = ''
      for await (const chunk of httpAdapter.stream({
        model: 'jev-1.13-free',
        messages: [{ role: 'user', content: 'ping' }],
      })) {
        if (chunk.type === 'text-delta') streamed += chunk.text
      }
      expect(streamed).toBe('hello world')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })
})
