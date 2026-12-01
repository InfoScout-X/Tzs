/**
 * Universal model-aware context engineering compatibility layer for `@tzs/context-forge`.
 *
 * Bridges ContextForge V2 (`§9.3` step 1, M1–M7) with `@tzs/llm` so every model served
 * by WorkBuddy, OFM/Channel-Pack, ZCode, Qoder, and TRAE (from 32K free tiers up to
 * 1M–2M windows) receives safe budgets, cache-stable wire messages, sanitized reasoning
 * and tool configurations, uncorrupted M7 usage feedback, and M5-validated chunked
 * overflow rescue.
 * @module @tzs/context-forge/model-compat
 */

import { assertTokenCount } from '@tzs/contracts'
import {
  classifyLlmError,
  computeModelContextProfile,
  createUserMessage,
  normalizeMessagesForModel,
  normalizeReasoningEffort,
  normalizeToolChoiceForModel,
  normalizeUsage,
  projectCanonicalMessage,
  type CanonicalEffort,
  type ContextProfileOptions,
  type LlmContentPart,
  type LlmErrorDisposition,
  type LlmMessage,
  type LlmRequestPurpose,
  type LlmToolChoice,
  type LlmToolDefinition,
  type ModelContextProfile,
  type ModelDescriptor,
  type NormalizedReasoningResult,
  type NormalizedToolConfig,
  type NormalizedTokenUsage,
  type RawTokenUsage,
  type RequestMessage,
} from '@tzs/llm'
import {
  planBudget,
  type BudgetPlan,
  type CategoryBudgetRule,
} from './budget.ts'
import {
  TokenCalibrator,
  detectContentProfile,
  estimateRawTokens,
  type ProfileCalibrationStats,
} from './calibration.ts'
import type { SelectionLedger } from './ledger.ts'
import {
  buildContext,
  type BuildContextResult,
  type ContextBuildConfig,
  type SelectedCandidate,
} from './pipeline.ts'
import type { RankerWeights } from './ranker.ts'
import {
  BUDGET_CATEGORIES,
  ContextForgeError,
  type BudgetCategory,
  type CandidateSource,
  type ContentProfile,
  type ContextCandidate,
} from './types.ts'
import {
  normalizeCompactionSnapshot,
  validateSnapshot,
  type CompactionSnapshot,
} from './validator.ts'

/** Default fraction of `safeInputBudget` compacted per chunk during overflow rescue. */
export const OVERFLOW_CHUNK_FRACTION = 0.35

/** Default target fraction of `safeInputBudget` to reach during overflow rescue. */
export const OVERFLOW_TARGET_FRACTION = 0.6

/** Default maximum chunked compaction rounds during overflow rescue. */
export const OVERFLOW_MAX_ROUNDS = 8

/** Token threshold separating compact (e.g. 32K) from standard windows. */
const COMPACT_WINDOW_THRESHOLD = 32_768

/** Token threshold separating standard (128K–200K) from large/ultra-large (500K–2M) windows. */
const LARGE_WINDOW_THRESHOLD = 250_000

/** Conservative fixed estimate for an inline non-offloaded image part during overflow sizing. */
const INLINE_IMAGE_TOKEN_ESTIMATE = 256

/** Per-message wire framing overhead used during overflow token estimation. */
const MESSAGE_FRAMING_TOKENS = 4

const COMPACT_MIN_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.12,
  history: 0.25,
  memory: 0.1,
  document: 0,
  tool_result: 0,
}

const COMPACT_MAX_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.25,
  history: 0.55,
  memory: 0.2,
  document: 0.25,
  tool_result: 0.2,
}

const STANDARD_MIN_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.1,
  history: 0.2,
  memory: 0.1,
  document: 0,
  tool_result: 0,
}

const STANDARD_MAX_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.25,
  history: 0.5,
  memory: 0.25,
  document: 0.3,
  tool_result: 0.25,
}

/** Options controlling model-aware context budget planning. */
export interface ModelBudgetOptions extends ContextProfileOptions {
  /**
   * Optional explicit total budget override.
   * Clamped to `profile.safeInputBudget` so callers cannot accidentally exceed
   * the model's safe input budget.
   */
  readonly totalBudgetOverride?: number
  /**
   * Optional custom per-category budget rules.
   * When their combined `min` floors exceed `totalBudget` (e.g. 128K rules applied to
   * a 32K model), floors are proportionally scaled down so allocation never overflows.
   */
  readonly categories?: readonly CategoryBudgetRule[]
  /**
   * Optional tokens already committed outside ContextForge candidates (such as fixed
   * caller system prompts or serialized tool schemas), subtracted from `safeInputBudget`
   * before computing category allocations.
   */
  readonly reservedExtraInputTokens?: number
}

/** Complete model-aware context budget plan produced by {@link planModelContextBudget}. */
export interface ModelContextBudgetPlan {
  /** Underlying `@tzs/llm` computed context profile for the target model. */
  readonly profile: ModelContextProfile
  /** Scaled category rules guaranteed to fit within `totalBudget` without floor overflow. */
  readonly categoryRules: readonly CategoryBudgetRule[]
  /** Resolved M2 budget plan across all five context categories. */
  readonly budgetPlan: BudgetPlan
  /** Final candidate input budget (never artificially clamped to `advisoryThrottleTokens`). */
  readonly totalBudget: number
  /** Upstream single-request soft throttle threshold (e.g. WorkBuddy `6004`), if defined. */
  readonly advisoryThrottleTokens?: number
  /** Whether `totalBudget` exceeds `advisoryThrottleTokens`. */
  readonly exceedsAdvisoryThrottle: boolean
  /** English advisory warnings (never empty strings, never localized). */
  readonly warnings: readonly string[]
  /** Whether downstream RTK compression is active by default for this model. */
  readonly rtkActive: boolean
  /** Whether ContextForge should skip pre-compacting tool outputs to avoid double compaction with RTK. */
  readonly skipToolOutputPreCompaction: boolean
}

/** Input to {@link buildContextForModel}. */
export interface BuildContextForModelInput {
  /** Session identifier recorded in the M1 selection ledger. */
  readonly sessionId: string
  /** Target LLM model descriptor from `@tzs/llm`. */
  readonly model: ModelDescriptor
  /** Heterogeneous ContextForge candidates competing for prompt budget. */
  readonly candidates: readonly ContextCandidate[]
  /**
   * Optional static, byte-stable system instructions placed at the leading prefix
   * ahead of history to maximize prefix-cache hits.
   */
  readonly staticSystemPrompts?: readonly (string | LlmMessage)[]
  /**
   * Optional structured conversation history turns (preserving tool-call/result pairs,
   * reasoning traces, and multimodal image parts).
   */
  readonly conversationMessages?: readonly LlmMessage[]
  /**
   * Optional ephemeral/per-turn system context placed at the tail when prefix stability
   * is enabled.
   */
  readonly volatileContext?: readonly (string | LlmMessage)[]
  /**
   * Optional active user turn placed after dynamic tail context so the model answers
   * the latest prompt while static system + prior history remain byte-stable.
   */
  readonly currentUserMessage?: string | LlmMessage
  /** Optional caller-requested canonical reasoning effort. */
  readonly requestedEffort?: CanonicalEffort
  /** Request purpose hint (`'chat'`, `'compaction'`, or `'title'`; default `'chat'`). */
  readonly purpose?: LlmRequestPurpose
  /** Optional tool definitions exposed on the request. */
  readonly tools?: readonly LlmToolDefinition[]
  /** Optional caller tool choice directive. */
  readonly toolChoice?: LlmToolChoice
  /** Optional budget planning overrides. */
  readonly budgetOptions?: ModelBudgetOptions
  /** Optional linear weights for M3 ranking. */
  readonly rankerWeights?: RankerWeights
  /** Optional per-source base weights for M3 ranking. */
  readonly sourceWeights?: Partial<Readonly<Record<CandidateSource, number>>>
  /** Optional recency half-life in milliseconds for M3 ranking. */
  readonly recencyHalfLifeMs?: number
  /** Optional minimum M3 score threshold in `[0, 1]`. */
  readonly minScore?: number
  /** Optional M7 token calibrator. */
  readonly calibrator?: TokenCalibrator
  /** Optional M1 selection ledger. */
  readonly ledger?: SelectionLedger
  /** Optional explicit build identifier. */
  readonly buildId?: string
  /** Optional explicit ISO 8601 UTC timestamp. */
  readonly at?: string
  /** Optional reference epoch milliseconds for M3 recency calculation. */
  readonly nowMs?: number
  /**
   * Optional explicit RTK flag. Defaults to `model.quirks.rtkDefaultOn === true`.
   * When `true`, `skipToolOutputPreCompaction` is reported as `true`.
   */
  readonly rtkActive?: boolean
}

