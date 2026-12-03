// 复用形态: F2 | 来源: packages/boot/plugin-manager/src/index.ts:1261

/**
 * `§5.8` profile operation log, snapshot store and `§8.1` boot reconciliation.
 *
 * The log is the crash-safety anchor `D1` installs through: a mutating bundle operation
 * persists its phase and its original-file snapshot *before* the package manager runs, so a
 * Host killed mid-install decides what to compensate from the recorded phase plus the bytes
 * on disk instead of guessing that a commit succeeded.
 *
 * Format gating follows the SQLite store's order — read the version, refuse to touch anything
 * that is not ours, and only then write. A log this build cannot read leaves the profile
 * byte-identical and raises `bundle-management-unavailable` (503) on the write paths, while
 * read projections keep serving the current bundle list (S17.1 difficulty 2).
 *
 * @module @tzs/compat/bundle-installer
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { writeFileAtomic } from '@tzs/atomic-write'
import { ApiError } from '@tzs/contracts'
import { readPackageBundle, readProfileBundles, withProfileBundles, type TzsPackageManifest } from '@tzs/package-manifest'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { projectSafeDiagnostics, text as redactedText } from './diagnostics.ts'
import { parsePluginPermissions, requiresInstallApproval, type PluginPermissions } from './permissions.ts'
import { evaluateCompatibility } from './preflight.ts'
import { isValidSemVerRange } from './semver.ts'

/** Version of the profile operation-log document this build reads and writes. */
export const OPERATION_LOG_SCHEMA_VERSION = 1

/**
 * Every phase a persisted operation record may hold (§8.4, §8.5).
 *
 * The set is closed on purpose: a record outside it means the file was written by a build
 * that knows phases this one does not, and guessing at an unknown phase would either skip a
 * needed compensation or repeat a finished one.
 */
export const OPERATION_PHASES = [
  'preflight',
  'awaiting_approval',
  'installing',
  'applying',
  'committed',
  'cancelled',
  'rejected',
  'compensating',
  'rolled_back',
  'recovery_required',
] as const

/** One value of {@link OPERATION_PHASES}. */
export type OperationPhase = (typeof OPERATION_PHASES)[number]

/** Phases that need no further action from a later start. */
const TERMINAL_PHASES = new Set<OperationPhase>(['committed', 'cancelled', 'rejected', 'rolled_back'])

/** Phases whose work stopped mid-flight; §8.5 compensates them from the recorded phase. */
const RECOVERABLE_PHASES = new Set<OperationPhase>(['installing', 'applying', 'compensating'])

/** §5.8 retention: approval and terminal idempotency results live this long. */
export const RETENTION_MS = 24 * 60 * 60 * 1_000

/** Stale window for the profile writer lock; a Host killed without cleanup frees it after this. */
export const DEFAULT_PROFILE_LOCK_STALE_MS = 30_000

/** Default wait for the profile writer lock; long enough to outlive a stale lock. */
export const DEFAULT_PROFILE_LOCK_WAIT_MS = 35_000

const PLUGIN_MANAGER_DIR = '.plugin-manager'
const OPERATIONS_LOG_FILE = 'operations.json'
const OPERATIONS_DIR = 'operations'
const SNAPSHOT_FILES_DIR = 'files'
const SNAPSHOT_MANIFEST_FILE = 'manifest.json'

/** Charset and length shared with the idempotency key rule in §5.8. */
const OPERATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

/** `§5.8`: every persisted timestamp is ISO 8601 UTC with milliseconds. */
const IsoTimestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'expected an ISO 8601 UTC timestamp with milliseconds')

const OperationApprovalSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  decidedBy: z.string().min(1),
  decidedAt: IsoTimestamp,
})

const OperationErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  retryable: z.boolean(),
})

/**
 * One row of `<profile>/.plugin-manager/operations.json` (§5.8).
 *
 * `idempotencyKey`, `approval`, `terminalResponse`, `snapshotRef` and `error` are optional
 * because a record gains them as it advances: `preflight` has none of them yet, and `committed`
 * keeps the response it must replay.
 */
export const OperationRecordSchema = z.object({
  installId: z.string().min(1),
  principal: z.string().min(1),
  method: z.enum(['POST', 'DELETE']),
  target: z.string().min(1),
  requestDigest: z.string().min(1),
  phase: z.enum(OPERATION_PHASES),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
  idempotencyKey: z.string().regex(OPERATION_ID_RE).optional(),
  approval: OperationApprovalSchema.optional(),
  terminalResponse: z.object({ status: z.number().int(), body: z.unknown() }).optional(),
  snapshotRef: z.string().min(1).optional(),
  error: OperationErrorSchema.optional(),
  // §8.1 step 1 / §8.6: the approval binding is recorded before the lock is released, so the
  // approval request can prove it resumes the same target, version and permission set.
  preflightVersion: z.string().min(1).optional(),
  permissions: z.unknown().optional(),
  expiresAt: IsoTimestamp.optional(),
  consumed: z.boolean().optional(),
  // §4.4.1: profile-relative path of the pnpm log this operation wrote, if it ran one.
  logRef: z.string().min(1).optional(),
})

/** A validated operation record. */
export type ProfileOperationRecord = z.infer<typeof OperationRecordSchema>

/**
 * The whole operation-log document (§5.8, §5.9).
 *
 * `revision` is the `ETag` revision the bundle API hands out; it advances on every committed
 * mutation of the document and never on a rejected one.
 */
export const OperationLogSchema = z.object({
  schemaVersion: z.literal(OPERATION_LOG_SCHEMA_VERSION),
  revision: z.number().int().min(1),
  operations: z.array(OperationRecordSchema),
})

/** A validated operation-log document. */
export type ProfileOperationsLog = z.infer<typeof OperationLogSchema>

/** One snapshotted file: what it looked like before the operation touched it. */
export interface SnapshotFileEntry {
  /** Profile-relative path using `/` separators. */
  readonly relativePath: string
  /** Whether the file existed before the operation; `false` means "rollback deletes it". */
  readonly existed: boolean
  /** SHA-256 of the original bytes, or `null` when the file did not exist. */
  readonly sha256: string | null
  /** Original size in bytes, or `null` when the file did not exist. */
  readonly size: number | null
}

/** Index of one snapshot directory (`operations/<installId>/manifest.json`). */
export interface SnapshotManifest {
  readonly schemaVersion: 1
  readonly installId: string
  readonly createdAt: string
  readonly files: readonly SnapshotFileEntry[]
}

/** Options for the profile writer lock. */
export interface ProfileLockOptions {
  /** Age after which a lock whose holder vanished counts as abandoned. */
  readonly staleMs?: number | undefined
  /** Total time to keep retrying while the lock looks abandoned. */
  readonly waitMs?: number | undefined
}

/** Result of {@link openAndValidateOperationsLog}. */
export interface OpenedOperationsLog {
  /** Resolved profile directory the log belongs to. */
  readonly profileDir: string
  /** Absolute path of `operations.json`. */
  readonly path: string
  /** The validated document. */
  readonly log: ProfileOperationsLog
  /** Whether this call created the document (first start on an older profile). */
  readonly initialized: boolean
}

/** An operation a later start must compensate or finish (§8.1 row 1, §8.5). */
export interface PendingRecovery {
  readonly installId: string
  readonly phase: OperationPhase
  readonly target: string
  /** Snapshot directory when one exists on disk. */
  readonly snapshotDir: string | null
}

/** Why bundle management is unavailable, safe to expose on `/health` (§4.4). */
export interface ManagementUnavailable {
  /** Stage attribution; `operation-log-format` for format failures (§6.5). */
  readonly failedAt: string
  /** Machine-readable reason within that stage. */
  readonly reason: string
  /** Stored `schemaVersion` when the document carried a numeric one. */
  readonly schemaVersion?: number | undefined
}

/**
 * One bounded diagnostic event about the operation log (§4.4, §4.4.1).
 *
 * The shape is closed on purpose. Everything a refusal could otherwise leak — the profile
 * path, the document's bytes, the package spec, the request body — stays out of it: only the
 * stage (`failedAt`), the machine-readable reason, the version the file declared and the
 * caller's own trace id travel with it. That is the whole list §4.4 asks to keep for
 * correlation, and the least a reader needs to tell "no log yet" from "log from a newer build".
 */
export interface OperationLogDiagnostic {
  /** ISO 8601 UTC milliseconds, the same format the log itself persists. */
  readonly utc: string
  /** Which entry point observed the event. */
  readonly operation: 'open' | 'reconcile' | 'write' | 'install'
  /** Outcome, without any payload: an initialised log, a usable one, or a refusal. */
  readonly result: 'initialized' | 'existing' | 'written' | 'reconciled' | 'rejected' | 'installed' | 'failed'
  /** Stage attribution for a refusal (§6.5). */
  readonly failedAt?: string | undefined
  /** Machine-readable reason within that stage. */
  readonly reason?: string | undefined
  /** `schemaVersion` the document declared, when it carried a numeric one. */
  readonly schemaVersion?: number | undefined
  /** Revision of the document this event is about, when it was readable. */
  readonly revision?: number | undefined
  /** Caller-supplied trace id, threaded from the request layer (§4.4). */
  readonly traceId?: string | undefined
  /**
   * Projected failure detail: `error.message`, its nested `cause`, and the child's
   * `stdout`/`stderr`, already masked by `projectSafeDiagnostics` (§4.4.1). Never raw.
   */
  readonly detail?: Readonly<Record<string, unknown>> | undefined
}

/** Receives {@link OperationLogDiagnostic} events; the caller decides where they are archived. */
export type OperationLogDiagnosticSink = (record: OperationLogDiagnostic) => void

/** Options shared by the entry points that report diagnostics. */
export interface DiagnosticOptions {
  /** Clock override for deterministic tests. */
  readonly now?: (() => Date) | undefined
  /** Caller's trace id, carried into every diagnostic this call reports. */
  readonly traceId?: string | undefined
  /** Sink for the bounded events; omitted means the call reports nothing. */
  readonly onDiagnostic?: OperationLogDiagnosticSink | undefined
}

/** Result of {@link reconcileOnBoot}. */
export interface BootReconciliation {
  /** `false` when the log cannot be read; reads keep working, writes must answer 503. */
  readonly managementAvailable: boolean
  /** Populated exactly when {@link BootReconciliation.managementAvailable} is `false`. */
  readonly unavailable: ManagementUnavailable | undefined
  /** The document after reconciliation, or `undefined` when it could not be read. */
  readonly log: ProfileOperationsLog | undefined
  /** Operations a later slice compensates through §8.5. */
  readonly needsRecovery: readonly PendingRecovery[]
  /** Targets whose writes stay blocked until their recovery finishes. */
  readonly blockedTargets: readonly string[]
  /** Operations moved to `cancelled` by this pass. */
  readonly cancelled: readonly string[]
  /** Operations moved to `cancelled` because their approval window closed. */
  readonly expired: readonly string[]
  /** Terminal operations dropped by the 24-hour retention sweep. */
  readonly cleaned: readonly string[]
  /** Operations still waiting for an operator decision. */
  readonly awaitingApproval: readonly string[]
}

/** Options for {@link reconcileOnBoot}. */
export interface ReconcileOptions extends ProfileLockOptions, DiagnosticOptions {
  /** Retention window override; defaults to {@link RETENTION_MS}. */
  readonly retentionMs?: number | undefined
  /** Window for `pnpm` transcripts; defaults to {@link PNPM_LOG_RETENTION_MS}. */
  readonly logRetentionMs?: number | undefined
}

