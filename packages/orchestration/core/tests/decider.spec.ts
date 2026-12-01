import { describe, expect, it } from 'vitest'
import { ApiError } from '@tzs/contracts'
import { assertCommand, objection, type CommandFacts } from '../src/decider.ts'

const REVISION = 3

function facts(overrides: Partial<CommandFacts> = {}): CommandFacts {
  return {
    principal: 'root_user',
    actsFor: 'root_user',
    revision: REVISION,
    closed: false,
    ...overrides,
  }
}

function codeOf(refusal: ApiError | undefined): string {
  return refusal === undefined ? 'none' : refusal.code
}

describe('objection', () => {
  it('has nothing to say about a command that is allowed, current and free', () => {
    expect(objection(facts())).toBeUndefined()
  })

  it('refuses a caller acting for somebody it does not speak for', () => {
    // A worker reporting on a ticket it does not run is the mistake this exists to catch, and
    // it must be caught before anything else: a caller with no standing should not be told
    // whether their revision was current either.
    expect(codeOf(objection(facts({ principal: 'worker', actsFor: 'root_user' })))).toBe('unauthorized')
  })

  it('lets a worker act for itself', () => {
    expect(objection(facts({ principal: 'worker', actsFor: 'worker' }))).toBeUndefined()
  })

  it('lets an admin act for a person and for the watchdog', () => {
    expect(objection(facts({ principal: 'admin', actsFor: 'root_user' }))).toBeUndefined()
    expect(objection(facts({ principal: 'admin', actsFor: 'watchdog' }))).toBeUndefined()
  })

  it('does not let the watchdog act for anybody else', () => {
    // `§8.12`: the watchdog observes and requests; it never writes. An intervention is a
    // request precisely because the watchdog cannot approve its own.
    expect(codeOf(objection(facts({ principal: 'watchdog', actsFor: 'root_user' })))).toBe('unauthorized')
    expect(codeOf(objection(facts({ principal: 'watchdog', actsFor: 'admin' })))).toBe('unauthorized')
  })

  it('puts standing ahead of the state of the row', () => {
    const wrongOrder = objection(
      facts({ principal: 'worker', actsFor: 'root_user', closed: true, expectedRevision: 1 }),
    )
    expect(codeOf(wrongOrder)).toBe('unauthorized')
  })

  it('refuses work that has already ended', () => {
    expect(codeOf(objection(facts({ closed: true })))).toBe('ticket-ended')
  })

  it('lets a caller with no view act on the current revision', () => {
    // No `expectedRevision` at all: a scripted caller has no view to be stale, which is not
    // the same as believing the row sits at revision zero.
    expect(objection(facts())).toBeUndefined()
  })

  it('accepts a view that matches the row', () => {
    expect(objection(facts({ expectedRevision: REVISION }))).toBeUndefined()
  })

  it('refuses a view somebody else already moved', () => {
    expect(codeOf(objection(facts({ expectedRevision: REVISION - 1 })))).toBe('stale-revision')
  })

  it('says the state moved rather than that the caller was wrong', () => {
    const refusal = objection(facts({ expectedRevision: 1 }))
    expect(refusal?.message).toBe('State has changed; please refresh')
  })

  it('keeps every error template in English (Line 8 compliance)', () => {
    const samples = [
      objection(facts({ principal: 'worker', actsFor: 'root_user' })),
      objection(facts({ closed: true })),
      objection(facts({ expectedRevision: 1 })),
      objection(facts({ cost: { usd: null, unpriced: ['output'] }, limitUsd: 1 })),
      objection(facts({ cost: { usd: Number.MAX_VALUE, unpriced: [] }, limitUsd: 1 })),
      objection(facts({ cost: { usd: 2, unpriced: [] }, spentUsd: 0, limitUsd: 1 })),
    ]
    for (const refusal of samples) {
      expect(refusal).toBeInstanceOf(ApiError)
      expect(refusal?.message).not.toMatch(/[\u4e00-\u9fff]/u)
    }
  })

  it('has no opinion about money when no ceiling is set', () => {
    expect(objection(facts({ cost: { usd: 1_000, unpriced: [] }, spentUsd: 0 }))).toBeUndefined()
  })

  it('refuses a run that would cross the ceiling', () => {
    expect(
      codeOf(
        objection(facts({ cost: { usd: 0.6, unpriced: [] }, spentUsd: 0.5, limitUsd: 1 })),
      ),
    ).toBe('budget-exceeded')
  })

  it('allows a run that lands exactly on the ceiling', () => {
    expect(
      objection(facts({ cost: { usd: 0.5, unpriced: [] }, spentUsd: 0.5, limitUsd: 1 })),
    ).toBeUndefined()
  })

  it('refuses to spend against a budget it cannot price', () => {
    // An unpriced half is not zero: letting it through spends an unknown amount of a counted
    // resource, and the first sign of it would be the ceiling already crossed.
    expect(
      codeOf(objection(facts({ cost: { usd: null, unpriced: ['output'] }, spentUsd: 0, limitUsd: 1 }))),
    ).toBe('budget-exceeded')
  })

  it('lets real progress finish a run that a soft budget would stop', () => {
    expect(
      objection(
        facts({
          cost: { usd: 0.6, unpriced: [] },
          spentUsd: 0.5,
          limitUsd: 1,
          hasProgress: true,
          softBudget: true,
        }),
      ),
    ).toBeUndefined()
  })

  it('stops a hard budget even when the work has made progress', () => {
    expect(
      codeOf(
        objection(
          facts({
            cost: { usd: 0.6, unpriced: [] },
            spentUsd: 0.5,
            limitUsd: 1,
            hasProgress: true,
            softBudget: false,
          }),
        ),
      ),
    ).toBe('budget-exceeded')
  })

  it('treats an unset spent total as nothing spent rather than as unpriced', () => {
    // The ledger's absence is about the installation, not about this run; the run's own price
    // is the only unknown that should be able to block a check.
    expect(objection(facts({ cost: { usd: 0.1, unpriced: [] }, limitUsd: 1 }))).toBeUndefined()
  })

  it('checks the budget last, so it never masks a stale revision', () => {
    const refusal = objection(
      facts({ expectedRevision: 1, cost: { usd: 99, unpriced: [] }, spentUsd: 0, limitUsd: 1 }),
    )
    expect(codeOf(refusal)).toBe('stale-revision')
  })
})

describe('assertCommand', () => {
  it('returns quietly for a command the Decider accepts', () => {
    expect(() => assertCommand(facts())).not.toThrow()
  })

  it('throws the objection itself, with its code intact', () => {
    expect(() => assertCommand(facts({ closed: true }))).toThrow(ApiError)
    try {
      assertCommand(facts({ expectedRevision: 1 }))
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('stale-revision')
      expect((error as ApiError).status).toBe(409)
    }
  })
})