/** Complete wire-ready result returned by {@link buildContextForModel}. */
export interface BuildContextForModelResult {
  /** Underlying ContextForge V2 pipeline result (M1 ledger, M2 plan, M3 selection, M7 calibration). */
  readonly context: BuildContextResult
  /** Model-aware context budget plan and advisory warnings. */
  readonly budget: ModelContextBudgetPlan
  /** Wire-ready normalized messages strictly obeying all model constraints. */
  readonly messages: readonly LlmMessage[]
  /** Safe canonical reasoning effort and dialect wire payload. */
  readonly reasoning: NormalizedReasoningResult
  /** Safe tool definitions and wire tool choice (never sends `tool_choice: 'none'` when disallowed). */
  readonly toolConfig: NormalizedToolConfig
  /** Effective max output tokens respecting `quirks.maxNonMaxOutputTokens`. */
  readonly maxOutputTokens: number
  /** Whether prefix-cache stability ordering was applied. */
  readonly preservePrefixStability: boolean
  /** Whether downstream RTK is active for this request. */
  readonly rtkActive: boolean
  /** Whether callers should skip pre-compacting tool outputs to avoid double compaction with RTK. */
  readonly skipToolOutputPreCompaction: boolean
  /** Number of `role: 'system'` messages in the final normalized message array. */
  readonly systemBlockCount: number
  /** Number of `role: 'developer'` messages in the final normalized message array (always `0`). */
  readonly developerRoleCount: number
  /** Number of unsigned foreign reasoning parts stripped by normalization. */
  readonly foreignReasoningStrippedCount: number
  /** Raw heuristic prompt token estimate for the final `messages` (ready for {@link recordModelUsage}). */
  readonly estimatedPromptTokens: number
  /** Dominant content profile detected across the final prompt (ready for {@link recordModelUsage}). */
  readonly dominantContentProfile: ContentProfile
  /** Upstream single-request soft throttle threshold, if defined on the model. */
  readonly advisoryThrottleTokens?: number
  /** Whether the built prompt exceeds `advisoryThrottleTokens`. */
  readonly exceedsAdvisoryThrottle: boolean
  /** English advisory warnings accumulated during budgeting and assembly. */
  readonly warnings: readonly string[]
}

/** Reason a provider usage payload was intentionally not recorded into M7 calibration. */
export type UsageSkipReason =
  | 'no-usage'
  | 'usage-sanitized'
  | 'zero-prompt-tokens'
  | 'zero-estimated-tokens'

/** Input to {@link recordModelUsage}. */
export interface RecordModelUsageInput {
  /** Target M7 token calibrator instance. */
  readonly calibrator: TokenCalibrator
  /** Model descriptor governing inclusive vs disjoint accounting and inflated-usage sanitization. */
  readonly model: ModelDescriptor
  /** Raw usage payload returned by the upstream provider. */
  readonly rawUsage: RawTokenUsage | null | undefined
  /** Pre-calibration heuristic prompt token estimate corresponding to the request. */
  readonly estimatedPromptTokens: number
  /** Content profile to update in M7 calibration (default `'ascii'`). */
  readonly profile?: ContentProfile
  /** Optional ISO 8601 UTC timestamp for the observation. */
  readonly at?: string
}

/** Result returned by {@link recordModelUsage}. */
export interface RecordModelUsageResult {
  /** Normalized usage computed by `@tzs/llm` `normalizeUsage(rawUsage, model)`. */
  readonly usage: NormalizedTokenUsage
  /** Whether a clean sample was recorded into the M7 {@link TokenCalibrator}. */
  readonly recorded: boolean
  /** Reason the sample was skipped, or `null` when recorded. */
  readonly skippedReason: UsageSkipReason | null
  /** Current M7 calibration statistics for `profile`. */
  readonly stats: ProfileCalibrationStats
}

/** Request payload passed to the caller-supplied summarizer in {@link compactForOverflow}. */
export interface OverflowSummarizerRequest {
  /** Contiguous oldest chunk of messages selected for summarization. */
  readonly chunk: readonly LlmMessage[]
  /** 1-based compaction round number. */
  readonly round: number
  /** Maximum configured compaction rounds. */
  readonly maxRounds: number
  /** Target model descriptor. */
  readonly model: ModelDescriptor
  /** Safe canonical reasoning effort (guaranteed non-`'off'` when `model.reasoning.canDisable === false`). */
  readonly reasoningEffort: CanonicalEffort
  /** Dialect-specific wire payload for `reasoningEffort`. */
  readonly reasoningWirePayload: Readonly<Record<string, unknown>>
  /** Target total prompt token count this overflow rescue is aiming to reach. */
  readonly targetTokens: number
  /** Approximate token budget allocated to this chunk. */
  readonly chunkTokenBudget: number
  /** Previously validated and committed snapshots from earlier rounds. */
  readonly previousSnapshots: readonly CompactionSnapshot[]
}

/** Summarizer callback invoked by {@link compactForOverflow} to produce a compaction snapshot. */
export type OverflowSummarizer = (
  request: OverflowSummarizerRequest,
) => Promise<unknown> | unknown

/** Diagnostic record for a compaction snapshot rejected by M5 `validateSnapshot`. */
export interface OverflowRejectedSnapshot {
  /** 1-based round in which the invalid snapshot was produced. */
  readonly round: number
  /** English M5 validation errors explaining why the snapshot was refused. */
  readonly errors: readonly string[]
}

/** Terminal outcome status of {@link compactForOverflow}. */
export type OverflowCompactionStatus =
  | 'target-reached'
  | 'already-within-target'
  | 'max-rounds-exhausted'
  | 'snapshot-rejected'
  | 'no-compactable-chunks'
  | 'not-overflow-error'

/** Input to {@link compactForOverflow}. */
export interface OverflowCompactionInput {
  /** Target model descriptor. */
  readonly model: ModelDescriptor
  /** Full wire message list that exceeded (or is approaching) the model context window. */
  readonly messages: readonly LlmMessage[]
  /** Summarizer producing an untrusted snapshot validated by M5 `validateSnapshot` before commit. */
  readonly summarizer: OverflowSummarizer
  /**
   * Optional upstream error that triggered rescue (e.g. WorkBuddy `11115`, OFM `4026`,
   * `CONTEXT_WINDOW`, HTTP 413). Classified via `@tzs/llm` `classifyLlmError`.
   * If classified as a non-overflow error, compaction does not run.
   */
  readonly triggerError?: unknown
  /** Optional context profile overrides. */
  readonly budgetOptions?: ContextProfileOptions
  /** Optional M7 token calibrator used to size messages during chunking. */
  readonly calibrator?: TokenCalibrator
  /** Fraction of `safeInputBudget` per chunk (default {@link OVERFLOW_CHUNK_FRACTION} `0.35`). */
  readonly chunkFraction?: number
  /** Target fraction of `safeInputBudget` (default {@link OVERFLOW_TARGET_FRACTION} `0.60`). */
  readonly targetFraction?: number
  /** Maximum chunked compaction rounds (default {@link OVERFLOW_MAX_ROUNDS} `8`). */
  readonly maxRounds?: number
  /** Number of most recent non-system messages to keep intact when possible (default `2`). */
  readonly preserveRecentMessages?: number
  /** Compact the whole selected span before its caller can replace that span durably. */
  readonly compactEntireSpan?: boolean
}

