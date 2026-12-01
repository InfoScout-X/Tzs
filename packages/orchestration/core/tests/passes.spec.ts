/**
 * Single-flight periodic and command-triggered Passes loop tests (`§5.5`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PASS_INTERVAL_MS, Passes } from '../src/passes.ts'

afterEach(() => {
  vi.useRealTimers()
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(res => {
    resolve = res
  })
  return { promise, resolve }
}

describe('Passes', () => {
  it('exposes the 2s default interval and rejects invalid intervals', () => {
    expect(DEFAULT_PASS_INTERVAL_MS).toBe(2_000)
    expect(() => new Passes(() => {}, { intervalMs: 0 })).toThrow(/intervalMs/u)
    expect(() => new Passes(() => {}, { intervalMs: -10 })).toThrow(/intervalMs/u)
    expect(() => new Passes(() => {}, { intervalMs: Number.NaN })).toThrow(/intervalMs/u)
  })

  it('coalesces overlapping runOnce and poke calls into at most one queued follow-up without concurrency', async () => {
    let active = 0
    let maxActive = 0
    let runs = 0
    const firstGate = deferred()
    const secondGate = deferred()

    const passes = new Passes(async () => {
      runs += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (runs === 1) await firstGate.promise
        if (runs === 2) await secondGate.promise
      } finally {
        active -= 1
      }
    })

    const first = passes.runOnce()
    expect(passes.isRunning()).toBe(true)

    // Multiple overlapping triggers coalesce into a single follow-up pass.
    const followUpA = passes.runOnce()
    const followUpB = passes.runOnce()
    passes.poke()
    passes.poke()

    expect(runs).toBe(1)
    expect(maxActive).toBe(1)

    firstGate.resolve()
    await first
    expect(runs).toBe(2)
    expect(maxActive).toBe(1)

    secondGate.resolve()
    await Promise.all([followUpA, followUpB])
    expect(runs).toBe(2)
    expect(maxActive).toBe(1)
    expect(passes.isRunning()).toBe(false)
  })

  it('runs periodically on intervalMs and leaves zero leaked timers after stop()', async () => {
    vi.useFakeTimers()
    let runs = 0
    const passes = new Passes(() => {
      runs += 1
    }, { intervalMs: 2_000 })

    passes.start()
    passes.start() // Idempotent: must not install a second timer.
    expect(passes.isStarted()).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(runs).toBe(1)

    await vi.advanceTimersByTimeAsync(4_000)
    expect(runs).toBe(3)

    await passes.stop()
    expect(passes.isStarted()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(runs).toBe(3)
  })

  it('waits for an active pass to finish cleanly during stop() and skips queued follow-ups', async () => {
    const gate = deferred()
    let runs = 0
    let finished = false
    const passes = new Passes(async () => {
      runs += 1
      await gate.promise
      finished = true
    })

    const first = passes.runOnce()
    passes.poke() // Queued follow-up should be cancelled by stop().

    let stopDone = false
    const stopping = passes.stop().then(() => {
      stopDone = true
    })
    await Promise.resolve()
    expect(stopDone).toBe(false)
    expect(finished).toBe(false)

    gate.resolve()
    await Promise.all([first, stopping])
    expect(finished).toBe(true)
    expect(stopDone).toBe(true)
    expect(runs).toBe(1)
    expect(passes.isRunning()).toBe(false)
  })

  it('routes evaluator errors to onError and keeps subsequent passes working', async () => {
    const errors: unknown[] = []
    let attempt = 0
    const passes = new Passes(
      () => {
        attempt += 1
        if (attempt === 1) throw new Error('Transient read failure')
      },
      { onError: error => { errors.push(error) } },
    )

    await passes.runOnce()
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('Transient read failure')

    await passes.runOnce()
    expect(attempt).toBe(2)
    expect(errors).toHaveLength(1)
  })
})
