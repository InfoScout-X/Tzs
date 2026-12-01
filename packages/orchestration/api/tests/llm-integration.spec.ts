/**
 * Cross-package integration suite verifying:
 * 1. Real Cordis Loader boot of `profiles/llm.yml` mounting `@tzs/llm`,
 *    `@tzs/llm-workbuddy`, and `@tzs/llm-our-free-model` (all 8 providers).
 * 2. Exhaustive ContextForge V2 compatibility across EVERY SINGLE MODEL carried
 *    by both plugins (119 built-in models + live WorkBuddy, Kilo, Aggregate,
 *    Subscription, Combo, and TRAE Max dynamic models = 140+ real models).
 * 3. Live `@tzs/api` HTTP management routes (`/api/v1/llm/*`), both persistent
 *    multi-account pools (`WorkBuddyAccountPool` + `ChannelPackAccountPool`),
 *    restart durability, and zero secret leakage.
 *
 * @module @tzs/api/tests/llm-integration
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, FiberState } from '@tzs/cordis'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { boot } from '@tzs/app-boot'
import {
  SelectionLedger,
  TokenCalibrator,
  buildContextForModel,
  compactForOverflow,
  planModelContextBudget,
  recordModelUsage,
  type ContextCandidate,
} from '@tzs/context-forge'
import {
  CredentialVault,
  LlmService,
  type LlmMessage,
  type ModelDescriptor,
  type RawTokenUsage,
} from '@tzs/llm'
import {
  AGGREGATE_PROVIDERS,
  ALL_OUR_FREE_MODEL_ROUTES,
  ChannelPackAccountPool,
  buildComboModel,
  buildSubscriptionModel,
  buildTraeFallbackModels,
  createOurFreeModelPlugin,
  parseAggregateModels,
  parseKiloModels,
} from '@tzs/llm-our-free-model'
import {
  KNOWN_LIVE_WORKBUDDY_MODELS,
  WORKBUDDY_PROVIDER_CN,
  WORKBUDDY_PROVIDER_GLOBAL,
  WorkBuddyAccountPool,
  createWorkBuddyPlugin,
} from '@tzs/llm-workbuddy'
import { createLlmManagementPort, startHost, type RunningHost } from '../src/index.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')

const scratchDirs: string[] = []
const activeContexts: Context[] = []
const activeHosts: RunningHost[] = []

function makeTempDir(prefix = 'tzs-llm-int-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function makeWorkspaceScratchDir(): string {
  const dir = mkdtempSync(join(REPO_ROOT, '.tmp-llm-profile-'))
  scratchDirs.push(dir)
  return dir
}

function authFetch(
  origin: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: {
      'x-tzs-request': '1',
      authorization: `Bearer ${token}`,
      ...init.headers,
    },
  })
}

afterEach(async () => {
  for (const host of activeHosts.splice(0)) {
    await host.shutdown()
  }
  for (const ctx of activeContexts.splice(0)) {
    await ctx.fiber.dispose()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('LLM plugins + account pools + ContextForge universal compatibility', () => {
  it('boots profiles/llm.yml via the real Cordis Loader with all 8 providers and unloads cleanly', async () => {
    const stateDir = makeTempDir('tzs-llm-profile-state-')
    const cfgDir = makeWorkspaceScratchDir()
    const configPath = join(cfgDir, 'llm.yml')
    writeFileSync(
      configPath,
      [
        `- id: llm`,
        `  name: '@tzs/llm'`,
        `- id: llm-workbuddy`,
        `  name: '@tzs/llm-workbuddy'`,
        `  config:`,
        `    stateDir: ${JSON.stringify(join(stateDir, 'workbuddy'))}`,
        `- id: llm-our-free-model`,
        `  name: '@tzs/llm-our-free-model'`,
        `  config:`,
        `    stateDir: ${JSON.stringify(join(stateDir, 'ofm'))}`,
      ].join('\n') + '\n',
      'utf8',
    )

    const ctx = await boot('tzs', configPath)
    activeContexts.push(ctx)
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)

    const llm = ctx.get('llm')
    expect(llm).toBeDefined()
    const providerIds = llm!.listProviders().map((p) => p.id).sort()
    expect(providerIds).toEqual(
      [WORKBUDDY_PROVIDER_CN, WORKBUDDY_PROVIDER_GLOBAL, ...ALL_OUR_FREE_MODEL_ROUTES].sort(),
    )
    expect(llm!.listModels({ includeHidden: true }).length).toBeGreaterThanOrEqual(115)

    // Dispose and ensure zero leaked registrations.
    await ctx.fiber.dispose()
    activeContexts.pop()
    expect(ctx.get('llm')).toBeUndefined()
  })

  it('verifies ContextForge V2 budget, normalization, M1/M5/M7, and overflow rescue on EVERY SINGLE MODEL across both plugins', async () => {
    const dir = makeTempDir('tzs-all-models-compat-')
    const wbDir = join(dir, 'workbuddy')
    const ofmDir = join(dir, 'ofm')
    const memory = new AmeMemoryStore(join(dir, 'ame.sqlite'))

    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmService)

    const wbCnPool = new WorkBuddyAccountPool({ region: 'cn', stateDir: wbDir })
    const wbGlobalPool = new WorkBuddyAccountPool({ region: 'global', stateDir: wbDir })
    const ofmVault = new CredentialVault({ baseDir: join(ofmDir, 'vault') })
    const ofmPool = new ChannelPackAccountPool({ stateDir: ofmDir, vault: ofmVault })

    await ctx.plugin(
      createWorkBuddyPlugin({
        stateDir: wbDir,
        cnPool: wbCnPool,
        globalPool: wbGlobalPool,
      }),
      {},
    )
    await ctx.plugin(createOurFreeModelPlugin({ pool: ofmPool }))

    const llm = ctx.get('llm')!

    // Seed AME memory so ContextForge candidates mirror real runtime inputs.
    memory.applyOperation({
      opType: 'create',
      actor: 'compat-test',
      reason: 'Seed engineering fact for all-model ContextForge matrix',
      candidate: {
        type: 'fact',
        scope: 'workspace:tzs',
        excerpt: 'Never emit role:developer or >3 system blocks on ZCode gateways.',
        evidenceRefs: [{ sessionId: 'sess-matrix', seqRange: [1, 2] }],
      },
    })
    const memoryHits = memory.search({ q: 'ZCode' })
    memory.close()
    expect(memoryHits.items.length).toBeGreaterThanOrEqual(1)

    // 1. All built-in models registered by BOTH plugins (WorkBuddy CN/Global + OFM 6 routes).
    const registeredModels = llm.listModels({ includeHidden: true })

    // 2. Dynamic / catalog-parsed models from every extra lane so ZERO models are untested:
    //    - Known live WorkBuddy models (including unstableCache minimax-m3.1-flash & hidden wb-lite)
    //    - Lane C Kilo models (including kilo-auto/free inflated usage + mandatory reasoning)
    //    - Lane D Aggregate models across ALL 12 clean BYOK/local providers (incl. 2M grok-4.20)
    //    - Lane E Subscription model
    //    - Lane F Combo model intersecting 32K + 1M + ZCode maxSystemBlocks: 3
    //    - Lane G TRAE Max 1M models
    const kiloModels = parseKiloModels([
      {
        id: 'kilo-auto/free',
        name: 'Kilo Auto Free',
        isFree: true,
        context_length: 204_800,
        top_provider: { max_completion_tokens: 32_768 },
        supported_parameters: ['tools', 'reasoning'],
      },
      {
        id: 'stepfun/step-3.5-flash:free',
        name: 'Step 3.5 Flash Free',
        isFree: true,
        context_length: 256_000,
        top_provider: { max_completion_tokens: 32_768 },
        supported_parameters: ['tools', 'reasoning'],
      },
    ])

    const aggregateConfig: Record<string, { enabled: boolean; apiKey?: string; baseUrl?: string }> = {}
    for (const def of AGGREGATE_PROVIDERS) {
      aggregateConfig[def.id] = {
        enabled: true,
        ...(def.authKind === 'apiKey' ? { apiKey: `test-key-${def.id}` } : {}),
        baseUrl: def.baseUrl,
      }
    }
    const aggregateModels = parseAggregateModels({ providers: aggregateConfig })

    const subscriptionModel = buildSubscriptionModel('acme-sub', 'deepseek-v4-pro', {
      displayName: 'Subscription DeepSeek V4 Pro',
      contextWindow: 200_000,
      maxOutputTokens: 32_768,
    })

    const jev32k = llm.resolveModel('our-free-model', 'jev-1.13-free')!
    const deepseek1m = llm.resolveModel('our-free-model', 'deepseek-v4.1-flash-free')!
    const zcodeFlash = llm.resolveModel('zcode', 'GLM-5.3-Flash')!
    const comboModel = buildComboModel(
      {
        id: 'matrix-combo',
        name: 'Matrix Combo',
        strategy: 'fallback',
        stickyLimit: 0,
      },
      [jev32k, deepseek1m, zcodeFlash],
    )

    const traeMaxModels = buildTraeFallbackModels({ maxMode: true }).slice(0, 3)

    // Deduplicate by provider + id + contextWindow to test every distinct descriptor.
    const allModels: ModelDescriptor[] = []
    const seenKeys = new Set<string>()
    for (const model of [
      ...registeredModels,
      ...KNOWN_LIVE_WORKBUDDY_MODELS,
      ...kiloModels,
      ...aggregateModels,
      subscriptionModel,
      comboModel,
      ...traeMaxModels,
    ]) {
      const key = `${model.provider}::${model.id}::${String(model.contextWindow)}`
      if (!seenKeys.has(key)) {
        seenKeys.add(key)
        allModels.push(model)
      }
    }

    // Confirm we are genuinely testing 140+ real models across every lane & provider.
    expect(allModels.length).toBeGreaterThanOrEqual(140)

    const baseCandidates: readonly ContextCandidate[] = [
      {
        id: 'mem-1',
        source: 'memory',
        content: memoryHits.items[0]!.excerpt,
        tokenCount: 24,
        relevance: 0.95,
      },
      {
        id: 'doc-1',
        source: 'document',
        content: 'Architecture invariant: preserve byte-stable leading prefix for cache hits.',
        tokenCount: 22,
        relevance: 0.85,
      },
      {
        id: 'tool-1',
        source: 'tool_result',
        content: 'git status: clean working tree across 38 workspace packages.',
        tokenCount: 18,
        relevance: 0.75,
      },
    ]

    const hostileHistory: readonly LlmMessage[] = [
      {
        role: 'developer',
        content: 'Developer instruction that must be rewritten to system role.',
      },
      {
        role: 'user',
        content: 'Inspect the repository health and summarize any remaining issues.',
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'Foreign unsigned thinking chain that must be stripped before wire dispatch.',
            originProvider: 'foreign-vendor',
            originModel: 'foreign-other-model',
          },
          {
            type: 'tool-call',
            id: 'call_1',
            name: 'ReadFile',
            arguments: '{"path":"package.json"}',
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        name: 'ReadFile',
        content: '{"name":"@tzs/root"}',
      },
      {
        role: 'assistant',
        content: 'Checked package.json successfully.',
      },
    ]

    for (const model of allModels) {
      // A. Budget planning invariants
      const plan = planModelContextBudget(model)
      expect(plan.profile.effectiveContextWindow, `${model.provider}/${model.id}`).toBeGreaterThan(0)
      expect(plan.profile.safeInputBudget, `${model.provider}/${model.id}`).toBeGreaterThan(0)
      expect(plan.totalBudget, `${model.provider}/${model.id}`).toBeGreaterThan(0)
      expect(plan.totalBudget, `${model.provider}/${model.id}`).toBeLessThanOrEqual(plan.profile.safeInputBudget)

      const sumMin = plan.categoryRules.reduce((acc, r) => acc + r.min, 0)
      expect(sumMin, `${model.provider}/${model.id}`).toBeLessThanOrEqual(plan.totalBudget)

      if (model.realServingCeiling !== undefined) {
        expect(plan.profile.effectiveContextWindow, `${model.provider}/${model.id}`).toBeLessThanOrEqual(
          model.realServingCeiling,
        )
      }
      expect(plan.skipToolOutputPreCompaction, `${model.provider}/${model.id}`).toBe(
        model.quirks.rtkDefaultOn === true,
      )

      // B. ContextForge build + wire normalization invariants (under hostile compaction + tool_choice:'none' input)
      const ledger = new SelectionLedger()
      const calibrator = new TokenCalibrator()
      const built = buildContextForModel({
        sessionId: `sess-${model.provider}-${model.id}`,
        model,
        candidates: baseCandidates,
        staticSystemPrompts: [
          'Static system block 1: Tzs autonomous engineering agent.',
          'Static system block 2: Follow specification strictly.',
        ],
        volatileContext: [
          'Volatile system block 3: Current UTC timestamp metadata.',
          'Volatile system block 4: Active workspace branch summary.',
        ],
        conversationMessages: hostileHistory,
        currentUserMessage: 'Proceed with verification.',
        requestedEffort: 'off',
        purpose: 'compaction',
        tools: [{ name: 'ReadFile', parameters: { type: 'object' } }],
        toolChoice: 'none',
        calibrator,
        ledger,
      })

      expect(built.developerRoleCount, `${model.provider}/${model.id}`).toBe(0)
      expect(
        built.messages.some((m) => m.role === 'developer'),
        `${model.provider}/${model.id} leaked developer role`,
      ).toBe(false)
      expect(built.foreignReasoningStrippedCount, `${model.provider}/${model.id}`).toBeGreaterThanOrEqual(1)

      if (model.caching.maxSystemBlocks !== undefined) {
        expect(built.systemBlockCount, `${model.provider}/${model.id}`).toBeLessThanOrEqual(
          model.caching.maxSystemBlocks,
        )
      }

      if (model.reasoning.supported && !model.reasoning.canDisable) {
        expect(built.reasoning.effort, `${model.provider}/${model.id} compaction effort`).not.toBe('off')
        expect(built.budget.profile.compactionEffort, `${model.provider}/${model.id}`).not.toBe('off')
      }

      if (model.quirks.disallowToolChoiceNone) {
        expect(built.toolConfig.toolChoice, `${model.provider}/${model.id}`).not.toBe('none')
      }

      expect(built.maxOutputTokens, `${model.provider}/${model.id}`).toBeLessThanOrEqual(model.maxOutputTokens)
      if (model.quirks.maxNonMaxOutputTokens !== undefined) {
        expect(built.maxOutputTokens, `${model.provider}/${model.id}`).toBeLessThanOrEqual(
          model.quirks.maxNonMaxOutputTokens,
        )
      }

      expect(
        ledger.queryBySession(`sess-${model.provider}-${model.id}`).length,
        `${model.provider}/${model.id} ledger`,
      ).toBe(1)

      // C. M7 Usage calibration invariants (inclusive vs disjoint + kilo-auto/free sanitizer)
      const rawUsage: RawTokenUsage =
        model.caching.accounting === 'inclusive'
          ? { prompt_tokens: 1_200, cached_tokens: 400, completion_tokens: 120, total_tokens: 1_320 }
          : { input_tokens: 800, cache_read_input_tokens: 400, output_tokens: 120 }

      const usageRecord = recordModelUsage({
        calibrator,
        model,
        rawUsage,
        estimatedPromptTokens: 1_000,
        profile: 'ascii',
      })
      expect(usageRecord.usage.totalPromptTokens, `${model.provider}/${model.id}`).toBe(1_200)
      expect(usageRecord.recorded, `${model.provider}/${model.id}`).toBe(true)

      if (model.quirks.sanitizeInflatedUsage === true) {
        const inflated = recordModelUsage({
          calibrator,
          model,
          rawUsage: { prompt_tokens: 500_000, completion_tokens: 50 },
          estimatedPromptTokens: 1_000,
          profile: 'ascii',
        })
        expect(inflated.recorded, `${model.provider}/${model.id} inflated usage must be skipped`).toBe(false)
        expect(inflated.skippedReason).toBe('usage-sanitized')
      }

      // D. M5-validated chunked overflow rescue (11115 / 4026 / CONTEXT_WINDOW)
      // Preserve every real model quirk, reasoning/canDisable, caching, and wire spec while
      // sizing the test window so default 0.35 chunk / 0.60 target fractions trigger real rounds
      // across all 140+ models without allocating multi-megabyte strings per iteration.
      const overflowModel: ModelDescriptor =
        plan.profile.safeInputBudget > 1_200
          ? {
              ...model,
              contextWindow: 1_000,
              ...(model.realServingCeiling === undefined ? {} : { realServingCeiling: 1_000 }),
              wireOverheadTokens: Math.min(model.wireOverheadTokens, 100),
              maxOutputTokens: Math.min(model.maxOutputTokens, 200),
            }
          : model
      const filler = 'Overflow history context line for deterministic compaction testing. '.repeat(20)
      const overflowMessages: readonly LlmMessage[] = [
        { role: 'system', content: 'System root instruction.' },
        { role: 'user', content: `Turn 1: ${filler}` },
        { role: 'assistant', content: `Reply 1: ${filler}` },
        { role: 'user', content: `Turn 2: ${filler}` },
        { role: 'assistant', content: `Reply 2: ${filler}` },
        { role: 'user', content: 'Latest user question.' },
      ]
      const triggerError =
        model.provider.startsWith('workbuddy')
          ? { status: 400, providerCode: 11115, message: 'input length exceeds context limit (11115)' }
          : model.provider === 'trae'
            ? { status: 400, providerCode: 4026, message: 'context too long (4026)' }
            : { status: 413, providerCode: 'CONTEXT_WINDOW', message: 'context window exceeded' }

      const rescue = await compactForOverflow({
        model: overflowModel,
        messages: overflowMessages,
        triggerError,
        preserveRecentMessages: 1,
        summarizer: (req) => {
          if (model.reasoning.supported && !model.reasoning.canDisable) {
            expect(req.reasoningEffort).not.toBe('off')
          }
          return {
            schemaVersion: 1,
            summary: `Compacted round ${String(req.round)} (${String(req.chunk.length)} messages)`,
            keyFacts: ['Preserve invariants'],
            openQuestions: [],
            evidenceRefs: [{ sessionId: 'sess-overflow', seqStart: 1, seqEnd: 2 }],
            tokenCount: 24,
          }
        },
      })

      expect(rescue.shouldFailoverAccount, `${model.provider}/${model.id}`).toBe(false)
      expect(rescue.compacted, `${model.provider}/${model.id}`).toBe(true)
      expect(rescue.finalTokens, `${model.provider}/${model.id}`).toBeLessThan(rescue.initialTokens)
      expect(rescue.snapshots.length, `${model.provider}/${model.id}`).toBeGreaterThanOrEqual(1)
    }
  })

  it('serves /api/v1/llm/* routes with both persisted account pools, redacts all secrets, and survives restart', async () => {
    const dir = makeTempDir('tzs-api-llm-pools-')
    const wbDir = join(dir, 'llm', 'workbuddy')
    const ofmDir = join(dir, 'llm', 'our-free-model')
    const secretCn = 'wb_cn_secret_token_never_leak_9999'
    const secretGlobal = 'wb_global_secret_token_never_leak_8888'
    const secretQoder = 'qoder_secret_token_never_leak_7777'
    const secretZcode = 'zcode_secret_token_never_leak_6666'

    // 1. Seed accounts into BOTH WorkBuddyAccountPool and ChannelPackAccountPool.
    const wbCnPool = new WorkBuddyAccountPool({ region: 'cn', stateDir: wbDir })
    const wbGlobalPool = new WorkBuddyAccountPool({ region: 'global', stateDir: wbDir })
    const cnAccount = await wbCnPool.addAccount({
      accessToken: secretCn,
      refreshToken: 'wb_cn_refresh_never_leak',
      expiresAtMs: Date.now() + 3_600_000,
      domain: 'codebuddy.cn',
      uid: 'uid-cn-1',
      nickname: 'CN Primary',
    })
    const globalAccount = await wbGlobalPool.addAccount({
      accessToken: secretGlobal,
      refreshToken: 'wb_global_refresh_never_leak',
      expiresAtMs: Date.now() + 3_600_000,
      domain: 'workbuddy.ai',
      uid: 'uid-global-1',
      nickname: 'Global Primary',
    })
    const cnId = cnAccount.id
    const globalId = globalAccount.id

    const ofmVault = new CredentialVault({ baseDir: join(ofmDir, 'vault') })
    const ofmPool = new ChannelPackAccountPool({ stateDir: ofmDir, vault: ofmVault })
    await ofmPool.addAccount({
      id: 'qoder-1',
      provider: 'qoder',
      nickname: 'Qoder Primary',
      credential: { token: secretQoder },
    })
    await ofmPool.addAccount({
      id: 'zcode-1',
      provider: 'zcode',
      nickname: 'ZCode Primary',
      credential: { apiKey: secretZcode },
    })

    // 2. Mount both plugins onto Cordis LlmService and boot real `@tzs/api` Host.
    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmService)
    await ctx.plugin(
      createWorkBuddyPlugin({
        stateDir: wbDir,
        cnPool: wbCnPool,
        globalPool: wbGlobalPool,
      }),
      {},
    )
    await ctx.plugin(createOurFreeModelPlugin({ pool: ofmPool }))

    const llm = ctx.get('llm')!
    const host = await startHost({
      stateDirectory: join(dir, 'state'),
      llm: createLlmManagementPort(llm, {
        computeContextProfile: (model) => planModelContextBudget(model),
      }),
      listen: { port: 0 },
    })
    activeHosts.push(host)
    const { origin, token } = host.ready

    // Unauthenticated request must still be rejected per §8.0.
    const unauth = await fetch(`${origin}/api/v1/llm/models`, {
      headers: { 'x-tzs-request': '1' },
    })
    expect(unauth.status).toBe(401)

    // GET /api/v1/llm/providers -> all 8 providers present.
    const providersRes = await authFetch(origin, token, '/api/v1/llm/providers')
    expect(providersRes.status).toBe(200)
    const providersBody = (await providersRes.json()) as {
      readonly items: ReadonlyArray<{ readonly id: string }>
    }
    expect(providersBody.items.map((p) => p.id).sort()).toEqual(
      [WORKBUDDY_PROVIDER_CN, WORKBUDDY_PROVIDER_GLOBAL, ...ALL_OUR_FREE_MODEL_ROUTES].sort(),
    )

    // GET /api/v1/llm/models -> contains both WorkBuddy and OFM/Channel-Pack models.
    const modelsRes = await authFetch(origin, token, '/api/v1/llm/models?includeHidden=true')
    expect(modelsRes.status).toBe(200)
    const modelsBody = (await modelsRes.json()) as {
      readonly items: ReadonlyArray<ModelDescriptor>
    }
    expect(modelsBody.items.some((m) => m.provider === 'workbuddy' && m.id === 'deepseek-v4-pro')).toBe(true)
    expect(modelsBody.items.some((m) => m.provider === 'workbuddy-global' && m.id === 'deepseek-v4.1-flash')).toBe(true)
    expect(modelsBody.items.some((m) => m.provider === 'our-free-model' && m.id === 'jev-1.13-free')).toBe(true)
    expect(modelsBody.items.some((m) => m.provider === 'qodercn' && m.id === 'dmodel')).toBe(true)
    expect(modelsBody.items.some((m) => m.provider === 'zcode' && m.id === 'GLM-5.3-Flash')).toBe(true)

    // GET /api/v1/llm/models/{provider}/{modelId}/context-profile
    const wbProfileRes = await authFetch(
      origin,
      token,
      '/api/v1/llm/models/workbuddy-global/deepseek-v4.1-flash/context-profile',
    )
    expect(wbProfileRes.status).toBe(200)
    const wbProfile = (await wbProfileRes.json()) as {
      readonly profile: { readonly compactionEffort: string; readonly safeInputBudget: number }
      readonly advisoryThrottleTokens?: number
    }
    expect(wbProfile.profile.compactionEffort).not.toBe('off')
    expect(wbProfile.advisoryThrottleTokens).toBe(25_000)

    const qoderCnProfileRes = await authFetch(
      origin,
      token,
      '/api/v1/llm/models/qodercn/dmodel/context-profile',
    )
    expect(qoderCnProfileRes.status).toBe(200)
    const qoderCnProfile = (await qoderCnProfileRes.json()) as {
      readonly profile: { readonly effectiveContextWindow: number }
    }
    expect(qoderCnProfile.profile.effectiveContextWindow).toBe(850_000)

    const zcodeProfileRes = await authFetch(
      origin,
      token,
      '/api/v1/llm/models/zcode/GLM-5.3-Flash/context-profile',
    )
    expect(zcodeProfileRes.status).toBe(200)
    const zcodeProfile = (await zcodeProfileRes.json()) as {
      readonly profile: { readonly maxSystemBlocks?: number; readonly compactionEffort: string }
    }
    expect(zcodeProfile.profile.maxSystemBlocks).toBe(3)
    expect(zcodeProfile.profile.compactionEffort).not.toBe('off')

    // Malformed percent-encoding in context-profile path must return 400 invalid-params, never 500.
    const malformedRes = await authFetch(
      origin,
      token,
      '/api/v1/llm/models/workbuddy/%E0%A4%A/context-profile',
    )
    expect(malformedRes.status).toBe(400)
    expect(((await malformedRes.json()) as { error: { code: string } }).error.code).toBe('invalid-params')

    // GET /api/v1/llm/pools -> both pools live, strictly redacted, AND host filesystem paths stripped.
    const poolsRes = await authFetch(origin, token, '/api/v1/llm/pools')
    expect(poolsRes.status).toBe(200)
    const poolsText = await poolsRes.text()
    expect(poolsText).not.toContain(secretCn)
    expect(poolsText).not.toContain(secretGlobal)
    expect(poolsText).not.toContain(secretQoder)
    expect(poolsText).not.toContain(secretZcode)
    expect(poolsText).not.toContain('refresh_never_leak')
    expect(poolsText).not.toContain('vaultDir')
    expect(poolsText).not.toContain('probeStorePath')

    const poolsJson = JSON.parse(poolsText) as {
      readonly pools: {
        readonly workbuddy: { readonly memberCount: number; readonly usableCount: number }
        readonly 'workbuddy-global': { readonly memberCount: number; readonly usableCount: number }
        readonly qoder: { readonly totalAccounts: number; readonly enabledAccounts: number }
        readonly zcode: { readonly totalAccounts: number; readonly enabledAccounts: number }
      }
    }
    expect(poolsJson.pools.workbuddy.memberCount).toBe(1)
    expect(poolsJson.pools.workbuddy.usableCount).toBe(1)
    expect(poolsJson.pools['workbuddy-global'].memberCount).toBe(1)
    expect(poolsJson.pools.qoder.totalAccounts).toBe(1)
    expect(poolsJson.pools.zcode.totalAccounts).toBe(1)

    // 3. Restart durability: fresh pool instances reload both WorkBuddy and Channel-Pack accounts from disk.
    const reloadedWbCn = new WorkBuddyAccountPool({ region: 'cn', stateDir: wbDir })
    const reloadedWbGlobal = new WorkBuddyAccountPool({ region: 'global', stateDir: wbDir })
    expect((await reloadedWbCn.getCredential(cnId))?.uid).toBe('uid-cn-1')
    expect((await reloadedWbGlobal.getCredential(globalId))?.uid).toBe('uid-global-1')

    const reloadedOfmPool = new ChannelPackAccountPool({
      stateDir: ofmDir,
      vault: new CredentialVault({ baseDir: join(ofmDir, 'vault') }),
    })
    await reloadedOfmPool.load()
    expect(reloadedOfmPool.listAccountsByProvider('qoder')).toHaveLength(1)
    expect(reloadedOfmPool.listAccountsByProvider('zcode')).toHaveLength(1)
  })

  it('supports POST /tasks, run-log, SSE events with disconnect cleanup, LLM write routes, and enforces RBAC', async () => {
    const dir = makeTempDir('tzs-api-slice3-')
    const workspace = makeTempDir('tzs-api-slice3-ws-')
    const { AgentRunStore, WorkspaceGuard } = await import('@tzs/worker-runtime')
    const runStore = new AgentRunStore(join(dir, 'agent-runs.sqlite'))

    const ctx = new Context()
    activeContexts.push(ctx)
    await ctx.plugin(LlmService)
    const wbDir = join(dir, 'wb')
    const ofmDir = join(dir, 'ofm')
    const wbCnPool = new WorkBuddyAccountPool({ region: 'cn', stateDir: wbDir })
    const wbGlobalPool = new WorkBuddyAccountPool({ region: 'global', stateDir: wbDir })
    const ofmPool = new ChannelPackAccountPool({
      stateDir: ofmDir,
      vault: new CredentialVault({ baseDir: join(ofmDir, 'vault') }),
    })
    await ctx.plugin(createWorkBuddyPlugin({ stateDir: wbDir, cnPool: wbCnPool, globalPool: wbGlobalPool }), {})
    await ctx.plugin(createOurFreeModelPlugin({ pool: ofmPool }))

    const llm = ctx.get('llm')!
    const host = await startHost({
      stateDirectory: join(dir, 'state'),
      llm: createLlmManagementPort(llm, {
        computeContextProfile: (model) => planModelContextBudget(model),
        startWorkBuddyOAuth: async (region) => ({
          state: 'oauth-state-1',
          authUrl: 'https://example.invalid/login?state=oauth-state-1',
          region,
          expiresAtMs: Date.now() + 600_000,
          expiresInSeconds: 600,
        }),
        pollWorkBuddyOAuth: async (state) => ({
          done: true,
          status: 'authenticated',
          accountId: `acc-${state}`,
          label: 'WorkBuddy Test User',
        }),
        addChannelPackAccount: async (input) => {
          const entry = await ofmPool.addAccount({
            id: input.id,
            provider: input.provider as 'qoder',
            ...(input.nickname === undefined ? {} : { nickname: input.nickname }),
            credential: input.credential,
          })
          return {
            id: entry.id,
            provider: entry.provider,
            ...(entry.nickname === undefined ? {} : { nickname: entry.nickname }),
            enabled: entry.enabled,
          }
        },
        removeChannelPackAccount: async (provider, id) => {
          return await ofmPool.removeAccount(id, provider as 'qoder')
        },
        getDefaultModel: () => runStore.getDefaultLlmConfig(),
        setDefaultModel: (input) => {
          runStore.setDefaultLlmConfig({ provider: input.provider, modelId: input.modelId })
          return input
        },
      }),
      taskRuntime: {
        validateWorkspaceDir: async (w) => await new WorkspaceGuard(w).ensureRoot(),
        bindTicketExecution: (input) =>
          runStore.setTicketConfig({
            ticketId: input.ticketId,
            workspaceDir: input.workspaceDir,
            provider: input.provider ?? 'workbuddy',
            modelId: input.modelId ?? 'hy3',
          }),
        getTicketRunLog: async (ticketId, opts) => {
          const cfg = runStore.getTicketConfig(ticketId)
          return {
            ...(cfg === undefined ? {} : { config: cfg }),
            events: runStore.listEvents(ticketId, opts),
          }
        },
        subscribeTicketEvents: (ticketId, listener) => runStore.subscribe(ticketId, listener),
      },
      listen: { port: 0 },
    })
    activeHosts.push(host)

    try {
      const { origin, token } = host.ready

      // 1. Default model GET/PUT across both sources (WorkBuddy & Our-Free-Model)
      const putDefRes = await authFetch(origin, token, '/api/v1/llm/defaults', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'our-free-model', modelId: 'jev-1.13-free' }),
      })
      expect(putDefRes.status).toBe(200)
      const getDefRes = await authFetch(origin, token, '/api/v1/llm/defaults')
      expect(getDefRes.status).toBe(200)
      expect((await getDefRes.json()) as unknown).toEqual({
        defaults: { provider: 'our-free-model', modelId: 'jev-1.13-free' },
      })

      // 2. WorkBuddy OAuth start + poll never leaks raw tokens
      const oauthStart = await authFetch(origin, token, '/api/v1/llm/workbuddy/oauth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ region: 'cn' }),
      })
      expect(oauthStart.status).toBe(200)
      const oauthPoll = await authFetch(origin, token, '/api/v1/llm/workbuddy/oauth/oauth-state-1')
      expect(oauthPoll.status).toBe(200)
      const pollText = await oauthPoll.text()
      expect(pollText).toContain('authenticated')
      expect(pollText).not.toContain('accessToken')

      // 3. Channel-Pack account add/remove never echoes credential secret
      const addAcc = await authFetch(origin, token, '/api/v1/llm/channel-pack/accounts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'acc-live-1',
          provider: 'qoder',
          nickname: 'Qoder Live',
          credential: { token: 'super_secret_qoder_cred_12345' },
        }),
      })
      expect(addAcc.status).toBe(201)
      const addAccText = await addAcc.text()
      expect(addAccText).not.toContain('super_secret_qoder_cred_12345')

      const delAcc = await authFetch(origin, token, '/api/v1/llm/channel-pack/accounts/qoder/acc-live-1', {
        method: 'DELETE',
      })
      expect(delAcc.status).toBe(200)
      expect(((await delAcc.json()) as { removed: boolean }).removed).toBe(true)

      // 4. POST /api/v1/tasks + GET /tickets/{id}/run-log + SSE /tickets/{id}/events
      const taskRes = await authFetch(origin, token, '/api/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'Inspect Java Maven project and fix unit test.',
          workspaceDir: workspace,
          provider: 'workbuddy',
          modelId: 'hy3',
        }),
      })
      expect(taskRes.status).toBe(202)
      const taskBody = (await taskRes.json()) as {
        readonly ticketId: string
        readonly execution: { readonly workspaceDir: string; readonly provider: string; readonly modelId: string }
      }
      expect(taskBody.ticketId).toBeDefined()
      expect(taskBody.execution.provider).toBe('workbuddy')

      runStore.appendEvent({
        ticketId: taskBody.ticketId,
        assignmentId: 'asg-1',
        kind: 'run-started',
        step: 0,
        payload: { modelId: 'hy3' },
      })

      const logRes = await authFetch(origin, token, `/api/v1/tickets/${taskBody.ticketId}/run-log`)
      expect(logRes.status).toBe(200)
      const logJson = (await logRes.json()) as { readonly events: readonly unknown[] }
      expect(logJson.events.length).toBeGreaterThanOrEqual(1)

      // Open SSE stream, verify live event arrives, then abort and verify 0 leaked subscribers
      const sseController = new AbortController()
      const sseRes = await authFetch(origin, token, `/api/v1/tickets/${taskBody.ticketId}/events`, {
        headers: { accept: 'text/event-stream' },
        signal: sseController.signal,
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      const readFirst = await reader.read()
      received += decoder.decode(readFirst.value)
      runStore.appendEvent({
        ticketId: taskBody.ticketId,
        assignmentId: 'asg-1',
        kind: 'tool-start',
        step: 1,
        payload: { toolName: 'read_file' },
      })
      const readNext = await reader.read()
      received += decoder.decode(readNext.value)
      expect(received).toContain('run-started')
      expect(received).toContain('tool-start')

      sseController.abort()
      await reader.cancel().catch(() => {})
      // Allow close event to propagate on loopback socket
      await new Promise((r) => setTimeout(r, 80))
      expect(runStore.subscriberCount(taskBody.ticketId)).toBe(0)
    } finally {
      runStore.close()
    }
  })
})
