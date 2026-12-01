/**
 * Background resource reaping and durable `Residual` recording (`06 §3`, `§8.5`, `§10.3`, `§11.1`, `§11.5`).
 *
 * Stopping a worker must never fabricate convergence: both cleanup arms (`killJobs` and
 * `drainDescendants`) run concurrently under `Promise.allSettled` so a failure in one arm never
 * blocks the other (`§11.1`). Every non-`gone` outcome and every arm failure becomes a durable
 * `Residual` row in SQLite and degrades `HealthBoard` (`§11.5`).
 * @module @tzs/worker-runtime/background
 */

import { ResidualRecord, toUtcInstant, valueColumn } from '@tzs/contracts'
import {
  STOP_WINDOW_MS,
  converged,
  residualsFrom,
  type HealthBoard,
  type ReapOutcome,
  type Residual,
  type Watchdog,
} from '@tzs/core'
import type { Store } from '@tzs/orchestration-store'

/** Default deadline for background reaping arms in milliseconds (`06 §6`: 10 s). */
export const BACKGROUND_STOP_TIMEOUT_MS = 10_000

/** Re-export of the specification stop window constant (`§9.4`). */
export { STOP_WINDOW_MS }

/** Named background cleanup arm. */
export type BackgroundArm = 'killJobs' | 'drainDescendants'

/** Port implemented by the host environment to reap jobs and subagent descendants (`06 §3`). */
export interface BackgroundResourcePort {
  /** Terminate and wait on background shell jobs owned by `ticketId` within `timeoutMs`. */
  killJobs(ticketId: string, timeoutMs: number): Promise<readonly ReapOutcome[]>
  /** Cancel and drain descendant subagent trees owned by `ticketId` within `timeoutMs`. */
  drainDescendants(ticketId: string, timeoutMs: number): Promise<readonly ReapOutcome[]>
}

/** One arm-level failure captured during {@link stopBackground} (`§11.1`). */
export interface BackgroundArmError {
  /** Cleanup arm that failed or timed out. */
  readonly arm: BackgroundArm
  /** Operator-facing English error description. */
  readonly message: string
}

/** Optional assignment metadata used to emit an `orphaned_tree` Watchdog signal on partial stop (`§11.1`). */
export interface BackgroundWatchdogContext {
  /** Watchdog service receiving `orphaned_tree` signals when cleanup does not converge. */
  readonly watchdog: Watchdog
  /** Assignment identifier associated with the stopped worker. */
  readonly assignmentId: string
  /** Current lease epoch of the assignment. */
  readonly leaseEpoch: number
  /** Optional trace identifier for audit correlation. */
  readonly traceId?: string
}

/** Input options for {@link stopBackground}. */
export interface StopBackgroundOptions {
  /** Ticket whose background resources are being reaped. */
  readonly ticketId: string
  /** Host port implementing job killing and descendant draining. */
  readonly port: BackgroundResourcePort
  /** Orchestration store where durable `Residual` rows are persisted. */
  readonly store: Store
  /** Optional health board updated with a degraded entry on failure or remaining residuals. */
  readonly healthBoard?: HealthBoard
  /** Health board subsystem key; defaults to `'worker-background'`. */
  readonly healthKey?: string
  /** Deadline in milliseconds for each arm; defaults to {@link BACKGROUND_STOP_TIMEOUT_MS} (10 s). */
  readonly timeoutMs?: number
  /** Wall clock returning epoch milliseconds; injected for deterministic tests. */
  readonly now?: () => number
  /** Optional Watchdog context to emit an `orphaned_tree` signal when stop does not converge (`§11.1`). */
  readonly watchdogContext?: BackgroundWatchdogContext
}

/** Aggregated result of {@link stopBackground}. */
export interface StopBackgroundResult {
  /** `true` only when every arm succeeded and zero residuals remained (`§2.3`, `§8.5`). */
  readonly converged: boolean
  /** Durable residuals recorded in SQLite during this pass. */
  readonly residuals: readonly Residual[]
  /** Any arm failures or timeouts encountered during reaping. */
  readonly errors: readonly BackgroundArmError[]
}

/**
 * Persist a batch of {@link Residual} records into the orchestration store's `residual` table.
 * @param store - Orchestration SQLite store.
 * @param residuals - Residuals produced by {@link residualsFrom}.
 */
export function persistResiduals(store: Store, residuals: readonly Residual[]): void {
  if (residuals.length === 0) return
  store.atomic(() => {
    for (const residual of residuals) {
      store.run(
        `INSERT INTO residual (id, kind, resource_ref, observed_state, recorded_at, value)
         VALUES (?, ?, ?, ?, ?, ?)`,
        residual.id,
        residual.kind,
        residual.resourceRef,
        residual.observedState,
        residual.recordedAt,
        valueColumn(ResidualRecord, 'residual', residual),
      )
    }
  })
}

/**
 * Read all persisted {@link Residual} rows from the orchestration store, newest first.
 * @param store - Orchestration SQLite store.
 * @returns Validated residual records.
 */
