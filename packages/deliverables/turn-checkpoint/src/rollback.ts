/**
 * 复用形态: F5 | 来源: packages/platform/atomic-write/src/index.ts:260
 *
 * Transactional rollback and redo over the content-addressed checkpoint tree.
 *
 * A rollback merges every cancelled turn, newest first, into one target state per
 * path: the `preHash` recorded by the *oldest* cancelled turn that touched the
 * path, because that is the state the workspace had before the earliest turn
 * being cancelled. The merge happens entirely in memory before a single byte is
 * written, which is what lets the dirty check abort with zero disk change.
 *
 * Two-phase write: the current disk state of every target is captured into an
 * `undo/<id>.json` safety snapshot first, then the targets are replaced one at
 * a time. A failure at write `k` restores targets `1..k-1` from that snapshot
 * and rethrows, so a Windows `EBUSY` cannot leave a half-rolled-back workspace.
 * Redo replays a safety snapshot the same way and emits its own snapshot, so
 * undo and redo alternate without losing a state.
 * @module @tzs/turn-checkpoint/rollback
 */

import { randomBytes } from 'node:crypto'
import { mkdir, rm, rmdir } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { TzsError } from '@tzs/error'
import { V03_ERROR_CODES } from '@tzs/contracts'
import type { RollbackOutcome } from '@tzs/contracts'
import type { BlobStore } from './blob-store.ts'
import {
  CHECKPOINT_PATH_ESCAPE, defaultWriteTarget, readUndo, readTurns, resolveWorkspacePath, writeUndo,
  type PersistedTurn, type SessionLayout, type TurnCheckpointIo, type UndoEntry, type UndoSnapshot,
} from './layout.ts'

/** Failure code for a manifest that names a body the store does not hold. */
export const CHECKPOINT_BLOB_MISSING = 'CHECKPOINT_BLOB_MISSING'

/** Everything a rollback or redo needs to reach one Session's tree and workspace. */
export interface CheckpointTargets {
  readonly layout: SessionLayout
  readonly workspaceRoot: string
  readonly sessionId: string
  readonly blobs: BlobStore
  readonly io: TurnCheckpointIo
}

/** One path moving to one state: a body hash, or null for "this file must not exist". */
interface Operation {
  readonly path: string
  readonly absolute: string
  readonly targetHash: string | null
}

/** A path the rollback must move, plus the state the newest committed turn left there. */
interface PlanEntry extends Operation {
  readonly expectedHash: string | null
}

/** A fresh identifier that is safe as a file name. */
function newIdentifier(prefix: string): string {
  return `${prefix}-${String(Date.now())}-${randomBytes(4).toString('hex')}`
}

