/**
 * Background credential refresh and auto check-in scheduler for Channel-Pack
 * accounts (30-minute interval, 1-hour expiry lead, explicitly covering both
 * enabled and disabled accounts with zero-leak timer teardown).
 *
 * @module @tzs/llm-our-free-model/refresh-scheduler
 */

import type { ChannelPackAccountPool, ProviderAccountEntry } from './pool.ts'

/** Background refresh scheduler interval (30 minutes). */
export const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60_000

/** Expiry lead time before a credential is proactively refreshed (1 hour). */
export const REFRESH_EXPIRY_LEAD_MS = 60 * 60_000

/** Result returned by a single account refresh callback. */
export interface AccountRefreshOutcome {
  readonly credential?: Readonly<Record<string, unknown>>
  readonly expiresAt?: number
}

/** Summary returned by {@link RefreshScheduler.refreshAll}. */
export interface RefreshAllSummary {
  readonly checked: number
  readonly refreshed: readonly string[]
  readonly skipped: readonly string[]
  readonly failed: readonly { readonly accountId: string; readonly error: string }[]
  readonly checkedIn: readonly string[]
}

/** Construction options for {@link RefreshScheduler}. */
export interface RefreshSchedulerOptions {
  readonly pool: ChannelPackAccountPool
  /** Callback refreshing one account's credential (called for BOTH enabled and disabled accounts). */
  readonly refreshAccount: (
    account: ProviderAccountEntry,
    credential: Readonly<Record<string, unknown>> | undefined,
  ) => Promise<AccountRefreshOutcome | void>
  /** Optional auto check-in hook executed for all accounts (including disabled). */
  readonly autoCheckin?: (
    account: ProviderAccountEntry,
    credential: Readonly<Record<string, unknown>> | undefined,
  ) => Promise<boolean | void>
  /** Periodic sweep interval in ms (default 30 minutes). */
  readonly intervalMs?: number
  /** Refresh accounts expiring within this lead window in ms (default 1 hour). */
  readonly expiryLeadMs?: number
  /** Clock override for deterministic tests. */
  readonly now?: () => number
  /** Optional error listener for background sweep failures. */
  readonly onError?: (error: unknown) => void
}

/**
 * Background credential refresh and auto check-in scheduler.
 *
 * - Runs on a 30-minute interval (`DEFAULT_REFRESH_INTERVAL_MS`).
 * - Refreshes any refreshable account within 1 hour (`REFRESH_EXPIRY_LEAD_MS`)
 *   of expiry — **explicitly including disabled (`enabled: false`) accounts**
 *   so their sessions and daily check-in credits stay alive.
 * - Cleans up all timers deterministically on {@link stop} with zero leaks.
 */
export class RefreshScheduler {
  private readonly pool: ChannelPackAccountPool
  private readonly refreshAccount: RefreshSchedulerOptions['refreshAccount']
  private readonly autoCheckin: RefreshSchedulerOptions['autoCheckin']
  private readonly intervalMs: number
  private readonly expiryLeadMs: number
  private readonly now: () => number
  private readonly onError: (error: unknown) => void

  private timer: ReturnType<typeof setInterval> | undefined
  private running = false
  private inFlight = false
  private generation = 0

  constructor(options: RefreshSchedulerOptions) {
    this.pool = options.pool
    this.refreshAccount = options.refreshAccount
    this.autoCheckin = options.autoCheckin
    this.intervalMs = options.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    this.expiryLeadMs = options.expiryLeadMs ?? REFRESH_EXPIRY_LEAD_MS
    this.now = options.now ?? Date.now
    this.onError = options.onError ?? (() => {})
  }

  /** Whether the periodic background timer is currently active. */
  isRunning(): boolean {
    return this.running
  }

  /** Start the periodic background refresh loop (idempotent). */
  start(): void {
    if (this.running) return
    this.running = true
    this.generation += 1
    const gen = this.generation
    this.timer = setInterval(() => {
      if (gen !== this.generation) return
      void this.refreshAll().catch(this.onError)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Stop the periodic timer immediately and prevent any in-flight reschedule. */
  stop(): void {
    this.running = false
    this.generation += 1
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * Sweep all accounts in the pool (both enabled and disabled!), refreshing any
   * refreshable account whose expiry is within `expiryLeadMs` (or missing),
   * sweeping expired rate limits, and running optional `autoCheckin`.
   *
   * @param options - Pass `{ force: true }` to refresh regardless of `expiresAt`.
   * @returns Summary of checked, refreshed, skipped, failed, and checked-in accounts.
   */
  async refreshAll(options: { readonly force?: boolean } = {}): Promise<RefreshAllSummary> {
    if (this.inFlight) {
      return { checked: 0, refreshed: [], skipped: [], failed: [], checkedIn: [] }
    }
    this.inFlight = true
    try {
      await this.pool.load()
      await this.pool.sweepExpiredRateLimits()
      await this.pool.pruneExpiredDeadModels()

      const accounts = this.pool.listAllAccounts()
      const currentNow = this.now()
      const refreshed: string[] = []
      const skipped: string[] = []
      const failed: { readonly accountId: string; readonly error: string }[] = []
      const checkedIn: string[] = []

      for (const account of accounts) {
        const credential = await this.pool.resolveCredentialForAccount(account.id, account.provider)
        const needsRefresh = account.refreshable !== false
          && (
            options.force === true
            || account.expiresAt === undefined
            || account.expiresAt - currentNow <= this.expiryLeadMs
          )

        if (needsRefresh) {
          try {
            const outcome = await this.refreshAccount(account, credential)
            if (outcome !== undefined) {
              if (outcome.credential !== undefined) {
                await this.pool.saveAccountCredential(
                  account.id,
                  outcome.credential,
                  outcome.expiresAt,
                  account.provider,
                )
              } else if (outcome.expiresAt !== undefined) {
                await this.pool.updateAccount(
                  account.id,
                  { expiresAt: outcome.expiresAt },
                  account.provider,
                )
              }
            }
            refreshed.push(account.id)
          } catch (error) {
            failed.push({
              accountId: account.id,
              error: error instanceof Error ? error.message : String(error),
            })
            this.onError(error)
          }
        } else {
          skipped.push(account.id)
        }

        if (this.autoCheckin !== undefined) {
          try {
            const latestCred = await this.pool.resolveCredentialForAccount(account.id, account.provider)
            const ok = await this.autoCheckin(account, latestCred)
            if (ok !== false) {
              checkedIn.push(account.id)
            }
          } catch (error) {
            this.onError(error)
          }
        }
      }

      return {
        checked: accounts.length,
        refreshed,
        skipped,
        failed,
        checkedIn,
      }
    } finally {
      this.inFlight = false
    }
  }
}