/** Complete outcome returned by {@link compactForOverflow}. */
export interface OverflowCompactionResult {
  /** Terminal outcome status. */
  readonly status: OverflowCompactionStatus
  /** Whether at least one validated snapshot was committed. */
  readonly compacted: boolean
  /** Whether estimated prompt tokens are at or below `targetTokens`. */
  readonly reachedTarget: boolean
  /** Always `false` for overflow compaction (never rotates accounts on `11115`/`4026`). */
  readonly shouldFailoverAccount: boolean
  /** Classified upstream error disposition when `triggerError` was supplied. */
  readonly errorDisposition?: LlmErrorDisposition
  /** Resulting wire-normalized message array (unchanged if no snapshot was committed). */
  readonly messages: readonly LlmMessage[]
  /** Validated M5 compaction snapshots committed in order. */
  readonly snapshots: readonly CompactionSnapshot[]
  /** Snapshots refused by M5 `validateSnapshot` prior to commit. */
  readonly rejectedSnapshots: readonly OverflowRejectedSnapshot[]
  /** Number of summarizer rounds executed. */
  readonly roundsExecuted: number
  /** Safe compaction reasoning effort used for every summarizer call. */
  readonly compactionEffort: CanonicalEffort
  /** Target prompt token budget (`floor(safeInputBudget * targetFraction)`). */
  readonly targetTokens: number
  /** Per-chunk token budget (`floor(safeInputBudget * chunkFraction)`). */
  readonly chunkTokenBudget: number
  /** Estimated tokens before compaction. */
  readonly initialTokens: number
  /** Estimated tokens after compaction. */
  readonly finalTokens: number
  /** Computed model context profile used during compaction. */
  readonly profile: ModelContextProfile
}

function validateNonNegativeInt(value: number, label: string, code: 'INVALID_BUDGET' | 'INVALID_CONFIG' | 'INVALID_CALIBRATION'): number {
  try {
    assertTokenCount(value, label)
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : `${label} must be a non-negative integer.`,
      code,
      { cause: error },
    )
  }
  return value
}

function validateFraction(value: number, label: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ContextForgeError(
      `${label} must be a finite number in [${String(min)}, ${String(max)}]; got ${String(value)}.`,
      'INVALID_CONFIG',
    )
  }
  return value
}

function buildDefaultScaledRules(totalBudget: number): readonly CategoryBudgetRule[] {
  if (totalBudget === 0) {
    return BUDGET_CATEGORIES.map(category => ({ category, min: 0, max: 0 }))
  }

  if (totalBudget <= COMPACT_WINDOW_THRESHOLD) {
    return BUDGET_CATEGORIES.map((category) => {
      const min = Math.floor(totalBudget * COMPACT_MIN_RATIOS[category])
      const max = Math.max(min, Math.floor(totalBudget * COMPACT_MAX_RATIOS[category]))
      return { category, min, max }
    })
  }

  if (totalBudget <= LARGE_WINDOW_THRESHOLD) {
    return BUDGET_CATEGORIES.map((category) => {
      const min = Math.floor(totalBudget * STANDARD_MIN_RATIOS[category])
      const max = Math.max(min, Math.floor(totalBudget * STANDARD_MAX_RATIOS[category]))
      return { category, min, max }
    })
  }

  // Large / ultra-large windows (e.g. 850K Qoder CN dmodel, 980K qfmodel, 1M-2M models):
  // cap static system and memory floors/ceilings at practical bounds so history, documents,
  // and tool outputs safely absorb high-capacity windows without wasting budget.
  const systemMin = Math.min(16_000, Math.floor(totalBudget * 0.05))
  const systemMax = Math.max(systemMin, Math.min(64_000, Math.floor(totalBudget * 0.12)))
  const historyMin = Math.floor(totalBudget * 0.2)
  const historyMax = Math.max(historyMin, Math.floor(totalBudget * 0.55))
  const memoryMin = Math.min(32_000, Math.floor(totalBudget * 0.08))
  const memoryMax = Math.max(memoryMin, Math.min(128_000, Math.floor(totalBudget * 0.18)))
  const documentMin = Math.floor(totalBudget * 0.05)
  const documentMax = Math.max(documentMin, Math.floor(totalBudget * 0.45))
  const toolResultMin = 0
  const toolResultMax = Math.floor(totalBudget * 0.35)

  return [
    { category: 'system', min: systemMin, max: systemMax },
    { category: 'history', min: historyMin, max: historyMax },
    { category: 'memory', min: memoryMin, max: memoryMax },
    { category: 'document', min: documentMin, max: documentMax },
    { category: 'tool_result', min: toolResultMin, max: toolResultMax },
  ]
}

/**
 * Dynamically scale per-category `min`/`max` budget rules for `totalBudget`.
 *
 * Guarantees that:
 * - Small-window models (e.g. 32K `jev-1.13-free`) never fail allocation with floor overflow,
 *   even when given custom rules authored for larger windows.
 * - Large and ultra-large windows (850K–2M) cap system/memory floors sensibly while allowing
 *   `history`, `document`, and `tool_result` to utilize capacity safely.
 *
 * @param totalBudget - Non-negative integer total token budget.
 * @param customRules - Optional caller-supplied category rules to validate and proportionally scale.
 * @returns Normalized category rules covering all five standard categories with `sum(min) <= totalBudget`.
 */
export function scaleCategoryRulesForBudget(
  totalBudget: number,
  customRules?: readonly CategoryBudgetRule[],
): readonly CategoryBudgetRule[] {
  validateNonNegativeInt(totalBudget, 'totalBudget', 'INVALID_BUDGET')

  if (customRules === undefined) {
    return buildDefaultScaledRules(totalBudget)
  }

  const seen = new Set<BudgetCategory>()
  const normalized: CategoryBudgetRule[] = []
  for (const rule of customRules) {
    if (!(BUDGET_CATEGORIES as readonly string[]).includes(rule.category)) {
      throw new ContextForgeError(
        `Unknown budget category "${String(rule.category)}"; expected one of: ${BUDGET_CATEGORIES.join(', ')}.`,
        'INVALID_BUDGET',
      )
    }
    if (seen.has(rule.category)) {
      throw new ContextForgeError(
        `Duplicate budget category "${rule.category}" in category rules.`,
        'INVALID_BUDGET',
      )
    }
    validateNonNegativeInt(rule.min, `${rule.category}.min`, 'INVALID_BUDGET')
    validateNonNegativeInt(rule.max, `${rule.category}.max`, 'INVALID_BUDGET')
    if (rule.max < rule.min) {
      throw new ContextForgeError(
        `Category "${rule.category}" max (${String(rule.max)}) must be greater than or equal to min (${String(rule.min)}).`,
        'INVALID_BUDGET',
      )
    }
    seen.add(rule.category)
    normalized.push({ category: rule.category, min: rule.min, max: rule.max })
  }

  for (const category of BUDGET_CATEGORIES) {
    if (!seen.has(category)) {
      normalized.push({ category, min: 0, max: 0 })
    }
  }

  const sumMin = normalized.reduce((acc, rule) => acc + rule.min, 0)
  if (sumMin <= totalBudget) {
    return normalized.map((rule) => ({
      category: rule.category,
      min: rule.min,
      max: Math.max(rule.min, Math.min(rule.max, totalBudget)),
    }))
  }

  // Proportionally scale floors down so sum(min) <= totalBudget (never overflows small windows).
  const scale = totalBudget / sumMin
  return normalized.map((rule) => {
    const scaledMin = Math.floor(rule.min * scale)
    const scaledMax = Math.max(
      scaledMin,
      Math.min(totalBudget, Math.max(scaledMin, Math.floor(rule.max * scale))),
    )
    return {
      category: rule.category,
      min: scaledMin,
      max: scaledMax,
    }
  })
}

