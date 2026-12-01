/**
 * M3 Multi-Source Ranker — pure, explainable linear model normalizing heterogeneous
 * candidates (`message | memory | document | tool_result`) into `[0, 1]` across `recency`,
 * `relevance`, `priority`, and `sourceWeight`, with deterministic `id` tie-breaking and
 * content-hash deduplication (`09 §2`).
 * @module @tzs/context-forge/ranker
 */

import { createHash } from 'node:crypto'
import { assertTokenCount, normalizeText } from '@tzs/contracts'
import {
  BUDGET_CATEGORIES,
  CANDIDATE_SOURCES,
  ContextForgeError,
  resolveCandidateCategory,
  type BudgetCategory,
  type CandidateSource,
  type ContextCandidate,
} from './types.ts'

/** Linear combination weights across the four M3 scoring dimensions. */
export interface RankerWeights {
  readonly recency: number
  readonly relevance: number
  readonly priority: number
  readonly sourceWeight: number
}

/** Normalized per-dimension factor values in `[0, 1]`. */
export interface ScoreFactors {
  readonly recency: number
  readonly relevance: number
  readonly priority: number
  readonly sourceWeight: number
}

/** Full explainable breakdown for a candidate's final score. */
export interface ScoreBreakdown {
  /** Normalized `[0, 1]` input factors. */
  readonly factors: ScoreFactors
  /** Normalized weights summing to `1`. */
  readonly weights: RankerWeights
  /** Weighted contribution (`weights[k] * factors[k]`) of each dimension. */
  readonly contributions: ScoreFactors
}

/** One candidate enriched with its resolved category, normalized score, breakdown, and dedupe key. */
export interface RankedCandidate {
  readonly candidate: ContextCandidate
  readonly category: BudgetCategory
  readonly score: number
  readonly breakdown: ScoreBreakdown
  readonly dedupeKey: string
}

/** A duplicate candidate eliminated in favor of a higher-ranked winner. */
export interface DuplicateCandidate {
  readonly ranked: RankedCandidate
  readonly duplicateOf: string
}

/** Output of {@link deduplicateRanked}. */
export interface DeduplicationResult {
  readonly unique: readonly RankedCandidate[]
  readonly duplicates: readonly DuplicateCandidate[]
}

/** Pure options controlling M3 scoring. */
export interface RankOptions {
  /** Non-negative linear model weights (normalized internally so they sum to `1`). */
  readonly weights?: RankerWeights
  /** Per-source base weights in `[0, 1]`. */
  readonly sourceWeights?: Partial<Readonly<Record<CandidateSource, number>>>
  /** Exponential decay half-life in milliseconds for timestamp-derived recency (default 1 hour). */
  readonly recencyHalfLifeMs?: number
  /**
   * Reference epoch milliseconds for recency calculation.
   * When omitted, defaults to the maximum candidate timestamp in the batch so ranking remains
   * a 100% pure function of its inputs.
   */
  readonly nowMs?: number
}

/** Default linear weights summing to `1.0`. */
export const DEFAULT_RANKER_WEIGHTS: RankerWeights = {
  recency: 0.25,
  relevance: 0.4,
  priority: 0.2,
  sourceWeight: 0.15,
}

/** Default per-source normalized weights in `[0, 1]`. */
export const DEFAULT_SOURCE_WEIGHTS: Readonly<Record<CandidateSource, number>> = {
  message: 0.7,
  memory: 0.8,
  document: 0.65,
  tool_result: 0.6,
}

/** Default recency half-life (1 hour in milliseconds). */
export const DEFAULT_RECENCY_HALF_LIFE_MS = 3_600_000

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function parseTimestampMs(timestamp: string | number | undefined): number | undefined {
  if (timestamp === undefined) return undefined
  if (typeof timestamp === 'number') {
    return Number.isFinite(timestamp) ? timestamp : undefined
  }
  const parsed = Date.parse(timestamp)
  return Number.isFinite(parsed) ? parsed : undefined
}

function normalizeWeights(weights: RankerWeights): RankerWeights {
  const entries = [
    ['recency', weights.recency],
    ['relevance', weights.relevance],
    ['priority', weights.priority],
    ['sourceWeight', weights.sourceWeight],
  ] as const

  let sum = 0
  for (const [name, value] of entries) {
    if (!Number.isFinite(value) || value < 0) {
      throw new ContextForgeError(
        `Ranker weight "${name}" must be a non-negative finite number; got ${String(value)}.`,
        'INVALID_CONFIG',
      )
    }
    sum += value
  }
  if (sum <= 0) {
    throw new ContextForgeError(
      'Sum of ranker weights must be strictly greater than zero.',
      'INVALID_CONFIG',
    )
  }

  return {
    recency: weights.recency / sum,
    relevance: weights.relevance / sum,
    priority: weights.priority / sum,
    sourceWeight: weights.sourceWeight / sum,
  }
}

