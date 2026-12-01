/**
 * `§9.3` step 3 and `§9.4` — cost of a run, and whether it fits the budget.
 *
 * Three rules that are easy to get wrong and expensive to get wrong together. A missing unit
 * price is `null`, never zero, because a free-looking run is worse than an unknown one. Rounding
 * happens only when a number is stored for display; a comparison against a budget uses the
 * unrounded value, because a run that is a ten-thousandth of a cent over its budget is over it.
 * And a total past `Number.MAX_SAFE_INTEGER` is refused rather than stored as a number that no
 * longer counts the tokens it claims to.
 * @module @tzs/core/cost
 */

import { COST_STORED_DIGITS, assertTokenCount, roundHalfUp } from '@tzs/contracts'

/** What one provider call consumed, as the usage record reports it. */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  /**
   * The price per token in USD, or `null` when the installation has none for this route. `null`
   * propagates: the run's cost is unknown, not free.
   */
  readonly inputUnitPriceUsd: number | null
  readonly outputUnitPriceUsd: number | null
}

/** A run's cost: either a known amount, or `null` with every reason it could not be known. */
export interface RunCost {
  readonly usd: number | null
  /** Categories whose unit price was missing; non-empty exactly when `usd` is `null`. */
  readonly unpriced: readonly ('input' | 'output')[]
}

/**
 * Price one call's half, unrounded.
 *
 * Deliberately not `estimateCost`: that helper rounds to the storage precision, and `§9.4` wants
 * the budget comparison to see the number before any rounding. Rounding happens once, in
 * {@link storableCost}, on the way into the ledger.
 * @param tokens - token count.
 * @param unitPriceUsd - price per token, or `null` when the catalogue has none.
 * @returns the product, or `null` when the price is unknown.
 */
function priceHalf(tokens: number, unitPriceUsd: number | null): number | null {
  assertTokenCount(tokens)
  return unitPriceUsd === null ? null : tokens * unitPriceUsd
}

/**
 * Price one provider call (`§9.3` step 3).
 *
 * The two halves are priced independently, so a route that prices output but not input reports
 * `unpriced: ['input']` rather than silently treating input as free. When both are priced the
 * sum is exact: no rounding, because this value is compared against a budget before it is ever
 * shown to anyone.
 * @param usage - tokens and unit prices.
 * @returns the cost, or `null` with the categories that could not be priced.
 */
export function priceRun(usage: TokenUsage): RunCost {
  const input = priceHalf(usage.inputTokens, usage.inputUnitPriceUsd)
  const output = priceHalf(usage.outputTokens, usage.outputUnitPriceUsd)
  const unpriced: ('input' | 'output')[] = []
  if (input === null) unpriced.push('input')
  if (output === null) unpriced.push('output')
  if (input === null || output === null) return { usd: null, unpriced }
  return { usd: input + output, unpriced }
}

/** The amount stored in the ledger, rounded half-up to six decimals. */
export function storableCost(cost: RunCost): number | null {
  return cost.usd === null ? null : roundHalfUp(cost.usd, COST_STORED_DIGITS)
}

/** Why a run may not proceed against its budget, or `undefined` when it may. */
export type BudgetRefusal =
  /** The cost is unknown, so no budget can be honoured. */
  | 'cost-unknown'
  /** The unrounded cost is past the cap. */
  | 'budget-exceeded'
  /** The total is past `Number.MAX_SAFE_INTEGER` and can no longer be counted exactly. */
  | 'cost-overflow'
  /** There is real progress, which `§9.5` ranks above a soft budget. */
  | undefined

/** A budget and how much of it is spent. */
export interface BudgetCheck {
  /** Spent so far, unrounded; `null` when any past run could not be priced. */
  readonly spentUsd: number | null
  readonly limitUsd: number | null
  /** Whether the work has produced evidence since it started (`§3` item 8). */
  readonly hasProgress: boolean
  /** A soft budget yields to progress; a hard one does not. */
  readonly soft: boolean
}

/**
 * Decide whether a run may proceed within its budget (`§9.4`, `§9.5`).
 *
 * An unknown limit means no budget was set, so nothing is refused for cost. An unknown spend
 * against a known limit is `cost-unknown`: the run cannot be priced, and letting it continue
 * would mean a budget that only looks enforced. A soft budget yields to real progress, which is
 * how a long task is allowed to finish rather than being killed by its own age; a hard budget
 * does not, because that is what "hard" means.
 * @param next - the run about to start.
 * @param budget - the cap, the spend so far, and whether progress has been made.
 * @returns the refusing reason, or `undefined` when the run may proceed.
 */
export function checkBudget(next: RunCost, budget: BudgetCheck): BudgetRefusal {
  if (budget.limitUsd === null) return undefined
  if (budget.spentUsd === null || next.usd === null) return 'cost-unknown'
  const total = budget.spentUsd + next.usd
  if (!Number.isSafeInteger(Math.round(total * 1e6))) return 'cost-overflow'
  if (total <= budget.limitUsd) return undefined
  if (budget.soft && budget.hasProgress) return undefined
  return 'budget-exceeded'
}
