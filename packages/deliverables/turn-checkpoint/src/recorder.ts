/**
 * 复用形态: F5 | 来源: packages/deliverables/workspace-changes/src/index.ts:61
 *
 * Capture side of the turn checkpoint, plus the port facade that pairs it with
 * rollback and redo.
 *
 * A turn is captured in three steps. `beginTurn` fixes the workspace root and
 * opens an in-memory context. `captureBeforeEdit` records the *first* state it
 * sees for each path — later edits of the same path in the same turn are
 * ignored, which is what makes a turn's checkpoint its genuine starting state
 * even when the model writes one file three times. `commitTurn` then hashes the
 * settled workspace, writes the manifest and runs retention GC.
 *
 * GC deletes turn manifests past the retention window and then prunes objects
 * against a reference set built from *both* the retained turns and every safety
 * snapshot, because a pending Redo still needs the bodies a rollback moved.
 * @module @tzs/turn-checkpoint/recorder
 */

import { randomBytes } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { TzsError } from '@tzs/error'
import { V03_ERROR_CODES } from '@tzs/contracts'
import type { RollbackOutcome, TurnCheckpointManifest, TurnCheckpointPort } from '@tzs/contracts'
import { BlobStore, DEFAULT_MAX_FILE_BYTES } from './blob-store.ts'
import {
  readTurns, readUndo, readUndoSnapshots, resolveWorkspacePath, sessionLayout, withCheckpointLock, writeTurn,
  type PersistedTurn, type SessionLayout, type TurnCheckpointIo,
} from './layout.ts'
import { redoSnapshot, rollbackTurns, type CheckpointTargets } from './rollback.ts'

/** Default number of most recent turns a committed turn keeps. */
export const DEFAULT_RETAIN_TURNS = 50

/** Failure code for a checkpoint id this store does not hold. */
export const CHECKPOINT_UNKNOWN = 'CHECKPOINT_UNKNOWN'

/** One path as the turn first saw it. */
interface CapturedPath {
  readonly relative: string
  readonly absolute: string
  /** Body hash before the first edit of this turn, or null when the file did not exist yet. */
  readonly preHash: string | null
  binary: boolean
}

/** Live state of a turn between `beginTurn` and `commitTurn`. */
interface ActiveTurn {
  readonly checkpointId: string
  readonly sessionId: string
  readonly turnSeq: number
  readonly layout: SessionLayout
  readonly workspaceRoot: string
  readonly paths: Map<string, CapturedPath>
  readonly skippedTooLarge: Set<string>
}

/** Construction options for {@link TurnCheckpointRecorder}. */
export interface TurnCheckpointOptions {
  /** Directory holding `sessions/<sessionId>/checkpoints`. */
  readonly stateDir: string
  /** Bodies past this size are hashed but not stored. */
  readonly maxFileBytes?: number
  /** Turns kept before the oldest is dropped. */
  readonly retainTurns?: number
  /** Workspace writer override; tests inject a failing writer through it. */
  readonly io?: TurnCheckpointIo
}

/**
 * Turn-level workspace checkpoint: pre-edit capture, then transactional rollback
 * and redo.
 */
export class TurnCheckpointRecorder implements TurnCheckpointPort {
  readonly stateDir: string
  readonly maxFileBytes: number
  readonly retainTurns: number
  readonly io: TurnCheckpointIo
  private readonly active = new Map<string, ActiveTurn>()

  constructor(options: TurnCheckpointOptions) {
    this.stateDir = options.stateDir
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.retainTurns = options.retainTurns ?? DEFAULT_RETAIN_TURNS
    this.io = options.io ?? {}
  }

  /**
   * Open a turn and remember the workspace it runs in.
   * @param sessionId - owning Session.
   * @param turnSeq - the turn's sequence number, also its manifest name.
   * @param workspaceRoot - the Session's workspace, resolved once so a symlinked root cannot drift.
   * @returns the checkpoint id the next two calls take.
   */
  async beginTurn(sessionId: string, turnSeq: number, workspaceRoot: string): Promise<string> {
    const root = await realpath(resolve(workspaceRoot))
    const checkpointId = `turn-${String(turnSeq)}-${randomBytes(4).toString('hex')}`
    this.active.set(checkpointId, {
      checkpointId,
      sessionId,
      turnSeq,
      layout: sessionLayout(this.stateDir, sessionId),
      workspaceRoot: root,
      paths: new Map(),
      skippedTooLarge: new Set(),
    })
    return checkpointId
  }

  /**
   * Record the state each path had before this turn touched it.
   * Idempotent per path: the first call wins, so repeated edits in one turn keep
   * the true starting state. Paths under `.git` or `node_modules` are skipped.
   * @param checkpointId - id from {@link beginTurn}.
   * @param filePaths - absolute or workspace-relative paths about to be edited.
   * @throws {TzsError} `CHECKPOINT_PATH_ESCAPE` when a path resolves outside the workspace.
   * @throws {TzsError} `CHECKPOINT_UNKNOWN` when the id is not an open turn.
   */
  async captureBeforeEdit(checkpointId: string, filePaths: readonly string[]): Promise<void> {
    const turn = this.requireTurn(checkpointId)
    const blobs = this.blobsFor(turn.layout)
    for (const filePath of filePaths) {
      const resolved = await resolveWorkspacePath(turn.workspaceRoot, filePath)
      if (resolved === undefined || turn.paths.has(resolved.relative)) continue
      const captured = await blobs.captureFile(resolved.absolute)
      if (captured !== undefined && !captured.stored) turn.skippedTooLarge.add(resolved.relative)
      turn.paths.set(resolved.relative, {
        relative: resolved.relative,
        absolute: resolved.absolute,
        preHash: captured?.hash ?? null,
        binary: captured?.binary ?? false,
      })
    }
  }

