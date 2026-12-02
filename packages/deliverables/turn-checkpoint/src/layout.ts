/**
 * 复用形态: F5 | 来源: packages/platform/atomic-write/src/index.ts:81
 *
 * Shared on-disk layout, path admission and IO for one Session's checkpoint tree.
 * Everything this package persists lives under
 * `<stateDir>/sessions/<sessionId>/checkpoints`: content-addressed `objects/`,
 * one `turns/<turnSeq>.json` manifest per committed turn, and `undo/<id>.json`
 * safety snapshots that make a rollback reversible. Paths inside a manifest are
 * workspace-relative and always `/`-separated, so a manifest written on one
 * platform still names the same file on another.
 *
 * Every target path passes through {@link resolveWorkspacePath}: the nearest
 * existing ancestor is resolved with `realpath` and the missing tail is appended,
 * so a symlinked directory cannot walk a write out of the workspace, and a path
 * under `.git` or `node_modules` is refused because a checkpoint must never
 * snapshot the repository's own metadata or a dependency tree.
 * @module @tzs/turn-checkpoint/layout
 */

import { mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TzsError } from '@tzs/error'
import { writeFileAtomic, withFileLock } from '@tzs/atomic-write'
import { V03_ERROR_CODES } from '@tzs/contracts'
import type { TurnCheckpointManifest } from '@tzs/contracts'

/** Failure code for a path that resolves outside the workspace or through a refused link. */
export const CHECKPOINT_PATH_ESCAPE = 'CHECKPOINT_PATH_ESCAPE'

/** Directories a turn never snapshots. */
const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(['.git', 'node_modules'])

/** Owner-only bits for checkpoint metadata; workspace files get normal bits. */
const PRIVATE_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700
const WORKSPACE_FILE_MODE = 0o644

/** How long a rollback or commit waits for the session writer lock. */
const LOCK_WAIT_MS = 10_000

/** A snapshot id is one file name, so it never carries a separator or a `..` segment. */
const UNDO_ID_PATTERN = /^[A-Za-z0-9_-]+$/u

/** One Session's checkpoint directories. */
export interface SessionLayout {
  readonly sessionDir: string
  readonly checkpointsDir: string
  readonly objectsDir: string
  readonly turnsDir: string
  readonly undoDir: string
}

/**
 * The persisted form of a committed turn: the frozen port shape plus the paths
 * whose pre-edit bytes exceeded the copy threshold.
 */
export interface PersistedTurn extends TurnCheckpointManifest {
  readonly skippedTooLarge: readonly string[]
}

/** The state one file had on disk when a safety snapshot was taken. */
export interface UndoEntry {
  readonly path: string
  /** Content hash, or null when the file did not exist. */
  readonly hash: string | null
  readonly binary: boolean
}

/** A reversible record of the workspace before a rollback or redo touched it. */
export interface UndoSnapshot {
  readonly undoCheckpointId: string
  readonly sessionId: string
  readonly workspaceRoot: string
  /** Highest committed turn when the snapshot was taken. */
  readonly fromTurnSeq: number
  readonly createdAt: string
  readonly entries: readonly UndoEntry[]
}

/** Replacement for the default workspace writer; tests inject failures through it. */
export interface TurnCheckpointIo {
  readonly writeTarget?: (absolutePath: string, bytes: Uint8Array) => Promise<void>
}

/** A workspace path proven to live inside the root. */
export interface WorkspacePath {
  readonly absolute: string
  readonly relative: string
}

/** Directories for one Session. The Session id is percent-encoded so it stays a single segment. */
export function sessionLayout(stateDir: string, sessionId: string): SessionLayout {
  const sessionDir = join(stateDir, 'sessions', encodeURIComponent(sessionId))
  const checkpointsDir = join(sessionDir, 'checkpoints')
  return {
    sessionDir,
    checkpointsDir,
    objectsDir: join(checkpointsDir, 'objects'),
    turnsDir: join(checkpointsDir, 'turns'),
    undoDir: join(checkpointsDir, 'undo'),
  }
}

/** The default writer: atomic replacement with ordinary workspace permission bits. */
export function defaultWriteTarget(absolutePath: string, bytes: Uint8Array): Promise<void> {
  return writeFileAtomic(absolutePath, bytes, { mode: WORKSPACE_FILE_MODE, dirMode: 0o755 })
}

/**
 * Run one checkpoint mutation while holding `<checkpoints>/.lock`.
 * `withFileLock` appends `.lock` to the name it is given, so passing the
 * directory itself is what yields the documented `<checkpoints>/.lock` path.
 * @param layout - the Session's checkpoint directories.
 * @param operation - the read-decide-write cycle to serialize.
 */