/** Options for {@link openAndValidateOperationsLog}. */
export type OpenOptions = ProfileLockOptions & DiagnosticOptions

/** Options for {@link writeOperationsLog}. */
export type WriteOptions = ProfileLockOptions & DiagnosticOptions

/**
 * The profile operation log cannot be read or written safely right now.
 *
 * Carries the `bundle-management-unavailable` code so a handler that surfaces it answers 503
 * without translating anything, and the `failedAt` stage attribution §6.5 asks for.
 */
export class BundleManagementUnavailableError extends ApiError {
  constructor(message: string, details: Readonly<Record<string, unknown>>, options?: ErrorOptions) {
    super('bundle-management-unavailable', message, details, options)
    this.name = 'BundleManagementUnavailableError'
  }
}

/**
 * Path of the operation log inside a profile (§5.8).
 * @param profileDir - profile directory.
 * @returns absolute path of `operations.json`.
 */
export function operationsLogPath(profileDir: string): string {
  return join(resolve(profileDir), PLUGIN_MANAGER_DIR, OPERATIONS_LOG_FILE)
}

/**
 * Path of one operation's snapshot directory (§5.8).
 * @param profileDir - profile directory.
 * @param installId - operation id; must match the idempotency charset.
 * @returns absolute path of `operations/<installId>/`.
 * @throws ApiError `invalid-params` when the id would escape the directory.
 */
export function operationSnapshotDir(profileDir: string, installId: string): string {
  assertOperationId(installId)
  return join(resolve(profileDir), PLUGIN_MANAGER_DIR, OPERATIONS_DIR, installId)
}

/**
 * A fresh document for a profile that has never been managed (§5.9).
 * @returns `{schemaVersion: 1, revision: 1, operations: []}`.
 */
export function createEmptyOperationsLog(): ProfileOperationsLog {
  return { schemaVersion: OPERATION_LOG_SCHEMA_VERSION, revision: 1, operations: [] }
}

/**
 * Whether a phase needs no further action.
 * @param phase - persisted phase.
 * @returns `true` for `committed`, `cancelled`, `rejected` and `rolled_back`.
 */
export function isTerminalPhase(phase: OperationPhase): boolean {
  return TERMINAL_PHASES.has(phase)
}

/**
 * Read and validate the operation log without taking the lock.
 *
 * Used by read projections, which must keep answering from a document they cannot write: an
 * unreadable log raises the same 503 error as the write path rather than an empty list, so a
 * degraded profile never looks like an unmanaged one.
 *
 * @param profileDir - profile directory.
 * @returns the validated document, or `undefined` when the profile has no log yet.
 * @throws BundleManagementUnavailableError when the document exists but this build cannot use it.
 */
export async function readOperationsLog(profileDir: string): Promise<ProfileOperationsLog | undefined> {
  return await readOperationsLogDocument(operationsLogPath(profileDir))
}

/**
 * Open the operation log under the profile writer lock, initialising it on first use.
 *
 * Initialisation happens only for a profile whose `package.json` is a JSON object, and only
 * when `operations.json` is absent — an existing document is never rewritten, which is what
 * makes a second start byte-identical and keeps the recorded selection order intact.
 *
 * @param profileDir - profile directory.
 * @param options - lock timing overrides plus the diagnostic sink.
 * @returns the validated document plus whether this call created it.
 * @throws BundleManagementUnavailableError when the existing document is not usable.
 * @throws ApiError `conflict` when another writer holds the profile lock.
 */
export async function openAndValidateOperationsLog(
  profileDir: string,
  options: OpenOptions = {},
): Promise<OpenedOperationsLog> {
  const dir = resolve(profileDir)
  let opened: OpenedOperationsLog
  try {
    opened = await withProfileLock(dir, async () => await openUnderLock(dir), options)
  } catch (error) {
    if (error instanceof BundleManagementUnavailableError) {
      reportDiagnostic(options, { operation: 'open', result: 'rejected', ...toUnavailable(error) })
    }
    throw error
  }
  reportDiagnostic(options, {
    operation: 'open',
    result: opened.initialized ? 'initialized' : 'existing',
    revision: opened.log.revision,
  })
  return opened
}

/**
 * Persist a document under the profile writer lock.
 *
 * Callers pass the document they just mutated; the schema is re-validated so a bug cannot write
 * a file the next start would refuse.
 *
 * @param profileDir - profile directory.
 * @param log - document to write.
 * @param options - lock timing overrides plus the diagnostic sink.
 * @throws ApiError `conflict` when another writer holds the profile lock.
 * @throws BundleManagementUnavailableError when the document on disk is not usable.
 */
export async function writeOperationsLog(
  profileDir: string,
  log: ProfileOperationsLog,
  options: WriteOptions = {},
): Promise<void> {
  const dir = resolve(profileDir)
  const validated = OperationLogSchema.parse(log)
  const path = operationsLogPath(dir)
  try {
    await withProfileLock(dir, async () => {
      // Read before write, like the SQLite store: a document this build cannot parse (a newer
      // schema, an illegal phase) must never be replaced with this build's format.
      await readOperationsLogDocument(path)
      await writeFileAtomic(path, serializeOperationsLog(validated), { mode: 0o600, dirMode: 0o700 })
    }, options)
  } catch (error) {
    if (error instanceof BundleManagementUnavailableError) {
      reportDiagnostic(options, { operation: 'write', result: 'rejected', ...toUnavailable(error) })
    }
    throw error
  }
  reportDiagnostic(options, { operation: 'write', result: 'written', revision: validated.revision })
}

/**
 * Snapshot the files an operation is about to let `pnpm` rewrite (§8.1 step 2, §5.8).
 *
 * Every path is checked to stay inside the profile before anything is read, so a crafted
 * relative name cannot pull host files into the snapshot tree. Files that do not exist yet are
 * recorded as "absent" — rollback then knows to delete whatever the installer created.
 *
 * @param profileDir - profile directory.
 * @param installId - operation id owning the snapshot.
 * @param targetRelativeFiles - profile-relative paths to capture.
 * @param options - clock override.
 * @returns the manifest written to `operations/<installId>/manifest.json`.
 * @throws ApiError `invalid-params` for an unsafe id or a path escaping the profile.
 */
export async function captureSnapshot(
  profileDir: string,
  installId: string,
  targetRelativeFiles: readonly string[],
  options: { readonly now?: (() => Date) | undefined } = {},
): Promise<SnapshotManifest> {
  const dir = resolve(profileDir)
  assertOperationId(installId)
  const snapshotDir = operationSnapshotDir(dir, installId)
  const filesDir = join(snapshotDir, SNAPSHOT_FILES_DIR)
  const entries: SnapshotFileEntry[] = []
  for (const relativePath of targetRelativeFiles) {
    const resolved = await resolveProfileRelative(dir, relativePath)
    const bytes = await readOptionalFile(resolved.absolutePath)
    entries.push({
      relativePath: resolved.relativePath,
      existed: bytes !== undefined,
      sha256: bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex'),
      size: bytes === undefined ? null : bytes.byteLength,
    })
    if (bytes === undefined) continue
    await mkdir(filesDir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(join(filesDir, encodeRelative(entries[entries.length - 1]!.relativePath)), bytes, {
      mode: 0o600,
      dirMode: 0o700,
    })
  }
  const manifest: SnapshotManifest = {
    schemaVersion: 1,
    installId,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    files: entries,
  }
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 })
  await writeFileAtomic(join(snapshotDir, SNAPSHOT_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  })
  return manifest
}

/**
 * Read a snapshot manifest back.
 * @param profileDir - profile directory.
 * @param installId - operation id owning the snapshot.
 * @returns the manifest, or `undefined` when the snapshot was cleaned or never written.
 */
export async function readSnapshotManifest(
  profileDir: string,
  installId: string,
): Promise<SnapshotManifest | undefined> {
  const path = join(operationSnapshotDir(profileDir, installId), SNAPSHOT_MANIFEST_FILE)
  const raw = await readOptionalFile(path)
  if (raw === undefined) return undefined
  return JSON.parse(raw.toString('utf8')) as SnapshotManifest
}

/**
 * Reconcile the log with the disk at start (§8.1 start-up table).
 *
 * A format this build cannot read disables management without touching a byte: the caller keeps
 * serving reads and answers 503 on writes. Recognised phases are triaged — `preflight` and
 * expired approvals become `cancelled`, mid-flight phases are reported for §8.5 compensation and
 * their targets stay blocked, and only terminal records past retention are swept together with
 * their snapshots. A snapshot belonging to anything unfinished is never deleted.
 *
 * @param profileDir - profile directory.
 * @param options - lock timing, clock and retention overrides.
 * @returns what was cancelled, expired, swept and what still needs recovery.
 * @throws ApiError `conflict` when another writer holds the profile lock.
 */
export async function reconcileOnBoot(
  profileDir: string,
  options: ReconcileOptions = {},
): Promise<BootReconciliation> {
  const dir = resolve(profileDir)
  const now = options.now?.() ?? new Date()
  const retentionMs = options.retentionMs ?? RETENTION_MS

  // One lock spans open, triage and the rewritten document: opening under its own lock and
  // reconciling under a second one would let a writer interleave between them.
  return await withProfileLock(dir, async () => {
    let opened: OpenedOperationsLog
    try {
      opened = await openUnderLock(dir)
    } catch (error) {
      if (!(error instanceof BundleManagementUnavailableError)) throw error
      const unavailable = toUnavailable(error)
      reportDiagnostic(options, { operation: 'reconcile', result: 'rejected', ...unavailable })
      return {
        managementAvailable: false,
        unavailable,
        log: undefined,
        needsRecovery: [],
        blockedTargets: [],
        cancelled: [],
        expired: [],
        cleaned: [],
        awaitingApproval: [],
      }
    }

    const timestamp = now.toISOString()
    const needsRecovery: PendingRecovery[] = []
    const blockedTargets: string[] = []
    const cancelled: string[] = []
    const expired: string[] = []
    const cleaned: string[] = []
    const awaitingApproval: string[] = []
    const kept: ProfileOperationRecord[] = []
    // A freshly initialised document is already on disk at revision 1; reconciliation must not
    // bump it just for existing, or a restarted Host would report a revision no write produced.
    let changed = false

    for (const record of opened.log.operations) {
      if (RECOVERABLE_PHASES.has(record.phase) || record.phase === 'recovery_required') {
        const snapshotDir = operationSnapshotDir(dir, record.installId)
        needsRecovery.push({
          installId: record.installId,
          phase: record.phase,
          target: record.target,
          snapshotDir: (await pathExists(snapshotDir)) ? snapshotDir : null,
        })
        if (!blockedTargets.includes(record.target)) blockedTargets.push(record.target)
        kept.push(record)
        continue
      }
      if (record.phase === 'preflight') {
        cancelled.push(record.installId)
        kept.push({ ...record, phase: 'cancelled', updatedAt: timestamp })
        await removeSnapshot(dir, record.installId)
        changed = true
        continue
      }
      if (record.phase === 'awaiting_approval') {
        if (now.getTime() - Date.parse(record.createdAt) >= retentionMs) {
          expired.push(record.installId)
          kept.push({ ...record, phase: 'cancelled', updatedAt: timestamp })
          await removeSnapshot(dir, record.installId)
          changed = true
        } else {
          awaitingApproval.push(record.installId)
          kept.push(record)
        }
        continue
      }
      if (now.getTime() - Date.parse(record.updatedAt) >= retentionMs) {
        cleaned.push(record.installId)
        await removeSnapshot(dir, record.installId)
        changed = true
        continue
      }
      kept.push(record)
    }

    const log: ProfileOperationsLog = changed
      ? { schemaVersion: OPERATION_LOG_SCHEMA_VERSION, revision: opened.log.revision + 1, operations: kept }
      : opened.log
    if (changed) {
      await writeFileAtomic(operationsLogPath(dir), serializeOperationsLog(log), { mode: 0o600, dirMode: 0o700 })
    }
    // Run logs age out on their own window (§5.8: seven days), independently of the records: a
    // record kept for audit no longer needs the transcript once the window closes. A log that
    // still belongs to a live or uncompensated record is never swept.
    await sweepPnpmLogs(dir, now, options.logRetentionMs ?? PNPM_LOG_RETENTION_MS, new Set(
      kept.filter(record => !isTerminalPhase(record.phase) || record.phase === 'recovery_required')
        .flatMap(record => record.logRef === undefined ? [] : [record.logRef]),
    ))
    reportDiagnostic(options, {
      operation: 'reconcile',
      result: 'reconciled',
      revision: log.revision,
      utc: timestamp,
    })
    return {
      managementAvailable: true,
      unavailable: undefined,
      log,
      needsRecovery,
      blockedTargets,
      cancelled,
      expired,
      cleaned,
      awaitingApproval,
    }
  }, options)
}

