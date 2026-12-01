import { describe, expect, it } from 'vitest'
import {
  fingerprintOf,
  observe,
  severityRank,
  stallReached,
  type FindingObservation,
  type FindingSnapshot,
  type Sample,
} from '../src/stall.ts'
import { THRESHOLDS } from '../src/limits.ts'

const MINUTE = 60_000
const AT = '2026-11-26T08:30:00.000Z'

function observation(overrides: Partial<FindingObservation> = {}): FindingObservation {
  return {
    kind: 'no_progress',
    assignmentId: 'a1',
    leaseEpoch: 1,
    severity: 'warning',
    evidence: 'session:worker-1/seq-12',
    at: AT,
    ...overrides,
  }
}

function opened(overrides: Partial<FindingObservation> = {}): FindingSnapshot {
  const outcome = observe(undefined, observation(overrides))
  if (outcome.action !== 'opened') throw new Error(`expected the first look to open a finding, got ${outcome.action}`)
  return outcome.finding
}

describe('stallReached', () => {
  it('does not call a heartbeat that is merely late a stall', () => {
    expect(stallReached({ kind: 'no_heartbeat', sinceMs: THRESHOLDS.noHeartbeatWarningMs - 1 })).toBe(false)
  })

  it('calls the heartbeat missing once the warning window is spent', () => {
    expect(stallReached({ kind: 'no_heartbeat', sinceMs: THRESHOLDS.noHeartbeatWarningMs })).toBe(true)
  })

  it('waits four times as long before calling the work stalled', () => {
    // A worker that is thinking is not a worker that is stuck: `§9.4` gives progress a longer
    // window than the heartbeat precisely so a long turn is not reported as a stall.
    expect(stallReached({ kind: 'no_progress', sinceMs: THRESHOLDS.noProgressWarningMs - 1 })).toBe(false)
    expect(stallReached({ kind: 'no_progress', sinceMs: THRESHOLDS.noProgressWarningMs })).toBe(true)
  })

  it.each<[string, Sample, boolean]>([
    ['four repeats', { kind: 'repeated_tool', sinceMs: MINUTE, count: 4 }, false],
    ['five repeats', { kind: 'repeated_tool', sinceMs: MINUTE, count: 5 }, true],
    ['five repeats spread over an hour', { kind: 'repeated_tool', sinceMs: 60 * MINUTE, count: 5 }, false],
    ['five errors', { kind: 'repeated_error', sinceMs: 9 * MINUTE, count: 5 }, true],
    ['four errors', { kind: 'repeated_error', sinceMs: MINUTE, count: 4 }, false],
  ])('%s → %s', (_name, sample, expected) => {
    expect(stallReached(sample)).toBe(expected)
  })

  it('refuses a negative age instead of treating it as fresh', () => {
    expect(() => stallReached({ kind: 'no_heartbeat', sinceMs: -1 })).toThrow(/non-negative/u)
  })

  it('refuses a counting kind with nothing to count', () => {
    expect(() => stallReached({ kind: 'repeated_tool', sinceMs: MINUTE })).toThrow(/needs a count/u)
  })

  it('refuses a count that cannot come from a log', () => {
    expect(() => stallReached({ kind: 'repeated_tool', sinceMs: MINUTE, count: 2.5 })).toThrow(/non-negative integer/u)
  })

  it('refuses a kind nobody set a threshold for', () => {
    // Reachable from a store row written by a newer build, which is why it is a value check
    // rather than an impossible branch.
    const sample = { kind: 'scope_deviation', sinceMs: MINUTE } as unknown as Sample
    expect(() => stallReached(sample)).toThrow(/no threshold is defined/u)
  })
})

describe('fingerprintOf', () => {
  it('names the symptom and the attempt it was seen on', () => {
    expect(fingerprintOf('no_progress', 'a1')).toBe('no_progress:a1')
  })

  it('keeps the epoch out so a retired finding can be recognised as retired', () => {
    // `§9.1.5`: a new lease epoch must open a new finding and retire the old one. That only
    // works while both share a fingerprint — nothing else would ever observe the old one again.
    const first = opened({ leaseEpoch: 1 })
    const outcome = observe(first, observation({ leaseEpoch: 2 }))
    expect(outcome.action).toBe('superseded')
    expect(first.fingerprint).toBe(fingerprintOf('no_progress', 'a1'))
  })
})

