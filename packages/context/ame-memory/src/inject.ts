/**
 * AME S6 runtime context injection selector.
 *
 * Selects deduplicated active and conflicted memory snippets within a token budget for
 * runtime context injection (`ctx.systemPrompt.context()`). Never mutates `AGENTS.md` or
 * any workspace instruction file.
 * @module @tzs/ame-memory/inject
 */

import { ApiError, MAX_PAGE_LIMIT, normalizeText } from '@tzs/contracts'
import type { EvidenceRef, MemoryStatus, MemoryType } from './operations.ts'
import type { MemorySearchable } from './search.ts'

/** Options accepted by {@link selectForContext}. */
export interface SelectForContextOptions {
  /** Query text used to retrieve relevant cross-session memories. */
  readonly q: string
  /** Optional SQL hard scope filter. */
  readonly scope?: string
  readonly scopes?: readonly string[]
  /** Hard token budget ceiling for the selected snippets. */
  readonly maxTokens: number
  /** Opt-in / opt-out toggle; returns `[]` immediately when `false`. */
  readonly enabled: boolean
  /** Optional upper bound on candidate rows scanned (defaults to `MAX_PAGE_LIMIT`). */
  readonly limit?: number
  /** Optional token estimator (e.g., context-forge M7 calibrated estimator). */
  readonly tokenEstimator?: (text: string, evidenceRefs: readonly EvidenceRef[]) => number
  /**
   * Whether the caller records access heat for the selected memories (default `true` when called
   * through {@link AmeMemoryStore.selectForContext}). Set `false` for read-only previews.
   */
  readonly trackAccess?: boolean
}

/** One deduplicated, budget-fitted memory snippet ready for runtime context injection. */
export interface ContextMemorySnippet {
  readonly memoryId: string
  readonly type: MemoryType
  readonly status: Exclude<MemoryStatus, 'archived'>
  readonly excerpt: string
  /** Formatted runtime context line carrying status/version metadata. */
  readonly text: string
  readonly estimatedTokens: number
  readonly version: number
  readonly evidenceRefs: readonly EvidenceRef[]
}

/**
 * Default token estimator using the standard `ceil(chars / 4)` heuristic.
 * @param text - snippet text to estimate.
 * @returns positive integer token estimate.
 */
export function defaultTokenEstimator(text: string): number {
  if (text.length === 0) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

/**
 * Format a memory hit as a runtime context line. Conflicted entries are flagged explicitly
 * so the model never treats disputed memories as settled facts.
 * @param memoryId - memory identifier.
 * @param type - memory category.
 * @param status - active or conflicted status.
 * @param version - current version number.
 * @param excerpt - memory excerpt.
 * @returns formatted English-tagged context snippet.
 */
export function formatContextSnippet(
  memoryId: string,
  type: MemoryType,
  status: Exclude<MemoryStatus, 'archived'>,
  version: number,
  excerpt: string,
): string {
  const conflictTag = status === 'conflicted' ? ' CONFLICTED' : ''
  return `[memory:${memoryId} v${String(version)} ${type}${conflictTag}] ${excerpt}`
}

/**
 * Select deduplicated active and conflicted memory snippets fitting within `maxTokens` (S6).
 * @param store - searchable memory store.
 * @param options - query, scope, budget, opt-out toggle, and optional token estimator.
 * @returns ordered snippets whose combined estimated tokens never exceed `maxTokens`.
 */
export function selectForContext(
  store: MemorySearchable,
  options: SelectForContextOptions,
): ContextMemorySnippet[] {
  if (!options.enabled) return []

  if (!Number.isInteger(options.maxTokens) || options.maxTokens < 0) {
    throw new ApiError('invalid-params', 'maxTokens must be a non-negative integer', {
      field: 'maxTokens',
    })
  }
  if (options.maxTokens === 0) return []

  const trimmedQuery = normalizeText(options.q).trim()
  if (trimmedQuery.length === 0) return []

  const estimator = options.tokenEstimator ?? defaultTokenEstimator
  const scanLimit = options.limit ?? MAX_PAGE_LIMIT
  const page = store.search({
    q: trimmedQuery,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
    limit: scanLimit,
  })

  const selected: ContextMemorySnippet[] = []
  const seenIds = new Set<string>()
  const seenExcerpts = new Set<string>()
  let usedTokens = 0

  for (const item of page.items) {
    if (item.status === 'archived') continue
    if (seenIds.has(item.memoryId)) continue

    const canonicalExcerpt = normalizeText(item.excerpt).trim().toLowerCase()
    if (seenExcerpts.has(canonicalExcerpt)) continue

    const status = item.status as Exclude<MemoryStatus, 'archived'>
    const type = item.type as MemoryType
    const text = formatContextSnippet(item.memoryId, type, status, item.version, item.excerpt)
    const rawEstimate = estimator(text, item.evidenceRefs)
    if (!Number.isFinite(rawEstimate) || rawEstimate < 0) {
      throw new ApiError('invalid-params', 'tokenEstimator must return a finite non-negative number', {
        field: 'tokenEstimator',
      })
    }
    const estimatedTokens = Math.ceil(rawEstimate)
    if (usedTokens + estimatedTokens > options.maxTokens) continue

    seenIds.add(item.memoryId)
    seenExcerpts.add(canonicalExcerpt)
    usedTokens += estimatedTokens

    selected.push({
      memoryId: item.memoryId,
      type,
      status,
      excerpt: item.excerpt,
      text,
      estimatedTokens,
      version: item.version,
      evidenceRefs: item.evidenceRefs,
    })
  }

  return selected
}