/**
 * Compute a universal model-aware context budget plan for `model`.
 *
 * Uses `@tzs/llm` {@link computeModelContextProfile} to respect:
 * - Extreme window variance (32K `jev-1.13-free` up to 1M–2M models),
 * - Effective serving ceilings (`realServingCeiling`, e.g. Qoder CN `dmodel` 850K, `qfmodel` 980K),
 * - Upstream fixed wire overhead (`wireOverheadTokens`),
 * - Mandatory-thinking output reservation (`alwaysThinkingFactor`),
 * - Single-request throttle awareness (exposed via `advisoryThrottleTokens` and English `warnings`
 *   without artificially clamping the full window).
 *
 * @param model - Target model descriptor.
 * @param options - Optional profile, override, custom category rule, and extra-reserve options.
 * @returns Complete {@link ModelContextBudgetPlan}.
 */
export function planModelContextBudget(
  model: ModelDescriptor,
  options?: ModelBudgetOptions,
): ModelContextBudgetPlan {
  const profileOptions: ContextProfileOptions = {
    ...(options?.safetyRatio !== undefined ? { safetyRatio: options.safetyRatio } : {}),
    ...(options?.requestedOutputTokens !== undefined
      ? { requestedOutputTokens: options.requestedOutputTokens }
      : {}),
    ...(options?.compactionRatio !== undefined ? { compactionRatio: options.compactionRatio } : {}),
  }

  const profile = computeModelContextProfile(model, profileOptions)

  const reservedExtra = options?.reservedExtraInputTokens !== undefined
    ? validateNonNegativeInt(
        options.reservedExtraInputTokens,
        'options.reservedExtraInputTokens',
        'INVALID_BUDGET',
      )
    : 0

  const baseAvailable = Math.max(0, profile.safeInputBudget - reservedExtra)
  let totalBudget = baseAvailable
  if (options?.totalBudgetOverride !== undefined) {
    const override = validateNonNegativeInt(
      options.totalBudgetOverride,
      'options.totalBudgetOverride',
      'INVALID_BUDGET',
    )
    totalBudget = Math.min(override, baseAvailable)
  }

  const categoryRules = scaleCategoryRulesForBudget(totalBudget, options?.categories)
  const budgetPlan = planBudget({ totalBudget, categories: categoryRules })

  const advisoryThrottleTokens = profile.singleRequestThrottleTokens
  const exceedsAdvisoryThrottle =
    advisoryThrottleTokens !== undefined && totalBudget > advisoryThrottleTokens

  const warnings: string[] = []
  if (exceedsAdvisoryThrottle && advisoryThrottleTokens !== undefined) {
    warnings.push(
      `Planned input budget (${String(totalBudget)} tokens) exceeds model "${model.id}" single-request soft throttle advisory (${String(advisoryThrottleTokens)} tokens); full context window remains unlocked.`,
    )
  }
  if (model.realServingCeiling !== undefined && model.realServingCeiling < model.contextWindow) {
    warnings.push(
      `Model "${model.id}" effective context window clamped from ${String(model.contextWindow)} to observed serving ceiling ${String(model.realServingCeiling)} tokens.`,
    )
  }

  const rtkActive = model.quirks.rtkDefaultOn === true

  return {
    profile,
    categoryRules,
    budgetPlan,
    totalBudget,
    ...(advisoryThrottleTokens !== undefined ? { advisoryThrottleTokens } : {}),
    exceedsAdvisoryThrottle,
    warnings,
    rtkActive,
    skipToolOutputPreCompaction: rtkActive,
  }
}

function isContentPartArray(value: unknown): value is readonly LlmContentPart[] {
  if (!Array.isArray(value)) return false
  return value.every(
    item =>
      typeof item === 'object'
      && item !== null
      && 'type' in item
      && typeof (item as { type: unknown }).type === 'string',
  )
}

function coerceNoDeveloperRole(message: LlmMessage): LlmMessage {
  if (message.role === 'developer') {
    return { ...message, role: 'system' }
  }
  return message
}

function toSystemMessage(entry: string | LlmMessage): LlmMessage {
  if (typeof entry === 'string') {
    return { role: 'system', content: entry }
  }
  return { ...entry, role: 'system' }
}

function toUserMessage(entry: string | LlmMessage): LlmMessage {
  if (typeof entry === 'string') {
    return { role: 'user', content: entry }
  }
  return coerceNoDeveloperRole(entry)
}

function candidateToHistoryMessage(selected: SelectedCandidate): LlmMessage {
  const metadata = selected.candidate.metadata
  const rawRole = typeof metadata?.role === 'string' ? metadata.role : undefined
  let role: LlmMessage['role'] = 'user'
  if (rawRole === 'assistant' || rawRole === 'user' || rawRole === 'system') {
    role = rawRole
  } else if (rawRole === 'developer') {
    role = 'system'
  }

  const content: string | readonly LlmContentPart[] =
    isContentPartArray(metadata?.contentParts)
      ? metadata.contentParts
      : selected.candidate.content

  const name = typeof metadata?.name === 'string' ? metadata.name : undefined
  return {
    role,
    content,
    ...(name !== undefined ? { name } : {}),
  }
}

function candidateToSystemContextMessage(selected: SelectedCandidate): LlmMessage {
  const { candidate, category } = selected
  const label =
    category === 'memory'
      ? '[Memory]'
      : category === 'document'
        ? '[Document]'
        : category === 'tool_result'
          ? '[Tool Context]'
          : null

  const content = label !== null ? `${label}\n${candidate.content}` : candidate.content
  return {
    role: 'system',
    content,
  }
}

function extractTextFromParts(parts: readonly LlmContentPart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        chunks.push(part.text)
        break
      case 'reasoning':
        chunks.push(part.text)
        break
      case 'tool-call':
        chunks.push(`${part.name}(${part.arguments})`)
        break
      case 'tool-result':
        if (typeof part.content === 'string') {
          chunks.push(part.content)
        } else {
          chunks.push(extractTextFromParts(part.content))
        }
        break
      case 'image':
        if (part.offloaded === true && part.offloadRef !== undefined) {
          chunks.push(part.offloadRef)
        }
        break
    }
  }
  return chunks.join('\n')
}

function countInlineImages(parts: readonly LlmContentPart[]): number {
  let count = 0
  for (const part of parts) {
    if (part.type === 'image' && part.offloaded !== true) {
      count += 1
    } else if (part.type === 'tool-result' && typeof part.content !== 'string') {
      count += countInlineImages(part.content)
    }
  }
  return count
}

function countReasoningParts(messages: readonly LlmMessage[]): number {
  let count = 0
  for (const msg of messages) {
    if (typeof msg.content === 'string') continue
    for (const part of msg.content) {
      if (part.type === 'reasoning') {
        count += 1
      }
    }
  }
  return count
}

