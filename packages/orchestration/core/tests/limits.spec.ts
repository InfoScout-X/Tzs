import { describe, expect, it } from 'vitest'
import { COST_PRECISION, PAGE_LIMITS, THRESHOLDS, refuseWorker, type WorkerLoad } from '../src/limits.ts'

const idle: WorkerLoad = { global: 0, perOrigin: 0, perRepo: 0, queued: 0, human: false }

describe('THRESHOLDS', () => {
  // §9.4 lists these as literal numbers; the test repeats them so a "helpful" edit to one is a
  // failing test rather than a behaviour change nobody noticed.
  it('holds the numbers the specification states', () => {
    expect(THRESHOLDS).toStrictEqual({
      maxWorkersGlobal: 3,
      maxWorkersPerOrigin: 2,
      maxWorkersPerRepo: 2,
      maxQueuedAssignments: 1_000,
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 15_000,
      noHeartbeatWarningMs: 300_000,
      noProgressWarningMs: 1_200_000,
      repeatedToolCount: 5,
      repeatedToolWindowMs: 600_000,
      stopTimeoutMs: 30_000,
      outboxMaxAttempts: 8,
      classifierMaxAttempts: 3,
      clarifyBelowConfidence: 0.8,
      queueFullRetryAfterMs: 30_000,
    })
  })

  it('measures every duration in the same unit', () => {
    // A lease in seconds next to a heartbeat in milliseconds reads as a factor-of-1000 bug that
    // no type catches, so the durations are pinned to the millisecond values §9.4 means.
    expect(THRESHOLDS.leaseDurationMs).toBe(60 * 1_000)
    expect(THRESHOLDS.heartbeatIntervalMs).toBe(15 * 1_000)
    expect(THRESHOLDS.noHeartbeatWarningMs).toBe(5 * 60 * 1_000)
    expect(THRESHOLDS.noProgressWarningMs).toBe(20 * 60 * 1_000)
    expect(THRESHOLDS.repeatedToolWindowMs).toBe(10 * 60 * 1_000)
    expect(THRESHOLDS.stopTimeoutMs).toBe(30 * 1_000)
    expect(THRESHOLDS.queueFullRetryAfterMs).toBe(30 * 1_000)
  })

  it('re-exports the paging and cost bounds from the contract that owns them', () => {
    // Two copies of `200` is how a panel starts accepting a limit the API refuses.
    expect(PAGE_LIMITS).toStrictEqual({ default: 50, max: 200 })
    expect(COST_PRECISION).toStrictEqual({ stored: 6, display: 4 })
  })
})

describe('refuseWorker', () => {
  it('lets a worker start an idle installation', () => {
    expect(refuseWorker(idle)).toBeUndefined()
  })

  it.each([
    ['global', { ...idle, global: THRESHOLDS.maxWorkersGlobal }],
    ['origin', { ...idle, perOrigin: THRESHOLDS.maxWorkersPerOrigin }],
    ['repo', { ...idle, perRepo: THRESHOLDS.maxWorkersPerRepo }],
  ])('refuses the worker once the %s cap is reached', (cap, load) => {
    expect(refuseWorker(load)).toBe(`max-work-for-${cap}`)
  })

  it('refuses before the queue grows past its bound', () => {
    // `§9.4` bounds the queue at 1000; the thousandth parked assignment is the last one accepted.
    expect(refuseWorker({ ...idle, queued: THRESHOLDS.maxQueuedAssignments - 1 })).toBeUndefined()
    expect(refuseWorker({ ...idle, queued: THRESHOLDS.maxQueuedAssignments })).toBe('queue-full')
  })

  it('lets a person take exactly one slot past each cap', () => {
    // The agent must not make a human wait behind its own background work, but one borrowed slot
    // is the whole allowance: a second person's request queues like anyone else's.
    const human = { ...idle, human: true }
    expect(refuseWorker(human)).toBeUndefined()
    expect(refuseWorker({ ...human, global: THRESHOLDS.maxWorkersGlobal })).toBeUndefined()
    expect(refuseWorker({ ...human, global: THRESHOLDS.maxWorkersGlobal + 1 })).toBe('max-work-for-global')
    expect(refuseWorker({ ...human, perOrigin: THRESHOLDS.maxWorkersPerOrigin + 1 })).toBe('max-work-for-origin')
    expect(refuseWorker({ ...human, perRepo: THRESHOLDS.maxWorkersPerRepo + 1 })).toBe('max-work-for-repo')
  })

  it('does not let a person borrow a slot in a full queue', () => {
    // Capacity is the human's to borrow; the queue bound is a memory bound, not a fairness one.
    expect(refuseWorker({ ...idle, human: true, queued: THRESHOLDS.maxQueuedAssignments })).toBe('queue-full')
  })
})
