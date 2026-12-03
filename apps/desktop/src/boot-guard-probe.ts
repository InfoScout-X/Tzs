/**
 * 复用形态: F5 | 来源: packages/platform/updater:src/boot-guard.ts:28-135
 *
 * S26: the Shell half of the update rollback guard.
 *
 * `@tzs/updater` owns the counter and the slot switch; this module owns the
 * three boot moments the Shell can observe.
 *
 * - `arm()` before `HostSupervisor.start()`. A durable mark records that a boot
 *   is in flight, so a launch that dies without ever reaching the handshake —
 *   the one case the process cannot report itself — is still counted by the
 *   next launch. Counting here is what bounds a crash loop.
 * - `noteReady()` once the `§8.13` handshake succeeded: the build now has
 *   {@link BOOT_VERIFICATION_WINDOW_MS} to prove it stays up, then it is
 *   promoted.
 * - `noteFailure()` when the Host died before promotion: counts one attempt for
 *   this launch, and on the second consecutive failure `@tzs/updater` switches
 *   slots and reports the rollback, which the Shell acts on instead of
 *   restarting the broken build again.
 *
 * One launch counts every failed Host start, because the Supervisor retries the
 * same build in-process: the second consecutive failure is exactly the case the
 * guard exists for. `MAX_BOOT_ATTEMPTS` in `@tzs/updater` bounds the count, so a
 * crash loop ends in a rollback rather than an endless restart.
 */

import type { UpdateBootGuardPort, UpdateSlotState } from '@tzs/contracts/src/v03-ports.ts'

// Mirror the updater's boot contract without importing its Host-only runtime.
export const BOOT_VERIFICATION_WINDOW_MS = 15_000

/** Result of {@link BootProbe.arm}. */
export type BootStart =
  | { readonly kind: 'not-pending'; readonly state: UpdateSlotState }
  | { readonly kind: 'probation'; readonly state: UpdateSlotState }
  | { readonly kind: 'rolled-back'; readonly rolledBackTo?: 'A' | 'B'; readonly disabledVersion?: string }

/** What `recordBootFailureAndMaybeRollback` reports; empty means "retry allowed". */
export interface BootFailureOutcome {
  readonly rolledBackTo?: 'A' | 'B'
  readonly disabledVersion?: string
}

/** Durable "a boot was armed and never promoted" flag. A file on disk, a boolean in tests. */
export interface BootAttemptMark {
  read(): boolean
  write(): void
  clear(): void
}

/** Timer seam, the same shape the Supervisor takes. */
export interface BootProbeTimers {
  setTimeout(action: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface BootProbeOptions {
  readonly guard: UpdateBootGuardPort
  readonly mark: BootAttemptMark
  readonly windowMs?: number
  readonly timers?: BootProbeTimers
  /** Observes every recorded failure, for the crash diagnostics log. */
  readonly onFailure?: (outcome: BootFailureOutcome, state: UpdateSlotState) => void
}

export interface BootProbe {
  /** Read the active slot and count a boot a previous launch left unaccounted for. */
  arm(): Promise<BootStart>
  /** The Host completed its handshake: open the stability window. */
  noteReady(): void
  /** The Host failed before promotion; returns the rollback when it happened. */
  noteFailure(): Promise<BootFailureOutcome>
  /** Stop judging this boot without counting anything (app quitting). */
  dispose(): void
}

const UNKNOWN_STATE: UpdateSlotState = {
  activeSlot: 'A', pendingVerification: false, bootAttempts: 0, version: '',
}

/**
 * Build the probe for one application launch.
 * @throws when `arm()` runs twice — one launch judges one boot.
 */
export function createBootProbe(options: BootProbeOptions): BootProbe {
  const windowMs = options.windowMs ?? BOOT_VERIFICATION_WINDOW_MS
  const timers = options.timers ?? { setTimeout, clearTimeout }
  let armed = false
  let settled = false
  let timer: unknown
  let state: UpdateSlotState | undefined

  const clearTimer = (): void => {
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = undefined
  }

  const fail = async (): Promise<BootFailureOutcome> => {
    const outcome = await options.guard.recordBootFailureAndMaybeRollback()
    options.onFailure?.(outcome, state ?? UNKNOWN_STATE)
    if (outcome.rolledBackTo !== undefined) {
      settled = true
      options.mark.clear()
    }
    return outcome
  }

  return {
    async arm(): Promise<BootStart> {
      if (armed || settled) throw new Error('This boot was already judged')
      state = await options.guard.readActiveSlotState()
      if (!state.pendingVerification) {
        // A promoted build: nothing to count, and no stale mark may outlive it.
        settled = true
        options.mark.clear()
        return { kind: 'not-pending', state }
      }
      armed = true
      const lost = options.mark.read()
      options.mark.write()
      if (!lost) return { kind: 'probation', state }
      const outcome = await fail()
      if (outcome.rolledBackTo === undefined) return { kind: 'probation', state }
      return { kind: 'rolled-back', ...outcome }
    },

    noteReady(): void {
      if (!armed || settled) return
      clearTimer()
      timer = timers.setTimeout(() => {
        timer = undefined
        armed = false
        settled = true
        options.mark.clear()
        void options.guard.recordBootSuccess().catch(() => undefined)
      }, windowMs)
    },

    async noteFailure(): Promise<BootFailureOutcome> {
      // Still armed: a second failure in the same launch must still be counted,
      // otherwise the Supervisor's own retries would hide the crash loop.
      if (!armed || settled) return {}
      clearTimer()
      return fail()
    },

    dispose(): void {
      clearTimer()
      if (armed && !settled) options.mark.clear()
      settled = true
    },
  }
}
