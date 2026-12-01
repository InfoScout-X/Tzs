/**
 * `§11.6` residency on window close, and `§8.13` restart budget.
 */
import { describe, expect, it } from 'vitest'
import { MAX_RESTARTS, mayRestart, residencyOnWindowClose, restartDelayMs } from '../src/index.ts'

describe('residency when the last window closes', () => {
  it('stays in the tray while an assignment is running', () => {
    expect(residencyOnWindowClose({ runningAssignments: 1, queuedAssignments: 0 })).toStrictEqual({
      stay: true,
      reason: 'active-assignment',
    })
  })

  it('stays for a queued assignment too, because somebody is waiting for its result', () => {
    // `§11.6` says "active Assignment"; a ticket whose first attempt has not started is active
    // in the sense that matters — closing the window is not a reason for a request to vanish.
    expect(residencyOnWindowClose({ runningAssignments: 0, queuedAssignments: 2 })).toStrictEqual({
      stay: true,
      reason: 'active-assignment',
    })
  })

  it('shuts down when nothing is running and nothing is queued', () => {
    expect(residencyOnWindowClose({ runningAssignments: 0, queuedAssignments: 0 })).toStrictEqual({
      stay: false,
      reason: 'idle',
    })
  })

  it('does not treat an ended ticket as work, which is what zero counts mean', () => {
    // The two counters are the only facts this decision reads. A ticket that ended is not in
    // either of them, so a shell holding a hundred finished tickets still shuts down.
    expect(residencyOnWindowClose({ runningAssignments: 0, queuedAssignments: 0 }).stay).toBe(false)
  })
})

describe('the restart budget', () => {
  it('may restart while the budget has room', () => {
    expect(mayRestart({ used: 0, limit: MAX_RESTARTS })).toBe(true)
    expect(mayRestart({ used: 2, limit: MAX_RESTARTS })).toBe(true)
  })

  it('stops at the third relaunch', () => {
    // `§8.13`: three attempts, then the shell says so instead of looping forever.
    expect(mayRestart({ used: MAX_RESTARTS, limit: MAX_RESTARTS })).toBe(false)
  })

  it('retries the first time immediately, then backs off', () => {
    // A host that died on a stale lock usually starts on the second try; making the user wait
    // for that is worse than a fast retry.
    expect(restartDelayMs(0)).toBe(0)
    expect(restartDelayMs(1)).toBe(1_000)
    expect(restartDelayMs(2)).toBe(2_000)
    expect(restartDelayMs(3)).toBe(4_000)
  })

  it('caps the backoff rather than doubling forever', () => {
    expect(restartDelayMs(10)).toBe(30_000)
    expect(restartDelayMs(50)).toBe(30_000)
  })

  it('refuses a spent count that cannot come from a counter', () => {
    expect(() => restartDelayMs(-1)).toThrow(/non-negative integer/u)
    expect(() => restartDelayMs(1.5)).toThrow(/non-negative integer/u)
  })
})
