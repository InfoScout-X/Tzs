/**
 * `§9.4` thresholds, in one table.
 *
 * These numbers are read by the scheduler, the scanner and the outbox, so they live in one
 * place rather than being retyped at each call site: a lease measured with one 60 and one 60_000
 * is a bug that only shows up under load. Values that already have an owner keep it — the page
 * limit belongs to the wire contract, the cost digits to the money rules — and are referenced
 * here rather than copied.
 * @module @tzs/core/limits
 */

import { COST_DISPLAY_DIGITS, COST_STORED_DIGITS, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@tzs/contracts'

/** `§9.4` limits, verbatim. Durations are milliseconds. */
export const THRESHOLDS = {
  maxWorkersGlobal: 3,
  maxWorkersPerOrigin: 2,
  maxWorkersPerRepo: 2,
  maxQueuedAssignments: 1_000,
  leaseDurationMs: 60_000,
  heartbeatIntervalMs: 15_000,
  noHeartbeatWarningMs: 5 * 60_000,
  noProgressWarningMs: 20 * 60_000,
  repeatedToolCount: 5,
  repeatedToolWindowMs: 10 * 60_000,
  stopTimeoutMs: 30_000,
  outboxMaxAttempts: 8,
  classifierMaxAttempts: 3,
  clarifyBelowConfidence: 0.8,
  queueFullRetryAfterMs: 30_000,
} as const

/** `§7.4`/`§9.4` paging bounds, owned by the wire contract. */
export const PAGE_LIMITS = { default: DEFAULT_PAGE_LIMIT, max: MAX_PAGE_LIMIT } as const

/** `§7.3` cost precision: six digits stored, four shown. */
export const COST_PRECISION = { stored: COST_STORED_DIGITS, display: COST_DISPLAY_DIGITS } as const

/** What the slots currently run, and whether the request comes from a person. */
export interface WorkerLoad {
  readonly global: number
  readonly perOrigin: number
  readonly perRepo: number
  readonly queued: number
  /** A person's own request, which may take one slot past the cap. */
  readonly human: boolean
}

/** Why a worker may not start, or `undefined` when it may. */
export type CapacityRefusal = 'max-work-for-global' | 'max-work-for-origin' | 'max-work-for-repo' | 'queue-full'

/**
 * Decide whether a worker may start (`§9.4`, `WorkerSlots`).
 *
 * Each cap is checked separately so the refusal names the cap that bound, which is what the
 * panel and the Finding evidence show. A person may exceed the global cap by exactly one slot:
 * the agent must never make a human wait behind its own background work, but it also must not
 * let a person's request open the door for a second one.
 * @param load - the slots in use and the queue depth.
 * @returns the refusing cap, or `undefined` when the worker may start.
 */
export function refuseWorker(load: WorkerLoad): CapacityRefusal | undefined {
  const slack = load.human ? 1 : 0
  if (load.queued >= THRESHOLDS.maxQueuedAssignments) return 'queue-full'
  if (load.global >= THRESHOLDS.maxWorkersGlobal + slack) return 'max-work-for-global'
  if (load.perOrigin >= THRESHOLDS.maxWorkersPerOrigin + slack) return 'max-work-for-origin'
  if (load.perRepo >= THRESHOLDS.maxWorkersPerRepo + slack) return 'max-work-for-repo'
  return undefined
}