function resolveSourceWeights(
  overrides?: Partial<Readonly<Record<CandidateSource, number>>>,
): Readonly<Record<CandidateSource, number>> {
  const merged: Record<CandidateSource, number> = {
    message: overrides?.message ?? DEFAULT_SOURCE_WEIGHTS.message,
    memory: overrides?.memory ?? DEFAULT_SOURCE_WEIGHTS.memory,
    document: overrides?.document ?? DEFAULT_SOURCE_WEIGHTS.document,
    tool_result: overrides?.tool_result ?? DEFAULT_SOURCE_WEIGHTS.tool_result,
  }

  for (const source of CANDIDATE_SOURCES) {
    const weight = merged[source]
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
      throw new ContextForgeError(
        `Source weight for "${source}" must be a finite number in [0, 1]; got ${String(weight)}.`,
        'INVALID_CONFIG',
      )
    }
  }

  return merged
}

/**
 * Validate a single candidate before calibration and ranking.
 * Returns an empty array for valid candidates or English error strings for invalid fields.
 * @param candidate - Candidate to inspect.
 * @returns List of validation errors (empty when valid).
 */
export function validateCandidate(candidate: ContextCandidate): readonly string[] {
  const errors: string[] = []
  if (typeof candidate.id !== 'string' || normalizeText(candidate.id).trim().length === 0) {
    errors.push('Candidate id must be a non-empty string.')
  }
  if (!(CANDIDATE_SOURCES as readonly string[]).includes(candidate.source)) {
    errors.push(`Candidate source "${String(candidate.source)}" is not supported.`)
  }
  if (
    candidate.category !== undefined
    && !(BUDGET_CATEGORIES as readonly string[]).includes(candidate.category)
  ) {
    errors.push(`Candidate category "${String(candidate.category)}" is not supported.`)
  }
  if (typeof candidate.content !== 'string' || normalizeText(candidate.content).trim().length === 0) {
    errors.push('Candidate content must be a non-empty string.')
  }
  if (candidate.tokenCount !== undefined) {
    try {
      assertTokenCount(candidate.tokenCount, 'tokenCount')
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Candidate tokenCount must be a non-negative integer.')
    }
  }
  if (candidate.recency !== undefined && !Number.isFinite(candidate.recency)) {
    errors.push('Candidate recency must be a finite number.')
  }
  if (candidate.relevance !== undefined && !Number.isFinite(candidate.relevance)) {
    errors.push('Candidate relevance must be a finite number.')
  }
  if (candidate.priority !== undefined && !Number.isFinite(candidate.priority)) {
    errors.push('Candidate priority must be a finite number.')
  }
  if (candidate.timestamp !== undefined && parseTimestampMs(candidate.timestamp) === undefined) {
    errors.push('Candidate timestamp must be a valid ISO 8601 instant or finite epoch milliseconds.')
  }
  return errors
}

/**
 * Compute the deterministic deduplication key for a candidate.
 * Uses the caller-supplied `dedupeKey` when non-empty; otherwise hashes the NFC-normalized,
 * trimmed text content with SHA-256.
 * @param candidate - Candidate whose key should be derived.
 * @returns Stable deduplication key string.
 */
export function computeDedupeKey(candidate: Pick<ContextCandidate, 'content' | 'dedupeKey'>): string {
  if (candidate.dedupeKey !== undefined) {
    const trimmed = normalizeText(candidate.dedupeKey).trim()
    if (trimmed.length > 0) return `key:${trimmed}`
  }
  const normalized = normalizeText(candidate.content).trim()
  const digest = createHash('sha256').update(normalized).digest('hex')
  return `sha256:${digest}`
}

/**
 * Rank heterogeneous context candidates using a pure explainable linear model.
 *
 * Every factor (`recency`, `relevance`, `priority`, `sourceWeight`) is normalized into `[0, 1]`,
 * combined with normalized weights summing to `1`, and sorted descending by `score` with ties
 * broken deterministically by `id` ascending (code-unit order).
 * @param candidates - Heterogeneous candidates to rank (never mutated).
 * @param options - Optional weights, per-source weights, half-life, and reference clock.
 * @returns Deterministically ordered list of {@link RankedCandidate}.
 */
