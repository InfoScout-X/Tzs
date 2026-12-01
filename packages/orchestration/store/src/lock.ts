import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { TzsError } from '@tzs/error'
import lockfile from 'proper-lockfile'

/** Name of the lock file created inside the state directory. */
export const LOCK_FILE = 'orchestrator.lock'

/**
 * Error raised when another process holds the state directory.
 *
 * The message names the directory so an operator can find the running Host instead of guessing
 * which file is contended.
 */
export class DirectoryLockedError extends TzsError {
  /** @param message - Operator-facing explanation naming the directory. */
  constructor(message: string) {
    super(message, 'state-directory-locked')
  }
}

/** Handle for a held lock; calling `release` a second time is a no-op. */
export interface DirectoryLock {
  /** Absolute path of the directory this handle locked. */
  readonly directory: string
  /** Releases the lock. Idempotent. */
  release(): Promise<void>
}

/** Options accepted by {@link lockDirectory}. */
export interface LockOptions {
  /**
   * Age in milliseconds after which a lock whose holder stopped refreshing counts as abandoned.
   * A Host killed without cleanup leaves a lock behind; the next start waits this long at most.
   */
  readonly staleMs?: number
  /** Total time to keep retrying while a lock looks abandoned. Zero fails on the first attempt. */
  readonly waitMs?: number
}

/** Stale window from §5.5: a lock left by a killed Host expires after this long. */
export const DEFAULT_STALE_MS = 30_000
/** Default wait: long enough to outlive a stale lock, short enough that a second launch reports failure promptly. */
export const DEFAULT_WAIT_MS = 35_000

/**
 * Takes the single-Host lock on `directory`.
 *
 * proper-lockfile refuses to lock a path that does not exist, so the directory is created first.
 * A live holder makes this throw immediately once `waitMs` is exhausted; an abandoned lock is taken
 * over after `staleMs`, which is what lets a Host restarted within the stale window recover.
 *
 * @param directory - State directory to lock; created with owner-only permissions when absent.
 * @param options - Stale window and retry budget.
 * @throws DirectoryLockedError when another live process holds the directory.
 */
export async function lockDirectory(directory: string, options: LockOptions = {}): Promise<DirectoryLock> {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const target = join(directory, LOCK_FILE)
  const retries = waitMs <= 0 ? 0 : Math.max(1, Math.ceil(waitMs / 1_000))
  try {
    const release = await lockfile.lock(target, {
      stale: staleMs,
      retries: { retries, factor: 1, minTimeout: 1_000, maxTimeout: 1_000 },
      realpath: false,
    })
    let held = true
    return {
      directory,
      async release(): Promise<void> {
        if (!held) return
        held = false
        await release()
      },
    }
  } catch (error) {
    throw new DirectoryLockedError(
      `Another Tzs host holds the state directory ${JSON.stringify(directory)}. `
        + `Stop it, or wait ${String(Math.round(staleMs / 1_000))}s for an abandoned lock to expire. `
        + `Underlying error: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Reports whether a lock is currently held on `directory`.
 * Used by tests and by the health probe; it does not take the lock.
 * @param directory - State directory to inspect.
 */
export async function lockHeldBySomeone(directory: string): Promise<boolean> {
  try {
    return await lockfile.check(join(directory, LOCK_FILE), { realpath: false })
  } catch {
    return false
  }
}
