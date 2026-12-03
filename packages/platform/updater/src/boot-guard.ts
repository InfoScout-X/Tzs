/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/07-RISKS-QA-OPS-AND-QUALITY.md:15
 *
 * `UpdateBootGuardPort`: the failure counter that turns a broken update into an
 * automatic rollback. Only a boot that is still `pendingVerification` counts, so
 * a promoted build and a normal shutdown can never trigger a rollback — that is
 * the guard against `SYS-23` loop-rolling a healthy Host.
 * @module @tzs/updater/boot-guard
 */

import { rm } from 'node:fs/promises'
import { V03_ERROR_CODES, type UpdateBootGuardPort, type UpdateSlotState } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import {
  readUpdaterState,
  resolveRecordedPath,
  updaterPaths,
  updateUpdaterState,
  type SlotRecord,
  type UpdateSlot,
  type UpdaterState,
} from './state.ts'

/**
 * How long a freshly activated build must stay alive before it is promoted.
 * Wave 2B's `HostSupervisor` waits this window before calling `recordBootSuccess`.
 */
export const BOOT_VERIFICATION_WINDOW_MS = 15_000

/** How many abnormal boots a pending build may have before it is rolled back. */
export const MAX_BOOT_ATTEMPTS = 2

/** The rollback that just happened, for the Wave 2B report dialog. */
export interface UpdateRollbackEvent {
  readonly code: 'UPDATE_ROLLBACK_TRIGGERED'
  /** The version that failed to boot. */
  readonly disabledVersion: string
  /** The version `activeSlot` now points at, absent when no healthy slot existed. */
  readonly restoredVersion?: string
  /** The slot now active. */
  readonly activeSlot: UpdateSlot
  /** The slot the failed version was in. */
  readonly abandonedSlot: UpdateSlot
  readonly at: string
}

/** Raised by callers that prefer an error over the returned result object. */
export class UpdateRollbackError extends TzsError {
  override readonly code: 'UPDATE_ROLLBACK_TRIGGERED'
  /** Everything the dialog needs. */
  readonly event: UpdateRollbackEvent

  constructor(event: UpdateRollbackEvent) {
    super(
      `update ${event.disabledVersion} failed to boot ${String(MAX_BOOT_ATTEMPTS)} times and was rolled back`,
      V03_ERROR_CODES.E23,
    )
    this.code = V03_ERROR_CODES.E23
    this.event = event
  }
}

/** Options for {@link createUpdateBootGuard}. */
export interface BootGuardOptions {
  readonly stateDir: string
  /** Notified after a rollback commits; a thrown error here does not undo the rollback. */
  readonly onRollback?: (event: UpdateRollbackEvent) => void
  /** Clock seam. */
  readonly now?: () => Date
}

/** The frozen port plus the rollback observation seam. */
export interface UpdateBootGuard extends UpdateBootGuardPort {
  /** The state the guard acts on, without boot bookkeeping. */
  readState(): Promise<UpdaterState>
}

function activeSlotRecord(state: UpdaterState): SlotRecord | undefined {
  return state.activeSlot === 'A' ? state.slots.A : state.slots.B
}

function idleSlot(activeSlot: UpdateSlot): UpdateSlot {
  return activeSlot === 'A' ? 'B' : 'A'
}

/**
 * Build the boot guard for one state directory.
 * @param options - state location, rollback notification and clock seam.
 * @returns the guard implementing `UpdateBootGuardPort`.
 */
