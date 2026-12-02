/**
 * ContextForge V2 end-to-end pipeline (`§9.3` step 1):
 * 1. M7 calibration corrects candidate token estimates;
 * 2. M2 allocates per-category budgets (`memory` as a first-class category);
 * 3. M3 ranks and deduplicates candidates;
 * 4. Truncates to per-category and total hard budgets;
 * 5. M1 records the full selection ledger entry (handling empty candidates cleanly per `§11.1`).
 *
 * Pure with respect to memory and session history: never emits `SessionEventMap` events,
 * never calls `appendPluginRecord`, and never mutates input candidates or memory stores.
 * @module @tzs/context-forge/pipeline
 */

import { assertTokenCount, newId, toUtcInstant, utcNow } from '@tzs/contracts'
import { planBudget, type BudgetPlan, type CategoryBudgetRule } from './budget.ts'
import {
  TokenCalibrator,
  detectContentProfile,
  estimateRawTokens,
} from './calibration.ts'
import {
  EMPTY_BUILD_NOTE,
  type DroppedCandidateRecord,
  type LedgerCandidateRecord,
  type SelectionLedger,
  type SelectionLedgerEntry,
} from './ledger.ts'
import {
  deduplicateRanked,
  rankCandidates,
  validateCandidate,
  type RankOptions,
  type RankerWeights,
  type ScoreBreakdown,
} from './ranker.ts'
import {
  ContextForgeError,
  resolveCandidateCategory,
  type BudgetCategory,
  type CandidateSource,
  type ContentProfile,
  type ContextCandidate,
} from './types.ts'

/** Strategy configuration controlling one context build. */
export interface ContextBuildConfig {
  /** Hard cap on total prompt input tokens (`§9.4`). */
  readonly totalBudget: number
  /** Optional per-category min/max budget rules (`system`, `history`, `memory`, `document`, `tool_result`). */
  readonly categories?: readonly CategoryBudgetRule[]
  /** Optional linear weights for M3 ranking. */
  readonly rankerWeights?: RankerWeights
  /** Optional per-source normalized base weights in `[0, 1]` for M3 ranking. */
  readonly sourceWeights?: Partial<Readonly<Record<CandidateSource, number>>>
  /** Optional recency half-life in milliseconds for M3 timestamp scoring. */
  readonly recencyHalfLifeMs?: number
  /**
   * Minimum normalized score in `[0, 1]` required for inclusion.
   * Candidates scoring strictly below `minScore` are dropped with reason `'low-score'`.
   * Defaults to `0`.
   */
  readonly minScore?: number
}

/** Input to {@link buildContext}. */
export interface BuildContextInput {
  /** Session identifier recorded in the M1 selection ledger. */
  readonly sessionId: string
  /** Heterogeneous candidates competing for prompt space. */
  readonly candidates: readonly ContextCandidate[]
  /** Budget and ranking strategy configuration. */
  readonly config: ContextBuildConfig
  /** Optional M7 token calibrator; defaults to an uncalibrated `1.0` factor calibrator. */
  readonly calibrator?: TokenCalibrator
  /** Optional M1 selection ledger; when supplied, the build entry is persisted automatically. */
  readonly ledger?: SelectionLedger
  /** Optional explicit build ID; defaults to a UUID v4. */
  readonly buildId?: string
  /** Optional explicit ISO 8601 UTC timestamp; defaults to current UTC instant. */
  readonly at?: string
  /** Optional reference epoch milliseconds for M3 recency calculation. */
  readonly nowMs?: number
}

/** One candidate selected for inclusion in the final prompt. */
export interface SelectedCandidate {
  readonly candidate: ContextCandidate
  readonly category: BudgetCategory
  readonly contentProfile: ContentProfile
  readonly rawTokens: number
  readonly calibratedTokens: number
  readonly score: number
  readonly breakdown: ScoreBreakdown
}

/** Complete output of {@link buildContext}. */
export interface BuildContextResult {
  readonly buildId: string
  readonly sessionId: string
  readonly at: string
  readonly selected: readonly SelectedCandidate[]
  readonly dropped: readonly DroppedCandidateRecord[]
  readonly budgetPlan: BudgetPlan
  /** Total calibrated tokens across all selected candidates; guaranteed `<= config.totalBudget`. */
  readonly totalTokens: number
  /** Effective calibration factor applied across candidates in this build. */
  readonly calibrationFactor: number
  /** Full M1 selection ledger entry (also persisted if `input.ledger` was supplied). */
  readonly ledgerEntry: SelectionLedgerEntry
}

interface CalibratedCandidateInfo {
  readonly candidate: ContextCandidate
  readonly category: BudgetCategory
  readonly contentProfile: ContentProfile
  readonly rawTokens: number
  readonly calibratedTokens: number
  readonly factor: number
}