/**
 * Estimate raw (or calibrated) token count for a single {@link LlmMessage}.
 *
 * @param message - Message to measure.
 * @param calibrator - Optional M7 calibrator; when omitted returns the raw heuristic estimate.
 * @returns Non-negative integer token estimate.
 */
export function estimateMessageTokens(
  message: LlmMessage,
  calibrator?: TokenCalibrator,
): number {
  const text = typeof message.content === 'string'
    ? message.content
    : extractTextFromParts(message.content)
  const imageCount = typeof message.content === 'string' ? 0 : countInlineImages(message.content)
  const rawTextTokens = estimateRawTokens(text)
  const textTokens = calibrator !== undefined
    ? calibrator.calibrateEstimate(rawTextTokens, detectContentProfile(text))
    : rawTextTokens
  const imageTokens = imageCount * INLINE_IMAGE_TOKEN_ESTIMATE
  if (textTokens === 0 && imageTokens === 0) {
    return MESSAGE_FRAMING_TOKENS
  }
  return textTokens + imageTokens + MESSAGE_FRAMING_TOKENS
}

/**
 * Estimate total tokens across a sequence of {@link LlmMessage} items.
 *
 * @param messages - Message sequence to measure.
 * @param calibrator - Optional M7 calibrator; when omitted returns the raw heuristic estimate.
 * @returns Non-negative integer token sum.
 */
export function estimateMessagesTokens(
  messages: readonly LlmMessage[],
  calibrator?: TokenCalibrator,
): number {
  let total = 0
  for (const msg of messages) {
    total += estimateMessageTokens(msg, calibrator)
  }
  return total
}

function extractRawPromptText(messages: readonly LlmMessage[]): string {
  return messages
    .map(msg => (typeof msg.content === 'string' ? msg.content : extractTextFromParts(msg.content)))
    .filter(chunk => chunk.length > 0)
    .join('\n')
}

function mergeSystemHeadGroup(messages: readonly LlmMessage[]): LlmMessage {
  const first = messages[0]
  const joinedText = messages
    .map(msg => (typeof msg.content === 'string' ? msg.content : extractTextFromParts(msg.content)))
    .filter(text => text.length > 0)
    .join('\n\n')

  return {
    ...(first ?? { role: 'system' as const }),
    role: 'system',
    content: joinedText,
  }
}

function capHeadSystemMessages(
  headMessages: readonly LlmMessage[],
  maxHeadSlots: number,
): readonly LlmMessage[] {
  if (headMessages.length <= maxHeadSlots || maxHeadSlots < 1) {
    return headMessages
  }
  const keptPrefix = headMessages.slice(0, maxHeadSlots - 1)
  const tailToMerge = headMessages.slice(maxHeadSlots - 1)
  return [...keptPrefix, mergeSystemHeadGroup(tailToMerge)]
}

