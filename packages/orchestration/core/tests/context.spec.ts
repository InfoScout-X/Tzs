import { describe, expect, it } from 'vitest'
import { allocate, calibrate, type ContextCategory } from '../src/context.ts'

// Floors 150 in total, ceilings 750 in total, and a headroom split of 100 / 100 / 400 — every
// arithmetic case below is chosen so the expected number can be checked by hand.
const categories: ContextCategory[] = [
  { id: 'mandate', min: 100, max: 200 },
  { id: 'report', min: 50, max: 150 },
  { id: 'history', min: 0, max: 400 },
]

const tokens = (budget: number): number[] => allocate(budget, categories).grants.map(grant => grant.tokens)
const shortfalls = (budget: number): number[] => allocate(budget, categories).grants.map(grant => grant.shortfall)

describe('calibrate', () => {
  it('corrects the estimate by the measured coefficient', () => {
    expect(calibrate(1_000, 1.2)).toBe(1_200)
    expect(calibrate(1_000, 0.9)).toBe(900)
  })

  it('rounds down so the correction never invents room', () => {
    // Rounding up here would hand out a token the estimator already accounted for, and the
    // budget is a hard cap: the discrepancy has to fall on the safe side.
    expect(calibrate(1_001, 0.999)).toBe(999)
    expect(calibrate(3, 0.5)).toBe(1)
  })

  it('accepts a coefficient of exactly one', () => {
    expect(calibrate(42, 1)).toBe(42)
  })

  it('refuses an estimate that is not a non-negative number', () => {
    expect(() => calibrate(-1, 1)).toThrow(/non-negative number/u)
    expect(() => calibrate(Number.NaN, 1)).toThrow(/non-negative number/u)
  })

  it('refuses a coefficient that would make the estimate meaningless', () => {
    expect(() => calibrate(100, 0)).toThrow(/positive number/u)
    expect(() => calibrate(100, -2)).toThrow(/positive number/u)
  })
})

describe('allocate', () => {
  it('pays every floor before it pays any ceiling', () => {
    // The budget is exactly the floors, so nobody grows and nobody is cut.
    expect(tokens(150)).toStrictEqual([100, 50, 0])
    expect(allocate(150, categories)).toStrictEqual({
      grants: [{ id: 'mandate', tokens: 100, shortfall: 100 }, { id: 'report', tokens: 50, shortfall: 100 }, { id: 'history', tokens: 0, shortfall: 400 }],
      total: 150,
      overflow: false,
    })
  })

  it('spreads what is left over the headroom in proportion', () => {
    // headroom is 100 / 100 / 400 out of 600, so a 300-token remainder splits 50 / 50 / 200.
    expect(tokens(450)).toStrictEqual([150, 100, 200])
    expect(allocate(450, categories).total).toBe(450)
  })

  it('never grants past a category ceiling', () => {
    expect(tokens(10_000)).toStrictEqual([200, 150, 400])
    expect(allocate(10_000, categories).total).toBe(750)
  })

  it('reports the tokens a category wanted and did not get', () => {
    expect(shortfalls(150)).toStrictEqual([100, 100, 400])
  })

  it('reports no shortfall for a category that got its ceiling', () => {
    expect(shortfalls(10_000)).toStrictEqual([0, 0, 0])
  })

  it('hands the leftover token to the earliest category with room', () => {
    // 151 leaves one token after the floors; proportional splitting floors it to zero for every
    // category, so the remainder loop gives it to `mandate` rather than dropping it.
    expect(tokens(151)).toStrictEqual([101, 50, 0])
  })

  it('cuts the later floors rather than overshoot the cap, and says the floors did not fit', () => {
    // §9.4 asks for two things that collide when the floors alone exceed the budget: floors are a
    // guarantee, and the total is a hard cap. The cap wins, because a ceiling that gets exceeded
    // is not a ceiling — and `overflow` carries the fact that the guarantee had to give, so the
    // caller can refuse to build a prompt whose mandate was starved instead of shipping it.
    const allocation = allocate(100, categories)
    expect(allocation.overflow).toBe(true)
    expect(allocation.grants.map(grant => grant.tokens)).toStrictEqual([100, 0, 0])
    expect(allocation.total).toBe(100)
  })

  it('caps a floor at the whole budget rather than granting more than exists', () => {
    const allocation = allocate(30, [{ id: 'mandate', min: 100, max: 200 }])
    expect(allocation.grants).toStrictEqual([{ id: 'mandate', tokens: 30, shortfall: 170 }])
    expect(allocation.overflow).toBe(true)
  })

  it('gives nothing away from an empty budget, and reports that the floors did not fit', () => {
    expect(allocate(0, categories)).toStrictEqual({
      grants: [{ id: 'mandate', tokens: 0, shortfall: 200 }, { id: 'report', tokens: 0, shortfall: 150 }, { id: 'history', tokens: 0, shortfall: 400 }],
      total: 0,
      overflow: true,
    })
  })

  it('handles a category whose ceiling sits on its floor', () => {
    expect(allocate(500, [{ id: 'mandate', min: 100, max: 100 }]).grants).toStrictEqual([{ id: 'mandate', tokens: 100, shortfall: 0 }])
  })

  it('refuses a budget that is not a non-negative integer', () => {
    expect(() => allocate(-1, categories)).toThrow(/budget/u)
    expect(() => allocate(1.5, categories)).toThrow(/budget/u)
  })

  it('refuses a category whose bounds make no sense', () => {
    expect(() => allocate(100, [{ id: 'bad', min: 10, max: 5 }])).toThrow(/bad: max must be an integer at least min/u)
    expect(() => allocate(100, [{ id: 'bad', min: -1, max: 5 }])).toThrow(/bad: min/u)
  })
})
