import { join } from 'node:path'
import { OLDEST_SCHEMA, SCHEMA_VERSION } from './schema.ts'
import { Store, readSchemaVersion } from './store.ts'
import { lockDirectory, type DirectoryLock, type LockOptions } from './lock.ts'
import { DATABASE_FILE, snapshotDatabase, type SnapshotResult } from './snapshot.ts'

/** Options accepted by {@link openStateDirectory}. */
export interface StateOptions extends LockOptions {
  /** State directory holding `orchestrator.sqlite` and its snapshots. Created when absent. */
  readonly directory: string
}

/** An opened state directory: the locked store plus what the open had to record. */
export interface OpenedState {
  /** Absolute state directory. */
  readonly directory: string
  /** Open store; closed by {@link OpenedState.close}. */
  readonly store: Store
  /** Schema version the file carried before this open, or undefined when it carried none. */
  readonly previousVersion: number | undefined
  /** Pre-migration copy, written only when this open replaced an existing layout. */
  readonly snapshot: SnapshotResult | undefined
  /**
   * Closes the store and releases the directory. Idempotent, and always releases the lock, so a
   * caller that fails partway through shutdown cannot strand the directory against the next Host.
   */
  close(): Promise<void>
}

/**
 * Reports whether opening a file at `previous` will run a migration.
 *
 * A file with no recorded version is new: its layout is installed, nothing is replaced, and there
 * is no earlier state to copy. A file below `OLDEST_SCHEMA` is refused by {@link Store} rather
 * than migrated. With one shipped version this is false for every input; the predicate is separate
 * so the day a second version ships, "did this open migrate?" is answerable without re-deriving it
 * from the message of whichever error the open happened to raise.
 * @param previous - Version read from the file, or undefined when it records none.
 * @returns true when this open will replace an existing, migratable layout.
 */
export function needsMigration(previous: number | undefined): boolean {
  return previous !== undefined && previous >= OLDEST_SCHEMA && previous < SCHEMA_VERSION
}

/**
 * Opens the orchestration state directory under the single-Host lock.
 *
 * The lock comes first: two Hosts must not both decide to migrate the same file. The recorded
 * version is read before {@link Store} touches the file, so the caller learns what it replaced.
 * A failure at any step releases the lock before throwing, so a refused open never leaves the
 * directory held against the next Host.
 *
 * When {@link needsMigration} reports that the existing file will be upgraded in place, a
 * pre-migration backup is written via {@link snapshotDatabase} before {@link Store} opens the file
 * and is returned on {@link OpenedState.snapshot} (§7.7, §11.5).
 *
 * @param options - directory and lock timing.
 * @returns the locked store, the version it replaced, and the pre-migration copy if one was taken.
 * @throws DirectoryLockedError when another live Host holds the directory.
 * @throws DatabaseVersionError when the file is newer than this build or too old to migrate.
 */
export async function openStateDirectory(options: StateOptions): Promise<OpenedState> {
  const lock: DirectoryLock = await lockDirectory(options.directory, {
    ...options.staleMs === undefined ? {} : { staleMs: options.staleMs },
    ...options.waitMs === undefined ? {} : { waitMs: options.waitMs },
  })
  const unlock = async (): Promise<void> => {
    await lock.release()
  }
  try {
    const path = join(options.directory, DATABASE_FILE)
    const previousVersion = readSchemaVersion(path)
    const snapshot = needsMigration(previousVersion) ? snapshotDatabase(options.directory) : undefined
    const store = new Store(path)
    let open = true
    return {
      directory: options.directory,
      store,
      previousVersion,
      snapshot,
      async close(): Promise<void> {
        if (open) {
          open = false
          store.close()
        }
        await unlock()
      },
    }
  } catch (error) {
    try {
      await unlock()
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], 'tzs: state directory open and unlock both failed')
    }
    throw error
  }
}
