/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/04-SLICES-S23-TO-S26.md:220-233
 *
 * The update transaction: accept a manifest, prove the bytes, land them in the
 * idle slot and flip `activeSlot` in one atomic state write. The healthy slot is
 * never touched, so a failed install leaves the running build exactly as it was.
 * @module @tzs/updater/install
 */

import type { KeyObject } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import { TzsError } from '@tzs/error'
import type { UpdateManifestV1 } from '@tzs/contracts'
import { downloadVerifiedArtifact, moveIntoSlot } from './download.ts'
import {
  UpdateSignatureError,
  assertUpdateVersion,
  compareSemverVersions,
  validateUpdateManifest,
  verifyUpdateManifestSignature,
  type ManifestValidationOptions,
} from './manifest.ts'
import {
  readUpdaterState,
  relativeArtifactPath,
  resolveSlotArtifactPath,
  updateUpdaterState,
  type SlotRecord,
  type UpdateSlot,
  type UpdaterState,
} from './state.ts'

/**
 * Why an otherwise authentic update was refused. `downgrade` and `blacklisted`
 * are the two anti-loop guards: a rollback must never re-install the version it
 * just disabled, and an old manifest must never be replayed. `pending-verification`
 * keeps the untouched fallback slot alive while a fresh install is still on trial.
 */
export type UpdatePolicyReason = 'downgrade' | 'blacklisted' | 'host-schema' | 'pending-verification'

/** An authentic manifest that this Host must not install. */
export class UpdatePolicyError extends TzsError {
  override readonly code: 'UPDATE_POLICY_REJECTED'
  /** Which guard fired. */
  readonly reason: UpdatePolicyReason
  /** The version the manifest named. */
  readonly version: string

  constructor(reason: UpdatePolicyReason, version: string, message: string) {
    super(message, 'UPDATE_POLICY_REJECTED')
    this.code = 'UPDATE_POLICY_REJECTED'
    this.reason = reason
    this.version = version
  }
}

/** What the Host tells the updater about itself. */
export interface HostEnvironment {
  /** The version currently running. A manifest must be strictly newer. */
  readonly currentVersion: string
  /** The state-schema generation this Host can read. */
  readonly hostSchemaVersion: number
}

/** A staged artifact whose bytes were already proved. */
export interface StagedArtifact {
  readonly version: string
  readonly sha256: string
  readonly path: string
}

/** Options for {@link stageAndActivateUpdate}. */
export interface StageAndActivateOptions {
  readonly stateDir: string
  readonly manifest: unknown
  readonly publicKeyPem: string | KeyObject
  readonly host: HostEnvironment
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  /** Test-only: accept loopback HTTP artifact URLs. */
  readonly allowLoopbackHttp?: boolean
  /** Clock seam for `installedAt`. */
  readonly now?: () => Date
}

/** The slot a new build lands in: always the one that is not running. */
export function idleSlot(activeSlot: UpdateSlot): UpdateSlot {
  return activeSlot === 'A' ? 'B' : 'A'
}

/** The code `E22` failures are routed on. */
export function isUpdateSignatureError(error: unknown): error is UpdateSignatureError {
  return error instanceof UpdateSignatureError
}

function assertPolicy(manifest: UpdateManifestV1, host: HostEnvironment, state: UpdaterState): void {
  if (compareSemverVersions(manifest.version, host.currentVersion) <= 0) {
    throw new UpdatePolicyError(
      'downgrade',
      manifest.version,
      `update ${manifest.version} is not newer than the running ${host.currentVersion}`,
    )
  }
  if (state.blacklistedVersions.includes(manifest.version)) {
    throw new UpdatePolicyError(
      'blacklisted',
      manifest.version,
      `update ${manifest.version} was rolled back before and stays disabled`,
    )
  }
  if (host.hostSchemaVersion < manifest.minHostSchemaVersion) {
    throw new UpdatePolicyError(
      'host-schema',
      manifest.version,
      `update ${manifest.version} needs host schema ${String(manifest.minHostSchemaVersion)}, host has ${String(host.hostSchemaVersion)}`,
    )
  }
  assertFallbackSlotFree(state, manifest.version)
}

/**
 * Refuse a second install while a build is still on trial: the idle slot is the
 * only healthy fallback the rollback can return to, so overwriting it would turn
 * one bad boot into a build with nowhere to go.
 */
function assertFallbackSlotFree(state: UpdaterState, version: string): void {
  if (!state.pendingVerification) return
  throw new UpdatePolicyError(
    'pending-verification',
    version,
    `update ${version} cannot install while ${activeVersion(state) || 'the running build'} is still pending verification`,
  )
}

