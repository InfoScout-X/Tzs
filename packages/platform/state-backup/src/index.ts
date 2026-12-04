/**
 * `@tzs/state-backup` — S31: one encrypted archive of the local state domains, and an
 * atomic restore that survives being moved to another machine.
 *
 * `createStateBackup` copies each SQLite database through the online page-copy API, checks
 * integrity, records SHA-256 and schema versions, and wraps everything — including credentials
 * unwrapped from the source machine's OS seal — in a `scrypt` + AES-256-GCM container.
 * `restoreStateBackup` validates the manifest, refuses a busy target with `E29`, re-seals
 * credentials with the receiving machine's backend, and swaps files in two phases with a
 * complete rollback on failure.
 * @module @tzs/state-backup
 */

export const VERSION = '0.0.0'

export type {
  StateBackupManifest,
  StateRestoreOptions,
  StateRestoreResult,
} from '@tzs/contracts'

export { createStateBackup } from './snapshot.ts'
export { restoreStateBackup } from './restore.ts'
export { StateBackupError, StateSealUnavailableError } from './errors.ts'
export { BACKUP_FORMAT } from './crypto.ts'
export { assertArchivePaths, assertSafeRelativePath, detectMissingWorkspaces, remapPaths, resolveInside } from './paths.ts'
export { collectCredentialInventory, STATE_CREDENTIAL_DIRS, STATE_CREDENTIAL_FILES } from './paths.ts'
export type { RemapPathsOptions, RemapPathsResult } from './paths.ts'
export type { ArchivedCredentials, CredentialStoreKind } from './archive.ts'
export type {
  StateBackupExportOptions,
  StateBackupExportResult,
  StateRestoreCallOptions,
  StateRestoreFaults,
} from './types.ts'
