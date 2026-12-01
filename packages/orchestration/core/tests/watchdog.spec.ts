import { describe, expect, it } from 'vitest'
import {
  MAX_DESTRUCTIVE_ATTEMPTS,
  REQUEST_STATUS_AT,
  escalate,
  exhaustedStatus,
  type EscalationInput,
} from '../src/watchdog.ts'

const base: EscalationInput = { occurrenceCount: 1, destructiveAttempts: 0, userActive: false, graceElapsed: true }

const escalateAt = (input: Partial<EscalationInput> = {}) => escalate({ ...base, ...input })

describe('escalate', () => {
  // §9.1.5 row 1: the first four occurrences are recorded and nothing else happens.
  it.each([1, 2, 3, 4])('records occurrence %i without asking for anything', count => {
    expect(escalateAt({ occurrenceCount: count })).toStrictEqual({ action: undefined, reason: 'observed' })
  })

  it('asks for status on the fifth occurrence', () => {
    expect(escalateAt({ occurrenceCount: REQUEST_STATUS_AT })).toStrictEqual({ action: 'request_status' })
  })

  it('asks for status without waiting out a window it never started', () => {
    // Nothing preceded the status request, so there is no previous request to have had time to
    // work; requiring grace here would delay the first question by a whole window for no reason.
    expect(escalateAt({ occurrenceCount: REQUEST_STATUS_AT, graceElapsed: false }))
      .toStrictEqual({ action: 'request_status' })
  })

  it('asks for status whatever the disturbance count was reset to', () => {
    // A finding can be reopened with disturbances already spent; the fifth occurrence still asks
    // the non-destructive question first.
    expect(escalateAt({ occurrenceCount: REQUEST_STATUS_AT, destructiveAttempts: 0 }))
      .toStrictEqual({ action: 'request_status' })
  })

  // §9.1.5 rows 3–6: each rung needs the previous one's window, then escalates in order.
  it('pauses once the status request had its window', () => {
    expect(escalateAt({ occurrenceCount: 6, destructiveAttempts: 0, graceElapsed: true }))
      .toStrictEqual({ action: 'pause' })
  })

  it('interrupts once the pause had its window', () => {
    expect(escalateAt({ occurrenceCount: 6, destructiveAttempts: 1, graceElapsed: true }))
      .toStrictEqual({ action: 'interrupt' })
  })

  it('quarantines once both disturbances failed', () => {
    // Both §9.2 allowances are spent, so the rung that remains is containment rather than a
    // third disturbance.
    expect(escalateAt({ occurrenceCount: 6, destructiveAttempts: MAX_DESTRUCTIVE_ATTEMPTS, graceElapsed: true }))
      .toStrictEqual({ action: 'quarantine' })
  })

  it('stops asking once containment failed too', () => {
    expect(escalateAt({ occurrenceCount: 6, destructiveAttempts: MAX_DESTRUCTIVE_ATTEMPTS + 1, graceElapsed: true }))
      .toStrictEqual({ action: undefined, reason: 'exhausted' })
  })

  it('holds every rung past the first until the previous request had its window', () => {
    // Without this the scanner would re-request on every scan: the Router would reject the
    // repeats and the ticket would look noisy for no reason.
    for (const destructiveAttempts of [0, 1, 2, 3]) {
      expect(escalateAt({ occurrenceCount: 7, destructiveAttempts, graceElapsed: false }))
        .toStrictEqual({ action: undefined, reason: 'observed' })
    }
  })

  it('observes only while a person is active, whatever the count says', () => {
    // §9.1.5: user activity outranks every rung. Fighting a person for control of their own
    // session is the one thing the ladder must never do.
    for (const occurrenceCount of [1, 5, 6, 60]) {
      for (const destructiveAttempts of [0, 1, 2, 3]) {
        expect(escalateAt({ occurrenceCount, destructiveAttempts, userActive: true }))
          .toStrictEqual({ action: undefined, reason: 'user-active' })
      }
    }
  })

  it('walks the whole ladder in order for one worsening condition', () => {
    const walked: string[] = []
    let destructiveAttempts = 0
    for (let occurrenceCount = 1; occurrenceCount <= 10; occurrenceCount += 1) {
      const { action } = escalateAt({ occurrenceCount, destructiveAttempts })
      walked.push(action ?? '-')
      if (action === 'pause' || action === 'interrupt') destructiveAttempts += 1
      if (action === 'quarantine') destructiveAttempts += 1
    }
    // Four silent scans, then the question, then the two disturbances, then containment.
    expect(walked.slice(0, 9)).toStrictEqual(['-', '-', '-', '-', 'request_status', 'pause', 'interrupt', 'quarantine', '-'])
  })

  it('refuses an occurrence count no scan could produce', () => {
    for (const occurrenceCount of [0, -1, 2.5, Number.NaN]) {
      expect(() => escalateAt({ occurrenceCount }), String(occurrenceCount))
        .toThrow(/occurrenceCount must be a positive integer/u)
    }
  })

  it('refuses a negative disturbance count', () => {
    for (const destructiveAttempts of [-1, 0.5, Number.NaN]) {
      expect(() => escalateAt({ destructiveAttempts }), String(destructiveAttempts))
        .toThrow(/destructiveAttempts must be a non-negative integer/u)
    }
  })
})

describe('exhaustedStatus', () => {
  it('keeps a finding open until containment was asked for', () => {
    // Still `open` at the cap: `quarantine` is the rung that this count unlocks, so suppressing
    // it here would make that rung unreachable.
    expect(exhaustedStatus(0)).toBe('open')
    expect(exhaustedStatus(1)).toBe('open')
    expect(exhaustedStatus(MAX_DESTRUCTIVE_ATTEMPTS)).toBe('open')
  })

  it('suppresses the finding once containment failed as well', () => {
    expect(exhaustedStatus(MAX_DESTRUCTIVE_ATTEMPTS + 1)).toBe('suppressed')
    expect(exhaustedStatus(10)).toBe('suppressed')
  })

  it('agrees with escalate about when there is nothing left to ask', () => {
    // The two must not drift: a finding the ladder has given up on and a finding still driving
    // requests are different states, and `reason: 'exhausted'` is the one that says which.
    for (let destructiveAttempts = 0; destructiveAttempts <= 5; destructiveAttempts += 1) {
      const { reason } = escalateAt({ occurrenceCount: 7, destructiveAttempts })
      expect(reason === 'exhausted', String(destructiveAttempts))
        .toBe(exhaustedStatus(destructiveAttempts) === 'suppressed')
    }
  })
})
