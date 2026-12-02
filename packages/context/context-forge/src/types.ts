/**
 * Shared ContextForge V2 domain types, constants, and error class.
 * @module @tzs/context-forge/types
 */

import { TzsError } from '@tzs/error'

/** Stable machine-routable error codes emitted by ContextForge. */
export type ContextForgeErrorCode =
  | 'INVALID_BUDGET'
  | 'INVALID_CALIBRATION'
  | 'INVALID_CANDIDATE'
  | 'INVALID_CONFIG'
  | 'INVALID_SNAPSHOT'
  | 'LEDGER_ERROR'

/**
 * Error raised when a ContextForge input, budget rule, snapshot, calibration sample,
 * or ledger write violates contract invariants.
 */
export class ContextForgeError extends TzsError {
  /** Stable machine-routable failure class for ContextForge operations. */
  declare readonly code: ContextForgeErrorCode
}

/** First-class budget categories in default priority order (`09 §2`, `§9.3` step 1). */
export const BUDGET_CATEGORIES = ['system', 'history', 'memory', 'document', 'tool_result'] as const

/** One budget category competing for prompt tokens. */
export type BudgetCategory = (typeof BUDGET_CATEGORIES)[number]

/** Heterogeneous candidate sources ranked by M3. */
export const CANDIDATE_SOURCES = ['message', 'memory', 'document', 'tool_result'] as const

/** One candidate source kind. */
export type CandidateSource = (typeof CANDIDATE_SOURCES)[number]

/** Content profiles tracked by M7 token calibration. */
export const CONTENT_PROFILES = ['ascii', 'cjk', 'json'] as const

/** One content profile for token calibration. */
export type ContentProfile = (typeof CONTENT_PROFILES)[number]

/** Standard drop reasons persisted in the M1 selection ledger. */
export const DROP_REASONS = ['budget-exceeded', 'duplicate', 'low-score', 'invalid'] as const

/** Reason a candidate was excluded from the final context build. */
export type DropReason = (typeof DROP_REASONS)[number]

/**
 * A single heterogeneous candidate competing for inclusion in one context build.
 * Candidates are treated as immutable inputs; ContextForge never mutates them.
 */
export interface ContextCandidate {
  /** Stable unique identifier within a build; also used as deterministic tie-breaker. */
  readonly id: string
  /** Source kind of the candidate. */
  readonly source: CandidateSource
  /**
   * Optional explicit budget category. When omitted, maps `message` -> `history`,
   * `memory` -> `memory`, `document` -> `document`, and `tool_result` -> `tool_result`.
   */
  readonly category?: BudgetCategory
  /** Text content of the candidate. */
  readonly content: string
  /** Optional pre-calibration token estimate; defaults to M7 `chars / 4` heuristic. */
  readonly tokenCount?: number
  /** Optional content profile for M7 calibration; auto-detected when omitted. */
  readonly contentProfile?: ContentProfile
  /** Optional ISO 8601 UTC timestamp or epoch ms used to compute recency. */
  readonly timestamp?: string | number
  /** Optional pre-computed recency signal in `[0, 1]` (takes precedence over `timestamp`). */
  readonly recency?: number
  /** Optional relevance score (already in `[0, 1]` or raw non-negative retrieval score). */
  readonly relevance?: number
  /** Optional priority signal in `[0, 1]`. */
  readonly priority?: number
  /** Select before optional candidates competing for the same category grant. */
  readonly required?: boolean
  /** Optional explicit deduplication key; defaults to normalized content hash. */
  readonly dedupeKey?: string
  /** Optional opaque metadata preserved alongside the candidate. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Resolve the budget category for a candidate based on its explicit `category` or `source`.
 * @param candidate - Candidate whose budget category should be resolved.
 * @returns The owning budget category.
 */
export function resolveCandidateCategory(candidate: Pick<ContextCandidate, 'source' | 'category'>): BudgetCategory {
  if (candidate.category !== undefined) return candidate.category
  switch (candidate.source) {
    case 'message':
      return 'history'
    case 'memory':
      return 'memory'
    case 'document':
      return 'document'
    case 'tool_result':
      return 'tool_result'
  }
}
