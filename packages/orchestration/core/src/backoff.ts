/**
 * Effect retry backoff (`§9.3` step 2), reproduced exactly so a replay produces the same
 * `availableAt`.
 *
 * The delay is derived from `(kind, key)` and the attempt count alone — no clock, no random
 * source — which is what makes it replayable. Full jitter is applied by hashing rather than
 * by sampling: a retried process that recomputes the delay for the same attempt must land on
 * the same instant, or the persisted `availableAt` and the live queue would disagree.
 * @module @tzs/core/backoff
 */

import { createHash } from 'node:crypto'

/** First retry waits at most this long (`§9.3`). */
export const BASE_DELAY_MS = 15_000

/** Ceiling for the delay window, before jitter (`§9.3`). */
export const MAX_DELAY_MS = 60_000

/**
 * The delay window for an attempt, before jitter.
 * @param attempts - attempts made so far; 1 after the first failure.
 * @returns `min(15000 * 2^(attempts-1), 60000)`.
 */
export function backoffWindowMs(attempts: number): number {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`attempts must be a positive integer; got ${String(attempts)}`)
  }
  // `2 ** 30 * 15000` overflows into imprecision long before the cap matters, so clamp the
  // exponent rather than trusting the multiply to stay exact.
  const exponent = Math.min(attempts - 1, 30)
  return Math.min(BASE_DELAY_MS * 2 ** exponent, MAX_DELAY_MS)
}

/**
 * Map a hash to a fraction in `[0, 1)` using its first 53 bits — the most a double holds
 * exactly, so the mapping is uniform rather than collapsing onto representable neighbors.
 * @param hash - SHA-256 digest.
 * @returns the fraction.
 */
function fraction(hash: Buffer): number {
  // 48 bits from the first six bytes, then the top 5 bits of the seventh: 53 in total.
  const high = hash.readUIntBE(0, 6) * 2 ** 5 + ((hash[6] ?? 0) >> 3)
  return high / 2 ** 53
}

/**
 * Deterministic full-jitter delay for one effect attempt (`§9.3`).
 * @param kind - effect kind, the first half of the idempotency key.
 * @param key - effect key, the second half.
 * @param attempts - attempts made so far; 1 after the first failure.
 * @returns delay in milliseconds, in `[0, backoffWindowMs(attempts))`.
 */
export function effectDelayMs(kind: string, key: string, attempts: number): number {
  const window = backoffWindowMs(attempts)
  const hash = createHash('sha256').update(`${kind}:${key}`).digest()
  return Math.floor(fraction(hash) * window)
}

/**
 * The instant an effect becomes available again.
 *
 * Persisting this rather than the delay is what keeps a restart from running the effect
 * early (`§7.2`): the queue compares against a stored instant, not against a timer that
 * began when the process did.
 * @param kind - effect kind.
 * @param key - effect key.
 * @param attempts - attempts made so far.
 * @param now - epoch milliseconds to add the delay to.
 * @returns epoch milliseconds at which the effect may run.
 */
export function effectAvailableAt(kind: string, key: string, attempts: number, now: number): number {
  return now + effectDelayMs(kind, key, attempts)
}