export function listResiduals(store: Store): Residual[] {
  const rows = store.all<{ value: string }>(
    'SELECT value FROM residual ORDER BY recorded_at DESC, id ASC',
  )
  return rows.map(row => ResidualRecord.parse(JSON.parse(row.value)) as Residual)
}

/**
 * Concurrently reap background jobs and descendant processes for a ticket (`06 §3`, `§11.1`, `§11.5`).
 *
 * Runs `killJobs` and `drainDescendants` concurrently via `Promise.allSettled` under a bounded
 * timeout so a failure in one arm never blocks the other. Any non-`gone` outcome or arm error is
 * converted via `@tzs/core` {@link residualsFrom}, persisted into SQLite's `residual` table,
 * reported as `degraded` to {@link HealthBoard}, and optionally surfaced to {@link Watchdog} as an
 * `orphaned_tree` signal.
 * @param options - Ticket, cleanup port, store, optional health board, timeout, and clock.
 * @returns Honest convergence verdict, persisted residuals, and arm errors.
 */
export async function stopBackground(options: StopBackgroundOptions): Promise<StopBackgroundResult> {
  const timeoutMs = options.timeoutMs ?? BACKGROUND_STOP_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`stopBackground timeoutMs must be a positive finite number; got ${String(timeoutMs)}`)
  }
  const now = options.now ?? Date.now
  const healthKey = options.healthKey ?? 'worker-background'

  const [jobsResult, descendantsResult] = await Promise.allSettled([
    runArmWithTimeout('killJobs', () => options.port.killJobs(options.ticketId, timeoutMs), timeoutMs),
    runArmWithTimeout(
      'drainDescendants',
      () => options.port.drainDescendants(options.ticketId, timeoutMs),
      timeoutMs,
    ),
  ])

  const outcomes: ReapOutcome[] = []
  const errors: BackgroundArmError[] = []

  collectArmOutcome('killJobs', jobsResult, options.ticketId, outcomes, errors)
  collectArmOutcome('drainDescendants', descendantsResult, options.ticketId, outcomes, errors)

  const at = toUtcInstant(new Date(now()).toISOString())
  const residuals = residualsFrom(outcomes, at)
  persistResiduals(options.store, residuals)

  const isConverged = converged(residuals) && errors.length === 0
  if (!isConverged) {
    const detail = formatDegradedDetail(options.ticketId, residuals, errors)
    options.healthBoard?.report(healthKey, 'degraded', detail, at)
    if (options.watchdogContext !== undefined) {
      options.watchdogContext.watchdog.observe({
        assignmentId: options.watchdogContext.assignmentId,
        ticketId: options.ticketId,
        leaseEpoch: options.watchdogContext.leaseEpoch,
        observedAt: at,
        ...(options.watchdogContext.traceId === undefined
          ? {}
          : { traceId: options.watchdogContext.traceId }),
        signals: [
          {
            kind: 'orphaned_tree',
            severity: 'critical',
            evidence: {
              ref: `residual:${options.ticketId}/${String(residuals.length)}`,
              ticketId: options.ticketId,
              residualIds: residuals.map(r => r.id),
              resourceRefs: residuals.map(r => r.resourceRef),
              armErrors: errors.map(e => `${e.arm}: ${e.message}`),
              detail,
            },
          },
        ],
      })
    }
  }

  return {
    converged: isConverged,
    residuals,
    errors,
  }
}

function collectArmOutcome(
  arm: BackgroundArm,
  settled: PromiseSettledResult<readonly ReapOutcome[]>,
  ticketId: string,
  outcomes: ReapOutcome[],
  errors: BackgroundArmError[],
): void {
  if (settled.status === 'fulfilled') {
    for (const outcome of settled.value) {
      outcomes.push(outcome)
    }
    return
  }
  const message = settled.reason instanceof Error ? settled.reason.message : String(settled.reason)
  errors.push({ arm, message })
  outcomes.push({
    resourceRef: `ticket:${ticketId}/${arm}`,
    state: 'unreachable',
    observedState: `${arm} failed: ${message}`,
  })
}

async function runArmWithTimeout(
  arm: BackgroundArm,
  run: () => Promise<readonly ReapOutcome[]>,
  timeoutMs: number,
): Promise<readonly ReapOutcome[]> {
  let timer: NodeJS.Timeout | undefined
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${arm} timed out after ${String(timeoutMs)}ms`))
      }, timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([run(), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function formatDegradedDetail(
  ticketId: string,
  residuals: readonly Residual[],
  errors: readonly BackgroundArmError[],
): string {
  const parts: string[] = []
  if (errors.length > 0) {
    const summary = errors.map(e => `${e.arm} (${e.message})`).join('; ')
    parts.push(`cleanup errors: ${summary}`)
  }
  if (residuals.length > 0) {
    const refs = residuals.map(r => `${r.resourceRef} [${r.kind}]`).join(', ')
    parts.push(`${String(residuals.length)} residual(s): ${refs}`)
  }
  return `Background stop for ticket ${ticketId} did not converge: ${parts.join('; ')}`
}