function safeCategory(candidate: ContextCandidate): BudgetCategory {
  if (
    candidate.category === 'system'
    || candidate.category === 'history'
    || candidate.category === 'memory'
    || candidate.category === 'document'
    || candidate.category === 'tool_result'
  ) {
    return candidate.category
  }
  switch (candidate.source) {
    case 'message':
      return 'history'
    case 'memory':
      return 'memory'
    case 'document':
      return 'document'
    case 'tool_result':
      return 'tool_result'
    default:
      return 'history'
  }
}

/**
 * Execute the full ContextForge V2 pipeline in the exact `§9.3` step 1 order:
 * M7 calibration -> M2 budget allocation -> M3 ranking & deduplication -> budget truncation -> M1 ledger.
 *
 * Empty candidate lists succeed cleanly without errors and record a ledger entry annotated with
 * `'no-candidates'` (`§11.1`).
 * @param input - Session context, candidate set, build config, and optional calibrator/ledger.
 * @returns Selected candidates, dropped candidates with English reasons, budget plan, and ledger entry.
 */
export function buildContext(input: BuildContextInput): BuildContextResult {
  if (typeof input.sessionId !== 'string' || input.sessionId.trim().length === 0) {
    throw new ContextForgeError('sessionId must be a non-empty string.', 'INVALID_CONFIG')
  }

  try {
    assertTokenCount(input.config.totalBudget, 'config.totalBudget')
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : 'config.totalBudget must be a non-negative integer.',
      'INVALID_CONFIG',
      { cause: error },
    )
  }

  const minScore = input.config.minScore ?? 0
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    throw new ContextForgeError(
      `config.minScore must be a finite number in [0, 1]; got ${String(minScore)}.`,
      'INVALID_CONFIG',
    )
  }

  const buildId = input.buildId ?? newId()
  if (buildId.trim().length === 0) {
    throw new ContextForgeError('buildId must be a non-empty string.', 'INVALID_CONFIG')
  }

  let at: string
  try {
    at = input.at !== undefined ? toUtcInstant(input.at) : utcNow()
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : 'at must be a valid ISO 8601 instant with timezone.',
      'INVALID_CONFIG',
      { cause: error },
    )
  }

  const calibrator = input.calibrator ?? new TokenCalibrator()

  // Step 1 (M7): Validate candidates and calibrate raw token estimates.
  const validCandidates: ContextCandidate[] = []
  const calibratedById = new Map<string, CalibratedCandidateInfo>()
  const dropped: DroppedCandidateRecord[] = []
  const invalidLedgerRecords: LedgerCandidateRecord[] = []

  let weightedFactorNumerator = 0
  let weightedFactorDenominator = 0

  for (const candidate of input.candidates) {
    const validationErrors = validateCandidate(candidate)
    if (validationErrors.length > 0) {
      const category = safeCategory(candidate)
      const safeId = typeof candidate.id === 'string' && candidate.id.trim().length > 0
        ? candidate.id
        : '(missing-id)'
      const safeSource: CandidateSource =
        candidate.source === 'message'
        || candidate.source === 'memory'
        || candidate.source === 'document'
        || candidate.source === 'tool_result'
          ? candidate.source
          : 'message'
      dropped.push({
        id: safeId,
        category,
        reason: 'invalid',
        detail: `Invalid candidate: ${validationErrors.join(' ')}`,
        score: 0,
        calibratedTokens: 0,
      })
      invalidLedgerRecords.push({
        id: safeId,
        source: safeSource,
        category,
        rawTokens: 0,
        calibratedTokens: 0,
        score: 0,
        breakdown: null,
      })
      continue
    }

    const category = resolveCandidateCategory(candidate)
    const contentProfile = candidate.contentProfile ?? detectContentProfile(candidate.content)
    const rawTokens = candidate.tokenCount ?? estimateRawTokens(candidate.content)
    const factor = calibrator.getFactor(contentProfile)
    const calibratedTokens = calibrator.calibrateEstimate(rawTokens, contentProfile)

    weightedFactorNumerator += rawTokens * factor
    weightedFactorDenominator += rawTokens

    validCandidates.push(candidate)
    calibratedById.set(candidate.id, {
      candidate,
      category,
      contentProfile,
      rawTokens,
      calibratedTokens,
      factor,
    })
  }

  const calibrationFactor = weightedFactorDenominator > 0
    ? weightedFactorNumerator / weightedFactorDenominator
    : calibrator.getFactor('ascii')

  // Step 2 (M2): Allocate per-category min/max budgets (memory as a first-class category).
  const budgetPlan = planBudget(
    input.config.categories !== undefined
      ? { totalBudget: input.config.totalBudget, categories: input.config.categories }
      : { totalBudget: input.config.totalBudget },
  )

  // Step 3 (M3): Rank valid candidates and deduplicate keeping highest-scoring winners.
  const rankOptions: RankOptions = {
    ...(input.config.rankerWeights !== undefined ? { weights: input.config.rankerWeights } : {}),
    ...(input.config.sourceWeights !== undefined ? { sourceWeights: input.config.sourceWeights } : {}),
    ...(input.config.recencyHalfLifeMs !== undefined ? { recencyHalfLifeMs: input.config.recencyHalfLifeMs } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  }

  const ranked = rankCandidates(validCandidates, rankOptions)
  const { unique, duplicates } = deduplicateRanked(ranked)

  for (const dup of duplicates) {
    const info = calibratedById.get(dup.ranked.candidate.id)
    dropped.push({
      id: dup.ranked.candidate.id,
      category: dup.ranked.category,
      reason: 'duplicate',
      detail: `Duplicate of higher-ranked candidate "${dup.duplicateOf}".`,
      score: dup.ranked.score,
      calibratedTokens: info?.calibratedTokens ?? 0,
    })
  }

  // Step 4: Filter by minScore and truncate strictly to per-category grants & total hard cap.
  const usedByCategory: Record<BudgetCategory, number> = {
    system: 0,
    history: 0,
    memory: 0,
    document: 0,
    tool_result: 0,
  }
  let totalTokens = 0
  const selected: SelectedCandidate[] = []

  const required = unique.filter(item => item.candidate.required === true)
  const optional = unique.filter(item => item.candidate.required !== true)
  for (const item of [...required, ...optional]) {
    const info = calibratedById.get(item.candidate.id)
    const calibratedTokens = info?.calibratedTokens ?? 0
    const rawTokens = info?.rawTokens ?? 0
    const contentProfile = info?.contentProfile ?? 'ascii'

    if (item.score < minScore) {
      dropped.push({
        id: item.candidate.id,
        category: item.category,
        reason: 'low-score',
        detail: `Score ${item.score.toFixed(4)} is below minimum threshold ${minScore.toFixed(4)}.`,
        score: item.score,
        calibratedTokens,
      })
      continue
    }

    const categoryGrant = budgetPlan.byCategory[item.category].allocated
    const categoryUsed = usedByCategory[item.category]
    const categoryRemaining = categoryGrant - categoryUsed
    const totalRemaining = input.config.totalBudget - totalTokens

    if (calibratedTokens > categoryRemaining) {
      dropped.push({
        id: item.candidate.id,
        category: item.category,
        reason: 'budget-exceeded',
        detail: `Category "${item.category}" budget exceeded: requires ${String(calibratedTokens)} tokens with ${String(categoryRemaining)} remaining of ${String(categoryGrant)}.`,
        score: item.score,
        calibratedTokens,
      })
      continue
    }

    if (calibratedTokens > totalRemaining) {
      dropped.push({
        id: item.candidate.id,
        category: item.category,
        reason: 'budget-exceeded',
        detail: `Total input budget exceeded: requires ${String(calibratedTokens)} tokens with ${String(totalRemaining)} remaining of ${String(input.config.totalBudget)}.`,
        score: item.score,
        calibratedTokens,
      })
      continue
    }

    usedByCategory[item.category] = categoryUsed + calibratedTokens
    totalTokens += calibratedTokens
    selected.push({
      candidate: item.candidate,
      category: item.category,
      contentProfile,
      rawTokens,
      calibratedTokens,
      score: item.score,
      breakdown: item.breakdown,
    })
  }

  // Step 5 (M1): Construct and persist the complete selection ledger entry.
  const ledgerCandidates: LedgerCandidateRecord[] = [
    ...ranked.map((item) => {
      const info = calibratedById.get(item.candidate.id)
      return {
        id: item.candidate.id,
        source: item.candidate.source,
        category: item.category,
        rawTokens: info?.rawTokens ?? 0,
        calibratedTokens: info?.calibratedTokens ?? 0,
        score: item.score,
        breakdown: item.breakdown,
      }
    }),
    ...invalidLedgerRecords,
  ]

  const ledgerEntry: SelectionLedgerEntry = {
    buildId,
    sessionId: input.sessionId,
    at,
    totalBudget: input.config.totalBudget,
    calibrationFactor,
    candidates: ledgerCandidates,
    selectedIds: selected.map(item => item.candidate.id),
    dropped,
    grants: budgetPlan.grants,
    note: input.candidates.length === 0 ? EMPTY_BUILD_NOTE : null,
  }

  if (input.ledger !== undefined) {
    input.ledger.record(ledgerEntry)
  }

  return {
    buildId,
    sessionId: input.sessionId,
    at,
    selected,
    dropped,
    budgetPlan,
    totalTokens,
    calibrationFactor,
    ledgerEntry,
  }
}
