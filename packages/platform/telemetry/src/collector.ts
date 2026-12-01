/**
 * Local-only runtime telemetry collector (`§2.1 #3`, `§6`, `§7.3`, `§8.11`, `§12.4` item 4, T7).
 *
 * Tracks token usage with unrounded accumulation and 6-decimal half-up storage rounding
 * (`§7.3`), session recovery counts, per-route HTTP request latency percentiles, and Effects
 * queue depth / failure rate snapshots. Remote telemetry endpoints are forbidden by design
 * (`remoteEndpoint` is always `null`).
 * @module @tzs/telemetry/collector
 */

import {
  COST_STORED_DIGITS,
  assertTokenCount,
  estimateCost,
  roundCostStorage,
  utcNow,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import type { Store } from '@tzs/orchestration-store'

/** Default maximum number of latency samples retained per route in memory. */
export const DEFAULT_MAX_LATENCY_SAMPLES = 10_000

/**
 * Error thrown when telemetry configuration or invariants are violated
 * (for example attempting to configure a remote telemetry endpoint).
 */
export class TelemetryError extends TzsError {
  declare readonly code: 'REMOTE_TELEMETRY_FORBIDDEN'
}

/** Configuration options for {@link TelemetryCollector}. */
export interface TelemetryCollectorOptions {
  /**
   * Remote endpoint setting. Tzs telemetry is strictly local-only (`§2.1 #3`, `§6`);
   * passing any non-null value throws {@link TelemetryError}.
   */
  readonly remoteEndpoint?: null
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
  /** Maximum latency samples retained per route for percentile calculation. */
  readonly maxLatencySamplesPerRoute?: number
}

/** Input payload for {@link TelemetryCollector.recordTokens}. */
export interface RecordTokensInput {
  /** Non-negative integer input token count. */
  readonly input: number
  /** Non-negative integer output token count. */
  readonly output: number
  /**
   * Optional unified USD price per token, or `null` when unknown (`§7.3`).
   * Used for input/output tokens unless overridden by specific unit prices.
   */
  readonly unitPriceUsd?: number | null
  /** Optional input-token USD unit price; overrides `unitPriceUsd` for input tokens. */
  readonly inputUnitPriceUsd?: number | null
  /** Optional output-token USD unit price; overrides `unitPriceUsd` for output tokens. */
  readonly outputUnitPriceUsd?: number | null
}

/** Token usage summary compatible with `Queries` `/state` projection (`§8.11`, `§12.4` item 4). */
export interface TokenUsageSummary {
  /** Cumulative input token count (non-negative integer). */
  readonly input: number
  /** Cumulative output token count (non-negative integer). */
  readonly output: number
  /**
   * Aggregated USD cost rounded half-up to 6 decimal places (`§7.3`), or `null` when no
   * priced usage has been recorded or any recorded call lacked a unit price.
   */
  readonly estimatedCostUsd: number | null
}

/** Latency percentile summary for HTTP requests. */
export interface HttpLatencySummary {
  /** Total number of recorded requests. */
  readonly count: number
  /** 50th percentile latency in milliseconds (nearest-rank); `0` when `count === 0`. */
  readonly p50Ms: number
  /** 95th percentile latency in milliseconds (nearest-rank); `0` when `count === 0`. */
  readonly p95Ms: number
  /** Maximum observed latency in milliseconds; `0` when `count === 0`. */
  readonly maxMs: number
}

/** Per-route HTTP latency summary including status-code counts. */
export interface RouteHttpLatencySummary extends HttpLatencySummary {
  /** Count of recorded responses keyed by HTTP status code. */
  readonly statusCounts: Readonly<Record<number, number>>
}

/** Aggregate HTTP latency snapshot across all routes and per route. */
export interface HttpLatencySnapshot {
  /** Overall latency summary across every recorded route. */
  readonly overall: HttpLatencySummary
  /** Latency summary keyed by normalized route identifier. */
  readonly byRoute: Readonly<Record<string, RouteHttpLatencySummary>>
}

/** Input counts for an Effects queue snapshot. */
export interface EffectsCountsInput {
  /** Number of pending effects waiting to run. */
  readonly pending: number
  /** Number of currently running effects. */
  readonly running: number
  /** Number of completed effects. */
  readonly done: number
  /** Number of failed effects. */
  readonly failed: number
  /** Optional number of cancelled effects; defaults to `0`. */
  readonly cancelled?: number
}

/** Effects queue depth and failure rate telemetry snapshot (`§6`, `§12.4` item 4). */
export interface EffectsTelemetrySnapshot {
  /** Active queue depth (`pending + running`). */
  readonly queueDepth: number
  /** Pending effects count. */
  readonly pending: number
  /** Running effects count. */
  readonly running: number
  /** Completed effects count. */
  readonly done: number
  /** Failed effects count. */
  readonly failed: number
  /** Cancelled effects count. */
  readonly cancelled: number
  /** Failure rate `failed / (done + failed)` in `[0, 1]`, or `0` when `done + failed === 0`. */
  readonly failureRate: number
}

/** Complete local-only telemetry snapshot for `/state` and `/health` (`§6`, `§8.11`, `§12.4`). */
export interface TelemetrySnapshot {
  /** Always `null` — remote cloud telemetry is permanently disabled in Tzs (`§2.1 #3`, `§6`). */
  readonly remoteEndpoint: null
  /** ISO 8601 UTC instant when this snapshot was produced. */
  readonly capturedAt: string
  /** Cumulative token usage and 6-decimal storage-rounded cost estimate. */
  readonly tokenUsage: TokenUsageSummary
  /** Total count of recorded session recoveries. */
  readonly sessionRecoveries: number
  /** HTTP request latency metrics overall and per route. */
  readonly http: HttpLatencySnapshot
  /** Latest Effects queue depth and failure rate snapshot. */
  readonly effects: EffectsTelemetrySnapshot
}

interface RouteBucket {
  count: number
  maxMs: number
  readonly samples: number[]
  readonly statusCounts: Map<number, number>
}

function assertNonNegativeInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative integer; got ${String(value)}`)
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${field} exceeds Number.MAX_SAFE_INTEGER`)
  }
  return value
}

function nearestRankPercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1))
  return sorted[index] ?? 0
}

function summarizeSamples(count: number, maxMs: number, samples: readonly number[]): HttpLatencySummary {
  if (count === 0 || samples.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count,
    p50Ms: nearestRankPercentile(sorted, 50),
    p95Ms: nearestRankPercentile(sorted, 95),
    maxMs,
  }
}

/**
 * Compute the Effects failure rate (`failed / (done + failed)`) safely without division by zero.
 * @param done - Non-negative integer count of completed effects.
 * @param failed - Non-negative integer count of failed effects.
 * @returns Failure ratio in `[0, 1]`, or `0` when both `done` and `failed` are zero.
 * @throws RangeError when `done` or `failed` is not a safe non-negative integer.
 */
export function effectsFailureRate(done: number, failed: number): number {
  assertNonNegativeInt(done, 'done')
  assertNonNegativeInt(failed, 'failed')
  const total = done + failed
  if (total === 0) return 0
  return failed / total
}

/**
 * Read live Effects queue counts from the orchestration store without mutating it.
 * @param store - Orchestration SQLite store.
 * @returns Effects queue depth and failure rate snapshot.
 */
export function snapshotEffectsFromStore(store: Store): EffectsTelemetrySnapshot {
  const row = store.one<{
    pending: number | null
    running: number | null
    done: number | null
    failed: number | null
    cancelled: number | null
  }>(
    `SELECT sum(state = 'pending') AS pending,
            sum(state = 'running') AS running,
            sum(state = 'done') AS done,
            sum(state = 'failed') AS failed,
            sum(state = 'cancelled') AS cancelled
       FROM effect`,
  )
  const pending = row?.pending ?? 0
  const running = row?.running ?? 0
  const done = row?.done ?? 0
  const failed = row?.failed ?? 0
  const cancelled = row?.cancelled ?? 0
  return {
    queueDepth: pending + running,
    pending,
    running,
    done,
    failed,
    cancelled,
    failureRate: effectsFailureRate(done, failed),
  }
}

