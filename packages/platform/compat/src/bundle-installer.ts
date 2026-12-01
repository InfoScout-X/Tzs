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

import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { writeFileAtomic } from '@tzs/atomic-write'
import { ApiError } from '@tzs/contracts'
import lockfile from 'proper-lockfile'
import { z } from 'zod'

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
export interface ReconcileOptions extends ProfileLockOptions {
  /** Clock override for deterministic tests. */
  readonly now?: (() => Date) | undefined
  /** Retention window override; defaults to {@link RETENTION_MS}. */
  readonly retentionMs?: number | undefined
}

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
 * @param options - lock timing overrides.
 * @returns the validated document plus whether this call created it.
 * @throws BundleManagementUnavailableError when the existing document is not usable.
 * @throws ApiError `conflict` when another writer holds the profile lock.
 */
export async function openAndValidateOperationsLog(
  profileDir: string,
  options: ProfileLockOptions = {},
): Promise<OpenedOperationsLog> {
  const dir = resolve(profileDir)
  return await withProfileLock(dir, async () => {
    await assertProfileManifest(dir)
    const path = operationsLogPath(dir)
    const existing = await readOperationsLogDocument(path)
    if (existing !== undefined) return { profileDir: dir, path, log: existing, initialized: false }
    const initial = createEmptyOperationsLog()
    await writeFileAtomic(path, serializeOperationsLog(initial), { mode: 0o600, dirMode: 0o700 })
    return { profileDir: dir, path, log: initial, initialized: true }
  }, options)
}

/**
 * Persist a document under the profile writer lock.
 *
 * Callers pass the document they just mutated; the schema is re-validated so a bug cannot write
 * a file the next start would refuse.
 *
 * @param profileDir - profile directory.
 * @param log - document to write.
 * @param options - lock timing overrides.
 * @throws ApiError `conflict` when another writer holds the profile lock.
 */
export async function writeOperationsLog(
  profileDir: string,
  log: ProfileOperationsLog,
  options: ProfileLockOptions = {},
): Promise<void> {
  const dir = resolve(profileDir)
  const validated = OperationLogSchema.parse(log)
  await withProfileLock(dir, async () => {
    await writeFileAtomic(operationsLogPath(dir), serializeOperationsLog(validated), { mode: 0o600, dirMode: 0o700 })
  }, options)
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

  let opened: OpenedOperationsLog
  try {
    opened = await openAndValidateOperationsLog(dir, options)
  } catch (error) {
    if (!(error instanceof BundleManagementUnavailableError)) throw error
    const unavailable = toUnavailable(error)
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

  return await withProfileLock(dir, async () => {
    const timestamp = now.toISOString()
    const needsRecovery: PendingRecovery[] = []
    const blockedTargets: string[] = []
    const cancelled: string[] = []
    const expired: string[] = []
    const cleaned: string[] = []
    const awaitingApproval: string[] = []
    const kept: ProfileOperationRecord[] = []
    let changed = opened.initialized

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

function toUnavailable(error: BundleManagementUnavailableError): ManagementUnavailable {
  const details = error.details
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
  const lexical = join(profileDir, ...segments)
  const rootReal = await realpath(profileDir)
  const parentReal = await realpathOrUndefined(dirname(lexical))
  if (parentReal !== undefined && !isInside(rootReal, parentReal)) {
    throw new ApiError(
      'invalid-params',
      `Snapshot target ${JSON.stringify(relativePath)} resolves outside the profile directory`,
      { field: 'files' },
    )
  }
  const absolutePath = parentReal === undefined ? lexical : join(parentReal, basename(lexical))
  if (!isInside(rootReal, absolutePath) && absolutePath !== rootReal) {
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
