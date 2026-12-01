import { describe, expect, it } from 'vitest'
import { checkBudget, priceRun, storableCost, type BudgetCheck, type TokenUsage } from '../src/cost.ts'

const usage = (overrides: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: 1_000,
  outputTokens: 500,
  inputUnitPriceUsd: 0.000_003,
  outputUnitPriceUsd: 0.000_015,
  ...overrides,
})

const budget = (overrides: Partial<BudgetCheck> = {}): BudgetCheck => ({
  spentUsd: 0,
  limitUsd: 1,
  hasProgress: false,
  soft: false,
  ...overrides,
})

describe('priceRun', () => {
  it('prices both halves and sums them without rounding', () => {
    // 1000 * 0.000003 + 500 * 0.000015. The sum is taken as the two products come out; the
    // ledger's six decimals arrive later, in `storableCost`.
    const expected = 1_000 * 0.000_003 + 500 * 0.000_015
    expect(priceRun(usage())).toStrictEqual({ usd: expected, unpriced: [] })
    expect(storableCost(priceRun(usage()))).toBe(0.0105)
  })

  it('reports the half that has no price instead of treating it as free', () => {
    // A free-looking run is worse than an unknown one: it spends real money and reports zero.
    expect(priceRun(usage({ inputUnitPriceUsd: null }))).toStrictEqual({ usd: null, unpriced: ['input'] })
    expect(priceRun(usage({ outputUnitPriceUsd: null }))).toStrictEqual({ usd: null, unpriced: ['output'] })
  })

  it('reports both halves when neither is priced', () => {
    expect(priceRun(usage({ inputUnitPriceUsd: null, outputUnitPriceUsd: null })))
      .toStrictEqual({ usd: null, unpriced: ['input', 'output'] })
  })

  it('still reports an unknown price when nothing was spent', () => {
    // Zero tokens at an unknown price is unknown, not zero: the next call on this route may use
    // tokens, and a run that recorded `0` here would poison the spend total it feeds.
    expect(priceRun({ inputTokens: 0, outputTokens: 0, inputUnitPriceUsd: null, outputUnitPriceUsd: null }))
      .toStrictEqual({ usd: null, unpriced: ['input', 'output'] })
  })

  it('distinguishes a zero price from an unknown one', () => {
    expect(priceRun(usage({ inputUnitPriceUsd: 0, outputUnitPriceUsd: 0 }))).toStrictEqual({ usd: 0, unpriced: [] })
  })

  it('leaves the sum unrounded so a budget comparison sees the real number', () => {
    // 3 tokens at 0.0003333333 is 0.0009999999 — rounding here to six places would turn a run
    // that is a fraction over its cap into one that fits.
    const cost = priceRun({ inputTokens: 3, outputTokens: 0, inputUnitPriceUsd: 0.000_333_333_3, outputUnitPriceUsd: 0 })
    expect(cost.usd).toBe(0.000_999_999_9)
  })
})

describe('storableCost', () => {
  it('rounds half-up to the six decimals the ledger keeps', () => {
    expect(storableCost({ usd: 0.000_123_456_5, unpriced: [] })).toBe(0.000_123)
    expect(storableCost({ usd: 0.000_123_456_7, unpriced: [] })).toBe(0.000_123)
    expect(storableCost({ usd: 1.234_567_5, unpriced: [] })).toBe(1.234_568)
  })

  it('stores nothing for a cost it could not price', () => {
    expect(storableCost({ usd: null, unpriced: ['input'] })).toBeNull()
  })

  it('keeps a real zero as a zero', () => {
    expect(storableCost({ usd: 0, unpriced: [] })).toBe(0)
  })
})

describe('checkBudget', () => {
  it('lets a run proceed when no budget was set', () => {
    expect(checkBudget({ usd: 1_000, unpriced: [] }, budget({ limitUsd: null }))).toBeUndefined()
  })

  it('lets a run proceed inside the limit, and exactly on it', () => {
    expect(checkBudget({ usd: 0.4, unpriced: [] }, budget({ spentUsd: 0.5 }))).toBeUndefined()
    expect(checkBudget({ usd: 0.5, unpriced: [] }, budget({ spentUsd: 0.5 }))).toBeUndefined()
  })

  it('refuses a run that would cross the limit', () => {
    expect(checkBudget({ usd: 0.6, unpriced: [] }, budget({ spentUsd: 0.5 }))).toBe('budget-exceeded')
  })

  it('refuses on the unrounded total, not on a rounded one', () => {
    // Rounding to six decimals first would make 1.0000001 look like 1.000000 and slip past a
    // budget of exactly 1. The comparison uses the numbers as they are.
    expect(checkBudget({ usd: 0.500_000_1, unpriced: [] }, budget({ spentUsd: 0.5 }))).toBe('budget-exceeded')
  })

  it('refuses when the spend so far is unknown', () => {
    // A budget that only looks enforced is worse than none: the panel would show a cap that the
    // Host never actually checked.
    expect(checkBudget({ usd: 0.1, unpriced: [] }, budget({ spentUsd: null }))).toBe('cost-unknown')
  })

  it('refuses when the run itself cannot be priced', () => {
    expect(checkBudget({ usd: null, unpriced: ['output'] }, budget())).toBe('cost-unknown')
  })

  it('refuses a total it can no longer count exactly', () => {
    // Past 2^53 the cents stop being representable; a total that cannot be added is not a total.
    expect(checkBudget({ usd: 100_000_000, unpriced: [] }, budget({ spentUsd: 9_000_000_000, limitUsd: 1e12 })))
      .toBe('cost-overflow')
  })

  it('lets real progress finish a soft-budgeted run', () => {
    // §9.5 ranks evidence of progress above a soft budget; that is how a long task ends by
    // finishing rather than by being killed for its age.
    expect(checkBudget({ usd: 2, unpriced: [] }, budget({ soft: true, hasProgress: true }))).toBeUndefined()
  })

  it('does not let progress finish a soft-budgeted run that produced nothing', () => {
    expect(checkBudget({ usd: 2, unpriced: [] }, budget({ soft: true, hasProgress: false }))).toBe('budget-exceeded')
  })

  it('does not let progress finish a hard-budgeted run', () => {
    expect(checkBudget({ usd: 2, unpriced: [] }, budget({ soft: false, hasProgress: true }))).toBe('budget-exceeded')
  })
})