/**
 * Open or initialise the log while the caller already holds the profile lock.
 * @param profileDir - resolved profile directory.
 * @returns the validated document plus whether this call created it.
 * @throws BundleManagementUnavailableError when the existing document is not usable.
 */
async function openUnderLock(profileDir: string): Promise<OpenedOperationsLog> {
  await assertProfileManifest(profileDir)
  const path = operationsLogPath(profileDir)
  const existing = await readOperationsLogDocument(path)
  if (existing !== undefined) return { profileDir, path, log: existing, initialized: false }
  const initial = createEmptyOperationsLog()
  await writeFileAtomic(path, serializeOperationsLog(initial), { mode: 0o600, dirMode: 0o700 })
  return { profileDir, path, log: initial, initialized: true }
}

function serializeOperationsLog(log: ProfileOperationsLog): string {
  return `${JSON.stringify(log, null, 2)}\n`
}

function assertOperationId(installId: string): void {
  if (typeof installId !== 'string' || !OPERATION_ID_RE.test(installId)) {
    throw new ApiError('invalid-params', 'Operation id must match [A-Za-z0-9._:-]{1,128}', { field: 'installId' })
  }
}

async function readOperationsLogDocument(path: string): Promise<ProfileOperationsLog | undefined> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw new BundleManagementUnavailableError(
      `Profile operation log ${path} could not be read.`,
      { failedAt: 'operation-log-format', reason: 'unreadable' },
      { cause: error },
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new BundleManagementUnavailableError(
      `Profile operation log ${path} is not valid JSON.`,
      { failedAt: 'operation-log-format', reason: 'unparsable' },
      { cause: error },
    )
  }

  const schemaVersion = isRecord(parsed) ? parsed['schemaVersion'] : undefined
  if (schemaVersion !== OPERATION_LOG_SCHEMA_VERSION) {
    throw new BundleManagementUnavailableError(
      `Profile operation log ${path} declares an unsupported schema version; this build reads `
        + `${String(OPERATION_LOG_SCHEMA_VERSION)}. Open it with the build that wrote it.`,
      {
        failedAt: 'operation-log-format',
        reason: 'unsupported-schema-version',
        ...typeof schemaVersion === 'number' ? { schemaVersion } : {},
      },
    )
  }

  const operations = isRecord(parsed) ? parsed['operations'] : undefined
  if (Array.isArray(operations)) {
    for (const record of operations) {
      const phase = isRecord(record) ? record['phase'] : undefined
      if (typeof phase === 'string' && !(OPERATION_PHASES as readonly string[]).includes(phase)) {
        throw new BundleManagementUnavailableError(
          `Profile operation log ${path} holds an unknown phase ${JSON.stringify(phase)}.`,
          { failedAt: 'operation-log-format', reason: 'illegal-phase', phase },
        )
      }
    }
  }

  const result = OperationLogSchema.safeParse(parsed)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new BundleManagementUnavailableError(
      `Profile operation log ${path} does not match schema version ${String(OPERATION_LOG_SCHEMA_VERSION)}.`,
      {
        failedAt: 'operation-log-format',
        reason: 'invalid-record',
        ...issue === undefined ? {} : { path: issue.path.join('.'), detail: issue.message },
      },
      { cause: result.error },
    )
  }
  return result.data
}

/** An event before the helper stamps `utc` and threads `traceId`. */
type DiagnosticEvent = Omit<OperationLogDiagnostic, 'utc' | 'traceId'>

/**
 * Hand one bounded event to the caller's sink, if it registered one.
 *
 * Nothing here reads the profile, the document or the error text: the event a caller passes
 * is already the whole record. That is what keeps a refusal's diagnostic safe to archive next
 * to a request that carried credentials — there is no channel for them to travel through.
 */
function reportDiagnostic(
  options: DiagnosticOptions,
  event: DiagnosticEvent & { readonly utc?: string | undefined },
): void {
  const sink = options.onDiagnostic
  if (sink === undefined) return
  sink({
    utc: event.utc ?? (options.now?.() ?? new Date()).toISOString(),
    operation: event.operation,
    result: event.result,
    ...event.failedAt === undefined ? {} : { failedAt: event.failedAt },
    ...event.reason === undefined ? {} : { reason: event.reason },
    ...event.schemaVersion === undefined ? {} : { schemaVersion: event.schemaVersion },
    ...event.revision === undefined ? {} : { revision: event.revision },
    ...options.traceId === undefined ? {} : { traceId: options.traceId },
    ...event.detail === undefined ? {} : { detail: event.detail },
  })
}

function toUnavailable(error: BundleManagementUnavailableError): ManagementUnavailable {
  const details = error.details ?? {}
  const failedAt = typeof details['failedAt'] === 'string' ? details['failedAt'] : 'operation-log-format'
  const reason = typeof details['reason'] === 'string' ? details['reason'] : 'unknown'
  const schemaVersion = details['schemaVersion']
  return {
    failedAt,
    reason,
    ...typeof schemaVersion === 'number' ? { schemaVersion } : {},
  }
}

async function assertProfileManifest(profileDir: string): Promise<void> {
  let raw: string
  try {
    raw = await readFile(join(profileDir, 'package.json'), 'utf8')
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new ApiError('not-found', `Profile ${JSON.stringify(profileDir)} does not hold a package.json`, {
        profileDir,
      })
    }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ApiError(
      'invalid-params',
      `Profile manifest ${join(profileDir, 'package.json')} must hold valid JSON`,
      { profileDir },
      { cause: error },
    )
  }
  if (!isRecord(parsed)) {
    throw new ApiError('invalid-params', 'Profile manifest must hold a JSON object', { profileDir })
  }
}

async function withProfileLock<T>(
  profileDir: string,
  operation: () => Promise<T>,
  options: ProfileLockOptions,
): Promise<T> {
  const managerDir = join(profileDir, PLUGIN_MANAGER_DIR)
  await mkdir(managerDir, { recursive: true, mode: 0o700 })
  const staleMs = options.staleMs ?? DEFAULT_PROFILE_LOCK_STALE_MS
  const waitMs = options.waitMs ?? DEFAULT_PROFILE_LOCK_WAIT_MS
  const retries = waitMs <= 0 ? 0 : Math.max(1, Math.ceil(waitMs / 1_000))
  let release: (() => Promise<void>) | undefined
  try {
    release = await lockfile.lock(managerDir, {
      stale: staleMs,
      retries: { retries, factor: 1, minTimeout: 1_000, maxTimeout: 1_000 },
      realpath: false,
    })
  } catch (error) {
    throw new ApiError(
      'conflict',
      `Another writer holds the profile at ${JSON.stringify(profileDir)}; retry once it finishes.`,
      { failedAt: 'profile-lock', profileDir },
      { cause: error },
    )
  }
  try {
    return await operation()
  } finally {
    await release()
  }
}

async function resolveProfileRelative(
  profileDir: string,
  relativePath: string,
): Promise<{ readonly relativePath: string; readonly absolutePath: string }> {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new ApiError('invalid-params', 'Snapshot target path must be a non-empty string', { field: 'files' })
  }
  if (isAbsolute(relativePath)) {
    throw new ApiError('invalid-params', `Snapshot target ${JSON.stringify(relativePath)} must be profile-relative`, {
      field: 'files',
    })
  }
  const segments = relativePath.split(/[\\/]+/u).filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0) {
    throw new ApiError('invalid-params', `Snapshot target ${JSON.stringify(relativePath)} names no file`, {
      field: 'files',
    })
  }
  if (segments.includes('..')) {
    throw new ApiError(
      'invalid-params',
      `Snapshot target ${JSON.stringify(relativePath)} must not contain '..' segments`,
      { field: 'files' },
    )
  }
  const normalized = segments.join('/')
  // Compare against the canonical root so a profile reached through a junction or symlink still
  // matches its own targets; the lexical form would differ from every realpath under it.
  const rootReal = await realpath(profileDir)
  const lexical = join(rootReal, ...segments)
  const parentReal = await realpathOrUndefined(dirname(lexical))
  if (parentReal !== undefined && !isInside(rootReal, parentReal)) {
    throw new ApiError(
      'invalid-params',
      `Snapshot target ${JSON.stringify(relativePath)} resolves outside the profile directory`,
      { field: 'files' },
    )
  }
  const absolutePath = parentReal === undefined ? lexical : join(parentReal, basename(lexical))
  if (!isInside(rootReal, absolutePath)) {
    throw new ApiError(
      'invalid-params',
      `Snapshot target ${JSON.stringify(relativePath)} escapes the profile directory`,
      { field: 'files' },
    )
  }
  return { relativePath: normalized, absolutePath }
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/**
 * Parse a manifest that is already on disk, treating damage as absence.
 *
 * Every reader here describes state this Host inherited from an earlier run. A file that no
 * longer parses says nothing about what it used to declare, so it reads as "no manifest" — the
 * affected bundle reports `not-bundle` and the rest of the profile keeps working. A manifest this
 * Host has just written is parsed strictly instead: there the damage is this run's own bug.
 * @param raw - the file's text.
 * @returns the parsed manifest, or `undefined` when it is not valid JSON.
 */
function parseManifest(raw: string): TzsPackageManifest | undefined {
  try {
    return JSON.parse(raw) as TzsPackageManifest
  } catch {
    return undefined
  }
}

/**
 * Project one bundle's patch onto the list row (§5.4).
 *
 * `tzs.bundle.patch` in an installed package is data `pnpm` brought in, not a request this Host
 * validated, so the path is fenced the same way an install request's patch is: relative, no `..`
 * segment, no drive letter, and the resolved file a strict child of the package directory. A
 * manifest that asks for anything else simply projects as "no patch" — the row stays visible, the
 * list never publishes an escaped path, and nothing outside the package is read.
 *
 * @param packageDir - the installed package root the patch is relative to.
 * @param bundle - the `tzs.bundle` block already read off that package's manifest.
 * @returns the patch file and its row count, or `undefined` when the path is not usable.
 */