/**
 * In-memory local-only telemetry collector for host runtime metrics (`§6`, `§7.3`, `§8.11`, T7).
 */
export class TelemetryCollector {
  /** Always `null` — Tzs telemetry never transmits to remote endpoints. */
  readonly remoteEndpoint: null = null

  private readonly now: () => number
  private readonly maxSamples: number

  private inputTokens = 0
  private outputTokens = 0
  private rawCostUsd: number | null = null
  private hasMissingPrice = false
  private sessionRecoveryCount = 0

  private readonly routeBuckets = new Map<string, RouteBucket>()
  private effectsState: EffectsTelemetrySnapshot = {
    queueDepth: 0,
    pending: 0,
    running: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    failureRate: 0,
  }

  /**
   * @param options - Optional clock, sample cap, and local-only endpoint assertion.
   * @throws TelemetryError if a non-null `remoteEndpoint` is supplied.
   * @throws RangeError if `maxLatencySamplesPerRoute` is not a positive integer.
   */
  constructor(options: TelemetryCollectorOptions = {}) {
    if (options.remoteEndpoint !== undefined && options.remoteEndpoint !== null) {
      throw new TelemetryError(
        'Remote telemetry endpoints are forbidden; Tzs telemetry operates in local-only mode',
        'REMOTE_TELEMETRY_FORBIDDEN',
      )
    }
    const maxSamples = options.maxLatencySamplesPerRoute ?? DEFAULT_MAX_LATENCY_SAMPLES
    if (!Number.isInteger(maxSamples) || maxSamples < 1) {
      throw new RangeError(`maxLatencySamplesPerRoute must be a positive integer; got ${String(maxSamples)}`)
    }
    this.now = options.now ?? Date.now
    this.maxSamples = maxSamples
  }

  /**
   * Record token usage and accumulate exact unrounded cost (`§7.3`).
   *
   * Counts are validated with {@link assertTokenCount} and overflow-checked before mutating state.
   * Individual costs are computed unrounded via {@link estimateCost} and summed without premature
   * rounding; {@link roundCostStorage} is applied only when aggregating for output. Any missing
   * unit price marks the aggregate cost as unknown (`null`), never `0`.
   * @param usage - Input/output token counts and optional USD unit price(s).
   * @returns Updated aggregated {@link TokenUsageSummary}.
   * @throws RangeError when counts are invalid/negative/non-integer or overflow safe precision.
   */
  recordTokens(usage: RecordTokensInput): TokenUsageSummary {
    assertTokenCount(usage.input, 'input')
    assertTokenCount(usage.output, 'output')

    if (usage.input > Number.MAX_SAFE_INTEGER - this.inputTokens) {
      throw new RangeError('input exceeds Number.MAX_SAFE_INTEGER; refuse the write and record a Finding')
    }
    if (usage.output > Number.MAX_SAFE_INTEGER - this.outputTokens) {
      throw new RangeError('output exceeds Number.MAX_SAFE_INTEGER; refuse the write and record a Finding')
    }

    const inputPrice = usage.inputUnitPriceUsd !== undefined ? usage.inputUnitPriceUsd : (usage.unitPriceUsd ?? null)
    const outputPrice = usage.outputUnitPriceUsd !== undefined ? usage.outputUnitPriceUsd : (usage.unitPriceUsd ?? null)

    const inputCost = estimateCost(usage.input, inputPrice)
    const outputCost = estimateCost(usage.output, outputPrice)

    let nextRawCost = this.rawCostUsd
    let nextMissingPrice = this.hasMissingPrice

    if (inputCost === null || outputCost === null) {
      nextMissingPrice = true
      nextRawCost = null
    } else if (!nextMissingPrice) {
      const callCost = inputCost + outputCost
      const accumulated = (nextRawCost ?? 0) + callCost
      if (
        !Number.isFinite(accumulated)
        || !Number.isSafeInteger(Math.round(accumulated * 10 ** COST_STORED_DIGITS))
      ) {
        throw new RangeError('cost overflows safe numeric precision; refuse the write and record a Finding')
      }
      nextRawCost = accumulated
    }

    // Commit atomically only after every validation and overflow check succeeds.
    this.inputTokens += usage.input
    this.outputTokens += usage.output
    this.hasMissingPrice = nextMissingPrice
    this.rawCostUsd = nextRawCost

    return this.tokenUsage()
  }