function parseCandidateTimestampMs(timestamp: string | number | undefined): number | null {
  if (typeof timestamp === 'number') {
    return Number.isFinite(timestamp) ? timestamp : null
  }
  if (typeof timestamp === 'string') {
    const parsed = Date.parse(timestamp)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/**
 * Execute the full ContextForge V2 pipeline (`§9.3` step 1) and assemble wire-ready
 * {@link LlmMessage}s strictly respecting every target model constraint:
 *
 * 1. Emits all system, memory, and document context in `role: 'system'` (NEVER `'developer'`).
 * 2. Preserves byte-stable leading prefixes (`static system` -> `stable history` -> `volatile tail`)
 *    when `preservePrefixStability` is true (WorkBuddy implicit-prefix, ZCode explicit-breakpoints).
 * 3. Enforces `model.caching.maxSystemBlocks` (e.g. ZCode 3-system-block hard cap) via
 *    `@tzs/llm` {@link normalizeMessagesForModel}.
 * 4. Strips unsigned foreign cross-provider/cross-model reasoning blocks.
 * 5. Repairs orphan tool-call/result pairs and lifts inline tool-result images on OpenAI wires.
 * 6. Coordinates with downstream RTK (`rtkActive` -> `skipToolOutputPreCompaction: true`).
 * 7. Resolves safe reasoning effort and tool choice (never `'off'` on `canDisable: false`,
 *    never `tool_choice: 'none'` when `disallowToolChoiceNone` is set).
 *
 * @param input - Session, model descriptor, candidates, optional structured turns, tools, and config.
 * @returns Complete wire-ready context bundle, reasoning/tool configs, and diagnostics.
 */
export function buildContextForModel(
  input: BuildContextForModelInput,
): BuildContextForModelResult {
  const { model } = input
  const calibrator = input.calibrator ?? new TokenCalibrator()

  // Compute tokens already committed by caller-supplied static/conversation/volatile messages
  // when reservedExtraInputTokens was not explicitly supplied.
  const preSuppliedMessages: LlmMessage[] = []
  if (input.staticSystemPrompts !== undefined) {
    for (const prompt of input.staticSystemPrompts) {
      preSuppliedMessages.push(toSystemMessage(prompt))
    }
  }
  if (input.conversationMessages !== undefined) {
    for (const msg of input.conversationMessages) {
      preSuppliedMessages.push(coerceNoDeveloperRole(msg))
    }
  }
  if (input.volatileContext !== undefined) {
    for (const entry of input.volatileContext) {
      preSuppliedMessages.push(toSystemMessage(entry))
    }
  }
  if (input.currentUserMessage !== undefined) {
    preSuppliedMessages.push(toUserMessage(input.currentUserMessage))
  }

  const autoExtraReserve =
    input.budgetOptions?.reservedExtraInputTokens === undefined && preSuppliedMessages.length > 0
      ? estimateMessagesTokens(preSuppliedMessages, calibrator)
      : undefined

  const resolvedBudgetOptions: ModelBudgetOptions | undefined =
    input.budgetOptions !== undefined || autoExtraReserve !== undefined
      ? {
          ...(input.budgetOptions ?? {}),
          ...(autoExtraReserve !== undefined ? { reservedExtraInputTokens: autoExtraReserve } : {}),
        }
      : undefined

  const budget = planModelContextBudget(model, resolvedBudgetOptions)

  const buildConfig: ContextBuildConfig = {
    totalBudget: budget.totalBudget,
    categories: budget.categoryRules,
    ...(input.rankerWeights !== undefined ? { rankerWeights: input.rankerWeights } : {}),
    ...(input.sourceWeights !== undefined ? { sourceWeights: input.sourceWeights } : {}),
    ...(input.recencyHalfLifeMs !== undefined ? { recencyHalfLifeMs: input.recencyHalfLifeMs } : {}),
    ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
  }

  const context = buildContext({
    sessionId: input.sessionId,
    candidates: input.candidates,
    config: buildConfig,
    calibrator,
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
    ...(input.buildId !== undefined ? { buildId: input.buildId } : {}),
    ...(input.at !== undefined ? { at: input.at } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  })

  // Track original candidate input index so static system and history preserve deterministic order.
  const inputOrder = new Map<string, number>()
  input.candidates.forEach((candidate, index) => {
    if (!inputOrder.has(candidate.id)) {
      inputOrder.set(candidate.id, index)
    }
  })

  // Partition selected candidates by role/stability.
  const staticSystemCandidates: SelectedCandidate[] = []
  const volatileSystemCandidates: SelectedCandidate[] = []
  const historyCandidates: SelectedCandidate[] = []
  const memoryCandidates: SelectedCandidate[] = []
  const documentCandidates: SelectedCandidate[] = []
  const toolContextCandidates: SelectedCandidate[] = []

  for (const item of context.selected) {
    switch (item.category) {
      case 'system':
        if (item.candidate.metadata?.volatile === true) {
          volatileSystemCandidates.push(item)
        } else {
          staticSystemCandidates.push(item)
        }
        break
      case 'history':
        historyCandidates.push(item)
        break
      case 'memory':
        memoryCandidates.push(item)
        break
      case 'document':
        documentCandidates.push(item)
        break
      case 'tool_result':
        toolContextCandidates.push(item)
        break
    }
  }

  // Deterministic ordering for static system and chronological history (prefix-cache friendly).
  staticSystemCandidates.sort(
    (a, b) => (inputOrder.get(a.candidate.id) ?? 0) - (inputOrder.get(b.candidate.id) ?? 0),
  )
  historyCandidates.sort((a, b) => {
    const tsA = parseCandidateTimestampMs(a.candidate.timestamp)
    const tsB = parseCandidateTimestampMs(b.candidate.timestamp)
    if (tsA !== null && tsB !== null && tsA !== tsB) {
      return tsA - tsB
    }
    return (inputOrder.get(a.candidate.id) ?? 0) - (inputOrder.get(b.candidate.id) ?? 0)
  })

  // Split conversationMessages: leading system/developer messages join static head; remaining stay chronological.
  const convHeadSystem: LlmMessage[] = []
  const convTurns: LlmMessage[] = []
  if (input.conversationMessages !== undefined) {
    let stillAtHead = true
    for (const rawMsg of input.conversationMessages) {
      const normalizedRoleMsg = coerceNoDeveloperRole(rawMsg)
      if (stillAtHead && normalizedRoleMsg.role === 'system') {
        convHeadSystem.push(normalizedRoleMsg)
      } else {
        stillAtHead = false
        convTurns.push(normalizedRoleMsg)
      }
    }
  }

  const rawStaticHead: LlmMessage[] = [
    ...(input.staticSystemPrompts ?? []).map(toSystemMessage),
    ...convHeadSystem,
    ...staticSystemCandidates.map(candidateToSystemContextMessage),
  ]

  const stableHistory: LlmMessage[] = [
    ...convTurns,
    ...historyCandidates.map(candidateToHistoryMessage),
  ]

  const dynamicContextBlocks: LlmMessage[] = [
    ...memoryCandidates.map(candidateToSystemContextMessage),
    ...documentCandidates.map(candidateToSystemContextMessage),
    ...toolContextCandidates.map(candidateToSystemContextMessage),
    ...volatileSystemCandidates.map(candidateToSystemContextMessage),
    ...(input.volatileContext ?? []).map(toSystemMessage),
  ]

  const preservePrefixStability = budget.profile.preservePrefixStability
  const maxSystemBlocks = model.caching.maxSystemBlocks

  let assembled: LlmMessage[]
  if (preservePrefixStability) {
    // Prefix-stable layout:
    // [static system prefix] -> [stable history] -> [volatile memory/docs/ephemeral] -> [current user turn?]
    // If maxSystemBlocks >= 2 and we have tail dynamic system blocks, reserve 1 slot at the tail
    // so excess static system prompts merge at the head without pulling volatile blocks into the prefix.
    const headSystem =
      maxSystemBlocks !== undefined
      && maxSystemBlocks >= 2
      && dynamicContextBlocks.length > 0
      && rawStaticHead.length > maxSystemBlocks - 1
        ? capHeadSystemMessages(rawStaticHead, maxSystemBlocks - 1)
        : rawStaticHead

    const headWithCacheHint: readonly LlmMessage[] =
      model.caching.mode === 'explicit-breakpoints'
      && headSystem.length > 0
      && (model.caching.cacheBreakpoints === undefined || model.caching.cacheBreakpoints >= 1)
        ? headSystem.map((msg, idx) =>
            idx === headSystem.length - 1 && msg.cacheControl === undefined
              ? { ...msg, cacheControl: 'ephemeral' as const }
              : msg,
          )
        : headSystem

    assembled = [
      ...headWithCacheHint,
      ...stableHistory,
      ...dynamicContextBlocks,
      ...(input.currentUserMessage !== undefined ? [toUserMessage(input.currentUserMessage)] : []),
    ]
  } else {
    // Standard layout when prefix caching is disabled or unstable:
    // [static system] -> [memory/documents/tool context] -> [history] -> [current user turn?]
    assembled = [
      ...rawStaticHead,
      ...dynamicContextBlocks,
      ...stableHistory,
      ...(input.currentUserMessage !== undefined ? [toUserMessage(input.currentUserMessage)] : []),
    ]
  }

  // Enforce no-developer invariant before wire normalization.
  const noDeveloperAssembled = assembled.map(coerceNoDeveloperRole)
  const reasoningBefore = countReasoningParts(noDeveloperAssembled)

  // Apply all `@tzs/llm` wire normalizations: foreign reasoning strip, orphan tool-pair repair,
  // OpenAI tool-result image lifting, requireSystemHead, and maxSystemBlocks (e.g. ZCode <= 3).
  const normalized = normalizeMessagesForModel(noDeveloperAssembled, model).map(coerceNoDeveloperRole)
  const reasoningAfter = countReasoningParts(normalized)
  const foreignReasoningStrippedCount = Math.max(0, reasoningBefore - reasoningAfter)

  const systemBlockCount = normalized.filter(msg => msg.role === 'system').length
  const developerRoleCount = normalized.filter(msg => msg.role === 'developer').length

  const purpose: LlmRequestPurpose = input.purpose ?? 'chat'
  const reasoning = normalizeReasoningEffort(input.requestedEffort, model, purpose)
  const toolConfig = normalizeToolChoiceForModel(input.toolChoice, input.tools, model)

  const baseMaxOutput = input.budgetOptions?.requestedOutputTokens !== undefined
    ? Math.min(
        Math.max(1, Math.floor(input.budgetOptions.requestedOutputTokens)),
        model.maxOutputTokens,
      )
    : model.maxOutputTokens
  const maxOutputTokens =
    model.quirks.maxNonMaxOutputTokens !== undefined && reasoning.effort !== 'max'
      ? Math.min(baseMaxOutput, model.quirks.maxNonMaxOutputTokens)
      : baseMaxOutput

  const rtkActive = input.rtkActive ?? budget.rtkActive
  const skipToolOutputPreCompaction = rtkActive

  const rawPromptText = extractRawPromptText(normalized)
  const dominantContentProfile = detectContentProfile(rawPromptText)
  const estimatedPromptTokens = estimateMessagesTokens(normalized)

  const advisoryThrottleTokens = budget.advisoryThrottleTokens
  const exceedsAdvisoryThrottle =
    advisoryThrottleTokens !== undefined && estimatedPromptTokens > advisoryThrottleTokens

  const warnings: string[] = [...budget.warnings]
  if (exceedsAdvisoryThrottle && advisoryThrottleTokens !== undefined && !budget.exceedsAdvisoryThrottle) {
    warnings.push(
      `Built prompt estimate (${String(estimatedPromptTokens)} tokens) exceeds model "${model.id}" single-request soft throttle advisory (${String(advisoryThrottleTokens)} tokens).`,
    )
  }

  return {
    context,
    budget,
    messages: normalized,
    reasoning,
    toolConfig,
    maxOutputTokens,
    preservePrefixStability,
    rtkActive,
    skipToolOutputPreCompaction,
    systemBlockCount,
    developerRoleCount,
    foreignReasoningStrippedCount,
    estimatedPromptTokens,
    dominantContentProfile,
    ...(advisoryThrottleTokens !== undefined ? { advisoryThrottleTokens } : {}),
    exceedsAdvisoryThrottle,
    warnings,
  }
}

/**
 * Ingest raw provider token usage through `@tzs/llm` {@link normalizeUsage} and feed clean
 * `totalPromptTokens` into M7 {@link TokenCalibrator} without double-counting cached tokens
 * or polluting calibration with missing or inflated multimodal usage payloads.
 *
 * - Handles inclusive cache accounting (WorkBuddy) and disjoint accounting (OFM/Channel-Pack/ZCode).
 * - Automatically skips samples flagged `noUsage: true` or `usageSanitized: true`
 *   (e.g. `kilo-auto/free` inflated multimodal usage exceeding `contextWindow`).
 *
 * @param input - Calibrator, model descriptor, raw provider usage, and heuristic estimate.
 * @returns Normalized usage, whether calibration was updated, skip reason, and current stats.
 */
export function recordModelUsage(input: RecordModelUsageInput): RecordModelUsageResult {
  const profile: ContentProfile = input.profile ?? 'ascii'
  const estimatedPromptTokens = validateNonNegativeInt(
    input.estimatedPromptTokens,
    'estimatedPromptTokens',
    'INVALID_CALIBRATION',
  )

  const usage = normalizeUsage(input.rawUsage, input.model)

  if (usage.noUsage === true) {
    return {
      usage,
      recorded: false,
      skippedReason: 'no-usage',
      stats: input.calibrator.getStats(profile),
    }
  }

  if (usage.usageSanitized === true) {
    return {
      usage,
      recorded: false,
      skippedReason: 'usage-sanitized',
      stats: input.calibrator.getStats(profile),
    }
  }

  if (usage.totalPromptTokens <= 0) {
    return {
      usage,
      recorded: false,
      skippedReason: 'zero-prompt-tokens',
      stats: input.calibrator.getStats(profile),
    }
  }

  if (estimatedPromptTokens <= 0) {
    return {
      usage,
      recorded: false,
      skippedReason: 'zero-estimated-tokens',
      stats: input.calibrator.getStats(profile),
    }
  }

  const stats = input.calibrator.record({
    profile,
    estimatedTokens: estimatedPromptTokens,
    actualTokens: usage.totalPromptTokens,
    ...(input.at !== undefined ? { at: input.at } : {}),
  })

  return {
    usage,
    recorded: true,
    skippedReason: null,
    stats,
  }
}

function formatCommittedSnapshotsMessage(snapshots: readonly CompactionSnapshot[]): LlmMessage {
  const sections = snapshots.map((snapshot, index) => {
    const header = snapshots.length === 1
      ? '[Compacted Conversation Summary]'
      : `[Compacted Conversation Summary #${String(index + 1)}]`
    const lines: string[] = [
      header,
      snapshot.summary,
      'Key Facts:',
      ...snapshot.keyFacts.map(fact => `- ${fact}`),
    ]
    if (snapshot.openQuestions.length > 0) {
      lines.push('Open Questions:', ...snapshot.openQuestions.map(q => `- ${q}`))
    }
    return lines.join('\n')
  })

  return {
    role: 'system',
    content: sections.join('\n\n'),
  }
}

function hasAssistantToolCalls(message: LlmMessage): boolean {
  if (message.role !== 'assistant' || typeof message.content === 'string') {
    return false
  }
  return message.content.some(part => part.type === 'tool-call')
}

function selectNextChunk(
  compactable: readonly LlmMessage[],
  chunkTokenBudget: number,
  calibrator?: TokenCalibrator,
): number {
  if (compactable.length === 0) return 0

  let takeCount = 0
  let accumulated = 0
  while (takeCount < compactable.length) {
    const msg = compactable[takeCount]
    if (msg === undefined) break
    const msgTokens = estimateMessageTokens(msg, calibrator)
    if (takeCount > 0 && accumulated + msgTokens > chunkTokenBudget) {
      break
    }
    accumulated += msgTokens
    takeCount += 1
  }

  // Keep an assistant tool-call together with its immediately following tool result(s)
  // so chunk boundaries never orphan active tool pairs.
  const lastIncluded = compactable[takeCount - 1]
  if (lastIncluded !== undefined && hasAssistantToolCalls(lastIncluded)) {
    while (takeCount < compactable.length && compactable[takeCount]?.role === 'tool') {
      takeCount += 1
    }
  }

  return takeCount
}

/**
 * WorkBuddy/OFM-safe chunked overflow compaction rescue (`CHUNK_FRACTION = 0.35`,
 * `TARGET_FRACTION = 0.60`, `MAX_ROUNDS = 8`).
 *
 * Guarantees:
 * - Triggered for context overflow (`CONTEXT_WINDOW_EXCEEDED`, WorkBuddy `11115`,
 *   OFM `4026`, HTTP 413) and NEVER signals account rotation (`shouldFailoverAccount: false`).
 * - Invokes `summarizer` with `profile.compactionEffort` (NEVER `'off'` on `canDisable: false`
 *   models, preventing WorkBuddy `/compact` `11133` deadlocks).
 * - Validates every produced snapshot with M5 {@link validateSnapshot} before committing;
 *   malformed or incomplete snapshots are refused without corrupting the conversation.
 *
 * @param input - Model, overflowing message list, summarizer callback, and optional rescue parameters.
 * @returns Compaction status, wire-normalized messages, validated snapshots, and diagnostics.
 */
export async function compactForOverflow(
  input: OverflowCompactionInput,
): Promise<OverflowCompactionResult> {
  const chunkFraction = validateFraction(
    input.chunkFraction ?? OVERFLOW_CHUNK_FRACTION,
    'chunkFraction',
    0.05,
    0.95,
  )
  const targetFraction = validateFraction(
    input.targetFraction ?? OVERFLOW_TARGET_FRACTION,
    'targetFraction',
    0.1,
    0.95,
  )
  const maxRounds = input.maxRounds ?? OVERFLOW_MAX_ROUNDS
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new ContextForgeError(
      `maxRounds must be a positive integer; got ${String(maxRounds)}.`,
      'INVALID_CONFIG',
    )
  }
  const preserveRecentMessages = input.compactEntireSpan ? 0 : input.preserveRecentMessages ?? 2
  validateNonNegativeInt(preserveRecentMessages, 'preserveRecentMessages', 'INVALID_CONFIG')

  const profile = computeModelContextProfile(input.model, input.budgetOptions)
  const compactionReasoning = normalizeReasoningEffort(
    profile.compactionEffort,
    input.model,
    'compaction',
  )
  const targetTokens = Math.max(1, Math.floor(profile.safeInputBudget * targetFraction))
  const chunkTokenBudget = Math.max(1, Math.floor(profile.safeInputBudget * chunkFraction))

  const sanitizedInputMessages = input.messages.map(coerceNoDeveloperRole)
  const initialTokens = estimateMessagesTokens(sanitizedInputMessages, input.calibrator)

  let errorDisposition: LlmErrorDisposition | undefined
  if (input.triggerError !== undefined) {
    errorDisposition = classifyLlmError(input.triggerError)
    if (!errorDisposition.shouldCompact) {
      return {
        status: 'not-overflow-error',
        compacted: false,
        reachedTarget: initialTokens <= targetTokens,
        shouldFailoverAccount: errorDisposition.shouldFailoverAccount,
        errorDisposition,
        messages: normalizeMessagesForModel(sanitizedInputMessages, input.model).map(coerceNoDeveloperRole),
        snapshots: [],
        rejectedSnapshots: [],
        roundsExecuted: 0,
        compactionEffort: compactionReasoning.effort,
        targetTokens,
        chunkTokenBudget,
        initialTokens,
        finalTokens: initialTokens,
        profile,
      }
    }
  }

  if (!input.compactEntireSpan && initialTokens <= targetTokens) {
    const normalizedInitial = normalizeMessagesForModel(sanitizedInputMessages, input.model).map(
      coerceNoDeveloperRole,
    )
    return {
      status: 'already-within-target',
      compacted: false,
      reachedTarget: true,
      shouldFailoverAccount: false,
      ...(errorDisposition !== undefined ? { errorDisposition } : {}),
      messages: normalizedInitial,
      snapshots: [],
      rejectedSnapshots: [],
      roundsExecuted: 0,
      compactionEffort: compactionReasoning.effort,
      targetTokens,
      chunkTokenBudget,
      initialTokens,
      finalTokens: estimateMessagesTokens(normalizedInitial, input.calibrator),
      profile,
    }
  }

  // Partition leading static system messages from non-system conversation turns.
  const headSystem: LlmMessage[] = []
  const bodyMessages: LlmMessage[] = []
  let readingHead = true
  for (const msg of sanitizedInputMessages) {
    if (readingHead && msg.role === 'system') {
      headSystem.push(msg)
    } else {
      readingHead = false
      bodyMessages.push(msg)
    }
  }

  // Preserve recent tail turns while avoiding splitting an assistant tool-call from its tool result.
  let splitIndex = Math.max(0, bodyMessages.length - preserveRecentMessages)
  while (splitIndex > 0 && bodyMessages[splitIndex]?.role === 'tool') {
    splitIndex -= 1
  }

  let remainingCompactable = bodyMessages.slice(0, splitIndex)
  let recentTail = bodyMessages.slice(splitIndex)

  const committedSnapshots: CompactionSnapshot[] = []
  const rejectedSnapshots: OverflowRejectedSnapshot[] = []

  const buildWorkingMessages = (): LlmMessage[] => [
    ...headSystem,
    ...(committedSnapshots.length > 0 ? [formatCommittedSnapshotsMessage(committedSnapshots)] : []),
    ...remainingCompactable,
    ...recentTail,
  ]

  let roundsExecuted = 0
  let status: OverflowCompactionStatus = 'max-rounds-exhausted'
  const coverageComplete = () => !input.compactEntireSpan || remainingCompactable.length === 0

  for (let round = 1; round <= maxRounds; round += 1) {
    const currentMessages = buildWorkingMessages()
    const currentTokens = estimateMessagesTokens(currentMessages, input.calibrator)
    if (currentTokens <= targetTokens && coverageComplete()) {
      status = 'target-reached'
      break
    }

    // Select the next chunk to summarize.
    let mode: 'compactable' | 'consolidate-snapshots' | 'recent-fallback' = 'compactable'
    let chunk: readonly LlmMessage[] = []
    let takeCount = 0

    if (remainingCompactable.length > 0) {
      takeCount = selectNextChunk(remainingCompactable, chunkTokenBudget, input.calibrator)
      chunk = remainingCompactable.slice(0, takeCount)
    } else if (committedSnapshots.length > 1) {
      mode = 'consolidate-snapshots'
      chunk = [formatCommittedSnapshotsMessage(committedSnapshots)]
    } else if (recentTail.length > 1) {
      mode = 'recent-fallback'
      takeCount = selectNextChunk(recentTail.slice(0, -1), chunkTokenBudget, input.calibrator)
      chunk = recentTail.slice(0, takeCount)
    } else if (recentTail.length === 1) {
      mode = 'recent-fallback'
      takeCount = 1
      chunk = recentTail.slice(0, 1)
    } else {
      status = 'no-compactable-chunks'
      break
    }

    if (chunk.length === 0) {
      status = 'no-compactable-chunks'
      break
    }

    roundsExecuted = round
    const rawSnapshot = await input.summarizer({
      chunk,
      round,
      maxRounds,
      model: input.model,
      reasoningEffort: compactionReasoning.effort,
      reasoningWirePayload: compactionReasoning.wirePayload,
      targetTokens,
      chunkTokenBudget,
      previousSnapshots: [...committedSnapshots],
    })

    // M5 Snapshot Validator gate: NEVER commit an incomplete or malformed snapshot.
    const validation = validateSnapshot(rawSnapshot)
    if (!validation.valid) {
      rejectedSnapshots.push({
        round,
        errors: validation.errors,
      })
      status = 'snapshot-rejected'
      break
    }

    if (mode === 'compactable') {
      remainingCompactable = remainingCompactable.slice(takeCount)
      committedSnapshots.push(validation.snapshot)
    } else if (mode === 'consolidate-snapshots') {
      committedSnapshots.length = 0
      committedSnapshots.push(validation.snapshot)
    } else {
      recentTail = recentTail.slice(takeCount)
      committedSnapshots.push(validation.snapshot)
    }

    const postTokens = estimateMessagesTokens(buildWorkingMessages(), input.calibrator)
    if (postTokens <= targetTokens && coverageComplete()) {
      status = 'target-reached'
      break
    }
  }

  const finalWorking = committedSnapshots.length > 0 ? buildWorkingMessages() : sanitizedInputMessages
  const normalizedFinal = normalizeMessagesForModel(finalWorking, input.model).map(coerceNoDeveloperRole)
  const finalTokens = estimateMessagesTokens(normalizedFinal, input.calibrator)
  const reachedTarget = finalTokens <= targetTokens && coverageComplete()
  if (reachedTarget && status === 'max-rounds-exhausted') {
    status = 'target-reached'
  }

  return {
    status,
    compacted: committedSnapshots.length > 0,
    reachedTarget,
    shouldFailoverAccount: false,
    ...(errorDisposition !== undefined ? { errorDisposition } : {}),
    messages: normalizedFinal,
    snapshots: committedSnapshots,
    rejectedSnapshots,
    roundsExecuted,
    compactionEffort: compactionReasoning.effort,
    targetTokens,
    chunkTokenBudget,
    initialTokens,
    finalTokens,
    profile,
  }
}

/** Summarize a replay span in validated chunks while leaving its durable replacement to the caller. */
async function summarizeCompactionOverflow(
  input: {
    model: ModelDescriptor
    messages: readonly RequestMessage[]
    summarize(messages: readonly RequestMessage[], effort: CanonicalEffort): Promise<string>
  },
  calibrator: TokenCalibrator,
): Promise<string> {
  const replay = new Map<LlmMessage, RequestMessage>()
  for (const message of input.messages) replay.set(projectCanonicalMessage(message), message)
  const system = input.messages[0]?.role === 'system' ? input.messages[0] : undefined
  const result = await compactForOverflow({
    model: input.model, messages: [...replay.keys()], calibrator, compactEntireSpan: true,
    async summarizer({ chunk, reasoningEffort }) {
      const originals = chunk.map(message => {
        const original = replay.get(message)
        if (original !== undefined) return original
        // The helper may consolidate earlier validated snapshots into a synthetic text message.
        if (message.role !== 'system' || typeof message.content !== 'string') {
          throw new Error('Compaction could not preserve the replay span.')
        }
        return createUserMessage({ content: [{ type: 'text', text: message.content }], source: { kind: 'user' } })
      })
      const raw = await input.summarize(system === undefined ? originals : [system, ...originals], reasoningEffort)
      return JSON.parse(raw) as unknown
    },
  })
  if (result.status !== 'target-reached' || !result.compacted) {
    throw new Error('Compaction could not validate a smaller snapshot for the complete replay span.')
  }
  return result.snapshots.map(snapshot => JSON.stringify(snapshot)).join('\n')
}

/** Bind manual snapshot validation and overflow rescue to one runtime calibrator. */
export function createCompactionSnapshotPolicy(calibrator: TokenCalibrator) {
  return {
    normalize: normalizeCompactionSnapshot,
    compactOverflow: (input: Parameters<typeof summarizeCompactionOverflow>[0]) => summarizeCompactionOverflow(input, calibrator),
  }
}