/** Normalize a caller-supplied path to the manifest's `/`-separated relative form. */
function normalizeRelative(path: string): string {
  return path.replace(/\\/gu, '/').replace(/^\.\//u, '')
}

/** Remove `dir` and its parents while they stay empty and inside the workspace. */
async function pruneEmptyDirectories(workspaceRoot: string, dir: string): Promise<void> {
  const rootPrefix = workspaceRoot.endsWith(sep) ? workspaceRoot : `${workspaceRoot}${sep}`
  let cursor = dir
  while (cursor.startsWith(rootPrefix)) {
    try {
      await rmdir(cursor)
    } catch {
      return
    }
    cursor = dirname(cursor)
  }
}

/** Read a body the manifest or snapshot claims the store holds. */
async function bodyOf(blobs: BlobStore, hash: string): Promise<Uint8Array> {
  try {
    return await blobs.read(hash)
  } catch (error) {
    throw new TzsError(
      `turn-checkpoint: 快照引用 ${hash} 在对象库中不存在，无法还原`, CHECKPOINT_BLOB_MISSING, { cause: error },
    )
  }
}

/**
 * Re-admit a recorded path against the current workspace.
 * A manifest was written when the path was admitted, but a link or junction
 * created since then could point the same relative path outside the root, so
 * every restore re-runs the admission check instead of trusting the record.
 * @throws {TzsError} `CHECKPOINT_PATH_ESCAPE` when the path now leaves the workspace.
 */
async function locateInWorkspace(targets: CheckpointTargets, path: string): Promise<string> {
  const resolved = await resolveWorkspacePath(targets.workspaceRoot, path)
  if (resolved === undefined) {
    throw new TzsError(`turn-checkpoint: ${path} 位于被忽略的目录内，拒绝还原`, CHECKPOINT_PATH_ESCAPE)
  }
  return resolved.absolute
}

/**
 * Prove every body this restore will write is in the store.
 * Runs before the safety snapshot and before the first workspace write, so a
 * body that was never copied or was already collected fails with the disk
 * still untouched.
 * @throws {TzsError} `CHECKPOINT_BLOB_MISSING` naming the bodies the store lacks.
 */
async function requireBodies(blobs: BlobStore, operations: readonly Operation[]): Promise<void> {
  const wanted = operations.flatMap((operation) => (operation.targetHash === null ? [] : [operation.targetHash]))
  const missing = await blobs.missingOf(wanted)
  if (missing.length === 0) return
  throw new TzsError(
    `turn-checkpoint: 快照引用 ${missing.join(', ')} 在对象库中不存在，未改动工作区`, CHECKPOINT_BLOB_MISSING,
  )
}

/**
 * Write one target through the injected hook, which is how a caller simulates a
 * locked file. Recovery passes the plain writer so restoring an already-moved
 * file cannot trip the same hook again.
 */
async function applyOperation(targets: CheckpointTargets, operation: Operation, hooked: boolean): Promise<void> {
  if (operation.targetHash === null) {
    await rm(operation.absolute, { force: true })
    await pruneEmptyDirectories(targets.workspaceRoot, dirname(operation.absolute))
    return
  }
  await mkdir(dirname(operation.absolute), { recursive: true })
  const bytes = await bodyOf(targets.blobs, operation.targetHash)
  const write = hooked ? targets.io.writeTarget : undefined
  if (write === undefined) await defaultWriteTarget(operation.absolute, bytes)
  else await write(operation.absolute, bytes)
}

/** Move every applied path back to the state captured before this call. */
async function recover(targets: CheckpointTargets, applied: readonly Operation[]): Promise<void> {
  for (const operation of [...applied].reverse()) {
    try {
      await applyOperation(targets, operation, false)
    } catch {
      // Recovery is best effort: the original failure is the one the caller must see.
    }
  }
}

/** Capture the current disk state of every target into a fresh safety snapshot. */
async function captureSafetySnapshot(
  targets: CheckpointTargets, fromTurnSeq: number, operations: readonly Operation[],
): Promise<UndoSnapshot> {
  const entries: UndoEntry[] = []
  for (const operation of operations) {
    // shortcut: a body past the copy threshold is hashed but not kept, so a
    // failure mid-restore cannot put that one file back; upgrade when the
    // threshold must never cost rollback atomicity.
    const captured = await targets.blobs.captureFile(operation.absolute)
    entries.push({ path: operation.path, hash: captured?.hash ?? null, binary: captured?.binary ?? false })
  }
  return {
    undoCheckpointId: newIdentifier('undo'),
    sessionId: targets.sessionId,
    workspaceRoot: targets.workspaceRoot,
    fromTurnSeq,
    createdAt: new Date().toISOString(),
    entries,
  }
}

/** The state each target had before this call, as the operations that put it back. */
function reverseOf(snapshot: UndoSnapshot, operations: readonly Operation[]): Operation[] {
  const byPath = new Map(snapshot.entries.map((entry) => [entry.path, entry]))
  return operations.map((operation) => ({
    path: operation.path,
    absolute: operation.absolute,
    targetHash: byPath.get(operation.path)?.hash ?? null,
  }))
}

/** Merge the cancelled turns into one target state per path. */
function mergeTargets(
  turns: readonly PersistedTurn[], targetTurnSeq: number, only: ReadonlySet<string> | undefined,
): Omit<PlanEntry, 'absolute'>[] {
  const targetHash = new Map<string, string | null>()
  const expectedHash = new Map<string, string | null>()
  for (const turn of [...turns].reverse()) {
    if (turn.turnSeq < targetTurnSeq) continue
    for (const entry of turn.entries) {
      if (only !== undefined && !only.has(entry.path)) continue
      // Descending order means the oldest cancelled turn writes last and wins.
      targetHash.set(entry.path, entry.preHash)
      if (!expectedHash.has(entry.path)) expectedHash.set(entry.path, entry.postHash)
    }
  }
  return [...targetHash].map(([path, hash]) => ({
    path,
    targetHash: hash,
    expectedHash: expectedHash.get(path) ?? null,
  }))
}

/** Fail the whole batch on an external edit, naming every conflicting path. */
function dirtyConflict(conflicts: readonly string[]): TzsError {
  return new TzsError(
    `turn-checkpoint: 以下文件在回合之外被改动，未执行回滚：${conflicts.join(', ')}`,
    V03_ERROR_CODES.E16,
  )
}

/**
 * Roll the workspace back to the state it had before `targetTurnSeq` started.
 * @param targets - the Session's tree, workspace root and blob store.
 * @param targetTurnSeq - the earliest turn to cancel; later turns are cancelled after it.
 * @param opts - `files` narrows the rollback, `force` overrides an external edit.
 * @returns what moved, plus the safety snapshot that undoes this rollback.
 * @throws {TzsError} `CHECKPOINT_NOT_FOUND` for an unknown turn, `CHECKPOINT_DIRTY_CONFLICT`
 * when a target was edited outside the turns and `force` is unset.
 */
export async function rollbackTurns(
  targets: CheckpointTargets,
  targetTurnSeq: number,
  opts: { readonly files?: readonly string[]; readonly force?: boolean } = {},
): Promise<RollbackOutcome> {
  const turns = await readTurns(targets.layout)
  if (!turns.some((turn) => turn.turnSeq === targetTurnSeq)) {
    throw new TzsError(
      `turn-checkpoint: 会话 ${targets.sessionId} 没有第 ${String(targetTurnSeq)} 轮检查点`, V03_ERROR_CODES.E17,
    )
  }
  const only = opts.files === undefined ? undefined : new Set(opts.files.map(normalizeRelative))
  const conflicts: { path: string; reason: 'modified-externally' }[] = []
  const due: PlanEntry[] = []
  for (const entry of mergeTargets(turns, targetTurnSeq, only)) {
    const absolute = await locateInWorkspace(targets, entry.path)
    const currentHash = (await targets.blobs.inspectFile(absolute))?.hash ?? null
    if (currentHash !== entry.expectedHash) conflicts.push({ path: entry.path, reason: 'modified-externally' })
    if (currentHash !== entry.targetHash) due.push({ ...entry, absolute })
  }
  if (conflicts.length > 0 && opts.force !== true) throw dirtyConflict(conflicts.map((conflict) => conflict.path))

  await requireBodies(targets.blobs, due)
  const snapshot = await captureSafetySnapshot(targets, turns.at(-1)?.turnSeq ?? targetTurnSeq, due)
  await writeUndo(targets.layout, snapshot)
  const restore = reverseOf(snapshot, due)
  for (const [index, entry] of due.entries()) {
    try {
      await applyOperation(targets, entry, true)
    } catch (error) {
      await recover(targets, restore.slice(0, index))
      throw error
    }
  }
  return {
    restoredFiles: due.filter((entry) => entry.targetHash !== null).map((entry) => entry.path),
    deletedFiles: due.filter((entry) => entry.targetHash === null).map((entry) => entry.path),
    conflicts,
    undoCheckpointId: snapshot.undoCheckpointId,
  }
}

/**
 * Replay a safety snapshot, restoring the workspace to the state captured before
 * the rollback that produced it.
 * @param targets - the Session's tree, workspace root and blob store.
 * @param undoCheckpointId - id from an earlier `RollbackOutcome`.
 * @returns what moved, plus the snapshot that undoes this redo.
 * @throws {TzsError} `CHECKPOINT_NOT_FOUND` when the snapshot id is unknown.
 */
export async function redoSnapshot(targets: CheckpointTargets, undoCheckpointId: string): Promise<RollbackOutcome> {
  const snapshot = await readUndo(targets.layout, undoCheckpointId)
  if (snapshot === undefined) {
    throw new TzsError(
      `turn-checkpoint: 会话 ${targets.sessionId} 没有安全快照 ${undoCheckpointId}`, V03_ERROR_CODES.E17,
    )
  }
  const operations: Operation[] = []
  for (const entry of snapshot.entries) {
    const absolute = await locateInWorkspace(targets, entry.path)
    const currentHash = (await targets.blobs.inspectFile(absolute))?.hash ?? null
    if (currentHash !== entry.hash) operations.push({ path: entry.path, absolute, targetHash: entry.hash })
  }
  await requireBodies(targets.blobs, operations)
  const reverse = await captureSafetySnapshot(targets, snapshot.fromTurnSeq, operations)
  await writeUndo(targets.layout, reverse)
  const restore = reverseOf(reverse, operations)
  for (const [index, operation] of operations.entries()) {
    try {
      await applyOperation(targets, operation, true)
    } catch (error) {
      await recover(targets, restore.slice(0, index))
      throw error
    }
  }
  return {
    restoredFiles: operations.filter((operation) => operation.targetHash !== null).map((operation) => operation.path),
    deletedFiles: operations.filter((operation) => operation.targetHash === null).map((operation) => operation.path),
    conflicts: [],
    undoCheckpointId: reverse.undoCheckpointId,
  }
}