function activeVersion(state: UpdaterState): string {
  return state.slots[state.activeSlot]?.version ?? ''
}

/**
 * Accept, download and activate one update.
 * The manifest is validated and its signature verified before any byte is
 * fetched; the version, blacklist and schema guards run next; only then is the
 * artifact streamed and hashed. Any failure leaves `state.json` and both slots
 * untouched, and removes the staging temp file.
 * @param options - the manifest, the pinned key and the Host's own version.
 * @returns the activated slot state.
 * @throws {UpdateSignatureError} `E22` for a malformed or forged manifest, or bytes that disagree with it.
 * @throws {UpdatePolicyError} for a downgrade, a blacklisted version, or an unmet schema floor.
 */
export async function stageAndActivateUpdate(options: StageAndActivateOptions): Promise<{
  readonly activeSlot: UpdateSlot
  readonly version: string
  readonly artifactPath: string
}> {
  const validation: ManifestValidationOptions = options.allowLoopbackHttp === true
    ? { allowLoopbackHttp: true }
    : {}
  const manifest = validateUpdateManifest(options.manifest, validation)
  verifyUpdateManifestSignature(manifest, options.publicKeyPem)
  // Reading state is safe before the transfer: the guards need the blacklist and
  // nothing is written until both the hash and the length are proved.
  assertPolicy(manifest, options.host, await readUpdaterState(options.stateDir))

  const downloaded = await downloadVerifiedArtifact({
    stateDir: options.stateDir,
    version: manifest.version,
    expectation: {
      artifactUrl: manifest.artifactUrl,
      sha256: manifest.sha256,
      sizeBytes: manifest.sizeBytes,
    },
    ...options.signal === undefined ? {} : { signal: options.signal },
    ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    ...options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
  })
  try {
    const staged: StagedArtifact = {
      version: manifest.version,
      sha256: downloaded.sha256,
      path: downloaded.tmpPath,
    }
    return await activateStagedUpdate({
      stateDir: options.stateDir,
      staged,
      ...options.now === undefined ? {} : { now: options.now },
    })
  } catch (error) {
    await rm(downloaded.tmpPath, { force: true })
    throw error
  }
}

/** Options for {@link activateStagedUpdate}. */
export interface ActivateStagedOptions {
  readonly stateDir: string
  readonly staged: StagedArtifact
  /** Clock seam for `installedAt`. */
  readonly now?: () => Date
}

/**
 * Land an already-verified artifact in the idle slot and make it active.
 * The state write is one locked atomic replacement: either the new slot is
 * active with `pendingVerification`, or the previous state stands.
 * @param options - the state directory and the proved artifact.
 * @returns the now-active slot.
 * @throws {UpdatePolicyError} when the version is blacklisted.
 */
export async function activateStagedUpdate(options: ActivateStagedOptions): Promise<{
  readonly activeSlot: UpdateSlot
  readonly version: string
  readonly artifactPath: string
}> {
  const { stateDir, staged } = options
  assertUpdateVersion(staged.version)
  if (!/^[0-9a-f]{64}$/u.test(staged.sha256)) {
    throw new UpdateSignatureError('staged artifact carries no usable sha256')
  }
  await lstat(staged.path).catch((error: unknown) => {
    throw new UpdateSignatureError(`staged artifact is missing: ${staged.path}`, { cause: error })
  })

  return updateUpdaterState(stateDir, async (state) => {
    if (state.blacklistedVersions.includes(staged.version)) {
      throw new UpdatePolicyError(
        'blacklisted',
        staged.version,
        `update ${staged.version} was rolled back before and stays disabled`,
      )
    }
    // Re-checked under the lock: a boot failure could have started a rollback
    // between the decision to install and this write.
    assertFallbackSlotFree(state, staged.version)
    const targetSlot = idleSlot(state.activeSlot)
    const artifactPath = relativeArtifactPath(targetSlot, staged.version)
    await moveIntoSlot(stateDir, staged.path, resolveSlotArtifactPath(stateDir, targetSlot, staged.version))
    const record: SlotRecord = {
      version: staged.version,
      artifactPath,
      sha256: staged.sha256,
      installedAt: (options.now?.() ?? new Date()).toISOString(),
    }
    const slots = { ...state.slots, [targetSlot]: record }
    return {
      state: {
        ...state,
        activeSlot: targetSlot,
        slots,
        pendingVerification: true,
        bootAttempts: 0,
      },
      result: { activeSlot: targetSlot, version: staged.version, artifactPath },
    }
  }, { waitMs: 10_000 })
}