describe('observe', () => {
  it('opens a finding on the first sighting', () => {
    expect(opened()).toStrictEqual({
      fingerprint: 'no_progress:a1',
      kind: 'no_progress',
      assignmentId: 'a1',
      leaseEpoch: 1,
      severity: 'warning',
      status: 'open',
      statusRevision: 1,
      occurrenceCount: 1,
      firstObservedAt: AT,
      lastObservedAt: AT,
      evidence: ['session:worker-1/seq-12'],
    })
  })

  it('counts a second sighting under the same lease as the same condition', () => {
    const first = opened()
    const outcome = observe(first, observation({ at: '2026-11-26T08:31:00.000Z' }))
    expect(outcome.action).toBe('repeated')
    if (outcome.action !== 'repeated') throw new Error('unreachable')
    expect(outcome.finding.occurrenceCount).toBe(2)
    expect(outcome.finding.statusRevision).toBe(2)
    expect(outcome.finding.firstObservedAt).toBe(AT)
    expect(outcome.finding.lastObservedAt).toBe('2026-11-26T08:31:00.000Z')
  })

  it('does not repeat the evidence it already holds', () => {
    const first = opened()
    const outcome = observe(first, observation())
    if (outcome.action !== 'repeated') throw new Error('expected a repeat')
    // The same reference twice would read as two independent pieces of support.
    expect(outcome.finding.evidence).toStrictEqual(['session:worker-1/seq-12'])
  })

  it('collects new evidence when the second look cites something else', () => {
    const first = opened()
    const outcome = observe(first, observation({ evidence: 'artifact:test-report.xml' }))
    if (outcome.action !== 'repeated') throw new Error('expected a repeat')
    expect(outcome.finding.evidence).toStrictEqual([
      'session:worker-1/seq-12',
      'artifact:test-report.xml',
    ])
  })

  it('raises the severity of a condition that got worse', () => {
    const first = opened({ severity: 'info' })
    const outcome = observe(first, observation({ severity: 'critical' }))
    if (outcome.action !== 'repeated') throw new Error('expected a repeat')
    expect(outcome.finding.severity).toBe('critical')
  })

  it('never lowers the severity by looking again', () => {
    const first = opened({ severity: 'critical' })
    const outcome = observe(first, observation({ severity: 'info' }))
    if (outcome.action !== 'repeated') throw new Error('expected a repeat')
    expect(outcome.finding.severity).toBe('critical')
  })

  it('retires the old finding and opens a new one when the lease moves on', () => {
    const first = opened({ leaseEpoch: 1 })
    const outcome = observe(first, observation({ leaseEpoch: 2, at: '2026-11-26T08:40:00.000Z' }))
    expect(outcome.action).toBe('superseded')
    if (outcome.action !== 'superseded') throw new Error('unreachable')
    expect(outcome.stale).toStrictEqual({ ...first, status: 'stale', statusRevision: 2 })
    expect(outcome.finding.leaseEpoch).toBe(2)
    expect(outcome.finding.occurrenceCount).toBe(1)
    expect(outcome.finding.status).toBe('open')
  })

  it('leaves an already-closed finding at the status it earned', () => {
    const resolved: FindingSnapshot = { ...opened(), status: 'resolved', statusRevision: 4 }
    const outcome = observe(resolved, observation({ leaseEpoch: 2 }))
    if (outcome.action !== 'superseded') throw new Error('expected a supersede')
    // `§10.8` has no `resolved → stale` edge, and inventing one would rewrite history: the
    // finding was resolved, and a new attempt failing is a new finding, not that one decaying.
    expect(outcome.stale).toStrictEqual(resolved)
  })

  it('refuses to fold an observation into somebody else’s finding', () => {
    const first = opened()
    expect(() => observe(first, observation({ assignmentId: 'a2' }))).toThrow(/the caller resolved the wrong row/u)
  })

  it('refuses a lease epoch that cannot come from a column', () => {
    expect(() => observe(undefined, observation({ leaseEpoch: -1 }))).toThrow(/non-negative integer/u)
  })

  it('reaches the escalation threshold only after four recorded sightings', () => {
    // The Watchdog reports 1–4 and asks on the fifth (`§9.1.5`); the count is what `escalate`
    // reads, so it has to be exact.
    let finding = opened()
    for (let time = 1; time < 4; time += 1) {
      const outcome = observe(finding, observation({ at: AT }))
      if (outcome.action !== 'repeated') throw new Error('expected a repeat')
      finding = outcome.finding
    }
    expect(finding.occurrenceCount).toBe(4)
    expect(finding.occurrenceCount).toBeLessThan(5)
  })
})

describe('severityRank', () => {
  it('orders the three severities the vocabulary declares', () => {
    expect(severityRank('info')).toBeLessThan(severityRank('warning'))
    expect(severityRank('warning')).toBeLessThan(severityRank('critical'))
  })

  it('refuses a severity nobody ordered', () => {
    expect(() => severityRank('urgent' as never)).toThrow(/unknown severity/u)
  })
})