async function projectBundlePatch(
  packageDir: string,
  bundle: { readonly patch: string | readonly string[] },
): Promise<{ readonly patchPath: string; readonly rows: number } | undefined> {
  const first = Array.isArray(bundle.patch) ? bundle.patch[0] : bundle.patch
  if (typeof first !== 'string' || !SAFE_PATCH_RE.test(first)) return undefined
  const candidate = resolve(packageDir, first)
  if (candidate === packageDir || !isInside(packageDir, candidate)) return undefined
  const text = await readFile(candidate, 'utf8').catch(() => undefined)
  return { patchPath: candidate, rows: text === undefined ? 1 : (text.match(/^\s*-\s+id:/gmu) ?? []).length }
}

/** How many patch files one `tzs.bundle.patch` array may carry (§5.2). */
const MAX_BUNDLE_PATCHES = 8

/**
 * One `- id:` per line, quoted or bare. YAML quoting is the author's choice, so all three forms
 * name the same row and must be read as one.
 */
const PATCH_ROW_ID_RE = /^\s*-\s+id:\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([^\s#'"]+))/gmu

/**
 * Row ids a bundle's patches define (§6.1 `overridden`).
 *
 * Two selected bundles that name the same loader entry are a real override: the later patch wins
 * inside the composed tree, so the earlier bundle's row stops being the one that runs. Every patch
 * file counts — a manifest may spread its rows over up to {@link MAX_BUNDLE_PATCHES} files, and a
 * collision declared in the second one displaces just as much as one in the first.
 *
 * Paths are fenced twice: lexically (relative, no `..`, strict child) and again on realpath, so a
 * symlink inside the package cannot point the reader at a file outside it.
 * @param packageDir - the package root the patches are relative to.
 * @param bundle - the `tzs.bundle` block already read off that package's manifest.
 * @returns the distinct row ids, or `undefined` when no patch could be read.
 */
async function patchRowIds(
  packageDir: string,
  bundle: { readonly patch: string | readonly string[] },
): Promise<readonly string[] | undefined> {
  const declared = Array.isArray(bundle.patch) ? bundle.patch : [bundle.patch]
  const packageReal = await realpathOrUndefined(packageDir)
  if (packageReal === undefined) return undefined
  const ids = new Set<string>()
  let readable = false
  for (const entry of declared.slice(0, MAX_BUNDLE_PATCHES)) {
    if (typeof entry !== 'string' || !SAFE_PATCH_RE.test(entry)) continue
    const lexical = resolve(packageDir, entry)
    if (lexical === packageDir || !isInside(packageDir, lexical)) continue
    const candidate = await realpathOrUndefined(lexical)
    if (candidate === undefined || candidate === packageReal || !isInside(packageReal, candidate)) continue
    const text = await readFile(candidate, 'utf8').catch(() => undefined)
    if (text === undefined) continue
    readable = true
    for (const match of text.matchAll(PATCH_ROW_ID_RE)) {
      const id = match[1] ?? match[2] ?? match[3]
      if (id !== undefined) ids.add(id)
    }
  }
  return readable ? [...ids] : undefined
}

async function realpathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
}

async function readOptionalFile(absolutePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(absolutePath)
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isNotFoundError(error)) return false
    throw error
  }
}

async function removeSnapshot(profileDir: string, installId: string): Promise<void> {
  await rm(operationSnapshotDir(profileDir, installId), { recursive: true, force: true })
}

