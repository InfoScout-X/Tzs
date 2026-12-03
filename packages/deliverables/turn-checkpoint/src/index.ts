/**
 * 复用形态: F5 | 来源: packages/deliverables/workspace-changes/src/index.ts:61
 *
 * Public surface of `@tzs/turn-checkpoint`: the port implementation, its storage
 * primitives and the error codes a caller can act on.
 * @module @tzs/turn-checkpoint
 */

/** The @tzs/turn-checkpoint Wave 1 entry point. */
export const VERSION = '0.0.0'

export { BlobStore, DEFAULT_MAX_FILE_BYTES } from './blob-store.ts'
export type { CapturedFile, FileDigest } from './blob-store.ts'
export {
  CHECKPOINT_PATH_ESCAPE, defaultWriteTarget, readTurns, resolveWorkspacePath, sessionLayout,
  withCheckpointLock,
} from './layout.ts'
export type { PersistedTurn, SessionLayout, TurnCheckpointIo, UndoEntry, UndoSnapshot, WorkspacePath } from './layout.ts'
export { CHECKPOINT_BLOB_MISSING, redoSnapshot, rollbackTurns } from './rollback.ts'
export type { CheckpointTargets } from './rollback.ts'
export { CHECKPOINT_UNKNOWN, DEFAULT_RETAIN_TURNS, TurnCheckpointRecorder } from './recorder.ts'
export type { TurnCheckpointOptions } from './recorder.ts'

export type {
  TurnCheckpointPort,
  TurnCheckpointManifest,
  RollbackOutcome,
} from '@tzs/contracts'
