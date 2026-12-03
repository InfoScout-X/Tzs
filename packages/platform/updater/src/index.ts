/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/04-SLICES-S23-TO-S26.md:207-236
 *
 * `@tzs/updater`: offline Ed25519 manifest verification, streaming download with
 * SHA-256 and length proof, the A/B slot state machine, and the boot guard that
 * rolls a build back after two abnormal boots.
 * @module @tzs/updater
 */

/** The @tzs/updater Wave 1 entry point. */
export const VERSION = '0.0.0'

export type {
  UpdateBootGuardPort,
  UpdateManifestV1,
  UpdateSlotState,
} from '@tzs/contracts'

export {
  MAX_ARTIFACT_SIZE_BYTES,
  UpdateSignatureError,
  assertUpdateVersion,
  canonicalManifestBytes,
  canonicalManifestPayload,
  compareSemverVersions,
  signUpdateManifest,
  validateUnsignedUpdateManifest,
  validateUpdateManifest,
  verifyUpdateManifestSignature,
  type ManifestValidationOptions,
  type UnsignedUpdateManifest,
} from './manifest.ts'

export {
  DOWNLOAD_TIMEOUT_MS,
  downloadVerifiedArtifact,
  moveIntoSlot,
  stagingFileName,
  type DownloadExpectation,
  type DownloadOptions,
  type DownloadedArtifact,
} from './download.ts'

export {
  EMPTY_UPDATER_STATE,
  UpdateStateError,
  assertSafePath,
  readUpdaterState,
  relativeArtifactPath,
  resolveRecordedPath,
  resolveSlotArtifactPath,
  updateUpdaterState,
  updaterPaths,
  type SlotRecord,
  type StateMutation,
  type UpdateRollbackRecord,
  type UpdateSlot,
  type UpdaterPaths,
  type UpdaterState,
} from './state.ts'

export {
  UpdatePolicyError,
  activateStagedUpdate,
  idleSlot,
  isUpdateSignatureError,
  stageAndActivateUpdate,
  type ActivateStagedOptions,
  type HostEnvironment,
  type StageAndActivateOptions,
  type StagedArtifact,
  type UpdatePolicyReason,
} from './install.ts'

export {
  BOOT_VERIFICATION_WINDOW_MS,
  MAX_BOOT_ATTEMPTS,
  UpdateRollbackError,
  bootGuardRoot,
  createUpdateBootGuard,
  evaluateBootHealthTimer,
  type BootGuardOptions,
  type UpdateBootGuard,
  type UpdateRollbackEvent,
} from './boot-guard.ts'