function encodeRelative(relativePath: string): string {
  return encodeURIComponent(relativePath)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * One bundle row as `GET /api/v1/plugins/bundles` projects it (§5.4).
 *
 * `active` is the field the UI badge reads, and it is deliberately conservative: true only when
 * the profile selects the bundle *and* the package is really on disk with a `tzs.bundle` entry.
 * A selection whose package vanished stays visible with `active: false` rather than faking a
 * layer the next boot cannot compose.
 */
export interface BundleRow {
  readonly id: string
  readonly name: string
  readonly packageName: string
  readonly version: string | null
  readonly selected: boolean
  readonly active: boolean
  readonly source: 'builtin' | 'installed'
  readonly patchPath: string | null
  readonly rows: number
  readonly lastError: { readonly code: string; readonly message: string } | null
  readonly skipped: boolean
}

/** Result of {@link BundleInstaller.list}. */
export interface BundleListResult {
  /** Revision the `ETag` header carries. */
  readonly revision: number
  readonly rows: readonly BundleRow[]
}

/** Operator decision resuming a `202 pending-approval` operation (§8.6). */
export interface BundleApprovalDecision {
  readonly installId: string
  readonly decision: 'approve' | 'reject'
}

/** Body of `POST /api/v1/plugins/bundles` (§6.1). */
export interface BundleInstallRequest {
  readonly name: string
  readonly version?: string | undefined
  readonly patch?: string | undefined
  readonly approval?: BundleApprovalDecision | undefined
}

/** Per-request facts the handler threads down (§5.8). */
export interface BundleRequestContext {
  readonly principal: string
  readonly traceId?: string | undefined
  readonly idempotencyKey?: string | undefined
  /** Parsed `If-Match`; `undefined` means the caller asked for no precondition. */
  readonly ifMatch?: number | undefined
}

/** One answer the route serialises, including the revision its `ETag` carries. */
export interface BundleReply {
  readonly status: number
  readonly body: unknown
  readonly revision?: number | undefined
}

/** Resolves the permissions a package would run with, without executing it (§6.1). */
export type BundlePermissionResolver = (name: string) => Promise<PluginPermissions | undefined>

/** Static compatibility gate over a candidate package, resolved without executing it (§8.10). */
export type BundlePreflight = (name: string, version: string | undefined) => Promise<void>

/** Options for {@link BundleInstaller}. */
export interface BundleInstallerOptions {
  /** Profile directory whose `package.json` is the authority (§5.8). */
  readonly profileDir: string
  /** Package manager executable; defaults to `pnpm` resolved through `PATH`. */
  readonly pnpmCommand?: string | undefined
  /** Registry handed to `pnpm --config.registry`. */
  readonly registry?: string | undefined
  /** Services the host can offer, forwarded to compatibility preflight. */
  readonly availableServices?: readonly string[] | undefined
  /** Cumulative budget for one `pnpm` child; §8.1 step 2 allows 120 s. */
  readonly installTimeoutMs?: number | undefined
  /** Clock override for deterministic tests. */
  readonly now?: (() => Date) | undefined
  /** Lock timing override. */
  readonly lock?: ProfileLockOptions | undefined
  /** Bounded diagnostic sink; omitted means nothing is archived. */
  readonly onDiagnostic?: OperationLogDiagnosticSink | undefined
  /** Permission lookup; defaults to reading the installed package's manifest. */
  readonly resolvePermissions?: BundlePermissionResolver | undefined
  /**
   * Static compatibility gate, run before the child starts (§8.10).
   *
   * A package whose manifest already fails preflight must be refused without launching the
   * package manager: the registry copy and the staged manifest describe the same package, and
   * paying for a download to learn what the manifest said is the difference between a 422 and a
   * `pnpm` failure the operator has to read a transcript to understand.
   */
  readonly preflight?: BundlePreflight | undefined
  /**
   * Answers for bundles the application ships itself, before the profile's `node_modules` is
   * consulted (§5.8). A shipped bundle has no registry copy, so an install of one selects it and
   * verifies it in place instead of asking `pnpm` for a package nobody published.
   */
  readonly resolveBundle?: ((name: string) => string | undefined) | undefined
}

const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000
const PNPM_LOG_DIR = 'logs'
const PNPM_LOG_FILE = 'pnpm.log'
/** §5.8: `pnpm` transcripts are kept for seven days by default. */
const PNPM_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000
/** §12.1 M3: the two files `pnpm add`/`pnpm remove` may rewrite, and nothing else. */
const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml'] as const
const SAFE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SAFE_PATCH_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{1,128}$/
/** Idempotency scope prefix (§5.8): the digest is computed over this path plus the target. */
const BUNDLE_PATH = 'bundles'

/**
 * Bundle transaction layer over the S17.1 operation log (§8.1, §8.5).
 *
 * The class owns exactly the ordering the spec fixes: validate and digest the request, take the
 * profile lock, replay or conflict on the key, check `If-Match`, record the snapshot and the
 * phase, run one real `pnpm` child, verify what it produced, then commit revision and result
 * together. A caller that never reaches `committed` leaves a record a later start compensates.
 */
export class BundleInstaller {
  private readonly dir: string
  private readonly pnpmCommand: string
  private readonly registry: string
  private readonly availableServices: readonly string[] | undefined
  private readonly installTimeoutMs: number
  private readonly now: (() => Date) | undefined
  private readonly lock: ProfileLockOptions
  private readonly sink: OperationLogDiagnosticSink | undefined
  private readonly resolvePermissions: BundlePermissionResolver
  private readonly preflight: BundlePreflight | undefined
  private readonly resolveBundle: ((name: string) => string | undefined) | undefined

  constructor(options: BundleInstallerOptions) {
    this.dir = resolve(options.profileDir)
    this.pnpmCommand = options.pnpmCommand ?? 'pnpm'
    this.registry = options.registry ?? DEFAULT_REGISTRY
    this.availableServices = options.availableServices
    this.installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
    this.now = options.now
    this.lock = options.lock ?? {}
    this.sink = options.onDiagnostic
    this.resolvePermissions = options.resolvePermissions ?? (async name => await installedPermissions(this.dir, name))
    this.preflight = options.preflight
    this.resolveBundle = options.resolveBundle
  }

  /** Profile directory this installer manages. */
  get profileDir(): string {
    return this.dir
  }

  /**
   * Project the profile's bundles for `GET /api/v1/plugins/bundles` (§5.4).
   * @returns the rows plus the revision the `ETag` header carries.
   */
  async list(): Promise<BundleListResult> {
    const opened = await withProfileLock(this.dir, async () => await openUnderLock(this.dir), this.lock)
    return { revision: opened.log.revision, rows: await this.rows(opened.log) }
  }

  /**
   * `POST /api/v1/plugins/bundles` (§8.1, §8.6).
   *
   * Validation, digesting and the registry probe all run before the lock so a rejected request
   * costs no writer slot. Everything that touches the profile happens inside one lock, and the
   * lock is released before any operator decision is awaited.
   * @param request - request body as the route parsed it.
   * @param context - principal, trace id, idempotency key and `If-Match`.
   * @returns the reply the route serialises, with the new revision when one was committed.
   */
  async install(request: BundleInstallRequest, context: BundleRequestContext): Promise<BundleReply> {
    const target = validateInstallRequest(request)
    const key = validateIdempotencyKey(context.idempotencyKey)
    const path = `${BUNDLE_PATH}/${target.name}`
    const digest = requestDigest({
      method: 'POST',
      path,
      name: target.name,
      version: target.version ?? null,
      patch: target.patch ?? null,
      approvalDecision: target.approval?.decision ?? null,
    })
    const shipped = this.resolveBundle?.(target.name)
    if (target.approval === undefined) {
      await this.assertPatchPresent(target)
      // Static and free, so it runs before anything that costs a DNS lookup or a child process: a
      // manifest that already fails `§8.10` must be refused as `compat-preflight-failed`.
      await this.preflight?.(target.name, target.version)
      // A shipped bundle is not published anywhere, so there is no registry host to resolve and
      // no `pnpm` that could produce it.
      if (shipped === undefined) await this.assertSpecHostReachable()
    }

    return await this.transact(context.traceId, async log => {
      const replay = this.replay(log, { key, digest, principal: context.principal, method: 'POST', path })
      if (replay !== undefined) return replay
      // §8.1 row 1 / §8.5: an uncompensated target stays blocked until a boot reconcile clears it.
      // The guard runs before the in-flight check and independently of the idempotency key, because
      // a fresh key is exactly how a client would otherwise walk past a broken profile.
      this.assertTargetWritable(log, target.name, 'POST', target.approval?.installId)
      this.assertIfMatch(log, context.ifMatch)

      if (target.approval !== undefined) {
        return await this.resumeApproval(log, target, context, digest, key)
      }
      // §8.6: a package that asks for sensitive permissions is recorded and released, never
      // installed on the strength of the request that described it.
      const permissions = await this.resolvePermissions(target.name)
      if (permissions !== undefined && requiresInstallApproval(permissions)) {
        return await this.awaitApproval(log, target, permissions, context, digest, key)
      }
      return await this.runInstall(log, target, context, digest, key, undefined)
    })
  }

  /**
   * `DELETE /api/v1/plugins/bundles/{name}` (§8.1 step 4).
   * @param name - bundle to deselect and, when it is an external dependency, uninstall.
   * @param context - principal, trace id, idempotency key and `If-Match`.
   * @returns `{status:'removed'}` with the new revision, or a replay of the original answer.
   */
  async remove(name: string, context: BundleRequestContext): Promise<BundleReply> {
    const target = validateBundleName(name)
    const key = validateIdempotencyKey(context.idempotencyKey)
    const path = `${BUNDLE_PATH}/${target}`
    const digest = requestDigest({ method: 'DELETE', path, name: target, version: null, patch: null, approvalDecision: null })
    return await this.transact(context.traceId, async log => {
      const replay = this.replay(log, { key, digest, principal: context.principal, method: 'DELETE', path })
      if (replay !== undefined) return replay
      this.assertTargetWritable(log, target, 'DELETE')
      this.assertIfMatch(log, context.ifMatch)
      const manifest = await readProfileManifestDocument(this.dir)
      const selected = readProfileBundles(manifest)
      if (!selected.includes(target)) {
        throw new ApiError('bundle-not-found', `Bundle ${target} is not selected in this profile.`, { name: target })
      }
      const installId = randomUUID()
      await captureSnapshot(this.dir, installId, SNAPSHOT_FILES, this.snapshotOptions())
      const record: ProfileOperationRecord = {
        installId,
        principal: context.principal,
        method: 'DELETE',
        target,
        requestDigest: digest,
        phase: 'installing',
        createdAt: this.timestamp(),
        updatedAt: this.timestamp(),
        ...key === undefined ? {} : { idempotencyKey: key },
        snapshotRef: operationSnapshotDir(this.dir, installId),
      }
      const working = replaceRecord(log, record)
      await this.persist(working, context.traceId)

      try {
        // Deselect first so a failed removal leaves the runtime without an active layer whose
        // package is already gone; the snapshot restores both if the uninstall then fails.
        await writeProfileBundlesAtomic(this.dir, selected.filter(entry => entry !== target))
        if ((manifest.dependencies ?? {})[target] !== undefined) {
          await this.runPnpm(['remove', target, `--config.registry=${this.registry}`], installId, context.traceId)
        }
        const body = { status: 'removed' }
        const committed = this.commit(working, { ...record, phase: 'committed' }, 200, body)
        await rm(operationSnapshotDir(this.dir, installId), { recursive: true, force: true })
        await this.persist(committed, context.traceId)
        return { status: 200, body, revision: committed.revision }
      } catch (error) {
        return await this.compensate(working, record, error, context.traceId)
      }
    })
  }

  /**
   * Compensate every operation a previous process left mid-flight (§8.1 row 1, §8.5).
   *
   * Reuses the original `installId`, restores the snapshotted bytes and marks the record
   * terminal, so a same-key retry replays it instead of running a second `pnpm`.
   * @returns the install ids this pass finished.
   */
  async recover(): Promise<readonly string[]> {
    const reply = await this.transact(undefined, async log => {
      const recovered: string[] = []
      let working = log
      for (const record of log.operations) {
        if (!RECOVERABLE_PHASES.has(record.phase) && record.phase !== 'recovery_required') continue
        working = await this.restoreRecord(working, record)
        recovered.push(record.installId)
      }
      if (recovered.length > 0) await this.persist(working, undefined)
      return { status: 200, body: { recovered }, revision: working.revision }
    })
    return (reply.body as { recovered: readonly string[] }).recovered
  }

  /**
   * Aggregate the profile needs for `/api/v1/health` (§4.4.1).
   * @returns counts only — no names, paths or credentials.
   */
  async summary(): Promise<BundleHealthSummary> {
    try {
      const opened = await withProfileLock(this.dir, async () => await openUnderLock(this.dir), this.lock)
      const rows = await this.rows(opened.log)
      return {
        available: true,
        revision: opened.log.revision,
        total: rows.length,
        active: rows.filter(row => row.active).length,
        selected: rows.filter(row => row.selected).length,
        failed: rows.filter(row => row.lastError !== null).length,
        recoveryRequired: opensRecovery(opened.log),
      }
    } catch {
      return { available: false, revision: 0, total: 0, active: 0, selected: 0, failed: 0, recoveryRequired: true }
    }
  }

  private timestamp(): string {
    return (this.now?.() ?? new Date()).toISOString()
  }

  private snapshotOptions(): { readonly now?: (() => Date) | undefined } {
    return { ...this.now === undefined ? {} : { now: this.now } }
  }

  private diagnosticOptions(traceId: string | undefined): DiagnosticOptions {
    return {
      ...this.now === undefined ? {} : { now: this.now },
      ...traceId === undefined ? {} : { traceId },
      ...this.sink === undefined ? {} : { onDiagnostic: this.sink },
    }
  }

  /** Run one locked transaction; the body owns everything that reads or writes the profile. */
  private async transact(
    traceId: string | undefined,
    body: (log: ProfileOperationsLog) => Promise<BundleReply>,
  ): Promise<BundleReply> {
    return await withProfileLock(this.dir, async () => {
      const opened = await openUnderLock(this.dir)
      if (traceId !== undefined) {
        reportDiagnostic(this.diagnosticOptions(traceId), {
          operation: 'open',
          result: opened.initialized ? 'initialized' : 'existing',
          revision: opened.log.revision,
        })
      }
      return await body(opened.log)
    }, this.lock)
  }

  private async persist(log: ProfileOperationsLog, traceId: string | undefined): Promise<void> {
    await writeFileAtomic(operationsLogPath(this.dir), serializeOperationsLog(log), { mode: 0o600, dirMode: 0o700 })
    if (traceId === undefined) return
    reportDiagnostic(this.diagnosticOptions(traceId), { operation: 'write', result: 'written', revision: log.revision })
  }

  /**
   * Answer a repeated key without side effects (§5.8, §8.1 row 2).
   * @returns the stored reply, or `undefined` when the key is new.
   */
  private replay(
    log: ProfileOperationsLog,
    query: { readonly key: string | undefined; readonly digest: string; readonly principal: string; readonly method: 'POST' | 'DELETE'; readonly path: string },
  ): BundleReply | undefined {
    if (query.key === undefined) return undefined
    const target = targetOfPath(query.path)
    const existing = log.operations.find(record =>
      record.idempotencyKey === query.key
      && record.principal === query.principal
      && record.method === query.method
      && record.target === target)
    if (existing === undefined) return undefined
    if (existing.requestDigest !== query.digest) {
      throw new ApiError('conflict', 'This idempotency key was already used for a different request.', {
        idempotencyKey: query.key,
        installId: existing.installId,
      })
    }
    if (existing.terminalResponse === undefined) {
      throw new ApiError('conflict', 'This idempotency key is still in flight.', { installId: existing.installId })
    }
    return { status: existing.terminalResponse.status, body: existing.terminalResponse.body, revision: log.revision }
  }

  private assertIfMatch(log: ProfileOperationsLog, ifMatch: number | undefined): void {
    if (ifMatch === undefined || ifMatch === log.revision) return
    throw new ApiError('stale-revision', 'The profile changed since it was read; re-read and retry.', {
      field: 'If-Match',
      currentRevision: log.revision,
    })
  }

  /**
   * Refuse a write to a target whose profile state is unknown or already being changed (§8.5).
   *
   * `recovery_required` means compensation failed, so nothing may layer a new write on top of
   * those bytes — only a boot reconcile that finally restores them clears it. The in-flight arm
   * covers the ordinary race, and it runs whether or not the caller carried a key: a fresh key is
   * how a client would otherwise start a second `pnpm` against the same target.
   * @param log - the log as read inside the lock.
   * @param target - bundle name the request names.
   * @param method - write being attempted, echoed back in the conflict details.
   * @param resumed - approval being resumed, whose own pending record is not a conflict.
   */
  private assertTargetWritable(
    log: ProfileOperationsLog,
    target: string,
    method: 'POST' | 'DELETE',
    resumed?: string | undefined,
  ): void {
    const blocked = log.operations.find(record => record.target === target && record.phase === 'recovery_required')
    if (blocked !== undefined) {
      throw new ApiError(
        'bundle-management-unavailable',
        `Bundle ${target} has an uncompensated operation; profile writes stay blocked until it is recovered.`,
        { installId: blocked.installId, failedAt: 'recovery_required' },
      )
    }
    const busy = log.operations.find(record =>
      record.target === target
      && !isTerminalPhase(record.phase)
      && record.installId !== resumed)
    if (busy !== undefined) {
      throw new ApiError('conflict', `Another request is already changing ${target}.`, {
        installId: busy.installId,
        phase: busy.phase,
        method,
      })
    }
  }

  /** Record the approval binding and release the lock without touching the profile (§8.6). */
  private async awaitApproval(
    log: ProfileOperationsLog,
    target: NormalizedInstall,
    permissions: PluginPermissions,
    context: BundleRequestContext,
    digest: string,
    key: string | undefined,
  ): Promise<BundleReply> {
    const installId = randomUUID()
    const expiresAt = new Date((this.now?.() ?? new Date()).getTime() + RETENTION_MS).toISOString()
    const body = { status: 'pending-approval', installId, permissions }
    const record: ProfileOperationRecord = {
      installId,
      principal: context.principal,
      method: 'POST',
      target: target.name,
      requestDigest: digest,
      phase: 'awaiting_approval',
      createdAt: this.timestamp(),
      updatedAt: this.timestamp(),
      ...key === undefined ? {} : { idempotencyKey: key },
      ...target.version === undefined ? {} : { preflightVersion: target.version },
      permissions,
      expiresAt,
      consumed: false,
      terminalResponse: { status: 202, body },
    }
    await this.persist(replaceRecord(log, record), context.traceId)
    return { status: 202, body }
  }

  /** Verify a decision against its binding, then either cancel or install (§8.6). */
  private async resumeApproval(
    log: ProfileOperationsLog,
    target: NormalizedInstall,
    context: BundleRequestContext,
    digest: string,
    key: string | undefined,
  ): Promise<BundleReply> {
    const decision = target.approval
    if (decision === undefined) throw new ApiError('invalid-params', 'Approval decision is missing', { field: 'approval' })
    const pending = log.operations.find(record => record.installId === decision.installId)
    if (pending === undefined || pending.phase !== 'awaiting_approval') {
      throw new ApiError('conflict', 'No operation is waiting for that approval.', { installId: decision.installId })
    }
    if (pending.consumed === true) {
      throw new ApiError('conflict', 'That approval was already decided.', { installId: pending.installId })
    }
    if (pending.target !== target.name) {
      throw new ApiError('conflict', 'That approval was recorded for a different bundle.', {
        installId: pending.installId,
        expected: pending.target,
      })
    }
    // §8.1 step 2: the binding covers the version the user actually approved, so a later request
    // cannot ride the same decision onto a different release. A request that names no version
    // inherits the approved one, which is why only an explicit mismatch is refused.
    if (target.version !== undefined && pending.preflightVersion !== target.version) {
      throw new ApiError('conflict', 'That approval was recorded for a different version.', {
        installId: pending.installId,
        expected: pending.preflightVersion,
      })
    }
    const nowMs = (this.now?.() ?? new Date()).getTime()
    if (pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= nowMs) {
      const expired: ProfileOperationRecord = {
        ...pending,
        phase: 'cancelled',
        consumed: true,
        updatedAt: this.timestamp(),
        terminalResponse: { status: 200, body: { status: 'cancelled', installId: pending.installId } },
      }
      await this.persist(replaceRecord(log, expired), context.traceId)
      throw new ApiError('approval-timeout', 'The approval window for that operation closed.', {
        installId: pending.installId,
      })
    }
    // §8.6: the decision covers the permission set the prompt displayed. A package that changed
    // its declaration between the prompt and the decision — a registry republish, a local copy
    // swapped in — would otherwise be installed on an approval the operator never saw.
    const declared = await this.resolvePermissions(target.name)
    if (declared !== undefined && !samePermissions(declared, parsePluginPermissions(pending.permissions))) {
      throw new ApiError('conflict', 'That approval was recorded for a different permission set.', {
        installId: pending.installId,
        field: 'permissions',
      })
    }
    if (decision.decision === 'reject') {
      const rejected: ProfileOperationRecord = {        ...pending,
        phase: 'rejected',
        consumed: true,
        updatedAt: this.timestamp(),
        approval: { decision: 'reject', decidedBy: context.principal, decidedAt: this.timestamp() },
        terminalResponse: { status: 200, body: { status: 'cancelled', installId: pending.installId } },
      }
      await this.persist(replaceRecord(log, rejected), context.traceId)
      return { status: 200, body: { status: 'cancelled', installId: pending.installId } }
    }
    const approved: ProfileOperationRecord = {
      ...pending,
      consumed: true,
      updatedAt: this.timestamp(),
      approval: { decision: 'approve', decidedBy: context.principal, decidedAt: this.timestamp() },
    }
    const resumed: NormalizedInstall = { ...target, version: target.version ?? pending.preflightVersion }
    return await this.runInstall(replaceRecord(log, approved), resumed, context, digest, key, pending)
  }

  /** Snapshot, install, verify, select and commit (§8.1 steps 2–3). */
  private async runInstall(
    log: ProfileOperationsLog,
    target: NormalizedInstall,
    context: BundleRequestContext,
    digest: string,
    key: string | undefined,
    resumed: ProfileOperationRecord | undefined,
  ): Promise<BundleReply> {
    const installId = resumed?.installId ?? randomUUID()
    const spec = target.version === undefined ? target.name : `${target.name}@${target.version}`
    await captureSnapshot(this.dir, installId, SNAPSHOT_FILES, this.snapshotOptions())
    const record: ProfileOperationRecord = {
      ...resumed,
      installId,
      principal: context.principal,
      method: 'POST',
      target: target.name,
      requestDigest: digest,
      phase: 'installing',
      createdAt: resumed?.createdAt ?? this.timestamp(),
      updatedAt: this.timestamp(),
      ...key === undefined ? {} : { idempotencyKey: key },
      ...target.version === undefined ? {} : { preflightVersion: target.version },
      snapshotRef: operationSnapshotDir(this.dir, installId),
    }
    let working = replaceRecord(log, record)
    await this.persist(working, context.traceId)

    // Read before the child runs: `pnpm add` is only allowed to move this one entry, and the
    // difference is what proves it.
    const beforeDependencies = (await readProfileManifestDocument(this.dir)).dependencies ?? {}
    const shipped = this.resolveBundle?.(target.name) !== undefined
    try {
      // §5.8: a shipped bundle is already on disk. Nothing is published to install, so the layer
      // is selected here and the same verification runs against the app's own copy.
      const logRef = shipped
        ? undefined
        : await this.runPnpm(
          ['add', spec, '--save-exact', `--config.registry=${this.registry}`],
          installId,
          context.traceId,
        )
      working = replaceRecord(working, {
        ...record,
        ...logRef === undefined ? {} : { logRef },
        phase: 'applying',
        updatedAt: this.timestamp(),
      })
      await this.persist(working, context.traceId)

      const row = await this.verifyInstalled(target, beforeDependencies, resumed, shipped)
      const manifest = await readProfileManifestDocument(this.dir)
      const selected = readProfileBundles(manifest)
      if (!selected.includes(target.name)) {
        // §5.3: the profile manifest is the only selection authority, so the layer is selected
        // through the same write path a manual edit would use.
        await writeProfileBundlesAtomic(this.dir, [...selected, target.name])
      }
      const hmr = hmrEnabled()
      const overridden = await this.overridesSelectedRows(target.name, selected)
      const body = {
        // §6.1: an install that displaces an already-selected bundle's rows is `overridden`, not
        // `applied`. The tree keeps running what it ran before, so nothing is reported as active.
        status: overridden ? 'overridden' : hmr ? 'applied' : 'restart-required',
        installId,
        // `row.active` already answers "is it running in this Host", so it is not overridden here:
        // a `restart-required` install is selected and on disk but not yet active (§5.4).
        row,
        ...overridden || hmr ? {} : { restartReason: 'no-hmr' },
      }
      const committed = this.commit(
        working,
        // `logRef` must survive the phase change: it is what ties the committed record to the
        // pnpm output that produced it (§4.4.1 traceability).
        { ...record, logRef, phase: 'committed' },
        200,
        body,
      )
      await rm(operationSnapshotDir(this.dir, installId), { recursive: true, force: true })
      await this.persist(committed, context.traceId)
      return { status: 200, body, revision: committed.revision }
    } catch (error) {
      return await this.compensate(working, record, error, context.traceId)
    }
  }

  /** Restore the snapshot and record a terminal phase; `recovery_required` when restore failed. */
  private async compensate(
    log: ProfileOperationsLog,
    record: ProfileOperationRecord,
    error: unknown,
    traceId: string | undefined,
  ): Promise<BundleReply> {
    const details = describeFailure(error)
    let restored = true
    try {
      await this.restoreSnapshot(record.installId)
    } catch {
      restored = false
    }
    const phase: OperationPhase = restored ? 'rolled_back' : 'recovery_required'
    // The refusal has to say what was refused: `§6.5` carries `details` on the envelope, and the
    // reasons a client must branch on (`ambiguous-install`, `approval-required`,
    // `permissions-expanded`, `failedAt`) only exist there.
    const refusal = { code: details.code, message: details.message }
    const fuller = details.details === undefined ? refusal : { ...refusal, details: details.details }
    const body = restored
      ? { error: fuller, installId: record.installId }
      : { error: { ...fuller, restoreFailed: true }, installId: record.installId }
    const terminal: ProfileOperationRecord = {
      ...record,
      // A failed child still wrote a log line, and the operator needs that line to understand
      // why the install was compensated — so the reference survives the failure, not just it.
      ...failureLogRef(record, error) === undefined ? {} : { logRef: failureLogRef(record, error) },
      phase,
      updatedAt: this.timestamp(),
      error: { code: details.code, message: details.message, retryable: false },
      terminalResponse: { status: details.status, body },
    }
    await this.persist(replaceRecord(log, terminal), traceId)
    if (traceId !== undefined) {
      // The one place the failure text leaves the transaction: projected through the whitelist
      // first, so the caller's sink never receives a raw message, cause or child stream.
      reportDiagnostic(this.diagnosticOptions(traceId), {
        operation: 'install',
        result: 'failed',
        failedAt: phase,
        reason: details.code,
        detail: projectSafeDiagnostics(error),
      })
    }
    if (!restored) {
      throw new ApiError(
        'bundle-install-failed',
        'Compensation could not restore the profile; writes to this bundle stay blocked.',
        { installId: record.installId, failedAt: 'compensating' },
      )
    }
    return { status: details.status, body }
  }

  /** Compensate a record a previous process left mid-flight, reusing its `installId`. */
  private async restoreRecord(
    log: ProfileOperationsLog,
    record: ProfileOperationRecord,
  ): Promise<ProfileOperationsLog> {
    let phase: OperationPhase = 'rolled_back'
    try {
      await this.restoreSnapshot(record.installId)
    } catch {
      phase = 'recovery_required'
    }
    return replaceRecord(log, {
      ...record,
      phase,
      updatedAt: this.timestamp(),
      terminalResponse: {
        status: 422,
        body: {
          error: { code: 'bundle-install-failed', message: 'The interrupted operation was compensated.' },
          installId: record.installId,
        },
      },
    })
  }

  private async restoreSnapshot(installId: string): Promise<void> {
    const manifest = await readSnapshotManifest(this.dir, installId)
    if (manifest === undefined) return
    const filesDir = join(operationSnapshotDir(this.dir, installId), SNAPSHOT_FILES_DIR)
    for (const entry of manifest.files) {
      const resolved = await resolveProfileRelative(this.dir, entry.relativePath)
      if (!entry.existed) {
        await rm(resolved.absolutePath, { force: true })
        continue
      }
      const bytes = await readFile(join(filesDir, encodeRelative(entry.relativePath)))
      await writeFileAtomic(resolved.absolutePath, bytes, { mode: 0o600, dirMode: 0o700 })
    }
  }

  /**
   * Verify the package really landed and really is a compatible bundle (§8.1 step 3).
   * @param shipped - the app ships this bundle itself, so no dependency was expected to move.
   */
  private async verifyInstalled(
    target: NormalizedInstall,
    beforeDependencies: Readonly<Record<string, string>>,
    resumed: ProfileOperationRecord | undefined,
    shipped: boolean,
  ): Promise<BundleRow> {
    const manifest = await readProfileManifestDocument(this.dir)
    const dependencies = manifest.dependencies ?? {}
    // §8.1 step 3: exactly one explicit target. `pnpm add` may also rewrite an unrelated entry
    // through a peer or a lockfile repair, and committing that would make the caller's approval
    // cover a package they never named.
    const touched = changedDependencies(beforeDependencies, dependencies)
    if (!shipped && (touched.length !== 1 || touched[0] !== target.name)) {
      throw new ApiError('bundle-install-failed', `pnpm changed ${touched.join(', ') || 'nothing'}, not just ${target.name}.`, {
        code: 'ambiguous-install',
        expected: target.name,
        changed: touched,
      })
    }
    const packageDir = this.bundleDir(target.name)
    const raw = await readFile(join(packageDir, 'package.json'), 'utf8').catch(() => undefined)
    if (raw === undefined) {
      throw new ApiError('bundle-install-failed', `Package ${target.name} did not land in the profile.`, {
        code: 'not-bundle',
      })
    }
    const installed = parseManifest(raw)
    if (installed === undefined) {
      throw new ApiError('bundle-install-failed', `Package ${target.name} landed with an unparsable manifest.`, {
        code: 'not-bundle',
      })
    }
    const landed = readPackageBundle(installed)
    if (landed === undefined) {
      throw new ApiError('bundle-install-failed', `Package ${target.name} declares no tzs.bundle.`, {
        code: 'not-bundle',
      })
    }
    const compatibility = evaluateCompatibility({
      name: target.name,
      version: installed.version,
      engines: installed.engines,
      availableServices: this.availableServices,
    })
    if (compatibility.level === 'incompatible') {
      throw new ApiError('compat-preflight-failed', `Package ${target.name} is not compatible with this host.`, {
        plugin: target.name,
        issues: compatibility.issues,
      })
    }
    // R9: the permissions that matter are the ones on disk, not the ones the request predicted.
    // A first install has no local copy to read before `pnpm` runs, so the approval decision can
    // only be enforced here — after the files land and before the revision commits.
    const installedPermissions = parsePluginPermissions((installed as unknown as Record<string, unknown>)['permissions'])
    if (installedPermissions !== undefined && requiresInstallApproval(installedPermissions)) {
      if (resumed === undefined) {
        throw new ApiError('compat-preflight-failed', `Package ${target.name} asks for permissions nobody approved.`, {
          plugin: target.name,
          code: 'approval-required',
          permissions: installedPermissions,
        })
      }
      const granted = new Set(permissionClauses(parsePluginPermissions(resumed.permissions)))
      const escaped = permissionClauses(installedPermissions).filter(clause => !granted.has(clause))
      if (escaped.length > 0) {
        throw new ApiError('compat-preflight-failed', `Package ${target.name} asks for more than was approved.`, {
          plugin: target.name,
          code: 'permissions-expanded',
          escalated: escaped,
        })
      }
    }
    const projection = await projectBundlePatch(packageDir, landed)
    return {
      id: target.name,
      name: target.name,
      packageName: target.name,
      version: installed.version ?? null,
      selected: true,
      // §8.4: the layer only runs in this Host once a restart has happened, so a profile that is
      // selected and on disk is not yet `active` here.
      active: hmrEnabled(),
      source: dependencies[target.name] === undefined ? 'builtin' : 'installed',
      patchPath: projection?.patchPath ?? null,
      rows: projection?.rows ?? 1,
      lastError: null,
      skipped: false,
    }
  }

  /**
   * Does the newly selected bundle redefine a loader entry another selected bundle already owns?
   * (§6.1 `overridden`, sample C)
   *
   * The composed tree applies patches in selection order, so a shared row id means the later
   * bundle silently replaces the earlier one's row — a real configuration override, and one the
   * caller must see rather than be told the install simply applied.
   * @param name - the bundle that was just installed.
   * @param selected - the selection as it stood before this install appended `name`.
   * @returns whether any other selected bundle defines one of the same row ids.
   */
  private async overridesSelectedRows(name: string, selected: readonly string[]): Promise<boolean> {
    const own = await this.rowIdsOf(name)
    if (own === undefined || own.length === 0) return false
    const ids = new Set(own)
    for (const other of selected) {
      if (other === name) continue
      const rows = await this.rowIdsOf(other)
      if (rows?.some(id => ids.has(id)) === true) return true
    }
    return false
  }

  /**
   * Row ids a package's `tzs.bundle.patch` defines, or `undefined` when it is unreadable.
   *
   * An already-selected package is data this Host inherited, not one it just installed: a manifest
   * that no longer parses says nothing about the rows it used to own. Treating that as "no rows"
   * keeps the override check advisory, so one corrupt neighbour cannot fail an unrelated install.
   */
  private async rowIdsOf(name: string): Promise<readonly string[] | undefined> {
    const packageDir = this.bundleDir(name)
    const raw = await readFile(join(packageDir, 'package.json'), 'utf8').catch(() => undefined)
    if (raw === undefined) return undefined
    const manifest = parseManifest(raw)
    if (manifest === undefined) return undefined
    const bundle = readPackageBundle(manifest)
    return bundle === undefined ? undefined : await patchRowIds(packageDir, bundle)
  }

  /**
   * Run one real `pnpm` child (§8.1 step 2, §4.4.1).
   *
   * Never `shell: true` at the Node level: the argv is handed to the executable as an array, so a
   * package name or profile path holding spaces or CJK cannot be re-parsed as shell syntax. A
   * Windows `.cmd` shim is the one exception, and that path is quoted here rather than
   * interpolated from request input. The child gets a cumulative budget and is killed on expiry;
   * its output lands in `logs/operation-/pnpm.log` next to the ids that produced it.
   */
  private async runPnpm(args: readonly string[], installId: string, traceId: string | undefined): Promise<string> {
    const logRoot = join(this.dir, PLUGIN_MANAGER_DIR, PNPM_LOG_DIR)
    await mkdir(logRoot, { recursive: true, mode: 0o700 })
    const logDir = await mkdtemp(join(logRoot, 'operation-'))
    const logPath = join(logDir, PNPM_LOG_FILE)
    const handle = await open(logPath, 'wx', 0o600)
    // The tail of the child's own output is what an operator needs to act on a failure, and it is
    // also the most likely place for a token to appear — so it is captured masked, never raw.
    let tail = ''
    // Chunks arrive asynchronously but the file handle is not, so writes are chained: closing the
    // handle while a `void handle.write()` from the last chunk is still queued would drop the tail
    // of the one log an operator needs after a failure.
    let pending: Promise<unknown> = Promise.resolve()
    const append = (chunk: string): void => {
      pending = pending.then(async () => await handle.write(chunk)).catch(() => undefined)
    }
    try {
      append(`utc=${this.timestamp()} installId=${installId} traceId=${traceId ?? '-'}\n`)
      append(`argv=${JSON.stringify(sanitizeArgv(args))}\n`)
      const exit = await this.spawnPnpm(args, chunk => {
        tail = `${tail}${chunk}`.slice(-2_048)
        append(redactedText(chunk))
      })
      if (exit.code !== 0) {
        throw new ApiError('bundle-install-failed', `pnpm exited with ${String(exit.code ?? exit.signal)}.`, {
          logRef: relativeLogRef(this.dir, logPath),
          output: redactedText(tail),
        })
      }
      return relativeLogRef(this.dir, logPath)
    } finally {
      await pending
      await handle.close()
    }
  }

  private async spawnPnpm(
    args: readonly string[],
    sink: (chunk: string) => void,
  ): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    const invocation = resolvePnpmInvocation(this.pnpmCommand, args)
    return await new Promise((settle, fail) => {
      const child = spawn(invocation.executable, [...invocation.args], {
        cwd: this.dir,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let settled = false
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        // Wait for the child before failing: the caller restores `package.json` and the lockfile
        // next, and on Windows those handles are still open while any descendant is writing.
        killTree(child)
      }, this.installTimeoutMs)
      child.stdout?.on('data', (chunk: Buffer) => { sink(chunk.toString('utf8')) })
      child.stderr?.on('data', (chunk: Buffer) => { sink(chunk.toString('utf8')) })
      child.once('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fail(error)
      })
      child.once('close', (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (expired) {
          fail(new ApiError('bundle-install-failed', 'pnpm exceeded its time budget.', { failedAt: 'pnpm-timeout' }))
          return
        }
        settle({ code, signal })
      })
    })
  }

  private commit(
    log: ProfileOperationsLog,
    record: ProfileOperationRecord,
    status: number,
    body: unknown,
  ): ProfileOperationsLog {
    const terminal: ProfileOperationRecord = {
      ...record,
      updatedAt: this.timestamp(),
      terminalResponse: { status, body },
    }
    return {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      // §5.8: the revision advances on a committed mutation only, so a compensated crash keeps
      // the number the client already holds (D-1) and a dropped response replays it (D-2).
      revision: log.revision + 1,
      operations: replaceRecord(log, terminal).operations,
    }
  }

  /**
   * Where a bundle's package lives right now: the app's own copy when it ships one, otherwise the
   * profile's `node_modules` (§5.8).
   * @param name - bundle name as the profile manifest spells it.
   * @returns the package directory, whether or not it exists.
   */
  private bundleDir(name: string): string {
    return this.resolveBundle?.(name) ?? join(this.dir, 'node_modules', ...name.split('/'))
  }

  /** Build the rows `GET` and the health aggregate read (§5.4). */
  private async rows(log: ProfileOperationsLog): Promise<readonly BundleRow[]> {
    const manifest = await readProfileManifestDocument(this.dir)
    const selected = readProfileBundles(manifest)
    const dependencies = manifest.dependencies ?? {}
    const names = [...new Set([...selected, ...Object.keys(dependencies)])].sort()
    const rows: BundleRow[] = []
    for (const name of names) {
      const packageDir = this.bundleDir(name)
      const raw = await readFile(join(packageDir, 'package.json'), 'utf8').catch(() => undefined)
      // A manifest that no longer parses is a missing manifest for projection purposes: the row
      // stays listed and reports `not-bundle`, and one damaged neighbour cannot fail the whole list.
      const installed: TzsPackageManifest | undefined = raw === undefined ? undefined : parseManifest(raw)
      const isSelected = selected.includes(name)
      const bundle = installed === undefined ? undefined : readPackageBundle(installed)
      const isBundle = bundle !== undefined
      const projection = bundle === undefined ? undefined : await projectBundlePatch(packageDir, bundle)
      const blocked = log.operations.some(record =>
        record.target === name && (record.phase === 'recovery_required' || RECOVERABLE_PHASES.has(record.phase)))
      rows.push({
        id: name,
        name,
        packageName: name,
        version: installed?.version ?? null,
        selected: isSelected,
        active: isSelected && isBundle && !blocked,
        source: dependencies[name] === undefined ? 'builtin' : 'installed',
        patchPath: projection?.patchPath ?? null,
        // §5.4 counts the loader rows this bundle contributes; the patch's `- id:` entries are
        // that count. An unreadable patch keeps the historical placeholder of one row.
        rows: projection?.rows ?? 1,
        lastError: blocked
          ? { code: 'recovery-required', message: 'A previous operation on this bundle needs compensation.' }
          : isSelected && !isBundle
            ? { code: 'not-bundle', message: 'The selected package is missing or declares no tzs.bundle.' }
            : null,
        skipped: false,
      })
    }
    return rows
  }

  /** Fail before the lock and before any root call when the registry cannot be resolved. */
  /**
   * `§6.1` `bundle-patch-missing`: a named bundle patch has to exist before the lock is taken,
   * and it has to stay inside the profile (`§5.3` treats `tzs.bundle.patch` as a profile path).
   */
  private async assertPatchPresent(target: NormalizedInstall): Promise<void> {
    if (target.patch === undefined) return
    let resolved: string
    try {
      resolved = (await resolveProfileRelative(this.dir, target.patch)).absolutePath
    } catch (error) {
      throw new ApiError('bundle-patch-missing', `Bundle patch ${target.patch} escapes the profile.`, {
        field: 'patch',
        patch: target.patch,
      }, { cause: error })
    }
    const info = await stat(resolved).catch(() => undefined)
    if (info === undefined || !info.isFile()) {
      throw new ApiError('bundle-patch-missing', `Bundle patch ${target.patch} does not exist.`, {
        field: 'patch',
        patch: target.patch,
      })
    }
  }

  private async assertSpecHostReachable(): Promise<void> {
    let host: string
    try {
      host = new URL(this.registry).hostname
    } catch (error) {
      // A misconfigured registry is the same operator problem as an unreachable one, and it must
      // arrive as `§6.5` `bundle-install-failed` rather than an unhandled `TypeError`.
      throw new ApiError(
        'bundle-install-failed',
        'The configured registry is not a URL.',
        { failedAt: 'spec-host' },
        { cause: error },
      )
    }
    try {
      await lookup(host)
    } catch (error) {
      throw new ApiError(
        'bundle-install-failed',
        `Registry host ${host} could not be resolved.`,
        { failedAt: 'spec-host' },
        { cause: error },
      )
    }
  }
}

