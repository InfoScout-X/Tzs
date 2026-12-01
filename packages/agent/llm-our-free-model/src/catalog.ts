/**
 * Complete 7-lane model catalogs for `@tzs/llm-our-free-model`:
 * - Lane A: OpenCode Free (`our-free-model` / `our-free-model-region`, 16 named models + dynamic parser)
 * - Lane B: EAC Co-Paid Sealed (`eac`, 9 named models + dynamic parser)
 * - Lane C: Kilo Keyless Free Pool (`kilo`, dynamic parser)
 * - Lane D: Aggregate BYOK & Local Providers (`aggregate`, 12 clean providers)
 * - Lane E: Subscription Gateway Models (`subscription`, Magpie policy filter)
 * - Lane F: Virtual Combo Models (`combo`, re-exported from `./combos.ts`)
 * - Lane G: Channel-Pack Account Providers (`qoder` 17, `qodercn` 14, `trae` 31 + SOLO parser, `zcode` 2)
 *
 * Also implements 3-tier `claimContextWindow(overrideMap, candidate, fallback = 200_000)`.
 *
 * @module @tzs/llm-our-free-model/catalog
 */

import type {
  CanonicalEffort,
  LlmWireProtocol,
  ModelCachingSpec,
  ModelDescriptor,
  ModelPricingSpec,
  ModelQuirksSpec,
  ModelReasoningSpec,
} from '@tzs/llm'

// ---------------------------------------------------------------------------
// Shared constants & helpers
// ---------------------------------------------------------------------------

/** Main route ID for non-region-restricted free/aggregate/combo models. */
export const ROUTE_MAIN = 'our-free-model'

/** Secondary route ID for egress/region-sensitive OpenCode Free models. */
export const ROUTE_REGION = 'our-free-model-region'

/** Fixed upstream system/fingerprint wire overhead for OpenCode Free (Lane A). */
export const OPENCODE_FREE_WIRE_OVERHEAD_TOKENS = 4_500

/** Default conservative fallback context window for Channel-Pack providers. */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/** Candidate shape accepted by {@link claimContextWindow}. */
export interface ContextWindowCandidate {
  /** Override map key (e.g. `'qodercn/dmodel'`). */
  readonly key?: string
  /** Provider ID combined with `model` when `key` is omitted. */
  readonly provider?: string
  /** Model ID combined with `provider` when `key` is omitted. */
  readonly model?: string
  /** Upstream-reported context window, if available. */
  readonly reported?: number | undefined
  /** Static catalog fallback context window, if available. */
  readonly staticFallback?: number | undefined
}

function positiveSafeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined
  }
  const truncated = Math.trunc(value)
  return Number.isSafeInteger(truncated) && truncated > 0 ? truncated : undefined
}

/**
 * 3-tier context window resolution:
 * 1. Serving override ceiling in `overrideMap` (clamps any larger candidate, or supplies a ceiling when no candidate exists).
 * 2. Caller candidate (`reported` then `staticFallback`, or a direct positive safe integer).
 * 3. Conservative `fallback` (default `200_000`).
 *
 * Always returns a strictly positive safe integer so compaction pipelines never crash.
 *
 * @param overrideMap - Optional map of `<provider>/<model>` to verified serving ceilings.
 * @param candidate - Reported/static candidate descriptor or raw token count.
 * @param fallback - Conservative fallback window when tiers 1 and 2 yield nothing (default `200_000`).
 * @returns Resolved positive safe integer context window.
 */
export function claimContextWindow(
  overrideMap: Readonly<Record<string, number>> | undefined,
  candidate: ContextWindowCandidate | number | undefined,
  fallback: number = DEFAULT_CONTEXT_WINDOW,
): number {
  const safeFallback = positiveSafeInt(fallback) ?? DEFAULT_CONTEXT_WINDOW

  if (typeof candidate === 'number') {
    return positiveSafeInt(candidate) ?? safeFallback
  }

  const key = candidate?.key
    ?? (candidate?.provider !== undefined && candidate.model !== undefined
      ? `${candidate.provider}/${candidate.model}`
      : undefined)
  const serving = key !== undefined ? positiveSafeInt(overrideMap?.[key]) : undefined
  const claimed = positiveSafeInt(candidate?.reported) ?? positiveSafeInt(candidate?.staticFallback)

  if (claimed !== undefined) {
    return serving !== undefined ? Math.min(claimed, serving) : claimed
  }
  if (serving !== undefined) {
    return serving
  }
  return safeFallback
}

/** Strip a trailing `(effort)` suffix from a model ID so catalog lookups match cleanly. */
export function baseModelId(modelId: string): string {
  return modelId.replace(/\([^()]+\)\s*$/, '').trim()
}

