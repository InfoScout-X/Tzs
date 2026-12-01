/**
 * Single-flight periodic and command-triggered evaluation loop (`§4`, `§5.5`).
 *
 * `Passes` wakes every `intervalMs` (default 2 s) and immediately on `poke()` after a command
 * commits, evaluating due tickets, effects, and outbox rows. Overlapping triggers never run
 * two passes concurrently: they coalesce into at most one queued follow-up pass.
 * @module @tzs/core/passes
 */

/** Default evaluation cadence from `§5.5` (2 seconds). */
export const DEFAULT_PASS_INTERVAL_MS = 2_000

/** Work executed on each evaluation pass. */
export type PassEvaluator = () => void | Promise<void>

/** Configuration for {@link Passes}. */
export interface PassesOptions {
  /** Periodic evaluation interval in milliseconds; defaults to `2_000` (`§5.5`). */
  readonly intervalMs?: number
  /** Called when the evaluator throws so the loop stays alive and observable. */
  readonly onError?: (error: unknown) => void
}

/**
 * Single-flight periodic + poked evaluation runner (`§5.5`).
 *
 * Guarantees:
 * - At most one pass executes at any instant.
 * - Any number of `runOnce()` or `poke()` calls arriving while a pass is active coalesce into
 *   a single follow-up pass once the active pass finishes.
 * - `stop()` clears the periodic timer immediately and waits for the active pass to settle,
 *   leaving zero leaked timers.
 */
export class Passes {
  private readonly intervalMs: number
  private readonly onError: (error: unknown) => void
  private timer: ReturnType<typeof setInterval> | undefined
  private started = false
  private stopping = false
  private running = false
  private pendingFollowUp = false
  private activeLoop: Promise<void> | undefined
  private followUpPromise: Promise<void> | undefined
  private resolveFollowUp: (() => void) | undefined

  /**
   * @param evaluate - Evaluation function run on each pass.
   * @param options - Optional interval and error callback.
   * @throws RangeError when `intervalMs` is not a positive finite number.
   */
  constructor(
    private readonly evaluate: PassEvaluator,
    options: PassesOptions = {},
  ) {
    const intervalMs = options.intervalMs ?? DEFAULT_PASS_INTERVAL_MS
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`intervalMs must be a positive finite number; got ${String(intervalMs)}`)
    }
    this.intervalMs = intervalMs
    this.onError = options.onError ?? (() => {})
  }

  /** Whether the periodic timer is currently active. */
  isStarted(): boolean {
    return this.started
  }

  /** Whether an evaluation pass is currently executing. */
  isRunning(): boolean {
    return this.running
  }

  /**
   * Run one evaluation pass with single-flight coalescing.
   *
   * If idle, starts a pass immediately and resolves when that pass finishes. If a pass is
   * already executing, schedules at most one follow-up pass and resolves when that follow-up
   * pass finishes. While stopping, awaits the active pass without starting a new one.
   * @returns A promise that resolves when the requested pass completes.
   */
  runOnce(): Promise<void> {
    if (this.stopping) {
      return this.activeLoop ?? Promise.resolve()
    }
    if (!this.running) {
      let resolveCurrent!: () => void
      const currentDone = new Promise<void>(resolve => {
        resolveCurrent = resolve
      })
      this.launch(resolveCurrent)
      return currentDone
    }
    this.pendingFollowUp = true
    if (this.followUpPromise === undefined) {
      this.followUpPromise = new Promise<void>(resolve => {
        this.resolveFollowUp = resolve
      })
    }
    return this.followUpPromise
  }

  /**
   * Request an immediate out-of-band evaluation pass after a command commits (`§5.5`).
   *
   * Safe to call from synchronous post-commit hooks; errors are routed to `onError`.
   */
  poke(): void {
    if (this.stopping) return
    void this.runOnce()
  }

  /**
   * Start the periodic evaluation timer (`intervalMs`).
   *
   * Calling `start()` when already started is a no-op so duplicate timers can never be created.
   */
  start(): void {
    if (this.started) return
    this.stopping = false
    this.started = true
    this.timer = setInterval(() => {
      this.poke()
    }, this.intervalMs)
  }

  /**
   * Stop the periodic timer and wait for any active pass to finish cleanly.
   *
   * Cancels any queued follow-up pass so shutdown converges as soon as the active pass exits.
   * @returns A promise that resolves once no timer and no pass remain active.
   */
  async stop(): Promise<void> {
    this.stopping = true
    this.started = false
    this.pendingFollowUp = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    const pending = this.resolveFollowUp
    this.resolveFollowUp = undefined
    this.followUpPromise = undefined
    pending?.()
    if (this.activeLoop !== undefined) {
      await this.activeLoop
    }
  }

  private launch(firstResolve: () => void): void {
    this.running = true
    const loop = (async () => {
      let currentResolve: (() => void) | undefined = firstResolve
      try {
        for (;;) {
          try {
            await this.evaluate()
          } catch (error) {
            this.onError(error)
          } finally {
            currentResolve?.()
            currentResolve = undefined
          }
          if (!this.pendingFollowUp || this.stopping) break
          this.pendingFollowUp = false
          currentResolve = this.resolveFollowUp
          this.resolveFollowUp = undefined
          this.followUpPromise = undefined
        }
      } finally {
        this.running = false
        this.pendingFollowUp = false
        this.activeLoop = undefined
        const remaining = this.resolveFollowUp
        this.resolveFollowUp = undefined
        this.followUpPromise = undefined
        remaining?.()
      }
    })()
    this.activeLoop = loop
  }
}