export function createUpdateBootGuard(options: BootGuardOptions): UpdateBootGuard {
  const { stateDir } = options
  const now = options.now ?? ((): Date => new Date())

  return {
    async readState(): Promise<UpdaterState> {
      return readUpdaterState(stateDir)
    },

    async readActiveSlotState(): Promise<UpdateSlotState> {
      const state = await readUpdaterState(stateDir)
      return {
        activeSlot: state.activeSlot,
        pendingVerification: state.pendingVerification,
        bootAttempts: state.bootAttempts,
        version: activeSlotRecord(state)?.version ?? '',
      }
    },

    /**
     * Promote the running build: it survived its verification window, so it
     * stops being on probation. A promoted build never rolls back.
     */
    async recordBootSuccess(): Promise<void> {
      await updateUpdaterState(stateDir, (state) => {
        if (!state.pendingVerification && state.bootAttempts === 0) return { state, result: undefined }
        return {
          state: { ...state, pendingVerification: false, bootAttempts: 0 },
          result: undefined,
        }
      })
    },

    /**
     * Count one abnormal boot and roll back once the limit is reached.
     * A build that is no longer pending is left alone, which is what keeps a
     * normal shutdown after promotion from touching the active slot. The first
     * failure only increments; the second switches `activeSlot` back to the
     * healthy slot, blacklists the failed version and reports the rollback.
     * @returns `{}` while the build may still be retried, otherwise the rollback outcome.
     */
    async recordBootFailureAndMaybeRollback(): Promise<{ rolledBackTo?: UpdateSlot; disabledVersion?: string }> {
      const outcome = await updateUpdaterState<BootFailureOutcome>(stateDir, async (state) => {
        const failed = activeSlotRecord(state)
        if (!state.pendingVerification || failed === undefined) {
          return { state, result: { kind: 'ignored' } }
        }
        const attempts = state.bootAttempts + 1
        if (attempts < MAX_BOOT_ATTEMPTS) {
          return {
            state: { ...state, bootAttempts: attempts },
            result: { kind: 'retry', attempts },
          }
        }
        const abandonedSlot = state.activeSlot
        const healthySlot = idleSlot(abandonedSlot)
        const healthy = healthySlot === 'A' ? state.slots.A : state.slots.B
        const blacklistedVersions = state.blacklistedVersions.includes(failed.version)
          ? state.blacklistedVersions
          : [...state.blacklistedVersions, failed.version]

        const next: UpdaterState = {
          ...state,
          activeSlot: healthy === undefined ? abandonedSlot : healthySlot,
          slots: healthy === undefined
            ? withoutSlot(state.slots, abandonedSlot)
            : withSlot(withoutSlot(state.slots, abandonedSlot), healthySlot, healthy),
          pendingVerification: false,
          bootAttempts: 0,
          blacklistedVersions,
          lastRollback: {
            fromVersion: failed.version,
            toVersion: healthy?.version ?? '',
            rolledBackTo: healthy === undefined ? abandonedSlot : healthySlot,
            at: now().toISOString(),
          },
        }
        const event: UpdateRollbackEvent = {
          code: V03_ERROR_CODES.E23,
          disabledVersion: failed.version,
          ...healthy === undefined ? {} : { restoredVersion: healthy.version },
          activeSlot: next.activeSlot,
          abandonedSlot,
          at: next.lastRollback?.at ?? now().toISOString(),
        }
        return {
          state: next,
          result: {
            kind: 'rolled-back',
            event,
            discardedPath: resolveRecordedPath(stateDir, failed.artifactPath),
            ...healthy === undefined ? {} : { rolledBackTo: healthySlot },
          },
        }
      })

      if (outcome.kind === 'rolled-back') {
        await rm(outcome.discardedPath, { force: true }).catch(() => undefined)
        try {
          options.onRollback?.(outcome.event)
        } catch {
          // The rollback is already committed; a failing reporter must not resurrect the bad slot.
        }
        return {
          disabledVersion: outcome.event.disabledVersion,
          ...outcome.rolledBackTo === undefined ? {} : { rolledBackTo: outcome.rolledBackTo },
        }
      }
      return {}
    },
  }
}

/** What one boot-failure cycle decided. */
type BootFailureOutcome =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'retry'; readonly attempts: number }
  | {
      readonly kind: 'rolled-back'
      readonly event: UpdateRollbackEvent
      /** The failed build's artifact, deleted only after the state write commits. */
      readonly discardedPath: string
      readonly rolledBackTo?: UpdateSlot
    }

/** Drop one slot record, leaving the other exactly as it was. */
function withoutSlot(
  slots: UpdaterState['slots'],
  slot: UpdateSlot,
): UpdaterState['slots'] {
  if (slot === 'A') return slots.B === undefined ? {} : { B: slots.B }
  return slots.A === undefined ? {} : { A: slots.A }
}

/** Add one slot record without losing the other. */
function withSlot(
  slots: UpdaterState['slots'],
  slot: UpdateSlot,
  record: SlotRecord,
): UpdaterState['slots'] {
  return slot === 'A' ? { ...slots, A: record } : { ...slots, B: record }
}

/**
 * Promote a pending build once it has stayed alive for the verification window.
 * Wave 2B calls this right after the Host reports first paint; an abort (the
 * Host crashed inside the window) leaves the build on probation so the next
 * boot counts the failure.
 * @param guard - the boot guard to promote through.
 * @param options - window override and cancellation.
 * @returns `promoted` when `recordBootSuccess` ran, `aborted` when cancelled.
 */
export async function evaluateBootHealthTimer(
  guard: UpdateBootGuard,
  options: { readonly windowMs?: number; readonly signal?: AbortSignal } = {},
): Promise<'promoted' | 'aborted'> {
  // A signal that already fired means the window never ran: promoting here would
  // sign off the very build whose startup was cancelled.
  if (options.signal?.aborted === true) return 'aborted'
  const windowMs = options.windowMs ?? BOOT_VERIFICATION_WINDOW_MS
  const signal = options.signal
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, windowMs)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  } catch {
    return 'aborted'
  }
  await guard.recordBootSuccess()
  return 'promoted'
}

/** `<stateDir>/updater`, exposed so a Host can log where its slots live. */
export function bootGuardRoot(stateDir: string): string {
  return updaterPaths(stateDir).root
}