function titleCaseModelName(rawId: string): string {
  const bare = rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId
  return bare
    .replace(/[-_.]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length > 0)
    .map(word => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
}

function defaultCaching(overrides: Partial<ModelCachingSpec> = {}): ModelCachingSpec {
  return {
    mode: 'implicit-prefix',
    accounting: 'inclusive',
    perAccountIsolated: false,
    ...overrides,
  }
}

function defaultQuirks(overrides: Partial<ModelQuirksSpec> = {}): ModelQuirksSpec {
  return {
    disallowDeveloperRole: false,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    dsmlRecovery: true,
    requiresStreamIncludeUsage: true,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Lane A — OpenCode Free (`our-free-model` / `our-free-model-region`)
// ---------------------------------------------------------------------------

const ALWAYS_FREE_OPENCODE_IDS = new Set([
  'union-alpha',
  'space-bunny-free',
  'big-pickle',
])

const OPENCODE_RESPONSES_IDS = new Set([
  'muse-spark-1.2-contributor-free',
  'muse-spark-1.3-contributor-free',
])

const OPENCODE_MESSAGES_IDS = new Set(['union-alpha'])

const OPENCODE_REGION_PATTERNS: readonly RegExp[] = [/^muse[-_]?spark/i]

interface FreeCapabilityRule {
  readonly match: RegExp
  readonly vision: boolean
  readonly reasoning: boolean
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly canDisable?: boolean
}

const OPENCODE_FAMILY_RULES: readonly FreeCapabilityRule[] = [
  { match: /^mimo.*v2\.6/, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutputTokens: 131_072, canDisable: false },
  { match: /^mimo.*v2\.5/, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutputTokens: 131_072, canDisable: false },
  { match: /^mimo/, vision: true, reasoning: true, contextWindow: 262_144, maxOutputTokens: 131_072 },
  { match: /^muse[-_]?spark/, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutputTokens: 131_072 },
  { match: /^nemotron/, vision: false, reasoning: true, contextWindow: 128_000, maxOutputTokens: 32_768 },
  { match: /^ling/, vision: false, reasoning: true, contextWindow: 128_000, maxOutputTokens: 32_768 },
  { match: /^space[-_]?bunny/, vision: true, reasoning: true, contextWindow: 262_144, maxOutputTokens: 65_536 },
  { match: /^union/, vision: true, reasoning: false, contextWindow: 262_144, maxOutputTokens: 131_072 },
  { match: /^deepseek/, vision: false, reasoning: true, contextWindow: 128_000, maxOutputTokens: 64_000 },
  { match: /^jev/, vision: false, reasoning: false, contextWindow: 32_768, maxOutputTokens: 4_096 },
]

function openCodeWireFor(id: string): LlmWireProtocol {
  const base = baseModelId(id)
  const bare = base.includes('/') ? base.slice(base.lastIndexOf('/') + 1) : base
  if (OPENCODE_RESPONSES_IDS.has(base) || /^muse[-_]?spark(?:$|[-_:.\s])/i.test(bare)) {
    return 'openai-responses'
  }
  if (OPENCODE_MESSAGES_IDS.has(base)) {
    return 'messages-v1'
  }
  return 'openai-chat'
}

/**
 * Determine whether a model ID belongs to the keyless OpenCode Free lane.
 *
 * @param modelId - Raw or namespaced model identifier.
 * @returns `true` if the model is served on the OpenCode Free lane.
 */
export function isFreeLane(modelId: string): boolean {
  const base = baseModelId(modelId)
  if (ALWAYS_FREE_OPENCODE_IDS.has(base)) {
    return true
  }
  return /(?:^|[-_])free(?:$|[-_.])/.test(base)
}

/**
 * Check whether an OpenCode Free model ID is egress/region-sensitive.
 *
 * @param modelId - Model identifier.
 * @returns `true` when routed through `our-free-model-region`.
 */
export function isRegionSensitiveModel(modelId: string): boolean {
  const base = baseModelId(modelId)
  return OPENCODE_REGION_PATTERNS.some(pattern => pattern.test(base))
}

function makeOpenCodeModel(spec: {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly vision: boolean
  readonly wire?: LlmWireProtocol
  readonly regionSensitive?: boolean
  readonly reasoning: ModelReasoningSpec
}): ModelDescriptor {
  const regionSensitive = spec.regionSensitive ?? isRegionSensitiveModel(spec.id)
  const route = regionSensitive ? ROUTE_REGION : ROUTE_MAIN
  const wire = spec.wire ?? openCodeWireFor(spec.id)
  return {
    id: spec.id,
    provider: route,
    lane: route,
    displayName: spec.displayName,
    modelIdentity: spec.id,
    wire,
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
    vision: spec.vision,
    isFree: true,
    regionSensitive,
    wireOverheadTokens: OPENCODE_FREE_WIRE_OVERHEAD_TOKENS,
    reasoning: spec.reasoning,
    caching: defaultCaching({
      mode: wire === 'messages-v1' ? 'explicit-breakpoints' : 'implicit-prefix',
      accounting: wire === 'messages-v1' ? 'disjoint' : 'inclusive',
      perAccountIsolated: false,
    }),
    pricing: { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 },
    quirks: defaultQuirks({
      disallowToolChoiceNone: true,
      rtkDefaultOn: true,
      requiresStreamIncludeUsage: wire === 'openai-chat',
    }),
  }
}

/** All 16 named OpenCode Free models (Lane A). */
export const OPENCODE_FREE_MODELS: readonly ModelDescriptor[] = [
  makeOpenCodeModel({
    id: 'deepseek-v4.1-flash-free',
    displayName: 'DeepSeek V4.1 Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 384_000,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'high', 'max'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'glm-5.3-flash-free',
    displayName: 'GLM 5.3 Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 2,
    },
  }),
  makeOpenCodeModel({
    id: 'nemotron-3.5-super-vl-free',
    displayName: 'Nemotron 3.5 Super VL',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'space-bunny-free',
    displayName: 'Space Bunny',
    contextWindow: 1_048_576,
    maxOutputTokens: 524_288,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 2,
    },
  }),
  makeOpenCodeModel({
    id: 'longcat-2.5-preview-free',
    displayName: 'LongCat 2.5 Preview',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'big-pickle',
    displayName: 'Big Pickle',
    contextWindow: 262_144,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'mimo-v2.6-flash-free',
    displayName: 'MiMo V2.6 Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 2,
    },
  }),
  makeOpenCodeModel({
    id: 'mimo-v2.5-free',
    displayName: 'MiMo V2.5',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 2,
    },
  }),
  makeOpenCodeModel({
    id: 'muse-spark-1.3-contributor-free',
    displayName: 'Muse Spark 1.3',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    wire: 'openai-responses',
    regionSensitive: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'muse-spark-1.2-contributor-free',
    displayName: 'Muse Spark 1.2',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    wire: 'openai-responses',
    regionSensitive: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'nemotron-3-ultra-free',
    displayName: 'Nemotron 3 Ultra',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'nemotron-3.5-lightning-free',
    displayName: 'Nemotron 3.5 Lightning',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'ling-3.0-flash-fin-free',
    displayName: 'Ling 3.0 Flash Fin',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'union-alpha',
    displayName: 'Union Alpha',
    contextWindow: 262_144,
    maxOutputTokens: 131_072,
    vision: true,
    wire: 'messages-v1',
    reasoning: {
      supported: false,
      canDisable: true,
      efforts: [],
      defaultEffort: 'off',
      dialect: 'none',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'deepseek-v4-flash-free',
    displayName: 'DeepSeek V4 Flash',
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'token_ladder',
      alwaysThinkingFactor: 1,
    },
  }),
  makeOpenCodeModel({
    id: 'jev-1.13-free',
    displayName: 'Jev 1.13',
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
    vision: false,
    reasoning: {
      supported: false,
      canDisable: true,
      efforts: [],
      defaultEffort: 'off',
      dialect: 'none',
      alwaysThinkingFactor: 1,
    },
  }),
]

const OPENCODE_NAMED_BY_ID = new Map<string, ModelDescriptor>(
  OPENCODE_FREE_MODELS.map(model => [model.id, model]),
)

function extractRawIds(payload: unknown): readonly string[] {
  let rows: unknown[]
  if (Array.isArray(payload)) {
    rows = payload
  } else if (payload !== null && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>
    rows = Array.isArray(rec.data)
      ? rec.data
      : Array.isArray(rec.models)
        ? rec.models
        : []
  } else {
    rows = []
  }
  const ids: string[] = []
  for (const row of rows) {
    if (typeof row === 'string') {
      const trimmed = row.trim()
      if (trimmed !== '') ids.push(trimmed)
    } else if (row !== null && typeof row === 'object') {
      const id = (row as { id?: unknown }).id
      if (typeof id === 'string' && id.trim() !== '') {
        ids.push(id.trim())
      }
    }
  }
  return ids
}

/**
 * Parse an upstream OpenCode `/models` listing into Lane A {@link ModelDescriptor}s.
 * Keeps only IDs satisfying {@link isFreeLane}, merges named overrides first, and
 * falls back to family patterns (including `-vl` vision inference).
 *
 * @param payload - Raw `/models` JSON payload or array of model IDs.
 * @returns Deduplicated Lane A model descriptors in listing order.
 */
export function parseOpenCodeModels(payload: unknown): readonly ModelDescriptor[] {
  const seen = new Set<string>()
  const out: ModelDescriptor[] = []
  for (const rawId of extractRawIds(payload)) {
    if (!isFreeLane(rawId)) continue
    const base = baseModelId(rawId)
    if (seen.has(base)) continue
    seen.add(base)

    const known = OPENCODE_NAMED_BY_ID.get(base)
    if (known !== undefined) {
      out.push(known)
      continue
    }

    const bare = base.includes('/') ? base.slice(base.lastIndexOf('/') + 1) : base
    const knownBare = bare !== base ? OPENCODE_NAMED_BY_ID.get(bare) : undefined
    if (knownBare !== undefined) {
      out.push({ ...knownBare, id: base, modelIdentity: base })
      continue
    }

    const rule = OPENCODE_FAMILY_RULES.find(r => r.match.test(base) || r.match.test(bare))
    const hasVlMarker = /(?:^|[-_])vl(?:$|[-_.])/i.test(bare)
    const vision = (rule?.vision ?? false) || hasVlMarker
    const reasoningSupported = rule?.reasoning ?? true
    const canDisable = rule?.canDisable ?? true
    const reasoning: ModelReasoningSpec = reasoningSupported
      ? {
          supported: true,
          canDisable,
          efforts: canDisable ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
          defaultEffort: canDisable ? 'medium' : 'high',
          dialect: 'token_ladder',
          alwaysThinkingFactor: canDisable ? 1 : 2,
        }
      : {
          supported: false,
          canDisable: true,
          efforts: [],
          defaultEffort: 'off',
          dialect: 'none',
          alwaysThinkingFactor: 1,
        }

    out.push(
      makeOpenCodeModel({
        id: base,
        displayName: titleCaseModelName(base),
        contextWindow: rule?.contextWindow ?? 131_072,
        maxOutputTokens: rule?.maxOutputTokens ?? 32_768,
        vision,
        reasoning,
      }),
    )
  }
  return out
}

// ---------------------------------------------------------------------------
// Lane B — EAC Co-Paid Sealed (`eac`, 9 named models + dynamic parser)
// ---------------------------------------------------------------------------

/** Lane/channel identifier for EAC Co-Paid Sealed models. */
export const EAC_LANE = 'eac'

