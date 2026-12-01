import { describe, expect, it } from 'vitest'
import { ResidualRecord, parseRecord } from '@tzs/contracts'
import { STOP_WINDOW_MS, converged, residualsFrom, type ReapOutcome } from '../src/residual.ts'
import { THRESHOLDS } from '../src/limits.ts'

const AT = '2026-11-26T08:30:00.000Z'

function outcome(overrides: Partial<ReapOutcome> = {}): ReapOutcome {
  return { resourceRef: 'pid:4242', state: 'gone', observedState: 'no such process', ...overrides }
}

describe('residualsFrom', () => {
  it('records nothing when the reaper accounted for everything', () => {
    expect(residualsFrom([outcome(), outcome({ resourceRef: 'pid:4243' })], AT)).toStrictEqual([])
  })

  it('records a kill that was refused', () => {
    const residuals = residualsFrom(
      [outcome({ state: 'refused', observedState: 'EPERM' })],
      AT,
    )
    expect(residuals).toHaveLength(1)
    expect(residuals[0]?.kind).toBe('kill-refused')
    expect(residuals[0]?.observedState).toBe('EPERM')
    expect(residuals[0]?.recordedAt).toBe(AT)
  })

  it('records a process that outlived the window, and says it was still alive', () => {
    const residuals = residualsFrom(
      [outcome({ state: 'running', observedState: 'alive after 30000ms' })],
      AT,
    )
    expect(residuals[0]?.kind).toBe('still-running')
    expect(residuals[0]?.observedState).toContain('alive')
  })

  it('records a resource it could not reach as unreachable rather than gone', () => {
    const residuals = residualsFrom(
      [outcome({ state: 'unreachable', observedState: 'socket closed before reply' })],
      AT,
    )
    // A closed socket says nothing about the process behind it; calling that `gone` would
    // turn a lost connection into a claim that the job stopped.
    expect(residuals[0]?.kind).toBe('unreachable')
  })

  it('keeps the order the reaper reported, not the order of severity', () => {
    const residuals = residualsFrom(
      [
        outcome({ resourceRef: 'pid:1', state: 'unreachable', observedState: 'x' }),
        outcome({ resourceRef: 'pid:2', state: 'refused', observedState: 'y' }),
        outcome({ resourceRef: 'pid:3', state: 'running', observedState: 'z' }),
      ],
      AT,
    )
    expect(residuals.map(residual => residual.kind)).toStrictEqual([
      'unreachable',
      'kill-refused',
      'still-running',
    ])
  })

  it('records one residual per resource even when the reaper reported it twice', () => {
    const residuals = residualsFrom(
      [
        outcome({ resourceRef: 'pid:9', state: 'refused', observedState: 'first' }),
        outcome({ resourceRef: 'pid:9', state: 'running', observedState: 'second' }),
      ],
      AT,
    )
    // Counting one job twice would make the residual count a lie in the other direction.
    expect(residuals).toHaveLength(1)
    expect(residuals[0]?.observedState).toBe('first')
  })

  it('skips a resource that later evidence says is gone', () => {
    const residuals = residualsFrom(
      [
        outcome({ resourceRef: 'pid:7', state: 'gone' }),
        outcome({ resourceRef: 'pid:8', state: 'refused', observedState: 'EPERM' }),
      ],
      AT,
    )
    expect(residuals.map(residual => residual.resourceRef)).toStrictEqual(['pid:8'])
  })

  it('gives every residual an id of its own', () => {
    const residuals = residualsFrom(
      [
        outcome({ resourceRef: 'pid:1', state: 'refused', observedState: 'x' }),
        outcome({ resourceRef: 'pid:2', state: 'refused', observedState: 'x' }),
      ],
      AT,
    )
    expect(residuals[0]?.id).not.toBe(residuals[1]?.id)
  })

  it('produces rows the store will accept', () => {
    const [residual] = residualsFrom(
      [outcome({ state: 'refused', observedState: 'EPERM' })],
      AT,
    )
    // Round-tripping through the record schema is the point: a residual shape that only
    // this module believes in would fail on the first read after a restart.
    expect(() => parseRecord(ResidualRecord, 'residual', residual)).not.toThrow()
    expect(parseRecord(ResidualRecord, 'residual', residual).kind).toBe('kill-refused')
  })
})

describe('converged', () => {
  it('is true only when nothing was left behind', () => {
    expect(converged([])).toBe(true)
  })

  it('is false as soon as one resource is unaccounted for', () => {
    // This is the difference `§8.5` refuses to blur: the intent was accepted, the work is not
    // verified over, and only this function may say which one a caller has.
    expect(converged(residualsFrom([outcome({ state: 'running', observedState: 'alive' })], AT))).toBe(false)
  })
})

describe('STOP_WINDOW_MS', () => {
  it('is the same number the threshold table publishes', () => {
    // Two copies of 30000 is how the reaper and the stop path start disagreeing about how
    // long a stop takes.
    expect(STOP_WINDOW_MS).toBe(THRESHOLDS.stopTimeoutMs)
  })
})
