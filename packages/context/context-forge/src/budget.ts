/**
 * M2 Budget Planner — wraps `@tzs/core`'s `allocate()` for the five first-class context
 * categories (`system`, `history`, `memory`, `document`, `tool_result`), enforcing hard
 * minimum guarantees (cutting ceilings rather than floors when possible) and the hard
 * total input budget cap (`§9.3` step 1, `§9.4`).
 * @module @tzs/context-forge/budget
 */

import { assertTokenCount } from '@tzs/contracts'
import { allocate, type Allocation, type ContextCategory } from '@tzs/core'
import {
  BUDGET_CATEGORIES,
  ContextForgeError,
  type BudgetCategory,
} from './types.ts'

/** Min/max token rule for one budget category. */
export interface CategoryBudgetRule {
  readonly category: BudgetCategory
  /** Guaranteed floor tokens subject to total budget (`§9.4`). */
  readonly min: number
  /** Ceiling tokens this category may grow to after floors are paid. */
  readonly max: number
}

/** Input to {@link planBudget}. */
export interface BudgetPlanInput {
  /** Hard cap on total prompt input tokens (`§9.4`). */
  readonly totalBudget: number
  /**
   * Optional per-category rules in priority order.
   * When omitted, {@link createDefaultCategoryRules} supplies balanced defaults across all five
   * categories with `memory` treated as a first-class category.
   * Any omitted categories from the standard five receive `{ min: 0, max: 0 }`.
   */
  readonly categories?: readonly CategoryBudgetRule[]
}

/** Resolved token grant for one budget category. */
export interface CategoryGrant {
  readonly category: BudgetCategory
  readonly min: number
  readonly max: number
  /** Tokens actually granted to this category. */
  readonly allocated: number
  /** Tokens between `allocated` and `max` that were not granted. */
  readonly shortfall: number
  /** Tokens below `min` that could not be funded (non-zero only when `sum(min) > totalBudget`). */
  readonly minShortfall: number
  /** Whether the category's ceiling (`max`) was trimmed to fit the total budget. */
  readonly maxCut: boolean
}

/** Complete M2 budget allocation across all five categories. */
export interface BudgetPlan {
  readonly totalBudget: number
  /** Total tokens allocated across all categories; guaranteed `<= totalBudget`. */
  readonly totalAllocated: number
  /** True when the sum of requested category floors exceeded `totalBudget`. */
  readonly overflow: boolean
  /** Ordered category grants matching allocation priority order. */
  readonly grants: readonly CategoryGrant[]
  /** Fast lookup map by category. */
  readonly byCategory: Readonly<Record<BudgetCategory, CategoryGrant>>
}

const DEFAULT_MIN_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.1,
  history: 0.2,
  memory: 0.1,
  document: 0,
  tool_result: 0,
}

const DEFAULT_MAX_RATIOS: Readonly<Record<BudgetCategory, number>> = {
  system: 0.25,
  history: 0.5,
  memory: 0.25,
  document: 0.3,
  tool_result: 0.25,
}

/**
 * Create default min/max budget rules for all five context categories scaled to `totalBudget`.
 * @param totalBudget - Non-negative integer total token budget.
 * @returns Ordered rules for `system`, `history`, `memory`, `document`, and `tool_result`.
 */
export function createDefaultCategoryRules(totalBudget: number): readonly CategoryBudgetRule[] {
  try {
    assertTokenCount(totalBudget, 'totalBudget')
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : 'totalBudget must be a non-negative integer.',
      'INVALID_BUDGET',
      { cause: error },
    )
  }

  return BUDGET_CATEGORIES.map((category) => {
    const min = Math.floor(totalBudget * DEFAULT_MIN_RATIOS[category])
    const max = Math.max(min, Math.floor(totalBudget * DEFAULT_MAX_RATIOS[category]))
    return { category, min, max }
  })
}

function normalizeRules(input: BudgetPlanInput): readonly CategoryBudgetRule[] {
  if (input.categories === undefined) {
    return createDefaultCategoryRules(input.totalBudget)
  }

  const seen = new Set<BudgetCategory>()
  const normalized: CategoryBudgetRule[] = []

  for (const rule of input.categories) {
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
    try {
      assertTokenCount(rule.min, `${rule.category}.min`)
      assertTokenCount(rule.max, `${rule.category}.max`)
    } catch (error) {
      throw new ContextForgeError(
        error instanceof Error ? error.message : `Invalid bounds for category "${rule.category}".`,
        'INVALID_BUDGET',
        { cause: error },
      )
    }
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

  return normalized
}

/**
 * Plan per-category token budgets using `@tzs/core`'s {@link allocate}.
 *
 * Guarantees:
 * - When `sum(min) <= totalBudget`, every category receives at least its `min` floor; any
 *   budget pressure trims ceilings (`max`) rather than floors.
 * - When `sum(min) > totalBudget`, all ceilings above `min` are cut completely (`maxCut` is true
 *   for every category with `max > min`), floors are funded in priority order up to the hard cap
 *   `totalBudget`, `overflow` is `true`, and `totalAllocated <= totalBudget` always holds.
 * @param input - Total hard cap and optional category rules.
 * @returns The resolved {@link BudgetPlan}.
 */
export function planBudget(input: BudgetPlanInput): BudgetPlan {
  try {
    assertTokenCount(input.totalBudget, 'totalBudget')
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : 'totalBudget must be a non-negative integer.',
      'INVALID_BUDGET',
      { cause: error },
    )
  }

  const rules = normalizeRules(input)
  const coreCategories: readonly ContextCategory[] = rules.map(rule => ({
    id: rule.category,
    min: rule.min,
    max: rule.max,
  }))

  let allocation: Allocation
  try {
    allocation = allocate(input.totalBudget, coreCategories)
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : 'Failed to allocate context budget.',
      'INVALID_BUDGET',
      { cause: error },
    )
  }

  const grants: CategoryGrant[] = rules.map((rule, index) => {
    const coreGrant = allocation.grants[index]
    const allocated = coreGrant?.tokens ?? 0
    const shortfall = coreGrant?.shortfall ?? Math.max(0, rule.max - allocated)
    const minShortfall = Math.max(0, rule.min - allocated)
    return {
      category: rule.category,
      min: rule.min,
      max: rule.max,
      allocated,
      shortfall,
      minShortfall,
      maxCut: allocated < rule.max,
    }
  })

  const grantMap = new Map<BudgetCategory, CategoryGrant>(
    grants.map(grant => [grant.category, grant]),
  )

  const byCategory: Record<BudgetCategory, CategoryGrant> = {
    system: grantMap.get('system')!,
    history: grantMap.get('history')!,
    memory: grantMap.get('memory')!,
    document: grantMap.get('document')!,
    tool_result: grantMap.get('tool_result')!,
  }

  return {
    totalBudget: input.totalBudget,
    totalAllocated: allocation.total,
    overflow: allocation.overflow,
    grants,
    byCategory,
  }
}
