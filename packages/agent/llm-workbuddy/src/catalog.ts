/**
 * WorkBuddy CN (`workbuddy`) and Global (`workbuddy-global`) model catalogs,
 * media descriptors, native modality table, hard `off`-refusal table,
 * router filtering, per-model context budgets, and live `/v3/config` parsing.
 *
 * Ported from `dsh-connect-workbuddy` (v5.18.2, MIT, Copyright (c) 2026 LaoDing).
 * @module @tzs/llm-workbuddy/catalog
 */

import {
  CANONICAL_EFFORTS,
  type CanonicalEffort,
  type ModelCachingSpec,
  type ModelDescriptor,
  type ModelPricingSpec,
  type ModelQuirksSpec,
  type ModelReasoningSpec,
} from '@tzs/llm'

/** WorkBuddy deployment region. */
export type WorkBuddyRegion = 'cn' | 'global'

/** Provider identifier registered for the WorkBuddy CN gateway. */
export const WORKBUDDY_PROVIDER_CN = 'workbuddy'

/** Provider identifier registered for the WorkBuddy Global gateway. */
export const WORKBUDDY_PROVIDER_GLOBAL = 'workbuddy-global'

/** Shared cross-region model identity stamped on every WorkBuddy model descriptor. */
export const WORKBUDDY_MODEL_IDENTITY = 'workbuddy'

/** Fixed upstream wire overhead budget in tokens. */
export const WORKBUDDY_WIRE_OVERHEAD_TOKENS = 1_000

/** Single-request input throttle threshold measured on the WorkBuddy gateway. */
export const WORKBUDDY_SINGLE_REQUEST_THROTTLE_TOKENS = 25_000

/** Credit-based pricing template with `null` USD unit prices (§7.3). */
export const NO_COST: ModelPricingSpec = {
  kind: 'credits',
  inputPerTokenUsd: null,
  outputPerTokenUsd: null,
}

/** Default WorkBuddy prompt caching behavior (per-account isolated implicit prefix). */
export const WORKBUDDY_DEFAULT_CACHING: ModelCachingSpec = {
  mode: 'implicit-prefix',
  accounting: 'inclusive',
  perAccountIsolated: true,
}

/** Default WorkBuddy wire compatibility quirks. */
export const WORKBUDDY_DEFAULT_QUIRKS: ModelQuirksSpec = {
  disallowDeveloperRole: true,
  requireSystemHead: true,
  disallowToolChoiceNone: false,
  singleRequestThrottleTokens: WORKBUDDY_SINGLE_REQUEST_THROTTLE_TOKENS,
  dsmlRecovery: true,
  requiresStreamIncludeUsage: true,
}

/**
 * Models observed to reject `reasoning_effort: "off"` with HTTP 400 / code 11133
 * despite upstream catalog declarations. Enforced as a hard wall (`canDisable: false`,
 * `alwaysThinkingFactor: 2`).
 */
export const REFUSES_OFF_MODEL_IDS: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
  'deepseek-v4-pro',
  'primary-model',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gemini-3.5-flash',
])

/** Models whose upstream prefix cache is known to be unstable across turns. */
export const UNSTABLE_CACHE_MODEL_IDS: ReadonlySet<string> = new Set([
  'minimax-m3.1-flash',
])

/** Models hidden from default model pickers (e.g. zero-credit helper routes). */
export const HIDDEN_MODEL_IDS: ReadonlySet<string> = new Set([
  'wb-lite',
])

/** Upstream router pseudo-models dropped during live `/v3/config` discovery. */
export const ROUTER_MODEL_IDS: ReadonlySet<string> = new Set([
  'auto',
  'default-model',
])

/** Documented native input modality for one exact WorkBuddy model ID. */
export type WorkBuddyNativeModality = 'text' | 'multimodal' | 'router' | 'unknown'

/**
 * Reviewed native input modality table keyed by exact model ID.
 * Absent entries are `'unknown'` and never inherit platform `supportsImages` flags.
 */
export const NATIVE_MODALITY_BY_MODEL_ID: Readonly<Record<string, 'text' | 'multimodal'>> = {
  'deepseek-v4-pro': 'text',
  'glm-5.1': 'text',
  'glm-5.2': 'text',
  'glm-5.3': 'text',
  'hy3': 'text',
  'hy4-preview': 'text',
  'deepseek-v4.1-flash': 'multimodal',
  'glm-5.3-flash': 'multimodal',
  'glm-5v-turbo': 'multimodal',
  'kimi-k2.6': 'multimodal',
  'kimi-k2.7': 'multimodal',
  'kimi-k3-1': 'multimodal',
  'minimax-m3': 'multimodal',
  'minimax-m3.1-flash': 'multimodal',
  'space-bunny': 'multimodal',
}