const ALL_REASONING_EFFORTS: readonly CanonicalEffort[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

function makeEacModel(spec: {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly vision: boolean
  readonly reasoning: ModelReasoningSpec
}): ModelDescriptor {
  return {
    id: spec.id,
    provider: ROUTE_MAIN,
    lane: EAC_LANE,
    displayName: `EAC ${spec.displayName}`,
    modelIdentity: spec.id,
    wire: 'openai-chat',
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
    vision: spec.vision,
    isFree: false,
    regionSensitive: false,
    wireOverheadTokens: 0,
    reasoning: spec.reasoning,
    caching: defaultCaching({ mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: false }),
    pricing: { kind: 'credits', inputPerTokenUsd: null, outputPerTokenUsd: null },
    quirks: defaultQuirks({ disallowToolChoiceNone: false }),
  }
}

/** All 9 named EAC Co-Paid Sealed models (Lane B). */
export const EAC_MODELS: readonly ModelDescriptor[] = [
  makeEacModel({
    id: 'opencode/deepseek-v4.1-flash-free',
    displayName: 'DeepSeek V4.1 Flash Highspeed',
    contextWindow: 1_048_576,
    maxOutputTokens: 384_000,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ALL_REASONING_EFFORTS,
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeEacModel({
    id: 'opencode/glm-5.3-flash-free',
    displayName: 'GLM 5.3 Flash Highspeed',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ALL_REASONING_EFFORTS,
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeEacModel({
    id: 'deepseek-ai/deepseek-v4.1-flash',
    displayName: 'DeepSeek V4.1 Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ALL_REASONING_EFFORTS,
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeEacModel({
    id: 'z-ai/glm-5.3-flash',
    displayName: 'GLM 5.3 Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ALL_REASONING_EFFORTS,
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeEacModel({
    id: 'z-ai/glm-5.3',
    displayName: 'GLM 5.3',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      dialect: 'output_config',
      alwaysThinkingFactor: 2,
    },
  }),
  makeEacModel({
    id: 'moonshotai/kimi-k3',
    displayName: 'Kimi K3',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 2,
    },
  }),
  makeEacModel({
    id: 'moonshotai/kimi-k2.6',
    displayName: 'Kimi K2.6',
    contextWindow: 262_144,
    maxOutputTokens: 98_304,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 2,
    },
  }),
  makeEacModel({
    id: 'mistralai/mistral-large-4-1t-a52b',
    displayName: 'Mistral Large 4 1T A52B',
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    vision: true,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['off', 'high'],
      defaultEffort: 'high',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
  }),
  makeEacModel({
    id: 'openai/gpt-oss-20b',
    displayName: 'GPT-OSS 20B',
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    vision: false,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 2,
    },
  }),
]

const EAC_NAMED_BY_ID = new Map<string, ModelDescriptor>(
  EAC_MODELS.map(model => [model.id, model]),
)

/**
 * Parse a dynamic EAC model listing into Lane B {@link ModelDescriptor}s.
 *
 * @param payload - Raw `/models` JSON payload or list of namespaced IDs.
 * @returns Deduplicated Lane B model descriptors.
 */
export function parseEacModels(payload: unknown): readonly ModelDescriptor[] {
  const seen = new Set<string>()
  const out: ModelDescriptor[] = []
  for (const id of extractRawIds(payload)) {
    if (seen.has(id)) continue
    seen.add(id)
    const known = EAC_NAMED_BY_ID.get(id)
    if (known !== undefined) {
      out.push(known)
      continue
    }
    out.push(
      makeEacModel({
        id,
        displayName: titleCaseModelName(id),
        contextWindow: 131_072,
        maxOutputTokens: 32_768,
        vision: /(?:^|[-_])vl(?:$|[-_.])/i.test(id),
        reasoning: {
          supported: true,
          canDisable: false,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          dialect: 'reasoning_effort',
          alwaysThinkingFactor: 2,
        },
      }),
    )
  }
  return out
}

// ---------------------------------------------------------------------------
// Lane C — Kilo Keyless Free Pool (`kilo`, dynamic parser)
// ---------------------------------------------------------------------------

/** Lane/channel identifier for Kilo free pool models. */
export const KILO_LANE = 'kilo'

const KILO_MANDATORY_REASONING_PREFIXES: readonly RegExp[] = [
  /^stepfun\//,
  /^liquid\//,
  /^thinkingmachines\//,
]

const KILO_MANDATORY_REASONING_IDS = new Set([
  'kilo-auto/free',
  'openrouter/free',
])

/** Upstream row shape returned by Kilo's model listing endpoint. */
export interface RawKiloModelRow {
  readonly id?: unknown
  readonly name?: unknown
  readonly isFree?: unknown
  readonly context_length?: unknown
  readonly top_provider?: {
    readonly context_length?: unknown
    readonly max_completion_tokens?: unknown
  }
  readonly architecture?: {
    readonly input_modalities?: unknown
  }
  readonly supported_parameters?: unknown
}

function kiloDisplayName(row: RawKiloModelRow, id: string): string {
  const rawName = typeof row.name === 'string' ? row.name.trim() : ''
  const stripped = (rawName !== '' ? rawName : id)
    .replace(/^[^:]{1,40}:\s+/, '')
    .replace(/\s*\(free\)\s*$/i, '')
    .trim()
  return `Kilo ${stripped !== '' ? stripped : titleCaseModelName(id)}`
}

/**
 * Parse raw Kilo gateway listing rows into Lane C {@link ModelDescriptor}s.
 * - Filters strictly to rows where `isFree === true`.
 * - Enables `quirks.sanitizeInflatedUsage` for `kilo-auto/free`.
 * - Forces `reasoning.canDisable = false` (`alwaysThinkingFactor = 2`) for
 *   mandatory-reasoning prefixes (`stepfun/`, `liquid/`, `thinkingmachines/`)
 *   and auto-routers (`kilo-auto/free`, `openrouter/free`).
 *
 * @param rows - Raw upstream listing array (or object with `data` array).
 * @returns Deduplicated Lane C model descriptors.
 */
export function parseKiloModels(rows: unknown): readonly ModelDescriptor[] {
  const list = Array.isArray(rows)
    ? rows
    : rows !== null && typeof rows === 'object' && Array.isArray((rows as { data?: unknown }).data)
      ? (rows as { data: unknown[] }).data
      : []

  const seen = new Set<string>()
  const out: ModelDescriptor[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const row = item as RawKiloModelRow
    if (row.isFree !== true) continue
    if (typeof row.id !== 'string' || row.id.trim() === '') continue
    const id = row.id.trim()
    if (seen.has(id)) continue
    seen.add(id)

    const contextWindow = positiveSafeInt(row.context_length)
      ?? positiveSafeInt(row.top_provider?.context_length)
      ?? 131_072
    const maxOutputTokens = positiveSafeInt(row.top_provider?.max_completion_tokens) ?? 32_768
    const modalities = Array.isArray(row.architecture?.input_modalities)
      ? row.architecture.input_modalities
      : []
    const vision = modalities.includes('image')
    const params = Array.isArray(row.supported_parameters) ? row.supported_parameters : []
    const hasReasoningParam = params.includes('reasoning')
    const isMandatory = KILO_MANDATORY_REASONING_PREFIXES.some(p => p.test(id))
      || KILO_MANDATORY_REASONING_IDS.has(id)
    const canDisable = hasReasoningParam && !isMandatory

    const reasoning: ModelReasoningSpec = hasReasoningParam
      ? {
          supported: true,
          canDisable,
          efforts: canDisable ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
          defaultEffort: 'high',
          dialect: 'reasoning_object',
          alwaysThinkingFactor: canDisable ? 1 : 2,
        }
      : {
          supported: true,
          canDisable: false,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          dialect: 'token_ladder',
          alwaysThinkingFactor: 2,
        }

    out.push({
      id,
      provider: ROUTE_MAIN,
      lane: KILO_LANE,
      displayName: kiloDisplayName(row, id),
      modelIdentity: id,
      wire: 'openai-chat',
      contextWindow,
      maxOutputTokens,
      vision,
      isFree: true,
      regionSensitive: false,
      wireOverheadTokens: 0,
      reasoning,
      caching: defaultCaching({ mode: 'implicit-prefix', accounting: 'inclusive' }),
      pricing: { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 },
      quirks: defaultQuirks({
        ...(id === 'kilo-auto/free' ? { sanitizeInflatedUsage: true } : {}),
      }),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Lane D — Aggregate BYOK & Local Providers (`aggregate`)
// ---------------------------------------------------------------------------

/** Lane/channel identifier for user-configured BYOK and local providers. */
export const AGGREGATE_LANE = 'aggregate'

/** Static model metadata entry declared on a clean aggregate provider. */
export interface AggregateStaticModel {
  readonly id: string
  readonly displayName: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly vision?: boolean
  readonly reasoning?: boolean
}

/** Definition of one clean BYOK or local provider in Lane D. */
export interface AggregateProviderDefinition {
  readonly id: string
  readonly displayName: string
  readonly authKind: 'none' | 'apiKey'
  readonly local: boolean
  readonly baseUrl: string
  readonly wire: LlmWireProtocol
  readonly models: readonly AggregateStaticModel[]
}

/** User configuration for one aggregate provider. */
export interface AggregateProviderSetting {
  readonly enabled: boolean
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly models?: readonly string[]
  readonly discovered?: readonly string[]
}

/** Root configuration object accepted by {@link parseAggregateModels}. */
export interface AggregateCatalogConfig {
  readonly enabled?: boolean
  readonly providers?: Readonly<Record<string, AggregateProviderSetting | undefined>>
}

/** Clean BYOK and local provider registry (Lane D). */
export const AGGREGATE_PROVIDERS: readonly AggregateProviderDefinition[] = [
  {
    id: 'ollama',
    displayName: 'Ollama',
    authKind: 'none',
    local: true,
    baseUrl: 'http://localhost:11434/v1',
    wire: 'openai-chat',
    models: [],
  },
  {
    id: 'lmstudio',
    displayName: 'LM Studio',
    authKind: 'none',
    local: true,
    baseUrl: 'http://localhost:1234/v1',
    wire: 'openai-chat',
    models: [],
  },
  {
    id: 'llamacpp',
    displayName: 'LLaMA.cpp',
    authKind: 'none',
    local: true,
    baseUrl: 'http://localhost:8080/v1',
    wire: 'openai-chat',
    models: [],
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://api.deepseek.com',
    wire: 'openai-chat',
    models: [
      { id: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', contextWindow: 1_048_576 },
      { id: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', contextWindow: 1_048_576, vision: true },
      { id: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', contextWindow: 131_072 },
      { id: 'deepseek-chat', displayName: 'DeepSeek V3.2 Chat', contextWindow: 131_072, reasoning: false },
      { id: 'deepseek-reasoner', displayName: 'DeepSeek V3.2 Reasoner', contextWindow: 131_072, reasoning: true },
    ],
  },
  {
    id: 'baidu',
    displayName: 'Baidu Qianfan',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://qianfan.baidubce.com/v2',
    wire: 'openai-chat',
    models: [
      { id: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', contextWindow: 1_048_576 },
      { id: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', contextWindow: 1_048_576 },
      { id: 'glm-5.2', displayName: 'GLM 5.2', contextWindow: 512_000 },
      { id: 'kimi-k2.6', displayName: 'Kimi K2.6', contextWindow: 262_144 },
      { id: 'qwen3.5-397b-a17b', displayName: 'Qwen 3.5 397B A17B', contextWindow: 262_144 },
    ],
  },
  {
    id: 'openai_api',
    displayName: 'OpenAI API',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://api.openai.com/v1',
    wire: 'openai-responses',
    models: [
      { id: 'gpt-5.5', displayName: 'GPT-5.5', contextWindow: 1_050_000, vision: true },
      { id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 1_050_000, vision: true },
      { id: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', contextWindow: 400_000, vision: true },
      { id: 'gpt-4.1', displayName: 'GPT-4.1', contextWindow: 1_047_576, vision: true, reasoning: false },
      { id: 'o3', displayName: 'o3', contextWindow: 200_000, vision: true, reasoning: true },
      { id: 'o4-mini', displayName: 'o4-mini', contextWindow: 200_000, vision: true, reasoning: true },
    ],
  },
  {
    id: 'glm',
    displayName: 'Z.ai GLM',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    wire: 'messages-v1',
    models: [
      { id: 'glm-5.3', displayName: 'GLM 5.3', contextWindow: 1_000_000, vision: false },
      { id: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', contextWindow: 1_000_000, vision: true },
      { id: 'glm-5.2', displayName: 'GLM 5.2', contextWindow: 512_000, vision: false },
      { id: 'glm-5.1', displayName: 'GLM 5.1', contextWindow: 204_800, vision: false },
    ],
  },
  {
    id: 'minimax-cn',
    displayName: 'MiniMax (CN)',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://api.minimaxi.com/v1',
    wire: 'openai-chat',
    models: [
      { id: 'MiniMax-M3', displayName: 'MiniMax M3', contextWindow: 1_048_576, vision: true },
      { id: 'MiniMax-M2.7', displayName: 'MiniMax M2.7', contextWindow: 204_800, vision: false },
      { id: 'MiniMax-M2.5', displayName: 'MiniMax M2.5', contextWindow: 204_800, vision: false },
    ],
  },
  {
    id: 'moonshot',
    displayName: 'Moonshot Kimi',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://api.moonshot.cn/v1',
    wire: 'openai-chat',
    models: [
      { id: 'kimi-k3', displayName: 'Kimi K3', contextWindow: 1_048_576, vision: true },
      { id: 'kimi-k2.6', displayName: 'Kimi K2.6', contextWindow: 262_144, vision: true },
      { id: 'kimi-k2.5', displayName: 'Kimi K2.5', contextWindow: 262_144, vision: true },
    ],
  },
  {
    id: 'qwen',
    displayName: 'Qwen DashScope',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    wire: 'openai-chat',
    models: [
      { id: 'qwen3.8-max', displayName: 'Qwen 3.8 Max', contextWindow: 1_000_000, vision: true },
      { id: 'qwen3.8-flash', displayName: 'Qwen 3.8 Flash', contextWindow: 1_000_000, vision: true },
      { id: 'qwen3.6-plus', displayName: 'Qwen 3.6 Plus', contextWindow: 1_000_000, vision: true },
    ],
  },
  {
    id: 'nvidia_nim',
    displayName: 'NVIDIA NIM',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    wire: 'openai-chat',
    models: [
      { id: 'deepseek-ai/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', contextWindow: 131_072 },
      { id: 'deepseek-ai/deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', contextWindow: 131_072 },
      { id: 'z-ai/glm-5.2', displayName: 'GLM 5.2', contextWindow: 131_072 },
      { id: 'moonshotai/kimi-k2.6', displayName: 'Kimi K2.6', contextWindow: 131_072 },
      { id: 'minimaxai/minimax-m3', displayName: 'MiniMax M3', contextWindow: 131_072 },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', displayName: 'Nemotron 3 Ultra', contextWindow: 131_072 },
      { id: 'nvidia/nemotron-3-super-120b-a12b', displayName: 'Nemotron 3 Super 120B', contextWindow: 131_072 },
    ],
  },
  {
    id: 'bazaarlink',
    displayName: 'BazaarLink',
    authKind: 'apiKey',
    local: false,
    baseUrl: 'https://bazaarlink.ai/api/v1',
    wire: 'openai-chat',
    models: [
      { id: 'auto:free', displayName: 'Auto Free', contextWindow: 131_072 },
      { id: 'grok-4.20', displayName: 'Grok 4.20', contextWindow: 2_000_000, vision: true },
      { id: 'grok-4.3', displayName: 'Grok 4.3', contextWindow: 1_000_000, vision: true },
      { id: 'gpt-5.5', displayName: 'GPT-5.5', contextWindow: 1_050_000, vision: true },
      { id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 1_050_000, vision: true },
      { id: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', contextWindow: 400_000, vision: true },
      { id: 'gpt-5.4-nano', displayName: 'GPT-5.4 Nano', contextWindow: 400_000, vision: true },
      { id: 'gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', contextWindow: 1_048_576, vision: true },
      { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', contextWindow: 1_048_576, vision: true },
      { id: 'gemini-3.1-flash-lite-preview', displayName: 'Gemini 3.1 Flash Lite Preview', contextWindow: 1_048_576, vision: true },
      { id: 'kimi-k2.6', displayName: 'Kimi K2.6', contextWindow: 262_144 },
      { id: 'kimi-k2.5', displayName: 'Kimi K2.5', contextWindow: 262_144 },
      { id: 'glm-5.1', displayName: 'GLM 5.1', contextWindow: 204_800 },
      { id: 'glm-5', displayName: 'GLM 5', contextWindow: 204_800 },
      { id: 'mimo-v2.5-pro', displayName: 'MiMo-V2.5-Pro', contextWindow: 1_050_000 },
      { id: 'mimo-v2.5', displayName: 'MiMo-V2.5', contextWindow: 1_050_000 },
      { id: 'minimax-m3', displayName: 'MiniMax M3', contextWindow: 1_048_576 },
      { id: 'minimax-m2.7', displayName: 'MiniMax M2.7', contextWindow: 204_800 },
      { id: 'minimax-m2.5', displayName: 'MiniMax M2.5', contextWindow: 204_800 },
      { id: 'qwen3.6-plus', displayName: 'Qwen 3.6 Plus', contextWindow: 1_000_000 },
      { id: 'nemotron-3-super-120b-a12b', displayName: 'Nemotron 3 Super', contextWindow: 1_000_000 },
    ],
  },
]

const AGGREGATE_PROVIDER_MAP = new Map<string, AggregateProviderDefinition>(
  AGGREGATE_PROVIDERS.map(provider => [provider.id, provider]),
)

/**
 * Look up a clean aggregate provider definition by ID.
 *
 * @param providerId - Provider key (e.g. `'deepseek'`, `'bazaarlink'`, `'ollama'`).
 * @returns Provider definition, or `undefined` when unknown.
 */
export function getAggregateProvider(providerId: string): AggregateProviderDefinition | undefined {
  return AGGREGATE_PROVIDER_MAP.get(providerId)
}

/**
 * Build Lane D {@link ModelDescriptor}s for all enabled BYOK and local providers.
 *
 * @param config - Aggregate lane configuration with per-provider keys/models.
 * @returns Resolved aggregate model descriptors (`id: '<provider>/<model>'`).
 */
export function parseAggregateModels(config: AggregateCatalogConfig | undefined): readonly ModelDescriptor[] {
  if (config === undefined || config.enabled === false || config.providers === undefined) {
    return []
  }
  const out: ModelDescriptor[] = []
  for (const [providerId, setting] of Object.entries(config.providers)) {
    if (setting === undefined || setting.enabled !== true) continue
    const def = AGGREGATE_PROVIDER_MAP.get(providerId)
    if (def === undefined) continue
    if (def.authKind === 'apiKey' && (setting.apiKey === undefined || setting.apiKey.trim() === '')) {
      continue
    }
    const baseUrl = (setting.baseUrl?.trim() || def.baseUrl).replace(/\/+$/, '')
    if (baseUrl === '' || /\{[^}]*\}/.test(baseUrl)) {
      continue
    }

    const rawIds = setting.models && setting.models.length > 0
      ? setting.models
      : setting.discovered && setting.discovered.length > 0
        ? setting.discovered
        : def.models.map(m => m.id)

    const seen = new Set<string>()
    for (const rawModelId of rawIds) {
      const modelId = rawModelId.trim()
      if (modelId === '' || seen.has(modelId)) continue
      seen.add(modelId)

      const staticRow = def.models.find(m => m.id === modelId)
      const contextWindow = positiveSafeInt(staticRow?.contextWindow) ?? 131_072
      const maxOutputTokens = Math.min(positiveSafeInt(staticRow?.maxOutputTokens) ?? 32_768, contextWindow)
      const reasoningSupported = staticRow?.reasoning !== false
      const isFree = def.local || modelId.endsWith(':free')

      out.push({
        id: `${def.id}/${modelId}`,
        provider: ROUTE_MAIN,
        lane: AGGREGATE_LANE,
        displayName: `${def.displayName} ${staticRow?.displayName ?? titleCaseModelName(modelId)}`,
        modelIdentity: modelId,
        wire: def.wire,
        contextWindow,
        maxOutputTokens,
        vision: staticRow?.vision === true,
        isFree,
        regionSensitive: false,
        wireOverheadTokens: 0,
        reasoning: reasoningSupported
          ? {
              supported: true,
              canDisable: true,
              efforts: ['off', 'low', 'medium', 'high'],
              defaultEffort: 'medium',
              dialect: 'token_ladder',
              alwaysThinkingFactor: 1,
            }
          : {
              supported: false,
              canDisable: true,
              efforts: [],
              defaultEffort: 'off',
              dialect: 'none',
              alwaysThinkingFactor: 1,
            },
        caching: defaultCaching({
          mode: def.wire === 'messages-v1' ? 'explicit-breakpoints' : 'implicit-prefix',
          accounting: def.wire === 'messages-v1' ? 'disjoint' : 'inclusive',
        }),
        pricing: isFree
          ? { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 }
          : { kind: 'metered', inputPerTokenUsd: null, outputPerTokenUsd: null },
        quirks: defaultQuirks({
          requiresStreamIncludeUsage: def.wire === 'openai-chat',
        }),
      })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Lane E — Subscription Models + Magpie Policy Filter (`subscription`)
// ---------------------------------------------------------------------------

/** Lane/channel identifier for subscription-backed gateway models. */
export const SUBSCRIPTION_LANE = 'subscription'

/** Default context window for subscription gateway models when unspecified. */
export const SUBSCRIPTION_DEFAULT_CONTEXT_WINDOW = 131_072

/** Default max output tokens for subscription gateway models when unspecified. */
export const SUBSCRIPTION_DEFAULT_MAX_OUTPUT = 8_192

const BLOCKED_GATEWAY_IDS = new Set([
  'workbuddy',
  'workbuddy-ai',
  'codebuddy',
  'codebuddy-cn',
  'huaweicloud',
  'modelarts',
  'codearts',
])

const BLOCKED_GATEWAY_PATTERN = /workbuddy|codebuddy|huaweicloud|huawei[\s-]*cloud|modelarts|codearts/i

/** Candidate fields inspected by {@link isBlockedGatewayModel}. */
export interface GatewayModelCandidate {
  readonly id?: string
  readonly subId?: string
  readonly owned_by?: string
  readonly provider?: string
  readonly name?: string
  readonly displayName?: string
}

function normalizeGatewayId(value: string | undefined): string {
  if (value === undefined) return ''
  return value.trim().replace(/^plugin:/i, '').replace(/-plugin$/i, '').toLowerCase()
}

/**
 * Magpie policy filter rejecting WorkBuddy, CodeBuddy, HuaweiCloud, ModelArts,
 * and CodeArts gateway channels so they never leak through the subscription lane.
 *
 * @param candidate - Model row or string identifier to test.
 * @returns `true` when the model or channel is blocked by policy.
 */
export function isBlockedGatewayModel(candidate: GatewayModelCandidate | string): boolean {
  if (typeof candidate === 'string') {
    const normalized = normalizeGatewayId(candidate)
    return BLOCKED_GATEWAY_IDS.has(normalized) || BLOCKED_GATEWAY_PATTERN.test(candidate)
  }
  const fields = [
    candidate.id,
    candidate.subId,
    candidate.owned_by,
    candidate.provider,
    candidate.name,
    candidate.displayName,
  ]
  for (const field of fields) {
    if (field === undefined || field === '') continue
    if (BLOCKED_GATEWAY_IDS.has(normalizeGatewayId(field)) || BLOCKED_GATEWAY_PATTERN.test(field)) {
      return true
    }
  }
  return false
}

/** Optional overrides accepted by {@link buildSubscriptionModel}. */
export interface SubscriptionModelOptions {
  readonly displayName?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly vision?: boolean
  readonly wire?: LlmWireProtocol
  readonly reasoning?: Partial<ModelReasoningSpec>
  readonly provider?: string
}

/**
 * Construct a Lane E subscription {@link ModelDescriptor} with defaults
 * (`131,072` context window / `8,192` maxOutput) while enforcing the Magpie
 * gateway policy filter.
 *
 * @param subId - Subscription identifier.
 * @param modelId - Upstream model ID on the subscription gateway.
 * @param options - Optional capacity/display overrides.
 * @returns Validated subscription {@link ModelDescriptor}.
 * @throws {Error} When `subId` or `modelId` is blocked by the Magpie gateway policy.
 */
export function buildSubscriptionModel(
  subId: string,
  modelId: string,
  options: SubscriptionModelOptions = {},
): ModelDescriptor {
  const trimmedSub = subId.trim()
  const trimmedModel = modelId.trim()
  if (trimmedSub === '' || trimmedModel === '') {
    throw new RangeError('Subscription ID and model ID must be non-empty strings')
  }
  if (
    isBlockedGatewayModel({
      subId: trimmedSub,
      id: trimmedModel,
      ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
      ...(options.provider === undefined ? {} : { provider: options.provider }),
    })
  ) {
    throw new Error(
      `Subscription gateway model "${trimmedSub}/${trimmedModel}" is blocked by gateway policy`,
    )
  }

  const contextWindow = positiveSafeInt(options.contextWindow) ?? SUBSCRIPTION_DEFAULT_CONTEXT_WINDOW
  const maxOutputTokens = Math.min(
    positiveSafeInt(options.maxOutputTokens) ?? SUBSCRIPTION_DEFAULT_MAX_OUTPUT,
    contextWindow,
  )
  const wire = options.wire ?? 'openai-chat'
  const reasoningSupported = options.reasoning?.supported ?? true
  const canDisable = options.reasoning?.canDisable ?? true

  return {
    id: `sub:${trimmedSub}/${trimmedModel}`,
    provider: options.provider ?? ROUTE_MAIN,
    lane: SUBSCRIPTION_LANE,
    displayName: options.displayName ?? `${trimmedSub} ${titleCaseModelName(trimmedModel)}`,
    modelIdentity: trimmedModel,
    wire,
    contextWindow,
    maxOutputTokens,
    vision: options.vision ?? false,
    isFree: false,
    regionSensitive: false,
    wireOverheadTokens: 0,
    reasoning: {
      supported: reasoningSupported,
      canDisable,
      efforts: options.reasoning?.efforts ?? (reasoningSupported
        ? (canDisable ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'])
        : []),
      defaultEffort: options.reasoning?.defaultEffort ?? (reasoningSupported ? 'medium' : 'off'),
      dialect: options.reasoning?.dialect ?? (reasoningSupported ? 'reasoning_effort' : 'none'),
      alwaysThinkingFactor: options.reasoning?.alwaysThinkingFactor ?? (reasoningSupported && !canDisable ? 2 : 1),
    },
    caching: defaultCaching({ mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: true }),
    pricing: { kind: 'credits', inputPerTokenUsd: null, outputPerTokenUsd: null },
    quirks: defaultQuirks({
      requiresStreamIncludeUsage: wire === 'openai-chat',
    }),
  }
}

// ---------------------------------------------------------------------------
// Lane G — Channel-Pack 4 Account Providers (`qoder`, `qodercn`, `trae`, `zcode`)
// ---------------------------------------------------------------------------

/** Lane/channel identifier for Channel-Pack multi-account providers. */
export const CHANNEL_PACK_LANE = 'channel-pack'

interface QoderStaticSpec {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly realServingCeiling?: number
  readonly vision: boolean
  readonly supportsThinking: boolean
  readonly isFree?: boolean
  readonly priceFactor: number
  readonly offPeakDiscount?: boolean
  readonly efforts?: readonly CanonicalEffort[]
  readonly defaultEffort?: CanonicalEffort
  readonly canDisable?: boolean
}

function buildQoderDescriptor(provider: 'qoder' | 'qodercn', spec: QoderStaticSpec): ModelDescriptor {
  const hasEfforts = spec.efforts !== undefined && spec.efforts.length > 0
  const canDisable = spec.canDisable ?? !hasEfforts
  const supported = hasEfforts || spec.supportsThinking || spec.canDisable === true
  const efforts: CanonicalEffort[] = hasEfforts
    ? (canDisable && !spec.efforts.includes('off') ? ['off', ...spec.efforts] : [...spec.efforts])
    : spec.canDisable === true
      ? ['off', 'medium']
      : []

  const defaultEffort: CanonicalEffort = !supported
    ? 'off'
    : spec.defaultEffort ?? (efforts.find(e => e !== 'off') ?? 'medium')

  const reasoning: ModelReasoningSpec = supported
    ? {
        supported: true,
        canDisable,
        efforts,
        defaultEffort,
        dialect: 'qoder_effort',
        alwaysThinkingFactor: !canDisable ? 2 : 1,
      }
    : {
        supported: false,
        canDisable: true,
        efforts: [],
        defaultEffort: 'off',
        dialect: 'none',
        alwaysThinkingFactor: 1,
      }

  const pricing: ModelPricingSpec = {
    kind: spec.isFree === true || spec.priceFactor === 0 ? 'free' : 'credits',
    priceFactor: spec.priceFactor,
    inputPerTokenUsd: spec.priceFactor === 0 ? 0 : null,
    outputPerTokenUsd: spec.priceFactor === 0 ? 0 : null,
    ...(spec.offPeakDiscount === true ? { offPeakDiscount: true } : {}),
  }

  return {
    id: spec.id,
    provider,
    lane: CHANNEL_PACK_LANE,
    displayName: spec.displayName,
    modelIdentity: spec.id,
    wire: 'qoder-sse',
    contextWindow: spec.contextWindow,
    ...(spec.realServingCeiling === undefined ? {} : { realServingCeiling: spec.realServingCeiling }),
    maxOutputTokens: 64_000,
    vision: spec.vision,
    isFree: spec.isFree === true || spec.priceFactor === 0,
    regionSensitive: false,
    wireOverheadTokens: 0,
    reasoning,
    caching: defaultCaching({ mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: true }),
    pricing,
    quirks: defaultQuirks({
      disallowDeveloperRole: true,
      requiresStreamIncludeUsage: false,
    }),
  }
}

const QODER_INTL_SPECS: readonly QoderStaticSpec[] = [
  { id: 'auto', displayName: 'Auto', contextWindow: 200_000, vision: true, supportsThinking: false, priceFactor: 0.5 },
  { id: 'ultimate', displayName: 'Ultimate', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 2, efforts: ['xhigh', 'high', 'low', 'max', 'medium'], defaultEffort: 'high', canDisable: true },
  { id: 'performance', displayName: 'Performance', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 1.1, efforts: ['xhigh', 'high', 'low', 'max', 'medium'], defaultEffort: 'medium', canDisable: true },
  { id: 'efficient', displayName: 'Efficient', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 0.3 },
  { id: 'smodel', displayName: 'Sonus', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 8, efforts: ['xhigh', 'high', 'low', 'max', 'medium'], defaultEffort: 'high', canDisable: false },
  { id: 'cmodel', displayName: 'Cantus', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 4, efforts: ['xhigh', 'high', 'low', 'max', 'medium'], defaultEffort: 'high', canDisable: false },
  { id: 'qmodel_38max', displayName: 'Qwen3.8-Max', contextWindow: 1_000_000, vision: true, supportsThinking: true, isFree: true, priceFactor: 0.2, offPeakDiscount: true, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'xhigh', canDisable: true },
  { id: 'qfmodel', displayName: 'Qwen3.8-Flash', contextWindow: 1_000_000, vision: true, supportsThinking: true, isFree: true, priceFactor: 0, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', canDisable: true },
  { id: 'qmodel_latest', displayName: 'Qwen3.7-Max', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 0.1, offPeakDiscount: true, canDisable: true },
  { id: 'qmodel', displayName: 'Qwen3.7-Plus', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 0.04, offPeakDiscount: true, canDisable: true },
  { id: 'kmodel_latest', displayName: 'Kimi-K3', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 1.4, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'kmodel', displayName: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'gmodel', displayName: 'GLM-5.3', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'gfmodel', displayName: 'GLM-5.3-Flash', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.1, efforts: ['high', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'dmodel', displayName: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.5, efforts: ['high', 'max'], defaultEffort: 'max', canDisable: true },
  { id: 'dfmodel', displayName: 'DeepSeek-Flash', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.1, efforts: ['high', 'max', 'low'], defaultEffort: 'max', canDisable: true },
  { id: 'mmodel', displayName: 'MiniMax-M3', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 0.2 },
]

/** All 17 static Qoder (international) models (Lane G). */
export const QODER_STATIC_MODELS: readonly ModelDescriptor[] = QODER_INTL_SPECS.map(
  spec => buildQoderDescriptor('qoder', spec),
)

const QODER_CN_SPECS: readonly QoderStaticSpec[] = [
  { id: 'auto', displayName: 'Auto', contextWindow: 200_000, vision: true, supportsThinking: true, priceFactor: 0.5 },
  { id: 'qmodel_38max', displayName: 'Qwen3.8-Max', contextWindow: 1_000_000, vision: true, supportsThinking: true, isFree: true, priceFactor: 0.2, offPeakDiscount: true, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', canDisable: true },
  { id: 'qfmodel', displayName: 'Qwen3.8-Flash', contextWindow: 1_000_000, realServingCeiling: 980_000, vision: true, supportsThinking: true, isFree: true, priceFactor: 0, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', canDisable: true },
  { id: 'qmodel_latest', displayName: 'Qwen3.7-Max', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.1, offPeakDiscount: true, canDisable: true },
  { id: 'qmodel', displayName: 'Qwen3.7-Plus', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.04, offPeakDiscount: true, canDisable: true },
  { id: 'q37fmodel', displayName: 'Qwen3.7-Flash', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.1 },
  { id: 'dmodel', displayName: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, realServingCeiling: 850_000, vision: true, supportsThinking: true, priceFactor: 0.5, efforts: ['high', 'max'], defaultEffort: 'max', canDisable: true },
  { id: 'dfmodel', displayName: 'DeepSeek-Flash', contextWindow: 1_000_000, realServingCeiling: 995_000, vision: true, supportsThinking: false, priceFactor: 0.1, efforts: ['high', 'max', 'low'], defaultEffort: 'max', canDisable: true },
  { id: 'gmodel', displayName: 'GLM-5.3', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'gfmodel', displayName: 'GLM-5.3-Flash', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.1, efforts: ['high', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'gm51model', displayName: 'GLM-5.2', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.6, efforts: ['high', 'max'], defaultEffort: 'max', canDisable: true },
  { id: 'kmodel_latest', displayName: 'Kimi-K3', contextWindow: 1_000_000, vision: true, supportsThinking: false, priceFactor: 1.4, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'kmodel', displayName: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, vision: true, supportsThinking: true, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max', canDisable: false },
  { id: 'mmodel', displayName: 'MiniMax-M2.7', contextWindow: 200_000, vision: false, supportsThinking: false, priceFactor: 0.2 },
]

/** All 14 static QoderCN models with verified real serving ceilings (Lane G). */
export const QODER_CN_STATIC_MODELS: readonly ModelDescriptor[] = QODER_CN_SPECS.map(
  spec => buildQoderDescriptor('qodercn', spec),
)

// --- TRAE (31 clean fallback models + dynamic SOLO catalog parser) ---

/** Whitelist of the 15 verified callable TRAE SOLO channels in priority order. */
export const TRAE_CALLABLE_CHANNELS: readonly string[] = [
  'solo_agent',
  'solo_work_lite',
  'solo_agent_remote',
  'solo_work_remote',
  'solo_agent_lite',
  'chat_v3',
  'builder_v3',
  'solo_coder',
  'solo_design_lite',
  'solo_design_remote',
  'git_ai',
  'code_reviewer',
  'code_review_summary',
  'multimodal',
  'system_diagnosis',
]

/** TRAE non-Max output token ceiling. */
export const TRAE_MAX_NON_MAX_OUTPUT_TOKENS = 64_000

/** Standard TRAE dev-mode context window. */
export const TRAE_DEV_CONTEXT_WINDOW = 200_000

/** TRAE Max-mode context window. */
export const TRAE_MAX_CONTEXT_WINDOW = 1_000_000

interface TraeStaticEntry {
  readonly id: string
  readonly displayName: string
  readonly isHidden?: boolean
  readonly supportsMaxMode?: boolean
}

/** 31 clean TRAE fallback models (hidden subagents flagged `isHidden: true`). */
const TRAE_STATIC_ENTRIES: readonly TraeStaticEntry[] = [
  { id: 'DeepSeek-V4-Flash-Official', displayName: 'DeepSeek V4 Flash Official', supportsMaxMode: true },
  { id: 'Doubao-Seed-2.1-Pro', displayName: 'Doubao Seed 2.1 Pro', supportsMaxMode: true },
  { id: 'seed-code-pro-0430', displayName: 'Seed Code Pro 0430', supportsMaxMode: true },
  { id: 'Doubao-Seed-2.1-Turbo', displayName: 'Doubao Seed 2.1 Turbo', supportsMaxMode: true },
  { id: 'Doubao-Seed-2.0-Code', displayName: 'Doubao Seed 2.0 Code', supportsMaxMode: true },
  { id: 'browser_use_subagent', displayName: 'Browser Use Subagent', isHidden: true },
  { id: 'glm-5.2', displayName: 'GLM-5.2', supportsMaxMode: true },
  { id: 'glm-5-turbo', displayName: 'GLM-5 Turbo', supportsMaxMode: true },
  { id: 'glm-5', displayName: 'GLM-5', supportsMaxMode: true },
  { id: 'DeepSeek-V4-Pro', displayName: 'DeepSeek V4 Pro', supportsMaxMode: true },
  { id: 'DeepSeek-V4-Flash', displayName: 'DeepSeek V4 Flash', supportsMaxMode: true },
  { id: 'kimi-k3', displayName: 'Kimi K3', supportsMaxMode: true },
  { id: 'kimi-k2.7-code', displayName: 'Kimi K2.7 Code', supportsMaxMode: true },
  { id: 'kimi-k2.6', displayName: 'Kimi K2.6', supportsMaxMode: true },
  { id: 'minimax-m3', displayName: 'MiniMax M3', supportsMaxMode: true },
  { id: 'qwen-3.7-plus', displayName: 'Qwen 3.7 Plus', supportsMaxMode: true },
  { id: 'sagitta', displayName: 'Sagitta' },
  { id: 'aquila', displayName: 'Aquila' },
  { id: 'custom_model_gemini', displayName: 'Custom Gemini' },
  { id: 'custom_model_placeholder', displayName: 'Custom Placeholder' },
  { id: 'custom_model_1M_text', displayName: 'Custom 1M Text', supportsMaxMode: true },
  { id: 'custom_model_1M', displayName: 'Custom 1M', supportsMaxMode: true },
  { id: 'custom_model_kimi', displayName: 'Custom Kimi' },
  { id: 'custom_model_gpt-5', displayName: 'Custom GPT-5' },
  { id: 'custom_model_no-fc', displayName: 'Custom No-FC' },
  { id: 'custom_model_deepseek_chat', displayName: 'Custom DeepSeek Chat' },
  { id: 'custom_model_deepseek_reasoner', displayName: 'Custom DeepSeek Reasoner' },
  { id: 'custom_model_deepseek_v4', displayName: 'Custom DeepSeek V4', supportsMaxMode: true },
  { id: 'explore_sub_agent_v13', displayName: 'Explore Sub Agent V13', isHidden: true },
  { id: 'explore_sub_agent_v2', displayName: 'Explore Sub Agent V2', isHidden: true },
  { id: 'summary', displayName: 'Summary', isHidden: true },
]

/** Options controlling TRAE dev-mode (200K) vs Max-mode (1M) catalog sizing. */
export interface TraeCatalogOptions {
  /** Enable 1M Max mode for eligible models (default `false` for conservative 200K dev mode). */
  readonly maxMode?: boolean
  /** Optional allowlist of model IDs permitted to use 1M Max mode (`'*'` or omitted means all eligible). */
  readonly maxModeModels?: readonly string[]
  /** Optional serving-ceiling override map passed to {@link claimContextWindow}. */
  readonly overrideMap?: Readonly<Record<string, number>>
}

function isMaxModeAllowed(modelId: string, options: TraeCatalogOptions): boolean {
  if (options.maxMode !== true) return false
  const list = options.maxModeModels
  if (list === undefined || list.length === 0 || list.includes('*')) {
    return true
  }
  return list.includes(modelId)
}

function buildTraeDescriptor(spec: {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly vision: boolean
  readonly isHidden?: boolean
  readonly efforts?: readonly CanonicalEffort[]
  readonly defaultEffort?: CanonicalEffort
  readonly overrideMap?: Readonly<Record<string, number>>
}): ModelDescriptor {
  const claimedContext = claimContextWindow(
    spec.overrideMap,
    { provider: 'trae', model: spec.id, reported: spec.contextWindow, staticFallback: TRAE_DEV_CONTEXT_WINDOW },
    TRAE_DEV_CONTEXT_WINDOW,
  )
  const efforts = spec.efforts ?? ['off', 'low', 'medium', 'high']
  return {
    id: spec.id,
    provider: 'trae',
    lane: CHANNEL_PACK_LANE,
    displayName: spec.displayName,
    modelIdentity: spec.id,
    wire: 'trae-solo',
    contextWindow: claimedContext,
    maxOutputTokens: spec.maxOutputTokens,
    vision: spec.vision,
    isFree: true,
    ...(spec.isHidden === true ? { isHidden: true } : {}),
    regionSensitive: false,
    wireOverheadTokens: 0,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts,
      defaultEffort: spec.defaultEffort ?? 'high',
      dialect: 'trae_effort',
      alwaysThinkingFactor: 1,
    },
    caching: defaultCaching({ mode: 'implicit-prefix', accounting: 'inclusive', perAccountIsolated: true }),
    pricing: { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 },
    quirks: defaultQuirks({
      disallowDeveloperRole: true,
      maxNonMaxOutputTokens: TRAE_MAX_NON_MAX_OUTPUT_TOKENS,
      requiresStreamIncludeUsage: false,
    }),
  }
}

/**
 * Build the 31 clean TRAE fallback models under either 200K dev mode or 1M Max mode.
 *
 * @param options - Optional `maxMode`, `maxModeModels`, and serving override map.
 * @returns Immutable array of 31 TRAE {@link ModelDescriptor}s.
 */
export function buildTraeFallbackModels(options: TraeCatalogOptions = {}): readonly ModelDescriptor[] {
  return TRAE_STATIC_ENTRIES.map((entry) => {
    const useMax = entry.supportsMaxMode === true && isMaxModeAllowed(entry.id, options)
    return buildTraeDescriptor({
      id: entry.id,
      displayName: entry.displayName,
      contextWindow: useMax ? TRAE_MAX_CONTEXT_WINDOW : TRAE_DEV_CONTEXT_WINDOW,
      maxOutputTokens: useMax ? 128_000 : TRAE_MAX_NON_MAX_OUTPUT_TOKENS,
      vision: true,
      ...(entry.isHidden === true ? { isHidden: true } : {}),
      ...(options.overrideMap === undefined ? {} : { overrideMap: options.overrideMap }),
    })
  })
}

/** Default 31 clean TRAE fallback models in 200K dev mode (Lane G). */
export const TRAE_FALLBACK_MODELS: readonly ModelDescriptor[] = buildTraeFallbackModels({
  maxMode: false,
})

/** Raw model entry returned by TRAE's dynamic SOLO `batch_get_detail_param` catalog. */
export interface RawTraeSoloModel {
  readonly id?: unknown
  readonly name?: unknown
  readonly display_name?: unknown
  readonly function?: unknown
  readonly channel?: unknown
  readonly context_window_tokens?: unknown
  readonly max_tokens?: unknown
  readonly is_invisible_to_user?: unknown
  readonly supports_vision?: unknown
  readonly display_config?: {
    readonly max_mode?: unknown
    readonly max_context_window_tokens?: unknown
  }
}

/**
 * Parse a dynamic TRAE SOLO catalog payload, enforcing the callable channel
 * whitelist, hiding internal/invisible entries, and selecting 200K dev mode vs
 * 1M Max mode per `options.maxMode`.
 *
 * @param payload - Array of raw TRAE SOLO catalog entries.
 * @param options - Max-mode and override options.
 * @returns Deduplicated TRAE {@link ModelDescriptor}s ordered by channel priority.
 */
export function parseTraeSoloCatalog(
  payload: unknown,
  options: TraeCatalogOptions = {},
): readonly ModelDescriptor[] {
  const rows = Array.isArray(payload) ? payload : []
  const channelRank = new Map<string, number>(
    TRAE_CALLABLE_CHANNELS.map((ch, idx) => [ch, idx]),
  )

  const bestById = new Map<string, { readonly rank: number; readonly descriptor: ModelDescriptor }>()
  for (const item of rows) {
    if (item === null || typeof item !== 'object') continue
    const row = item as RawTraeSoloModel
    if (row.is_invisible_to_user === true) continue
    const id = typeof row.id === 'string' && row.id.trim() !== ''
      ? row.id.trim()
      : typeof row.name === 'string' && row.name.trim() !== ''
        ? row.name.trim()
        : ''
    if (id === '') continue

    const channel = typeof row.function === 'string'
      ? row.function.trim()
      : typeof row.channel === 'string'
        ? row.channel.trim()
        : 'solo_agent'
    const rank = channelRank.get(channel)
    if (rank === undefined) continue

    const existing = bestById.get(id)
    if (existing !== undefined && existing.rank <= rank) continue

    const supportsMax = row.display_config?.max_mode === true
    const useMax = supportsMax && isMaxModeAllowed(id, options)
    const devWindow = positiveSafeInt(row.context_window_tokens) ?? TRAE_DEV_CONTEXT_WINDOW
    const maxWindow = positiveSafeInt(row.display_config?.max_context_window_tokens) ?? TRAE_MAX_CONTEXT_WINDOW
    const contextWindow = useMax ? Math.max(devWindow, maxWindow) : devWindow
    const maxOutputTokens = positiveSafeInt(row.max_tokens) ?? TRAE_MAX_NON_MAX_OUTPUT_TOKENS
    const displayName = typeof row.display_name === 'string' && row.display_name.trim() !== ''
      ? row.display_name.trim()
      : titleCaseModelName(id)

    bestById.set(id, {
      rank,
      descriptor: buildTraeDescriptor({
        id,
        displayName,
        contextWindow,
        maxOutputTokens,
        vision: row.supports_vision !== false,
        ...(options.overrideMap === undefined ? {} : { overrideMap: options.overrideMap }),
      }),
    })
  }

  return [...bestById.values()].map(item => item.descriptor)
}

// --- ZCode (2 fallback models + dynamic parser) ---

/** Fixed wire overhead for ZCode Messages v1 requests. */
export const ZCODE_WIRE_OVERHEAD_TOKENS = 1_000

function buildZcodeDescriptor(spec: {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly vision: boolean
  readonly efforts?: readonly CanonicalEffort[]
  readonly defaultEffort?: CanonicalEffort
}): ModelDescriptor {
  const efforts = spec.efforts && spec.efforts.length > 0
    ? spec.efforts
    : (['low', 'high', 'max'] as const)
  const defaultEffort = spec.defaultEffort ?? (efforts.includes('max') ? 'max' : efforts[0] ?? 'max')
  return {
    id: spec.id,
    provider: 'zcode',
    lane: CHANNEL_PACK_LANE,
    displayName: spec.displayName,
    modelIdentity: spec.id,
    wire: 'messages-v1',
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
    vision: spec.vision,
    isFree: true,
    regionSensitive: false,
    wireOverheadTokens: ZCODE_WIRE_OVERHEAD_TOKENS,
    reasoning: {
      supported: true,
      canDisable: false,
      efforts,
      defaultEffort,
      dialect: 'output_config',
      alwaysThinkingFactor: 2,
    },
    caching: {
      mode: 'explicit-breakpoints',
      accounting: 'disjoint',
      perAccountIsolated: true,
      maxSystemBlocks: 3,
      cacheBreakpoints: 2,
    },
    pricing: { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 },
    quirks: defaultQuirks({
      disallowDeveloperRole: true,
      requiresStreamIncludeUsage: false,
    }),
  }
}

/** The 2 verified ZCode fallback models (Lane G). */
export const ZCODE_FALLBACK_MODELS: readonly ModelDescriptor[] = [
  buildZcodeDescriptor({
    id: 'GLM-5.3-Flash',
    displayName: 'GLM-5.3-Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    vision: true,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'max',
  }),
  buildZcodeDescriptor({
    id: 'GLM-5.3',
    displayName: 'GLM-5.3',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    vision: false,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'max',
  }),
]

/** Raw row shape returned by ZCode's `builtinModels` configuration. */
export interface RawZcodeModelRow {
  readonly id?: unknown
  readonly name?: unknown
  readonly contextWindow?: unknown
  readonly maxCompletionTokens?: unknown
  readonly maxTokens?: unknown
  readonly supportsImage?: unknown
  readonly capabilities?: { readonly vision?: unknown }
}

/**
 * Parse dynamic ZCode model rows into Lane G {@link ModelDescriptor}s.
 *
 * @param rows - Upstream ZCode `builtinModels` array.
 * @returns Deduplicated ZCode model descriptors.
 */
export function parseZcodeModels(rows: unknown): readonly ModelDescriptor[] {
  if (!Array.isArray(rows)) return []
  const seen = new Set<string>()
  const out: ModelDescriptor[] = []
  for (const item of rows) {
    if (item === null || typeof item !== 'object') continue
    const row = item as RawZcodeModelRow
    if (typeof row.id !== 'string' || row.id.trim() === '') continue
    const id = row.id.trim()
    if (seen.has(id)) continue
    seen.add(id)
    out.push(
      buildZcodeDescriptor({
        id,
        displayName: typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : id,
        contextWindow: positiveSafeInt(row.contextWindow) ?? 1_000_000,
        maxOutputTokens: positiveSafeInt(row.maxCompletionTokens) ?? positiveSafeInt(row.maxTokens) ?? 128_000,
        vision: row.supportsImage === true || row.capabilities?.vision === true,
      }),
    )
  }
  return out
}

/**
 * Return the static Channel-Pack fallback catalog for one of the 4 account providers.
 *
 * @param provider - One of `'qoder'`, `'qodercn'`, `'trae'`, or `'zcode'`.
 * @param traeOptions - Optional TRAE dev/Max mode options when `provider === 'trae'`.
 * @returns Static model descriptors for that provider.
 */
export function staticModelsForChannelProvider(
  provider: 'qoder' | 'qodercn' | 'trae' | 'zcode',
  traeOptions?: TraeCatalogOptions,
): readonly ModelDescriptor[] {
  switch (provider) {
    case 'qoder':
      return QODER_STATIC_MODELS
    case 'qodercn':
      return QODER_CN_STATIC_MODELS
    case 'trae':
      return traeOptions === undefined ? TRAE_FALLBACK_MODELS : buildTraeFallbackModels(traeOptions)
    case 'zcode':
      return ZCODE_FALLBACK_MODELS
  }
}