  /**
   * Current exact unrounded USD cost for budget comparison (`§7.3`, `§9.4`),
   * or `null` when cost is unknown.
   * @returns Unrounded USD total, or `null`.
   */
  unroundedCostUsd(): number | null {
    return this.hasMissingPrice ? null : this.rawCostUsd
  }

  /**
   * Aggregated token usage summary with 6-decimal half-up storage rounding (`§7.3`, `§12.4` item 4).
   * @returns Snapshot directly compatible with `Queries` `tokenUsage` supplier.
   */
  tokenUsage(): TokenUsageSummary {
    const estimatedCostUsd =
      this.hasMissingPrice || this.rawCostUsd === null ? null : roundCostStorage(this.rawCostUsd)
    return {
      input: this.inputTokens,
      output: this.outputTokens,
      estimatedCostUsd,
    }
  }

  /**
   * Record one or more session recovery events (`§6`, `§12.4` item 4).
   * @param count - Non-negative integer increment; defaults to `1`.
   * @returns Updated cumulative session recovery count.
   * @throws RangeError when `count` is invalid or would overflow `Number.MAX_SAFE_INTEGER`.
   */
  recordSessionRecovery(count = 1): number {
    assertNonNegativeInt(count, 'count')
    if (count > Number.MAX_SAFE_INTEGER - this.sessionRecoveryCount) {
      throw new RangeError('sessionRecoveries exceeds Number.MAX_SAFE_INTEGER')
    }
    this.sessionRecoveryCount += count
    return this.sessionRecoveryCount
  }

  /**
   * Cumulative session recovery count (`§12.4` item 4).
   * @returns Total recorded session recoveries.
   */
  sessionRecoveries(): number {
    return this.sessionRecoveryCount
  }

  /**
   * Record one HTTP request latency sample for a route (`§6`).
   * @param route - Non-empty route identifier (for example `GET /api/v1/tickets`).
   * @param status - HTTP status code (`100`–`599`).
   * @param durationMs - Non-negative finite request duration in milliseconds.
   * @throws RangeError when any argument is out of bounds.
   */
  recordHttpLatency(route: string, status: number, durationMs: number): void {
    const normalizedRoute = route.trim()
    if (normalizedRoute === '') {
      throw new RangeError('route must not be empty')
    }
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new RangeError(`status must be an HTTP status code between 100 and 599; got ${String(status)}`)
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError(`durationMs must be a non-negative finite number; got ${String(durationMs)}`)
    }

    let bucket = this.routeBuckets.get(normalizedRoute)
    if (bucket === undefined) {
      bucket = { count: 0, maxMs: 0, samples: [], statusCounts: new Map<number, number>() }
      this.routeBuckets.set(normalizedRoute, bucket)
    }