  /**
   * Close a turn: hash the settled workspace, persist the manifest, run GC.
   * @param checkpointId - id from {@link beginTurn}.
   * @returns the committed manifest; `postHash` is null for a path the turn deleted.
   * @throws {TzsError} `CHECKPOINT_UNKNOWN` when the id is not an open turn.
   */
  async commitTurn(checkpointId: string): Promise<TurnCheckpointManifest> {
    const turn = this.requireTurn(checkpointId)
    const blobs = this.blobsFor(turn.layout)
    const entries = []
    for (const captured of [...turn.paths.values()].sort((left, right) => left.relative.localeCompare(right.relative))) {
      const post = await blobs.inspectFile(captured.absolute)
      entries.push({
        path: captured.relative,
        preHash: captured.preHash,
        postHash: post?.hash ?? null,
        binary: captured.binary || (post?.binary ?? false),
      })
    }
    const manifest: PersistedTurn = {
      checkpointId,
      sessionId: turn.sessionId,
      turnSeq: turn.turnSeq,
      workspaceRoot: turn.workspaceRoot,
      createdAt: new Date().toISOString(),
      entries,
      skippedTooLarge: [...turn.skippedTooLarge].sort(),
    }
    await withCheckpointLock(turn.layout, async () => {
      await writeTurn(turn.layout, manifest)
      await this.collect(turn.layout, blobs)
    })
    this.active.delete(checkpointId)
    return manifest
  }

  /**
   * Cancel every turn from `targetTurnSeq` on.
   * @param sessionId - owning Session.
   * @param targetTurnSeq - the earliest turn to cancel.
   * @param opts - `files` narrows the rollback, `force` overrides an external edit.
   */
  async rollback(
    sessionId: string, targetTurnSeq: number, opts: { readonly files?: readonly string[]; readonly force?: boolean } = {},
  ): Promise<RollbackOutcome> {
    const layout = sessionLayout(this.stateDir, sessionId)
    return withCheckpointLock(layout, async () => {
      const turns = await readTurns(layout)
      const root = turns.at(-1)?.workspaceRoot
      if (root === undefined) {
        throw new TzsError(`turn-checkpoint: 会话 ${sessionId} 没有可回滚的检查点`, V03_ERROR_CODES.E17)
      }
      return rollbackTurns(this.targets(layout, root, sessionId), targetTurnSeq, opts)
    })
  }

  /**
   * Replay a safety snapshot, undoing one rollback.
   * @param sessionId - owning Session.
   * @param checkpointId - `undoCheckpointId` from a prior {@link rollback} or redo.
   */
  async redo(sessionId: string, checkpointId: string): Promise<RollbackOutcome> {
    const layout = sessionLayout(this.stateDir, sessionId)
    return withCheckpointLock(layout, async () => {
      const snapshot = await readUndo(layout, checkpointId)
      if (snapshot === undefined) {
        throw new TzsError(`turn-checkpoint: 会话 ${sessionId} 没有安全快照 ${checkpointId}`, V03_ERROR_CODES.E17)
      }
      return redoSnapshot(this.targets(layout, snapshot.workspaceRoot, sessionId), checkpointId)
    })
  }

  /** Assemble the dependency bundle a rollback or redo runs against. */
  private targets(layout: SessionLayout, workspaceRoot: string, sessionId: string): CheckpointTargets {
    return { layout, workspaceRoot, sessionId, blobs: this.blobsFor(layout), io: this.io }
  }

  /** One object store per Session's checkpoint tree. */
  private blobsFor(layout: SessionLayout): BlobStore {
    return new BlobStore(layout.objectsDir, { maxFileBytes: this.maxFileBytes })
  }

  /** The open turn behind a checkpoint id. */
  private requireTurn(checkpointId: string): ActiveTurn {
    const turn = this.active.get(checkpointId)
    if (turn === undefined) {
      throw new TzsError(`turn-checkpoint: 检查点 ${checkpointId} 不是进行中的轮次`, CHECKPOINT_UNKNOWN)
    }
    return turn
  }

  /**
   * Drop turns past the retention window, then prune objects no retained turn,
   * open turn or safety snapshot still references.
   */
  private async collect(layout: SessionLayout, blobs: BlobStore): Promise<void> {
    const turns = await readTurns(layout)
    // `slice(-0)` is `slice(0)` and would keep every turn, so a zero window is spelled out.
    const keep = Math.max(0, this.retainTurns)
    const retained = keep === 0 ? [] : turns.slice(-keep)
    const active = new Set<string>()
    for (const turn of retained) {
      for (const entry of turn.entries) {
        if (entry.preHash !== null) active.add(entry.preHash)
        if (entry.postHash !== null) active.add(entry.postHash)
      }
    }
    for (const snapshot of await readUndoSnapshots(layout)) {
      for (const entry of snapshot.entries) if (entry.hash !== null) active.add(entry.hash)
    }
    for (const turn of this.active.values()) {
      for (const path of turn.paths.values()) if (path.preHash !== null) active.add(path.preHash)
    }
    const dropped = turns.slice(0, turns.length - retained.length)
    for (const turn of dropped) await rm(join(layout.turnsDir, `${String(turn.turnSeq)}.json`), { force: true })
    await blobs.prune(active)
  }
}