/** Aggregate `/api/v1/health` reports for bundle management (§4.4.1). */
export interface BundleHealthSummary {
  /** `false` when the operation log cannot be read; the Host then reports degraded. */
  readonly available: boolean
  readonly revision: number
  readonly total: number
  readonly active: number
  readonly selected: number
  readonly failed: number
  readonly recoveryRequired: boolean
}

interface NormalizedInstall {
  readonly name: string
  readonly version: string | undefined
  readonly patch: string | undefined
  readonly approval: BundleApprovalDecision | undefined
}

function opensRecovery(log: ProfileOperationsLog): boolean {
  return log.operations.some(record =>
    record.phase === 'recovery_required' || RECOVERABLE_PHASES.has(record.phase))
}

function validateBundleName(name: unknown): string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ApiError('invalid-params', 'Bundle name must be a non-empty string', { field: 'name' })
  }
  const trimmed = name.trim()
  if (trimmed.includes('..') || isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || !SAFE_NAME_RE.test(trimmed)) {
    throw new ApiError('invalid-params', 'Bundle name must be an npm package name', { field: 'name' })
  }
  return trimmed
}

function validateInstallRequest(request: BundleInstallRequest): NormalizedInstall {
  const name = validateBundleName(request.name)
  let version: string | undefined
  if (request.version !== undefined) {
    if (typeof request.version !== 'string' || !isValidSemVerRange(request.version)) {
      throw new ApiError('invalid-params', 'Bundle version must be a valid semver range', { field: 'version' })
    }
    version = request.version
  }
  let patch: string | undefined
  if (request.patch !== undefined) {
    if (typeof request.patch !== 'string' || !SAFE_PATCH_RE.test(request.patch)) {
      throw new ApiError('invalid-params', 'Bundle patch must be a profile-relative file path', { field: 'patch' })
    }
    patch = request.patch
  }
  let approval: BundleApprovalDecision | undefined
  if (request.approval !== undefined) {
    const candidate: unknown = request.approval
    const record = typeof candidate === 'object' && candidate !== null ? candidate as Record<string, unknown> : {}
    const installId = record['installId']
    const decision = record['decision']
    if (typeof installId !== 'string' || installId === '') {
      throw new ApiError('invalid-params', 'Approval must carry the installId it resumes', { field: 'approval.installId' })
    }
    if (decision !== 'approve' && decision !== 'reject') {
      throw new ApiError('invalid-params', 'Approval decision must be approve or reject', { field: 'approval.decision' })
    }
    approval = { installId, decision }
  }
  return { name, version, patch, approval }
}

function validateIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined
  if (!IDEMPOTENCY_RE.test(key)) {
    throw new ApiError('invalid-params', 'Idempotency-Key must match [A-Za-z0-9._:-]{1,128}', {
      field: 'Idempotency-Key',
    })
  }
  return key
}

function requestDigest(input: {
  readonly method: 'POST' | 'DELETE'
  readonly path: string
  readonly name: string
  readonly version: string | null
  readonly patch: string | null
  readonly approvalDecision: 'approve' | 'reject' | null
}): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`
}

function targetOfPath(path: string): string {
  const index = path.indexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

function replaceRecord(log: ProfileOperationsLog, record: ProfileOperationRecord): ProfileOperationsLog {
  const found = log.operations.some(entry => entry.installId === record.installId)
  return {
    schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
    revision: log.revision,
    operations: found
      ? log.operations.map(entry => entry.installId === record.installId ? record : entry)
      : [...log.operations, record],
  }
}

async function readProfileManifestDocument(dir: string): Promise<TzsPackageManifest> {
  const raw = await readFile(join(dir, 'package.json'), 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiError('invalid-params', 'Profile manifest must hold a JSON object', { profileDir: dir })
  }
  return parsed as TzsPackageManifest
}

async function writeProfileBundlesAtomic(dir: string, bundles: readonly string[]): Promise<void> {
  const manifest = await readProfileManifestDocument(dir)
  const next = withProfileBundles(manifest, bundles)
  await writeFileAtomic(join(dir, 'package.json'), `${JSON.stringify(next, undefined, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  })
}