export function rankCandidates(
  candidates: readonly ContextCandidate[],
  options: RankOptions = {},
): readonly RankedCandidate[] {
  const weights = normalizeWeights(options.weights ?? DEFAULT_RANKER_WEIGHTS)
  const sourceWeights = resolveSourceWeights(options.sourceWeights)
  const halfLifeMs = options.recencyHalfLifeMs ?? DEFAULT_RECENCY_HALF_LIFE_MS

  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) {
    throw new ContextForgeError(
      `recencyHalfLifeMs must be a positive finite number; got ${String(halfLifeMs)}.`,
      'INVALID_CONFIG',
    )
  }
  if (options.nowMs !== undefined && !Number.isFinite(options.nowMs)) {
    throw new ContextForgeError(
      `nowMs must be a finite epoch millisecond timestamp; got ${String(options.nowMs)}.`,
      'INVALID_CONFIG',
    )
  }

  if (candidates.length === 0) return []

  // Determine pure reference clock from explicit `nowMs` or maximum candidate timestamp.
  let referenceNowMs = options.nowMs
  if (referenceNowMs === undefined) {
    for (const candidate of candidates) {
      const ts = parseTimestampMs(candidate.timestamp)
      if (ts !== undefined && (referenceNowMs === undefined || ts > referenceNowMs)) {
        referenceNowMs = ts
      }
    }
  }

  // If any candidate supplies a raw retrieval score > 1 (e.g., BM25), scale all positive
  // relevance values linearly into [0, 1] using the batch maximum.
  let maxRawRelevance = 0
  for (const candidate of candidates) {
    if (candidate.relevance !== undefined && Number.isFinite(candidate.relevance) && candidate.relevance > maxRawRelevance) {
      maxRawRelevance = candidate.relevance
    }
  }
  const relevanceScale = maxRawRelevance > 1 ? maxRawRelevance : 1

  const ranked: RankedCandidate[] = candidates.map((candidate) => {
    const category = resolveCandidateCategory(candidate)

    let recency = 0
    if (candidate.recency !== undefined) {
      recency = clampUnit(candidate.recency)
    } else {
      const ts = parseTimestampMs(candidate.timestamp)
      if (ts !== undefined && referenceNowMs !== undefined) {
        const ageMs = Math.max(0, referenceNowMs - ts)
        recency = clampUnit(Math.exp(-Math.LN2 * (ageMs / halfLifeMs)))
      }
    }

    const relevance = candidate.relevance !== undefined
      ? clampUnit(Math.max(0, candidate.relevance) / relevanceScale)
      : 0

    const priority = candidate.priority !== undefined ? clampUnit(candidate.priority) : 0
    const sourceWeight = sourceWeights[candidate.source]

    const factors: ScoreFactors = { recency, relevance, priority, sourceWeight }
    const contributions: ScoreFactors = {
      recency: weights.recency * recency,
      relevance: weights.relevance * relevance,
      priority: weights.priority * priority,
      sourceWeight: weights.sourceWeight * sourceWeight,
    }

    const score = clampUnit(
      contributions.recency
        + contributions.relevance
        + contributions.priority
        + contributions.sourceWeight,
    )

    return {
      candidate,
      category,
      score,
      breakdown: { factors, weights, contributions },
      dedupeKey: computeDedupeKey(candidate),
    }
  })

  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    if (left.candidate.id < right.candidate.id) return -1
    if (left.candidate.id > right.candidate.id) return 1
    return 0
  })

  return ranked
}

/**
 * Deduplicate an already-ranked candidate list, retaining the highest-ranked occurrence of each
 * deduplication key and reporting all subsequent duplicates with the winning candidate's ID.
 * @param ranked - Ranked candidates in descending score order.
 * @returns Unique winners and eliminated duplicates.
 */
export function deduplicateRanked(ranked: readonly RankedCandidate[]): DeduplicationResult {
  const winners = new Map<string, string>()
  const unique: RankedCandidate[] = []
  const duplicates: DuplicateCandidate[] = []

  for (const item of ranked) {
    const existingWinnerId = winners.get(item.dedupeKey)
    if (existingWinnerId !== undefined) {
      duplicates.push({ ranked: item, duplicateOf: existingWinnerId })
      continue
    }
    winners.set(item.dedupeKey, item.candidate.id)
    unique.push(item)
  }

  return { unique, duplicates }
}
