/**
 * Single-writer in-memory health registry (`§4`, `§6`, `§8.11`, `§12.4`).
 *
 * Subsystems report their latest liveness or degradation fact here (`github`, `feishu`,
 * `watchdog`, `mcp`, and so on), and `Queries.health()` merges these entries with live
 * store/effect/outbox checks. Every detail string is stored in English and scrubbed so
 * credentials never enter `/health` output.
 * @module @tzs/core/health
 */

import { toUtcInstant } from '@tzs/contracts'

/** Health state of a single named subsystem check (`§8.11`). */
export type HealthCheckStatus = 'ok' | 'degraded' | 'down'

/** Aggregate health state reported by `GET /health` (`§8.11`). */
export type HealthStatus = 'ok' | 'degraded'

/** One health entry recorded in {@link HealthBoard}. */
export interface HealthCheck {
  /** Stable subsystem identifier (for example `github`, `feishu`, `watchdog`). */
  readonly name: string
  /** Current subsystem state. */
  readonly status: HealthCheckStatus
  /** Operator-facing English explanation when degraded or down; never holds credentials. */
  readonly detail?: string
  /** Instant the entry was recorded, ISO 8601 UTC (`§7.2`). */
  readonly at: string
}

/** Configuration for {@link HealthBoard}. */
export interface HealthBoardOptions {
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
}

const VALID_STATUSES: readonly HealthCheckStatus[] = ['ok', 'degraded', 'down']

/**
 * Credential-shaped fragments scrubbed before any detail string is stored (`§7.8`, `§8.11`).
 *
 * Matches Bearer tokens, key/value secret pairs, and common provider token prefixes while
 * leaving normal English diagnostics intact.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bBasic\s+[A-Za-z0-9+/=]+/giu,
  /\b(?:authorization|password|passwd|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|token)\s*[:=]\s*["']?[^\s"',;]+["']?/giu,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
]

/**
 * Scrub credential-shaped fragments from an operator-facing detail string.
 * @param detail - Raw English diagnostic message.
 * @returns Sanitized detail with any credential tokens replaced by `[REDACTED]`.
 */
export function sanitizeHealthDetail(detail: string): string {
  let clean = detail
  for (const pattern of CREDENTIAL_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]')
  }
  return clean.trim()
}

/**
 * Single-writer in-memory registry of subsystem health checks (`§4`, `§8.11`).
 *
 * Each subsystem owns its own named entry and overwrites it atomically in memory. Reading
 * `checks()` or `status()` returns immutable snapshots so callers cannot mutate board state.
 */
export class HealthBoard {
  private readonly entries = new Map<string, HealthCheck>()

  /**
   * @param options - Optional injected clock.
   */
  constructor(private readonly options: HealthBoardOptions = {}) {}

  /**
   * Record or replace a named health check entry.
   * @param name - Non-empty subsystem identifier.
   * @param status - Subsystem status (`ok`, `degraded`, or `down`).
   * @param detail - Optional English detail message; credential-like tokens are redacted.
   * @param at - Optional ISO 8601 instant with timezone; defaults to the board clock.
   * @returns The stored {@link HealthCheck} entry.
   * @throws RangeError when `name` is empty or `status` is invalid.
   */
  report(name: string, status: HealthCheckStatus, detail?: string, at?: string): HealthCheck {
    const trimmedName = name.trim()
    if (trimmedName === '') {
      throw new RangeError('Health check name must not be empty')
    }
    if (!VALID_STATUSES.includes(status)) {
      throw new RangeError(`Invalid health check status: ${String(status)}`)
    }
    const instant = at === undefined ? new Date(this.now()).toISOString() : toUtcInstant(at)
    const sanitized = detail === undefined ? undefined : sanitizeHealthDetail(detail)
    const check: HealthCheck =
      sanitized !== undefined && sanitized !== ''
        ? { name: trimmedName, status, detail: sanitized, at: instant }
        : { name: trimmedName, status, at: instant }
    this.entries.set(trimmedName, check)
    return check
  }

  /**
   * Remove a named health check entry.
   * @param name - Subsystem identifier to clear.
   * @returns `true` if an entry was removed, `false` if none was registered.
   */
  clear(name: string): boolean {
    return this.entries.delete(name.trim())
  }

  /**
   * Look up a single health check entry by name.
   * @param name - Subsystem identifier.
   * @returns The recorded check, or `undefined` when absent.
   */
  get(name: string): HealthCheck | undefined {
    return this.entries.get(name.trim())
  }

  /**
   * List all recorded health checks as a fresh array.
   * @returns Current entries in registration order.
   */
  checks(): HealthCheck[] {
    return [...this.entries.values()]
  }

  /**
   * Aggregate status across all registered checks (`§8.11`).
   * @returns `'ok'` when every registered check is `'ok'` (or when none are registered); otherwise `'degraded'`.
   */
  status(): HealthStatus {
    for (const check of this.entries.values()) {
      if (check.status !== 'ok') return 'degraded'
    }
    return 'ok'
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}