    bucket.count += 1
    if (durationMs > bucket.maxMs) {
      bucket.maxMs = durationMs
    }
    if (bucket.samples.length >= this.maxSamples) {
      bucket.samples.shift()
    }
    bucket.samples.push(durationMs)
    bucket.statusCounts.set(status, (bucket.statusCounts.get(status) ?? 0) + 1)
  }

  /**
   * Compute the HTTP latency summary for a specific route or across all routes.
   * @param route - Optional route key; when omitted, aggregates across all routes.
   * @returns `{ count, p50Ms, p95Ms, maxMs }`.
   */
  httpLatency(route?: string): HttpLatencySummary {
    if (route !== undefined) {
      const bucket = this.routeBuckets.get(route.trim())
      if (bucket === undefined) {
        return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 }
      }
      return summarizeSamples(bucket.count, bucket.maxMs, bucket.samples)
    }
    let totalCount = 0
    let overallMax = 0
    const allSamples: number[] = []
    for (const bucket of this.routeBuckets.values()) {
      totalCount += bucket.count
      if (bucket.maxMs > overallMax) overallMax = bucket.maxMs
      allSamples.push(...bucket.samples)
    }
    return summarizeSamples(totalCount, overallMax, allSamples)
  }

  /**
   * Compute Effects failure rate (`failed / (done + failed)`); delegates to {@link effectsFailureRate}.
   * @param done - Completed effects count.
   * @param failed - Failed effects count.
   * @returns Failure rate in `[0, 1]`.
   */
  effectsFailureRate(done: number, failed: number): number {
    return effectsFailureRate(done, failed)
  }

  /**
   * Update the recorded Effects queue depth and failure rate snapshot (`§6`, `§12.4` item 4).
   * @param counts - Latest effect state counts.
   * @returns Computed {@link EffectsTelemetrySnapshot}.
   */
  recordEffectsSnapshot(counts: EffectsCountsInput): EffectsTelemetrySnapshot {
    const pending = assertNonNegativeInt(counts.pending, 'pending')
    const running = assertNonNegativeInt(counts.running, 'running')
    const done = assertNonNegativeInt(counts.done, 'done')
    const failed = assertNonNegativeInt(counts.failed, 'failed')
    const cancelled = assertNonNegativeInt(counts.cancelled ?? 0, 'cancelled')
    this.effectsState = {
      queueDepth: pending + running,
      pending,
      running,
      done,
      failed,
      cancelled,
      failureRate: effectsFailureRate(done, failed),
    }
    return this.effectsState
  }

  /**
   * Refresh the Effects snapshot directly from the orchestration store (read-only).
   * @param store - Orchestration SQLite store.
   * @returns Updated {@link EffectsTelemetrySnapshot}.
   */
  refreshEffectsFromStore(store: Store): EffectsTelemetrySnapshot {
    this.effectsState = snapshotEffectsFromStore(store)
    return this.effectsState
  }

  /**
   * Produce an immutable snapshot of all local telemetry metrics for `/state` and `/health`.
   * Always asserts `remoteEndpoint: null`.
   * @returns Full {@link TelemetrySnapshot}.
   */
  snapshot(): TelemetrySnapshot {
    const byRoute: Record<string, RouteHttpLatencySummary> = {}
    let totalCount = 0
    let overallMax = 0
    const allSamples: number[] = []

    for (const [route, bucket] of this.routeBuckets.entries()) {
      const summary = summarizeSamples(bucket.count, bucket.maxMs, bucket.samples)
      const statusCounts: Record<number, number> = {}
      for (const [status, count] of bucket.statusCounts.entries()) {
        statusCounts[status] = count
      }
      byRoute[route] = {
        ...summary,
        statusCounts,
      }
      totalCount += bucket.count
      if (bucket.maxMs > overallMax) overallMax = bucket.maxMs
      allSamples.push(...bucket.samples)
    }

    return {
      remoteEndpoint: null,
      capturedAt: utcNow(this.now),
      tokenUsage: this.tokenUsage(),
      sessionRecoveries: this.sessionRecoveryCount,
      http: {
        overall: summarizeSamples(totalCount, overallMax, allSamples),
        byRoute,
      },
      effects: { ...this.effectsState },
    }
  }
}
