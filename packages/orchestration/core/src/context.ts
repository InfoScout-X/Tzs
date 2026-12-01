/**
 * `§9.3` step 1 — context budget allocation.
 *
 * Four steps in a fixed order: calibrate the estimate, give each category its floor, spend what
 * is left up to each category's ceiling, and truncate to the hard cap. The order matters because
 * `§9.4` makes the floor a guarantee: when the floors alone exceed the budget, the ceilings give
 * way, never the floors.
 * @module @tzs/core/context
 */

/** One kind of thing that wants room in the prompt. */
export interface ContextCategory {
  readonly id: string
  /** Tokens this category is guaranteed, subject to the total budget (`§9.4`). */
  readonly min: number
  /** Tokens this category may grow to once the floors are paid. */
  readonly max: number
}

/** What one category was granted, and whether it was cut below what it asked for. */
export interface Grant {
  readonly id: string
  readonly tokens: number
  /** How many tokens the category had available but did not receive. */
  readonly shortfall: number
}

/** The allocation for one build. */
export interface Allocation {
  readonly grants: readonly Grant[]
  /** Total tokens granted; never above the budget. */
  readonly total: number
  /**
   * Whether the floors alone exceeded the budget, so some floor was cut. `grants` then reports a
   * non-zero `shortfall` for at least one category, and the caller can refuse to build a prompt
   * missing something it cannot run without — a decision that does not belong to a rounding step.
   */
  readonly overflow: boolean
}

/**
 * Apply the M7 calibration coefficient to a raw estimate (`§9.3` step 1).
 *
 * The estimator is systematically wrong in one direction per model and prompt shape; the
 * coefficient is the measured correction. It is applied before allocation so every category is
 * measured in the same units as the budget, which is what makes the floors comparable.
 * @param estimate - raw tokens from the estimator.
 * @param coefficient - measured correction factor, typically near 1.
 * @returns the calibrated estimate, rounded down so the correction never invents room.
 */
export function calibrate(estimate: number, coefficient: number): number {
  if (!Number.isFinite(estimate) || estimate < 0) throw new RangeError(`estimate must be a non-negative number; got ${String(estimate)}`)
  if (!Number.isFinite(coefficient) || coefficient <= 0) throw new RangeError(`coefficient must be a positive number; got ${String(coefficient)}`)
  return Math.floor(estimate * coefficient)
}

/**
 * Allocate a budget across categories (`§9.3` step 1, `§9.4`).
 *
 * Floors first, in the order given: they are the promise that the pieces the run cannot work
 * without — the mandate, the current report, the open question — survive any squeeze. What is
 * left is spread over the categories' headroom in proportion to how much each could still take,
 * which is the M2 step's "by category min/max". Integer division leaves a remainder; it goes to
 * the categories in order rather than being dropped, because a lost token is a lost token.
 *
 * The budget is a hard cap, so when the floors do not fit they are paid in priority order and
 * the later ones are cut. `overflow` reports that: an allocation with a starved `mandate` is not
 * something this function may quietly accept, because a worker without its mandate must not run
 * at all — that decision belongs to the caller, not to a rounding step.
 * @param budget - the hard cap on total tokens.
 * @param categories - the categories competing for it, in priority order.
 * @returns what each category was granted.
 */
export function allocate(budget: number, categories: readonly ContextCategory[]): Allocation {
  if (!Number.isInteger(budget) || budget < 0) throw new RangeError(`budget must be a non-negative integer; got ${String(budget)}`)
  for (const category of categories) {
    if (!Number.isInteger(category.min) || category.min < 0) {
      throw new RangeError(`${category.id}: min must be a non-negative integer; got ${String(category.min)}`)
    }
    if (!Number.isInteger(category.max) || category.max < category.min) {
      throw new RangeError(`${category.id}: max must be an integer at least min; got ${String(category.max)}`)
    }
  }

  const claimed = categories.reduce((sum, category) => sum + category.min, 0)
  const overflow = claimed > budget
  const granted: number[] = []
  let remaining = budget
  for (const category of categories) {
    const share = Math.min(category.min, remaining)
    granted.push(share)
    remaining -= share
  }

  if (!overflow) {
    const headroom = categories.map(category => category.max - category.min)
    const totalHeadroom = headroom.reduce((sum, tokens) => sum + tokens, 0)
    if (remaining > 0 && totalHeadroom > 0) {
      // Proportional to headroom, floored, then the remainder handed out in category order so a
      // category early in the list gets the token a proportional split would have lost. Each
      // share is capped at its own headroom: a huge budget must not push a category past the
      // ceiling its caller set.
      const spend = headroom.map((room, index) => {
        const share = Math.min(room, Math.floor((remaining * room) / totalHeadroom))
        granted[index] = (granted[index] ?? 0) + share
        return share
      })
      remaining -= spend.reduce((sum, tokens) => sum + tokens, 0)
      for (let index = 0; index < categories.length && remaining > 0; index += 1) {
        const room = (categories[index]?.max ?? 0) - (granted[index] ?? 0)
        const extra = Math.min(room, remaining)
        granted[index] = (granted[index] ?? 0) + extra
        remaining -= extra
      }
    }
  }

  const grants = categories.map((category, index) => ({
    id: category.id,
    tokens: granted[index] ?? 0,
    shortfall: Math.max(0, category.max - (granted[index] ?? 0)),
  }))
  return { grants, total: grants.reduce((sum, grant) => sum + grant.tokens, 0), overflow }
}
