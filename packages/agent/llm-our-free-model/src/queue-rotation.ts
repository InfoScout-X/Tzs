/**
 * `AsyncLocalStorage`-backed per-request account rotation and queue retry
 * coordinator for Channel-Pack providers (notably Qoder `10605` queuing).
 *
 * Isolates `tried` account sets, pinned active accounts, and per-account
 * refresh budgets (1 initial credential refresh + 1 auth refresh per account
 * per turn) strictly to each request's async execution context without ever
 * mutating shared adapter state or writing `modelRateLimits` on queue waits.
 *
 * @module @tzs/llm-our-free-model/queue-rotation
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { TzsError } from '@tzs/error'

/** Qoder upstream business code indicating the request is queued due to traffic. */
export const QUEUE_BUSINESS_CODE = '10605'

/** Consecutive queue retries on one account before rotating to another account. */
export const QUEUE_ROTATE_COUNT = 3

/** Elapsed queue wait time (ms) on one account before rotating to another account. */
export const QUEUE_ROTATE_ELAPSED_MS = 20_000

/** Maximum total queue retry attempts across a single turn. */
export const QUEUE_MAX_ATTEMPTS = 20

/** Upper bound (ms) on a single queue sleep interval. */
export const QUEUE_MAX_DELAY_MS = 30_000

/** Overall wall-clock deadline (ms) for queue waiting on one turn (30 minutes). */
export const QUEUE_DEADLINE_MS = 30 * 60_000

/** Error raised when an upstream provider signals a transient model queue (`10605`). */
export class ModelQueuedError extends TzsError {
  override readonly code = 'MODEL_QUEUED'
  readonly provider: string
  readonly providerCode = QUEUE_BUSINESS_CODE
  readonly retryAfterMs: number | undefined
  readonly queueInfo: Readonly<Record<string, unknown>>

  constructor(
    provider: string,
    message = 'Upstream model request is queued',
    options?: {
      readonly retryAfterMs?: number
      readonly queueInfo?: Readonly<Record<string, unknown>>
      readonly cause?: unknown
    },
  ) {
    super(`${provider}: ${message}`, 'MODEL_QUEUED', options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ModelQueuedError'
    this.provider = provider
    this.retryAfterMs = options?.retryAfterMs
    this.queueInfo = options?.queueInfo ?? {}
  }
}

/** Error raised when queue rotation exhausts attempts, deadline, or refresh budget. */
export class QueueRotationError extends TzsError {
  override readonly code: 'QUEUE_EXHAUSTED' | 'REFRESH_BUDGET_EXCEEDED' | 'NO_AVAILABLE_ACCOUNT'

  constructor(
    code: 'QUEUE_EXHAUSTED' | 'REFRESH_BUDGET_EXCEEDED' | 'NO_AVAILABLE_ACCOUNT',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, code, options)
    this.name = 'QueueRotationError'
    this.code = code
  }
}

/** Refresh budget bucket tracked independently per account per turn. */
export type RefreshBudgetKind = 'initial' | 'auth'

/** Active account binding stored inside the current request's `AsyncLocalStorage`. */
export interface PinnedAccount<TCredential = Readonly<Record<string, unknown>>> {
  readonly accountId: string
  readonly credential: TCredential
}

/** Per-request isolated rotation state held in `AsyncLocalStorage`. */
export interface QueueRotationContext<TCredential = Readonly<Record<string, unknown>>> {
  readonly provider: string
  readonly model: string
  /** Account IDs already attempted during this request turn. */
  readonly tried: Set<string>
  /** Accounts that have consumed their single initial credential refresh this turn. */
  readonly initialRefreshes: Set<string>
  /** Accounts that have consumed their single auth renewal refresh this turn. */
  readonly authRefreshes: Set<string>
  /** Currently pinned account for this turn, if any. */
  activeAccount?: PinnedAccount<TCredential>
}