export async function withCheckpointLock<T>(layout: SessionLayout, operation: () => Promise<T>): Promise<T> {
  await mkdir(layout.checkpointsDir, { recursive: true, mode: PRIVATE_DIR_MODE })
  return withFileLock(`${layout.checkpointsDir}${sep}`, operation, { waitMs: LOCK_WAIT_MS })
}

/** Read one JSON document, mapping a missing file to undefined. */
async function readJson<T>(path: string): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return JSON.parse(text) as T
}

/** Committed turns of one Session, oldest first. */
export async function readTurns(layout: SessionLayout): Promise<PersistedTurn[]> {
  let names: string[]
  try {
    names = await readdir(layout.turnsDir)
  } catch {
    return []
  }
  const turns: PersistedTurn[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const turn = await readJson<PersistedTurn>(join(layout.turnsDir, name))
    if (turn !== undefined) turns.push(turn)
  }
  return turns.sort((left, right) => left.turnSeq - right.turnSeq)
}

/** Persist one committed turn. */
export function writeTurn(layout: SessionLayout, turn: PersistedTurn): Promise<void> {
  return writeFileAtomic(join(layout.turnsDir, `${String(turn.turnSeq)}.json`), `${JSON.stringify(turn, undefined, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
    dirMode: PRIVATE_DIR_MODE,
  })
}

/** Persist one safety snapshot. */
export async function writeUndo(layout: SessionLayout, snapshot: UndoSnapshot): Promise<void> {
  if (!UNDO_ID_PATTERN.test(snapshot.undoCheckpointId)) {
    throw new TzsError(
      `turn-checkpoint: 非法安全快照 id ${snapshot.undoCheckpointId}`, V03_ERROR_CODES.E17,
    )
  }
  await writeFileAtomic(join(layout.undoDir, `${snapshot.undoCheckpointId}.json`), `${JSON.stringify(snapshot, undefined, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
    dirMode: PRIVATE_DIR_MODE,
  })
}

/**
 * Read one safety snapshot by id.
 * The id must be a single safe segment, so a `../` id cannot reach outside `undo/`.
 */
export async function readUndo(layout: SessionLayout, undoCheckpointId: string): Promise<UndoSnapshot | undefined> {
  if (!UNDO_ID_PATTERN.test(undoCheckpointId)) {
    throw new TzsError(
      `turn-checkpoint: 非法安全快照 id ${undoCheckpointId}`, V03_ERROR_CODES.E17,
    )
  }
  return readJson<UndoSnapshot>(join(layout.undoDir, `${undoCheckpointId}.json`))
}

/** Every safety snapshot of one Session. */
export async function readUndoSnapshots(layout: SessionLayout): Promise<UndoSnapshot[]> {
  let names: string[]
  try {
    names = await readdir(layout.undoDir)
  } catch {
    return []
  }
  const snapshots: UndoSnapshot[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const snapshot = await readJson<UndoSnapshot>(join(layout.undoDir, name))
    if (snapshot !== undefined) snapshots.push(snapshot)
  }
  return snapshots
}

/** Resolve `absolute`, following every existing ancestor, without requiring the leaf to exist. */
async function realpathDeep(absolute: string): Promise<string> {
  const missing: string[] = []
  let cursor = absolute
  for (;;) {
    try {
      const real = await realpath(cursor)
      return missing.length === 0 ? real : resolve(real, ...missing.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = dirname(cursor)
    if (parent === cursor) return absolute
    missing.push(basename(cursor))
    cursor = parent
  }
}

/**
 * Admit one target path.
 * @param workspaceRoot - the Session's real workspace root.
 * @param input - a workspace-relative or absolute path.
 * @returns the real path plus its `/`-separated workspace-relative form, or
 * undefined for a path the checkpoint ignores.
 * @throws {TzsError} `CHECKPOINT_PATH_ESCAPE` when the resolved path leaves the workspace.
 */
export async function resolveWorkspacePath(workspaceRoot: string, input: string): Promise<WorkspacePath | undefined> {
  const absolute = resolve(workspaceRoot, input)
  const real = await realpathDeep(absolute)
  const remaining = relative(workspaceRoot, real)
  if (remaining === '' || remaining.startsWith('..') || isAbsolute(remaining)) {
    throw new TzsError(`turn-checkpoint: ${input} 解析后位于工作区之外`, CHECKPOINT_PATH_ESCAPE)
  }
  const segments = remaining.split(sep)
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) return undefined
  return { absolute: real, relative: segments.join('/') }
}