/**
 * Dependency entries a `pnpm` run added, removed or moved.
 * @param before - `dependencies` before the child ran.
 * @param after - `dependencies` after it ran.
 * @returns sorted names whose spec is not identical on both sides.
 */
function changedDependencies(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...names].filter(name => before[name] !== after[name]).sort()
}

/**
 * Flatten a permission declaration into comparable clauses.
 *
 * The approval binds a set, not a serialisation, so the comparison is per clause: a later install
 * that adds one domain or drops `subprocess` cannot pass as "the same" or as "less".
 * @param permissions - declaration recorded at approval time, or the one read off disk.
 * @returns one stable string per granted capability.
 */
function permissionClauses(permissions: PluginPermissions | undefined): readonly string[] {
  if (permissions === undefined) return []
  const clauses: string[] = []
  for (const path of permissions.fs?.read ?? []) clauses.push(`fs.read:${path}`)
  for (const path of permissions.fs?.write ?? []) clauses.push(`fs.write:${path}`)
  for (const domain of permissions.net?.allowDomains ?? []) clauses.push(`net:${domain}`)
  if (permissions.subprocess === true) clauses.push('subprocess')
  for (const service of permissions.sensitiveServices ?? []) clauses.push(`sensitive:${service}`)
  return clauses
}

/**
 * Compare two permission declarations as sets.
 * @param left - one declaration, possibly `undefined` for "declares nothing".
 * @param right - the other.
 * @returns true when both grant exactly the same clauses.
 */
function samePermissions(left: PluginPermissions | undefined, right: PluginPermissions | undefined): boolean {
  const a = [...permissionClauses(left)].sort()
  const b = [...permissionClauses(right)].sort()
  return a.length === b.length && a.every((clause, index) => clause === b[index])
}

/**
 * End a child and everything it started (§8.1 step 2).
 *
 * `pnpm` on Windows runs behind `cmd.exe`, so killing the direct child leaves the real process
 * holding `package.json`; the caller restores those files immediately after, which is where
 * EBUSY/EPERM comes from. `taskkill /T` walks the tree, and `SIGKILL` covers POSIX.
 * @param child - process to terminate.
 */
function killTree(child: { readonly pid?: number | undefined; kill: (signal: NodeJS.Signals) => boolean }): void {
  if (child.pid === undefined) {
    child.kill('SIGKILL')
    return
  }
  if (process.platform === 'win32') {
    // `/F` without `/T` leaves the descendants; `/T` without `/F` asks politely. Both are needed.
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
    return
  }
  child.kill('SIGKILL')
}

/**
 * Delete expired `pnpm` transcripts (§5.8).
 *
 * Each run gets its own `mkdtemp` directory, so the directory is the unit: an entry is swept when
 * its own mtime is older than the window and no record still points at it. A log a live or
 * uncompensated record names is kept no matter how old it is — that transcript is the only account
 * of what the failed child did.
 * @param profileDir - profile directory.
 * @param now - clock used for the comparison.
 * @param retentionMs - age past which a transcript may go.
 * @param keep - relative `logRef`s that still belong to a record.
 */
async function sweepPnpmLogs(
  profileDir: string,
  now: Date,
  retentionMs: number,
  keep: ReadonlySet<string> = new Set(),
): Promise<void> {
  const root = join(profileDir, PLUGIN_MANAGER_DIR, PNPM_LOG_DIR)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => undefined)
  if (entries === undefined) return
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const reference = `${PLUGIN_MANAGER_DIR}/${PNPM_LOG_DIR}/${entry.name}/${PNPM_LOG_FILE}`
    if (keep.has(reference)) continue
    const info = await stat(dir).catch(() => undefined)
    if (info === undefined || now.getTime() - info.mtimeMs < retentionMs) continue
    await rm(dir, { recursive: true, force: true })
  }
}

/** Permissions declared by an already-installed copy of the package, if there is one. */
async function installedPermissions(dir: string, name: string): Promise<PluginPermissions | undefined> {
  const raw = await readFile(join(dir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  const manifest: unknown = JSON.parse(raw)
  if (typeof manifest !== 'object' || manifest === null) return undefined
  return parsePluginPermissions((manifest as Record<string, unknown>)['permissions'])
}

/** §8.4: without HMR the new layer only takes effect after a restart. */
function hmrEnabled(): boolean {
  return process.env['TZS_HMR'] === '1'
}

function relativeLogRef(dir: string, logPath: string): string {
  return logPath.slice(resolve(dir).length + 1).split(sep).join('/')
}

function sanitizeArgv(args: readonly string[]): readonly string[] {
  return args.map(argument => argument.replace(/--config\.registry=\S+/u, '--config.registry=<registry>'))
}

function describeFailure(error: unknown): {
  readonly code: string
  readonly message: string
  readonly status: number
  readonly details: Readonly<Record<string, unknown>> | undefined
} {
  // §4.4.1: a message is a text field like any other, so it goes through the same masking before
  // it reaches a response body or the operations log.
  if (error instanceof ApiError) {
    // `§6.5` puts `details` in the envelope, and the reason codes a caller has to act on
    // (`ambiguous-install`, `approval-required`, `permissions-expanded`) live there — dropping
    // them would leave the client with a bare 422 and nothing to branch on.
    const details = error.details
    return {
      code: error.code,
      message: redactedText(error.message),
      status: error.status,
      details: details === undefined ? undefined : projectSafeDiagnostics(details),
    }
  }
  return { code: 'bundle-install-failed', message: 'The package operation failed.', status: 422, details: undefined }
}

/**
 * Recover the `logRef` a failure carried, so a compensated record stays traceable.
 * @param record - record being failed, which may already hold a reference.
 * @param error - the failure, whose `details.logRef` names the child's log when it wrote one.
 * @returns the reference to persist, or undefined when the failure produced no log.
 */
function failureLogRef(record: ProfileOperationRecord, error: unknown): string | undefined {
  if (record.logRef !== undefined) return record.logRef
  const details = error instanceof ApiError ? error.details : undefined
  const ref = (details as { logRef?: unknown } | undefined)?.logRef
  return typeof ref === 'string' ? ref : undefined
}

/**
 * Resolve how to start the package manager without letting a shell re-parse the argv (§8.1, X3).
 *
 * A Windows `.cmd` shim cannot be spawned directly, so this falls back to `cmd.exe /c` with
 * arguments quoted here — never with request text pasted into a command string.
 * @param command - configured package-manager executable.
 * @param args - argv assembled by this module.
 * @returns executable plus argv for {@link spawn}.
 */
function resolvePnpmInvocation(
  command: string,
  args: readonly string[],
): { readonly executable: string; readonly args: readonly string[] } {
  if (process.platform !== 'win32') return { executable: command, args }
  const line = [quoteForCmd(command), ...args.map(quoteForCmd)].join(' ')
  return { executable: process.env['COMSPEC'] ?? 'cmd.exe', args: ['/d', '/s', '/c', line] }
}

function quoteForCmd(value: string): string {
  return /[\s"&|<>^]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}