/** Supported media generation capability tags on WorkBuddy `/v3/config` entries. */
export type WorkBuddyMediaTag =
  | 'text-to-image'
  | 'image-to-image'
  | 'text-to-video'
  | 'image-to-video'

/** All recognized media capability tags. */
export const WORKBUDDY_MEDIA_TAGS: readonly WorkBuddyMediaTag[] = [
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
]

/** Video-generation bounds declared by an upstream media model entry. */
export interface WorkBuddyMediaVideoGeneration {
  readonly resolutions?: readonly string[]
  readonly defaultResolution?: string
  readonly defaultSeconds?: number
  readonly minSeconds?: number
  readonly maxSeconds?: number
}

/** Descriptor for one WorkBuddy image or video generation model. */
export interface WorkBuddyMediaModel {
  readonly id: string
  readonly displayName: string
  readonly region: WorkBuddyRegion
  readonly tags: readonly WorkBuddyMediaTag[]
  readonly videoGeneration?: WorkBuddyMediaVideoGeneration
}

/** Raw upstream reasoning block parsed from `/v3/config`. */
export interface WorkBuddyUpstreamReasoning {
  readonly supportedEfforts?: readonly string[]
  readonly defaultEffort?: string
  readonly canDisableThinking?: boolean
}

/** Internal seed definition used to build full {@link ModelDescriptor} entries. */
interface WorkBuddyModelSeed {
  readonly id: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly creditMultiplier?: number
  readonly supportsImages?: boolean
  readonly reasoning?: WorkBuddyUpstreamReasoning
  readonly isHidden?: boolean
  readonly unstableCache?: boolean
}

/** Per-model upper context cap (in tokens) configured by the user. */
export type WorkBuddyContextBudget = number

/** Options for {@link parseUpstreamModels}. */
export interface ParseUpstreamModelsOptions {
  /** Previously selected model IDs to preserve when still listed in `models`. */
  readonly keepIds?: readonly string[]
  /** Optional per-model context window upper caps. */
  readonly contextBudgets?: Readonly<Record<string, WorkBuddyContextBudget | undefined>>
}

