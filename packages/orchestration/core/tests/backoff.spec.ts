import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BASE_DELAY_MS, MAX_DELAY_MS, backoffWindowMs, effectAvailableAt, effectDelayMs } from '../src/backoff.ts'

describe('backoffWindowMs', () => {
  it.each([
    [1, BASE_DELAY_MS],
    [2, BASE_DELAY_MS * 2],
    [3, MAX_DELAY_MS],
    [4, MAX_DELAY_MS],
    [50, MAX_DELAY_MS],
    [1_000_000, MAX_DELAY_MS],
  ])('attempt %i waits at most %i ms', (attempts, expected) => {
    expect(backoffWindowMs(attempts)).toBe(expected)
  })

  it('refuses an attempt count that could not have happened', () => {
    for (const attempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => backoffWindowMs(attempts), String(attempts)).toThrow(/attempts must be a positive integer/u)
    }
  })

  it('stays exact past the point a double could hold the doubled window', () => {
    // `2 ** 30 * 15000` is 32212254720000, well inside the integer range, but `2 ** 60 * 15000`
    // is not; clamping the exponent keeps every answer exact rather than merely near the cap.
    for (let attempts = 1; attempts < 200; attempts += 1) {
      const window = backoffWindowMs(attempts)
      expect(Number.isInteger(window), String(attempts)).toBe(true)
      expect(window).toBeLessThanOrEqual(MAX_DELAY_MS)
    }
  })
})

describe('effectDelayMs', () => {
  // Pinned to values computed from the formula as written in §9.3, so a change in how the hash
  // is folded into a fraction shows up here rather than as effects firing at odd hours.
  it.each([
    ['launch', '/a', 1, 7_329],
    ['launch', '/a', 2, 14_658],
    ['launch', '/a', 3, 29_317],
    ['delivery', 'm1', 1, 10_313],
    ['notice', 't1', 4, 20_249],
    ['relay', 'x', 9, 25_120],
  ])('%s/%s attempt %i waits %i ms', (kind, key, attempts, expected) => {
    expect(effectDelayMs(kind, key, attempts)).toBe(expected)
  })

  it('replays to the same delay every time', () => {
    // This is the property the persisted `availableAt` depends on: two processes resuming the
    // same effect must agree on when it may run, without exchanging a clock reading.
    const first = effectDelayMs('launch', '/a', 2)
    for (let index = 0; index < 20; index += 1) expect(effectDelayMs('launch', '/a', 2)).toBe(first)
  })

  it('gives different effects different delays', () => {
    const keys = Array.from({ length: 50 }, (_unused, index) => `key-${String(index)}`)
    const delays = new Set(keys.map(key => effectDelayMs('launch', key, 1)))
    expect(delays.size).toBeGreaterThan(45)
  })

  it('keeps the delay inside the window it was computed for', () => {
    for (const attempts of [1, 2, 3, 10]) {
      const window = backoffWindowMs(attempts)
      for (const key of ['a', 'b', 'c', 'd', 'e']) {
        const delay = effectDelayMs('relay', key, attempts)
        expect(delay, `${key} at ${String(attempts)}`).toBeGreaterThanOrEqual(0)
        expect(delay, `${key} at ${String(attempts)}`).toBeLessThan(window)
      }
    }
  })

  it('hashes the kind and key exactly as §9.3 spells them', () => {
    // `kind + ':' + key` is the formula; pin the digest input so a "cleanup" that switches to a
    // JSON encoding or a null separator shows up here and not as a fleet of effects retrying at
    // new times after an upgrade.
    const digest = createHash('sha256').update('launch:/a').digest()
    const high = digest.readUIntBE(0, 6) * 2 ** 5 + ((digest[6] ?? 0) >> 3)
    expect(effectDelayMs('launch', '/a', 1)).toBe(Math.floor((high / 2 ** 53) * backoffWindowMs(1)))
  })

  it('collides only across kinds, which the effect-kind enum makes impossible', () => {
    // The concatenation is ambiguous: ('a:b','c') and ('a','b:c') both hash 'a:b:c'. Kinds come
    // from §7.1 (assessment, launch, delivery, relay, notice, reply, memory-consolidate) and none
    // contains a colon, so a collision would need a key that starts a new kind — which intake
    // never produces. Recorded here because a future kind named with a colon would break it.
    expect(effectDelayMs('a:b', 'c', 1)).toBe(effectDelayMs('a', 'b:c', 1))
    for (const kind of ['assessment', 'launch', 'delivery', 'relay', 'notice', 'reply', 'memory-consolidate']) {
      expect(kind).not.toContain(':')
    }
  })

  it('reaches the top of the window rather than only its neighbourhood', () => {
    // A fraction that never gets large would silently behave like a shorter backoff with a
    // sloping floor; the delay should span most of the window across many keys.
    const window = backoffWindowMs(1)
    const delays = Array.from({ length: 500 }, (_unused, index) => effectDelayMs('launch', `key-${String(index)}`, 1))
    expect(Math.min(...delays)).toBeLessThan(window * 0.1)
    expect(Math.max(...delays)).toBeGreaterThan(window * 0.9)
  })
})

describe('effectAvailableAt', () => {
  it('adds the delay to the instant it was given, not to the clock', () => {
    // §7.2: the effect stores when it may run, so a process that starts later does not run it
    // early. That only works if this function never reads a clock of its own.
    const now = 1_764_146_400_000
    expect(effectAvailableAt('launch', '/a', 2, now)).toBe(now + effectDelayMs('launch', '/a', 2))
  })

  it('lands in the future for every attempt it accepts', () => {
    const now = 1_764_146_400_000
    expect(effectAvailableAt('launch', '/a', 1, now)).toBeGreaterThan(now)
    expect(effectAvailableAt('launch', '/a', 1, now)).toBeLessThan(now + backoffWindowMs(1) + 1)
  })
})