/** Timing overrides for deterministic testing of {@link QueueRotation}. */
export interface QueueRotationTiming {
  readonly now?: () => number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Parameters passed to {@link QueueRotation.run}. */
export interface QueueRotationRunOptions<TCredential = Readonly<Record<string, unknown>>> {
  readonly provider: string
  readonly model: string
  /** Pick the next available account excluding `excludedIds`. */
  readonly selectAccount: (excludedIds: ReadonlySet<string>) => Promise<PinnedAccount<TCredential> | null>
  /** Optional abort signal cancelling queue sleeps immediately. */
  readonly signal?: AbortSignal
  /** Override maximum total queue attempts (default `20`). */
  readonly maxAttempts?: number
  /** Override queue wall-clock deadline in ms (default 30 minutes). */
  readonly deadlineMs?: number
}

/** Check whether a provider error code represents Qoder queue code `10605`. */
export function isQueueBusinessCode(code: unknown): boolean {
  return code === QUEUE_BUSINESS_CODE || code === Number(QUEUE_BUSINESS_CODE)
}

/**
 * Inspect an error object or payload and convert Qoder `10605` queue responses
 * into a {@link ModelQueuedError}, or return `undefined` if not a queue error.
 *
 * @param provider - Provider ID (e.g. `'qoder'` or `'qodercn'`).
 * @param error - Unknown error thrown by a transport.
 * @returns Normalized {@link ModelQueuedError} or `undefined`.
 */
export function asModelQueuedError(provider: string, error: unknown): ModelQueuedError | undefined {
  if (error instanceof ModelQueuedError) {
    return error
  }
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  const rec = error as Record<string, unknown>
  const code = rec.providerCode ?? rec.code
  if (!isQueueBusinessCode(code)) {
    return undefined
  }
  let retryAfterMs: number | undefined
  if (typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0) {
    retryAfterMs = Math.min(Math.trunc(rec.retryAfterMs), QUEUE_MAX_DELAY_MS)
  } else if (typeof rec.message === 'string' && rec.message.trim().startsWith('{')) {
    try {
      const nested = JSON.parse(rec.message) as Record<string, unknown>
      const rawMs = typeof nested.retry_after_ms === 'number'
        ? nested.retry_after_ms
        : typeof nested.retryAfterMs === 'number'
          ? nested.retryAfterMs
          : typeof nested.retryAfterSeconds === 'number'
            ? nested.retryAfterSeconds * 1_000
            : undefined
      if (rawMs !== undefined && Number.isFinite(rawMs) && rawMs >= 0) {
        retryAfterMs = Math.min(Math.trunc(rawMs), QUEUE_MAX_DELAY_MS)
      }
    } catch {
      // Ignore malformed nested queue JSON.
    }
  }
  const message = typeof rec.message === 'string' && rec.message.trim() !== ''
    ? rec.message
    : 'Upstream model request is queued (code 10605)'
  return new ModelQueuedError(provider, message, {
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    cause: error,
  })
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Queue wait aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * `AsyncLocalStorage`-backed queue & account rotation coordinator.
 *
 * Guarantees:
 * - Concurrent requests on the same provider never share `tried`, pinned
 *   accounts, or refresh budgets.
 * - Each account gets at most 1 `'initial'` refresh and 1 `'auth'` refresh
 *   within a single turn.
 * - Qoder `10605` queue responses retry the pinned account until either
 *   `queued >= 3` or `elapsed >= 20_000 ms`, then rotate to the next untried
 *   account WITHOUT writing `modelRateLimits`.
 */
export class QueueRotation {
  private readonly storage = new AsyncLocalStorage<QueueRotationContext>()
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(timing: QueueRotationTiming = {}) {
    this.now = timing.now ?? Date.now
    this.sleep = timing.sleep ?? defaultSleep
  }

  /** Return the active per-request rotation context, or `undefined` outside {@link run}. */
  currentContext(): QueueRotationContext | undefined {
    return this.storage.getStore()
  }

  /** Return the currently pinned account ID for the active request, if any. */
  currentAccountId(): string | undefined {
    return this.storage.getStore()?.activeAccount?.accountId
  }

  /**
   * Consume one refresh budget slot (`'initial'` or `'auth'`) for `accountId`
   * within the current request turn.
   *
   * @param accountId - Account identifier being refreshed.
   * @param kind - `'initial'` (pre-dispatch refresh) or `'auth'` (401/token renewal).
   * @returns `true` if the refresh is permitted, `false` if already consumed this turn.
   */
  consumeRefreshBudget(accountId: string, kind: RefreshBudgetKind): boolean {
    const ctx = this.storage.getStore()
    if (ctx === undefined) {
      return true
    }
    const bucket = kind === 'auth' ? ctx.authRefreshes : ctx.initialRefreshes
    if (bucket.has(accountId)) {
      return false
    }
    bucket.add(accountId)
    return true
  }

  /**
   * Execute an account refresh guarded by the per-turn refresh budget
   * (1 initial + 1 auth refresh per account/turn).
   *
   * @param accountId - Account being refreshed.
   * @param kind - Budget bucket (`'initial'` or `'auth'`).
   * @param refreshFn - Async refresh implementation.
   * @returns Result of `refreshFn`.
   * @throws {QueueRotationError} `REFRESH_BUDGET_EXCEEDED` when budget was already spent.
   */
  async withRefreshBudget<T>(
    accountId: string,
    kind: RefreshBudgetKind,
    refreshFn: () => Promise<T>,
  ): Promise<T> {
    if (!this.consumeRefreshBudget(accountId, kind)) {
      const ctx = this.storage.getStore()
      const provider = ctx?.provider ?? 'channel-pack'
      throw new QueueRotationError(
        'REFRESH_BUDGET_EXCEEDED',
        `${provider}: ${kind} refresh budget already exhausted for account ${accountId} in this turn`,
      )
    }
    return refreshFn()
  }

  /**
   * Pin an account as active and record it in the current request's `tried` set.
   *
   * @param account - Account to pin.
   */
  pinAccount<TCredential>(account: PinnedAccount<TCredential>): void {
    const ctx = this.storage.getStore()
    if (ctx === undefined) return
    ctx.activeAccount = account as unknown as PinnedAccount
    ctx.tried.add(account.accountId)
  }

  /**
   * Execute `attempt` inside an isolated `AsyncLocalStorage` turn context with
   * automatic Qoder `10605` queue waiting and account rotation after
   * `queued >= 3 || elapsed >= 20_000 ms` (without writing `modelRateLimits`).
   *
   * @param options - Provider, model, account selector, and optional signal/limits.
   * @param attempt - Upstream execution function receiving the pinned account.
   * @returns Result produced by `attempt`.
   */
  async run<T, TCredential = Readonly<Record<string, unknown>>>(
    options: QueueRotationRunOptions<TCredential>,
    attempt: (account: PinnedAccount<TCredential>, context: QueueRotationContext<TCredential>) => Promise<T>,
  ): Promise<T> {
    const context: QueueRotationContext<TCredential> = {
      provider: options.provider,
      model: options.model,
      tried: new Set<string>(),
      initialRefreshes: new Set<string>(),
      authRefreshes: new Set<string>(),
    }

    const maxAttempts = options.maxAttempts ?? QUEUE_MAX_ATTEMPTS
    const deadline = this.now() + (options.deadlineMs ?? QUEUE_DEADLINE_MS)

    return this.storage.run(context as QueueRotationContext, async () => {
      const initial = await options.selectAccount(context.tried)
      if (initial === null) {
        throw new QueueRotationError(
          'NO_AVAILABLE_ACCOUNT',
          `${options.provider}: no available account for model "${options.model}"`,
        )
      }
      context.activeAccount = initial
      context.tried.add(initial.accountId)

      let totalQueueAttempts = 0
      let queuedOnCurrent = 0
      let queuedSince: number | undefined

      for (;;) {
        options.signal?.throwIfAborted()
        if (this.now() >= deadline) {
          throw new QueueRotationError(
            'QUEUE_EXHAUSTED',
            `${options.provider}: queue wait deadline exceeded for model "${options.model}"`,
          )
        }

        const pinned = context.activeAccount
        if (pinned === undefined) {
          throw new QueueRotationError(
            'NO_AVAILABLE_ACCOUNT',
            `${options.provider}: no pinned account available for model "${options.model}"`,
          )
        }

        try {
          return await attempt(pinned, context)
        } catch (error) {
          const queuedErr = asModelQueuedError(options.provider, error)
          if (queuedErr === undefined) {
            throw error
          }

          options.signal?.throwIfAborted()
          totalQueueAttempts += 1
          if (totalQueueAttempts > maxAttempts || this.now() >= deadline) {
            throw new QueueRotationError(
              'QUEUE_EXHAUSTED',
              `${options.provider}: queue retry limit exhausted for model "${options.model}"`,
              { cause: queuedErr },
            )
          }

          queuedOnCurrent += 1
          const currentNow = this.now()
          queuedSince ??= currentNow

          // Rotate without writing modelRateLimits once queued >= 3 or elapsed >= 20s.
          if (queuedOnCurrent >= QUEUE_ROTATE_COUNT || currentNow - queuedSince >= QUEUE_ROTATE_ELAPSED_MS) {
            queuedOnCurrent = 0
            queuedSince = currentNow
            const next = await options.selectAccount(context.tried)
            if (next !== null) {
              context.activeAccount = next
              context.tried.add(next.accountId)
              continue
            }
          }

          const remainingMs = Math.max(0, deadline - this.now())
          const delayMs = Math.min(
            Math.max(100, queuedErr.retryAfterMs ?? 1_000),
            QUEUE_MAX_DELAY_MS,
            remainingMs,
          )
          await this.sleep(delayMs, options.signal)
        }
      }
    })
  }
}