const DEFAULT_EFFORTS_WITH_OFF: readonly CanonicalEffort[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const DEFAULT_EFFORTS_NO_OFF: readonly CanonicalEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const SINGULAR_EFFORT_LADDER: readonly CanonicalEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * Resolve the canonical `@tzs/llm` provider ID for a WorkBuddy region.
 *
 * @param region - `'cn'` or `'global'`.
 * @returns `'workbuddy'` for CN, `'workbuddy-global'` for Global.
 */
export function providerIdForRegion(region: WorkBuddyRegion): string {
  return region === 'global' ? WORKBUDDY_PROVIDER_GLOBAL : WORKBUDDY_PROVIDER_CN
}

/**
 * Return whether `modelId` is an upstream router pseudo-model (`auto`, `default-model`).
 *
 * @param modelId - Model identifier to test.
 * @returns `true` if `modelId` is a router.
 */
export function isRouterModelId(modelId: string): boolean {
  return ROUTER_MODEL_IDS.has(modelId)
}

/**
 * Drop upstream router entries from a model list.
 *
 * @param models - Input model descriptors.
 * @returns Filtered list without router entries.
 */
export function withoutRouters<T extends { readonly id: string }>(
  models: readonly T[],
): T[] {
  return models.filter(model => !isRouterModelId(model.id))
}

/**
 * Return the documented native input modality for an exact model ID.
 *
 * @param modelId - Exact model identifier.
 * @returns `'text'`, `'multimodal'`, `'router'`, or `'unknown'`.
 */
export function nativeModalityOf(modelId: string): WorkBuddyNativeModality {
  if (isRouterModelId(modelId)) return 'router'
  return NATIVE_MODALITY_BY_MODEL_ID[modelId] ?? 'unknown'
}

/**
 * Determine whether image input should be enabled by default for a model.
 * Only documented `'multimodal'` models default to `true`, and an explicit
 * `supportsImages: false` always vetoes.
 *
 * @param info - Model ID and optional platform image flag.
 * @returns `true` when the model natively supports image input.
 */
export function imageDefaultFor(info: { readonly id: string; readonly supportsImages?: boolean }): boolean {
  if (info.supportsImages === false) return false
  return NATIVE_MODALITY_BY_MODEL_ID[info.id] === 'multimodal'
}

/**
 * Return whether a model hard-refuses `reasoning_effort: "off"`.
 *
 * @param modelId - Exact model identifier.
 * @returns `true` if the model must never receive `'off'`.
 */
export function offRefused(modelId: string): boolean {
  return REFUSES_OFF_MODEL_IDS.has(modelId)
}

/**
 * Parse an upstream `credits` string (such as `"x0.79 credits"` or `"x0.00"`)
 * into a numeric credit multiplier, or `undefined` if absent/unparsable.
 *
 * @param value - Raw `credits` field from `/v3/config`.
 * @returns Non-negative multiplier or `undefined`.
 */
export function parseCreditMultiplier(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function isCanonicalEffort(value: string): value is CanonicalEffort {
  return (CANONICAL_EFFORTS as readonly string[]).includes(value)
}

function buildReasoningSpec(
  modelId: string,
  raw?: WorkBuddyUpstreamReasoning,
): ModelReasoningSpec {
  const refusesOff = offRefused(modelId)
  const declaredCanDisable = raw?.canDisableThinking
  const canDisable = refusesOff ? false : (declaredCanDisable ?? true)

  const parsedEfforts: CanonicalEffort[] = []
  if (raw?.supportedEfforts !== undefined) {
    for (const entry of raw.supportedEfforts) {
      const lowered = entry.trim().toLowerCase()
      if (isCanonicalEffort(lowered) && !parsedEfforts.includes(lowered)) {
        parsedEfforts.push(lowered)
      }
    }
  }

  let efforts: CanonicalEffort[] = parsedEfforts.length > 0
    ? parsedEfforts
    : [...(canDisable ? DEFAULT_EFFORTS_WITH_OFF : DEFAULT_EFFORTS_NO_OFF)]

  if (!canDisable) {
    efforts = efforts.filter(effort => effort !== 'off')
    if (efforts.length === 0) {
      efforts = [...DEFAULT_EFFORTS_NO_OFF]
    }
  } else if (!efforts.includes('off')) {
    efforts = ['off', ...efforts]
  }

  const rawDefault = raw?.defaultEffort?.trim().toLowerCase()
  let defaultEffort: CanonicalEffort =
    rawDefault !== undefined && isCanonicalEffort(rawDefault)
      ? rawDefault
      : 'medium'
  if (!canDisable && defaultEffort === 'off') {
    defaultEffort = efforts[0] ?? 'low'
  }
  if (!efforts.includes(defaultEffort)) {
    defaultEffort = efforts.includes('medium') ? 'medium' : (efforts[0] ?? 'low')
  }

  return {
    supported: true,
    canDisable,
    efforts,
    defaultEffort,
    dialect: 'reasoning_effort',
    alwaysThinkingFactor: canDisable ? 1 : 2,
  }
}

function buildPricingSpec(creditMultiplier: number | undefined): ModelPricingSpec {
  if (creditMultiplier === undefined) {
    return { ...NO_COST }
  }
  return {
    kind: creditMultiplier === 0 ? 'free' : 'credits',
    creditMultiplier,
    inputPerTokenUsd: null,
    outputPerTokenUsd: null,
  }
}

/**
 * Build a canonical {@link ModelDescriptor} for one WorkBuddy model.
 *
 * @param seed - Minimal model identity, window, and optional upstream fields.
 * @param region - Target deployment region (`'cn'` or `'global'`).
 * @returns Canonical `@tzs/llm` model descriptor.
 */
export function buildWorkBuddyModelDescriptor(
  seed: WorkBuddyModelSeed,
  region: WorkBuddyRegion,
): ModelDescriptor {
  const isHidden = seed.isHidden === true || HIDDEN_MODEL_IDS.has(seed.id)
  const unstableCache = seed.unstableCache === true || UNSTABLE_CACHE_MODEL_IDS.has(seed.id)
  const caching: ModelCachingSpec = unstableCache
    ? { ...WORKBUDDY_DEFAULT_CACHING, unstableCache: true }
    : { ...WORKBUDDY_DEFAULT_CACHING }
  const pricing = buildPricingSpec(seed.creditMultiplier)

  return {
    id: seed.id,
    provider: providerIdForRegion(region),
    lane: region,
    displayName: seed.displayName,
    modelIdentity: WORKBUDDY_MODEL_IDENTITY,
    wire: 'openai-chat',
    contextWindow: seed.contextWindow,
    maxOutputTokens: seed.maxOutputTokens,
    vision: imageDefaultFor({
      id: seed.id,
      ...(seed.supportsImages === undefined ? {} : { supportsImages: seed.supportsImages }),
    }),
    ...(seed.creditMultiplier === 0 ? { isFree: true } : {}),
    ...(isHidden ? { isHidden: true } : {}),
    wireOverheadTokens: WORKBUDDY_WIRE_OVERHEAD_TOKENS,
    reasoning: buildReasoningSpec(seed.id, seed.reasoning),
    caching,
    pricing,
    quirks: { ...WORKBUDDY_DEFAULT_QUIRKS },
  }
}

const CN_FALLBACK_SEEDS: readonly WorkBuddyModelSeed[] = [
  { id: 'hy3', displayName: 'Hy3', contextWindow: 192_000, maxOutputTokens: 64_000 },
  { id: 'glm-5v-turbo', displayName: 'GLM-5v-Turbo', contextWindow: 200_000, maxOutputTokens: 64_000 },
  { id: 'glm-5.3', displayName: 'GLM-5.3', contextWindow: 1_000_000, maxOutputTokens: 48_000 },
  { id: 'glm-5.2', displayName: 'GLM-5.2', contextWindow: 1_000_000, maxOutputTokens: 48_000 },
  { id: 'glm-5.1', displayName: 'GLM-5.1', contextWindow: 200_000, maxOutputTokens: 48_000 },
  { id: 'minimax-m3', displayName: 'MiniMax-M3', contextWindow: 512_000, maxOutputTokens: 128_000 },
  { id: 'kimi-k3-1', displayName: 'Kimi-K3', contextWindow: 1_000_000, maxOutputTokens: 32_000 },
  { id: 'kimi-k2.7', displayName: 'Kimi-K2.7-Code', contextWindow: 256_000, maxOutputTokens: 32_000 },
  { id: 'kimi-k2.6', displayName: 'Kimi-K2.6', contextWindow: 256_000, maxOutputTokens: 32_000 },
  { id: 'deepseek-v4-flash', displayName: 'Deepseek-V4-Flash', contextWindow: 1_000_000, maxOutputTokens: 50_000 },
  { id: 'deepseek-v4-pro', displayName: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxOutputTokens: 50_000 },
]

const GLOBAL_FALLBACK_SEEDS: readonly WorkBuddyModelSeed[] = [
  { id: 'fast-model', displayName: 'Fast', contextWindow: 200_000, maxOutputTokens: 32_000 },
  { id: 'balanced-model', displayName: 'Balanced', contextWindow: 256_000, maxOutputTokens: 32_000 },
  { id: 'primary-model', displayName: 'Primary', contextWindow: 272_000, maxOutputTokens: 72_000 },
  { id: 'deep-model', displayName: 'Deep', contextWindow: 176_000, maxOutputTokens: 24_000 },
  { id: 'deepseek-v4.1-flash', displayName: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'hy4-preview', displayName: 'Hy4 preview', contextWindow: 1_000_000, maxOutputTokens: 64_000 },
  { id: 'hy3', displayName: 'Hy3', contextWindow: 192_000, maxOutputTokens: 64_000 },
  { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-5.6-terra', displayName: 'GPT-5.6-Terra', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-5.5', displayName: 'GPT-5.5', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 272_000, maxOutputTokens: 72_000 },
  { id: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', contextWindow: 272_000, maxOutputTokens: 72_000 },
  { id: 'gemini-3.5-flash', displayName: 'Gemini-3.5-Flash', contextWindow: 1_000_000, maxOutputTokens: 65_536 },
  { id: 'glm-5.3', displayName: 'GLM-5.3', contextWindow: 1_000_000, maxOutputTokens: 48_000 },
  { id: 'glm-5.2', displayName: 'GLM-5.2', contextWindow: 1_000_000, maxOutputTokens: 48_000 },
  { id: 'kimi-k3', displayName: 'Kimi-K3', contextWindow: 1_000_000, maxOutputTokens: 32_000 },
  { id: 'kimi-k2.6', displayName: 'Kimi-K2.6', contextWindow: 256_000, maxOutputTokens: 32_000 },
]

const KNOWN_LIVE_SEEDS: readonly { readonly seed: WorkBuddyModelSeed; readonly region: WorkBuddyRegion }[] = [
  {
    region: 'global',
    seed: {
      id: 'deepseek-v4.1-flash-sg',
      displayName: 'Deepseek-V4.1-Flash-SG',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    },
  },
  {
    region: 'cn',
    seed: {
      id: 'glm-5.3-flash',
      displayName: 'GLM-5.3-Flash',
      contextWindow: 1_000_000,
      maxOutputTokens: 48_000,
    },
  },
  {
    region: 'cn',
    seed: {
      id: 'minimax-m3.1-flash',
      displayName: 'MiniMax-M3.1-Flash',
      contextWindow: 512_000,
      maxOutputTokens: 128_000,
      unstableCache: true,
    },
  },
  {
    region: 'cn',
    seed: {
      id: 'space-bunny',
      displayName: 'Space Bunny',
      contextWindow: 256_000,
      maxOutputTokens: 64_000,
    },
  },
  {
    region: 'cn',
    seed: {
      id: 'wb-lite',
      displayName: 'WB-Lite',
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      creditMultiplier: 0,
      isHidden: true,
    },
  },
  {
    region: 'cn',
    seed: {
      id: 'step-5-preview',
      displayName: 'Step-5-Preview',
      contextWindow: 256_000,
      maxOutputTokens: 64_000,
    },
  },
]

/** Exact 11 static fallback models for the WorkBuddy CN gateway (`workbuddy`). */
export const FALLBACK_WORKBUDDY_CN_MODELS: readonly ModelDescriptor[] = CN_FALLBACK_SEEDS.map(
  seed => buildWorkBuddyModelDescriptor(seed, 'cn'),
)

/** Exact 19 static fallback models for the WorkBuddy Global gateway (`workbuddy-global`). */
export const FALLBACK_WORKBUDDY_GLOBAL_MODELS: readonly ModelDescriptor[] = GLOBAL_FALLBACK_SEEDS.map(
  seed => buildWorkBuddyModelDescriptor(seed, 'global'),
)

/** Additional known live models observed on WorkBuddy gateways outside the offline fallback roster. */
export const KNOWN_LIVE_WORKBUDDY_MODELS: readonly ModelDescriptor[] = KNOWN_LIVE_SEEDS.map(
  entry => buildWorkBuddyModelDescriptor(entry.seed, entry.region),
)

/** Static media generation catalog for WorkBuddy CN. */
export const WORKBUDDY_MEDIA_MODELS_CN: readonly WorkBuddyMediaModel[] = [
  {
    id: 'hunyuan-image-alpha',
    displayName: 'Hunyuan Image Alpha',
    region: 'cn',
    tags: ['text-to-image'],
  },
  {
    id: 'hunyuan-image-alpha-edit',
    displayName: 'Hunyuan Image Alpha Edit',
    region: 'cn',
    tags: ['image-to-image'],
  },
  {
    id: 'kling-video-v3',
    displayName: 'Kling Video V3',
    region: 'cn',
    tags: ['text-to-video', 'image-to-video'],
  },
  {
    id: 'minimax-video-h3',
    displayName: 'MiniMax Video H3',
    region: 'cn',
    tags: ['text-to-video', 'image-to-video'],
  },
]

/** Static media generation catalog for WorkBuddy Global. */
export const WORKBUDDY_MEDIA_MODELS_GLOBAL: readonly WorkBuddyMediaModel[] = [
  {
    id: 'hy-image-3.5',
    displayName: 'Hy Image 3.5',
    region: 'global',
    tags: ['text-to-image', 'image-to-image'],
  },
  {
    id: 'kling-video-v3',
    displayName: 'Kling Video V3',
    region: 'global',
    tags: ['text-to-video', 'image-to-video'],
  },
]

/**
 * Return the static offline fallback chat model roster for `region`.
 *
 * @param region - Target region (`'cn'` or `'global'`).
 * @returns Region-specific fallback descriptors.
 */
export function fallbackModelsFor(region: WorkBuddyRegion): readonly ModelDescriptor[] {
  return region === 'global' ? FALLBACK_WORKBUDDY_GLOBAL_MODELS : FALLBACK_WORKBUDDY_CN_MODELS
}

/**
 * Return the static media model descriptors for `region`.
 *
 * @param region - Target region (`'cn'` or `'global'`).
 * @returns Region-specific image and video model descriptors.
 */
export function mediaModelsFor(region: WorkBuddyRegion): readonly WorkBuddyMediaModel[] {
  return region === 'global' ? WORKBUDDY_MEDIA_MODELS_GLOBAL : WORKBUDDY_MEDIA_MODELS_CN
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSingularEffortForm(raw: Record<string, unknown>): boolean {
  return typeof raw['effort'] === 'string'
    && !Array.isArray(raw['supportedEfforts'])
    && typeof raw['defaultEffort'] !== 'string'
    && typeof raw['canDisableThinking'] !== 'boolean'
}

function parseUpstreamReasoning(value: unknown): WorkBuddyUpstreamReasoning | undefined {
  if (!isRecord(value)) return undefined
  const effort = typeof value['effort'] === 'string' ? value['effort'] : undefined
  let supportedEfforts: string[] | undefined
  if (Array.isArray(value['supportedEfforts'])) {
    supportedEfforts = value['supportedEfforts'].filter((entry): entry is string => typeof entry === 'string')
  } else if (effort !== undefined) {
    supportedEfforts = (SINGULAR_EFFORT_LADDER as readonly string[]).includes(effort)
      ? [...SINGULAR_EFFORT_LADDER]
      : [effort]
  }
  const defaultEffort = typeof value['defaultEffort'] === 'string' ? value['defaultEffort'] : effort
  const canDisableThinking = typeof value['canDisableThinking'] === 'boolean'
    ? value['canDisableThinking']
    : isSingularEffortForm(value)
      ? true
      : undefined
  if (supportedEfforts === undefined && defaultEffort === undefined && canDisableThinking === undefined) {
    return undefined
  }
  return {
    ...(supportedEfforts === undefined || supportedEfforts.length === 0 ? {} : { supportedEfforts }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    ...(canDisableThinking === undefined ? {} : { canDisableThinking }),
  }
}

function parseSingleUpstreamModel(
  value: unknown,
  region: WorkBuddyRegion,
): ModelDescriptor | undefined {
  if (!isRecord(value)) return undefined
  const id = typeof value['id'] === 'string' ? value['id'].trim() : ''
  if (id === '' || value['disabled'] === true) return undefined
  const maxInputTokens = typeof value['maxInputTokens'] === 'number' ? value['maxInputTokens'] : 0
  const maxOutputTokens = typeof value['maxOutputTokens'] === 'number' ? value['maxOutputTokens'] : 0
  if (!Number.isFinite(maxInputTokens) || !Number.isFinite(maxOutputTokens) || maxInputTokens <= 0 || maxOutputTokens <= 0) {
    return undefined
  }
  const displayName = typeof value['name'] === 'string' && value['name'].trim() !== ''
    ? value['name'].trim()
    : id
  const creditMultiplier = parseCreditMultiplier(value['credits'])
  const reasoning = parseUpstreamReasoning(value['reasoning'])
  const supportsImages = value['disabledMultimodal'] === true
    ? false
    : typeof value['supportsImages'] === 'boolean'
      ? value['supportsImages']
      : undefined

  return buildWorkBuddyModelDescriptor(
    {
      id,
      displayName,
      contextWindow: Math.floor(maxInputTokens),
      maxOutputTokens: Math.floor(maxOutputTokens),
      ...(creditMultiplier === undefined ? {} : { creditMultiplier }),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(reasoning === undefined ? {} : { reasoning }),
    },
    region,
  )
}

/**
 * Parse a live `/v3/config` payload into canonical WorkBuddy {@link ModelDescriptor}s.
 *
 * Accepts either the `{ data: { models, agents } }` response envelope or a direct
 * `{ models, agents }` object. Always filters out `ROUTER_MODEL_IDS` (`auto`,
 * `default-model`), preserves `cli` agent ordering when declared, enforces
 * `REFUSES_OFF_MODEL_IDS`, stamps `unstableCache` on `minimax-m3.1-flash`,
 * stamps `isHidden` on `wb-lite`, and applies optional `contextBudgets`.
 *
 * @param payload - Raw `/v3/config` JSON payload.
 * @param region - Region whose provider ID and lane should be stamped.
 * @param options - Optional `keepIds` and `contextBudgets` caps.
 * @returns Parsed model descriptors.
 * @throws {Error} When the payload resolves to zero usable models.
 */
export function parseUpstreamModels(
  payload: unknown,
  region: WorkBuddyRegion,
  options?: ParseUpstreamModelsOptions,
): ModelDescriptor[] {
  const root = isRecord(payload) && isRecord(payload['data']) ? payload['data'] : payload
  if (!isRecord(root)) {
    throw new Error('WorkBuddy /v3/config payload must be an object')
  }

  const rawModels = Array.isArray(root['models']) ? root['models'] : []
  const byId = new Map<string, ModelDescriptor>()
  for (const item of rawModels) {
    const parsed = parseSingleUpstreamModel(item, region)
    if (parsed !== undefined) {
      byId.set(parsed.id, parsed)
    }
  }

  let cliIds: readonly string[] | undefined
  if (Array.isArray(root['agents'])) {
    for (const agent of root['agents']) {
      if (isRecord(agent) && agent['name'] === 'cli' && Array.isArray(agent['models'])) {
        cliIds = agent['models'].filter((entry): entry is string => typeof entry === 'string')
        break
      }
    }
  }

  const baseIds = cliIds !== undefined && cliIds.length > 0 ? cliIds : [...byId.keys()]
  const primary = baseIds
    .filter(id => !isRouterModelId(id))
    .map(id => byId.get(id))
    .filter((model): model is ModelDescriptor => model !== undefined)

  const keepIds = options?.keepIds ?? []
  const kept = keepIds
    .filter(id => !baseIds.includes(id) && !isRouterModelId(id))
    .map(id => byId.get(id))
    .filter((model): model is ModelDescriptor => model !== undefined)

  const resolved = [...primary, ...kept]
  if (resolved.length === 0) {
    throw new Error('WorkBuddy model catalog resolved to an empty list')
  }

  return options?.contextBudgets !== undefined
    ? applyContextBudgets(resolved, options.contextBudgets)
    : resolved
}

function isMediaTag(value: string): value is WorkBuddyMediaTag {
  return (WORKBUDDY_MEDIA_TAGS as readonly string[]).includes(value)
}

function parseVideoGeneration(raw: unknown): WorkBuddyMediaVideoGeneration | undefined {
  if (!isRecord(raw)) return undefined
  const resolutions = Array.isArray(raw['resolutions'])
    ? raw['resolutions'].filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    : []
  const defaultResolution = typeof raw['defaultResolution'] === 'string' && raw['defaultResolution'].trim() !== ''
    ? raw['defaultResolution'].trim()
    : undefined
  const defaultSeconds = typeof raw['defaultSeconds'] === 'number' && Number.isFinite(raw['defaultSeconds'])
    ? raw['defaultSeconds']
    : undefined
  const minSeconds = typeof raw['minSeconds'] === 'number' && Number.isFinite(raw['minSeconds'])
    ? raw['minSeconds']
    : undefined
  const maxSeconds = typeof raw['maxSeconds'] === 'number' && Number.isFinite(raw['maxSeconds'])
    ? raw['maxSeconds']
    : undefined
  const config: WorkBuddyMediaVideoGeneration = {
    ...(resolutions.length === 0 ? {} : { resolutions }),
    ...(defaultResolution === undefined ? {} : { defaultResolution }),
    ...(defaultSeconds === undefined ? {} : { defaultSeconds }),
    ...(minSeconds === undefined ? {} : { minSeconds }),
    ...(maxSeconds === undefined ? {} : { maxSeconds }),
  }
  return Object.keys(config).length === 0 ? undefined : config
}

/**
 * Parse image and video media models from a live `/v3/config` payload.
 *
 * @param payload - Raw `/v3/config` JSON payload.
 * @param region - Target WorkBuddy region.
 * @returns Media model descriptors matching {@link WORKBUDDY_MEDIA_TAGS}.
 */
export function parseMediaModels(
  payload: unknown,
  region: WorkBuddyRegion,
): WorkBuddyMediaModel[] {
  const root = isRecord(payload) && isRecord(payload['data']) ? payload['data'] : payload
  if (!isRecord(root) || !Array.isArray(root['models'])) {
    return []
  }

  const out: WorkBuddyMediaModel[] = []
  for (const item of root['models']) {
    if (!isRecord(item) || item['disabled'] === true) continue
    const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
    if (id === '') continue
    const rawTags = Array.isArray(item['tags']) ? item['tags'] : []
    const tags = rawTags.filter((tag): tag is WorkBuddyMediaTag => typeof tag === 'string' && isMediaTag(tag))
    if (tags.length === 0) continue
    const displayName = typeof item['name'] === 'string' && item['name'].trim() !== ''
      ? item['name'].trim()
      : id
    const videoGeneration = parseVideoGeneration(item['videoGeneration'])
    out.push({
      id,
      displayName,
      region,
      tags,
      ...(videoGeneration === undefined ? {} : { videoGeneration }),
    })
  }
  return out
}

/**
 * Compute the effective context budget for a single model (`Math.min(native, budget)`).
 *
 * @param nativeContextWindow - Model's native advertised context window.
 * @param savedBudget - Optional user-configured upper cap.
 * @returns Effective context window in tokens.
 */
export function effectiveContextBudget(
  nativeContextWindow: number,
  savedBudget: WorkBuddyContextBudget | undefined,
): number {
  if (savedBudget === undefined || !Number.isFinite(savedBudget) || savedBudget <= 0) {
    return nativeContextWindow
  }
  return Math.min(nativeContextWindow, Math.floor(savedBudget))
}

/**
 * Apply per-model context window upper caps (`Math.min(native, budget)`).
 * A budget can only lower a model's context window, never raise it.
 *
 * @param catalog - Input model descriptors.
 * @param budgets - Map of model ID to optional context cap.
 * @returns New array of descriptors with capped `contextWindow`.
 */
export function applyContextBudgets(
  catalog: readonly ModelDescriptor[],
  budgets: Readonly<Record<string, WorkBuddyContextBudget | undefined>> = {},
): ModelDescriptor[] {
  return catalog.map(model => ({
    ...model,
    contextWindow: effectiveContextBudget(model.contextWindow, budgets[model.id]),
  }))
}

/**
 * Derive the effective runtime catalog from a full roster, optional enabled IDs,
 * and optional per-model context budgets.
 *
 * An empty `enabled` set exposes the entire roster; a non-empty `enabled` set
 * whose intersection is empty degrades safely to the full roster.
 *
 * @param catalog - Base model roster.
 * @param enabled - Optional set of enabled model IDs.
 * @param budgets - Optional per-model context budgets.
 * @returns Derived model list without routers.
 */
export function deriveCatalog(
  catalog: readonly ModelDescriptor[],
  enabled: ReadonlySet<string> = new Set(),
  budgets: Readonly<Record<string, WorkBuddyContextBudget | undefined>> = {},
): ModelDescriptor[] {
  const clean = withoutRouters(catalog)
  const selected = enabled.size === 0 ? clean : clean.filter(model => enabled.has(model.id))
  const effective = selected.length === 0 && enabled.size > 0 ? clean : selected
  return applyContextBudgets(effective, budgets)
}

/**
 * Pick the best zero-credit (`creditMultiplier === 0`) model from a catalog.
 *
 * Absent `creditMultiplier` is NEVER treated as free, preventing accidental credit
 * spend on unpriced fallback models. Among free models, the largest context window wins.
 *
 * @param catalog - Candidate model descriptors.
 * @returns Best free model descriptor, or `undefined` if none is explicitly free.
 */
export function pickFreeModel(
  catalog: readonly ModelDescriptor[],
): ModelDescriptor | undefined {
  let best: ModelDescriptor | undefined
  for (const model of catalog) {
    if (model.pricing.creditMultiplier !== 0) continue
    if (best === undefined || model.contextWindow > best.contextWindow) {
      best = model
    }
  }
  return best
}

/**
 * Mutable per-region WorkBuddy catalog holding the static fallback roster until
 * replaced by a live `/v3/config` refresh, plus per-model context budgets.
 */
export class WorkBuddyCatalog {
  readonly region: WorkBuddyRegion
  private models: readonly ModelDescriptor[]
  private media: readonly WorkBuddyMediaModel[]
  private contextBudgets: Readonly<Record<string, WorkBuddyContextBudget | undefined>>
  private live = false
  private usable = true
  private enabled = true

  /**
   * @param region - WorkBuddy region (`'cn'` or `'global'`).
   * @param options - Optional initial per-model context budgets.
   */
  constructor(
    region: WorkBuddyRegion = 'cn',
    options?: {
      readonly contextBudgets?: Readonly<Record<string, WorkBuddyContextBudget | undefined>>
    },
  ) {
    this.region = region
    this.contextBudgets = { ...(options?.contextBudgets ?? {}) }
    this.models = fallbackModelsFor(region)
    this.media = mediaModelsFor(region)
  }

  /** Current effective chat model descriptors (with `contextBudgets` applied). */
  current(): readonly ModelDescriptor[] {
    if (!this.usable || !this.enabled) return []
    return applyContextBudgets(this.models, this.contextBudgets)
  }

  /** Current media model descriptors for this region. */
  currentMedia(): readonly WorkBuddyMediaModel[] {
    return this.usable && this.enabled ? this.media : []
  }

  /** Look up one chat model by ID from the current catalog (or known live models if present). */
  resolve(modelId: string): ModelDescriptor | undefined {
    const found = this.current().find(model => model.id === modelId)
    if (found !== undefined) return found
    return undefined
  }

  /** Whether the current roster came from a live upstream `/v3/config` refresh. */
  hasLiveRoster(): boolean {
    return this.live
  }

  /** Whether this region has at least one local sign-in. */
  isRegionUsable(): boolean {
    return this.usable
  }

  /** Whether the user has enabled this region. */
  isRegionEnabled(): boolean {
    return this.enabled
  }

  /** Update whether this region has a local sign-in. Returns `true` if changed. */
  setRegionUsable(usable: boolean): boolean {
    if (this.usable === usable) return false
    this.usable = usable
    return true
  }

  /** Update whether this region is enabled by the user. Returns `true` if changed. */
  setRegionEnabled(enabled: boolean): boolean {
    if (this.enabled === enabled) return false
    this.enabled = enabled
    return true
  }

  /** Replace per-model context budget upper caps (`Math.min(native, budget)`). */
  setContextBudgets(budgets: Readonly<Record<string, WorkBuddyContextBudget | undefined>>): void {
    this.contextBudgets = { ...budgets }
  }

  /**
   * Replace the chat model roster. Only `'upstream'` marks {@link hasLiveRoster} true.
   *
   * @param models - Non-empty replacement model descriptors.
   * @param origin - `'upstream'` for live discovery, `'derived'` for local re-derivation.
   */
  set(models: readonly ModelDescriptor[], origin: 'upstream' | 'derived' = 'upstream'): void {
    const cleaned = withoutRouters(models)
    if (cleaned.length === 0) {
      throw new Error('WorkBuddy model catalog cannot be empty')
    }
    if (origin === 'upstream') {
      this.live = true
    }
    this.models = cleaned.map(model => ({ ...model }))
  }

  /** Replace media model descriptors from live `/v3/config` discovery. */
  setMedia(media: readonly WorkBuddyMediaModel[]): void {
    this.media = media.map(entry => ({ ...entry, tags: [...entry.tags] }))
  }

  /**
   * Parse and apply a live `/v3/config` payload for both chat and media models.
   *
   * @param payload - Raw `/v3/config` response body.
   * @param options - Optional `keepIds` to preserve active models.
   * @returns Updated effective chat model list.
   */
  applyUpstreamConfig(
    payload: unknown,
    options?: Pick<ParseUpstreamModelsOptions, 'keepIds'>,
  ): readonly ModelDescriptor[] {
    const parsed = parseUpstreamModels(payload, this.region, {
      ...(options?.keepIds === undefined ? {} : { keepIds: options.keepIds }),
    })
    this.set(parsed, 'upstream')
    const parsedMedia = parseMediaModels(payload, this.region)
    if (parsedMedia.length > 0) {
      this.setMedia(parsedMedia)
    }
    return this.current()
  }
}
