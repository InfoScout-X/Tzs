/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:8-25 (MIT)
 * sync-upstream: no —— 该参考是只读快照，本仓不跟随其后续改动
 * State directory inventory, archive-path validation, and cross-machine path remapping.
 *
 * Archive paths are always forward-slashed and relative to the state directory. Every one
 * of them is re-validated on restore: a manifest is attacker-reachable data once the file
 * leaves the machine, so `..`, absolute paths and drive letters are rejected before a
 * single byte is written.
 * @module @tzs/state-backup/paths
 */

import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { StateBackupError } from './errors.ts'

/** The four state domains, plus autoloop, in the order the backup takes them. */
export const STATE_SQLITE_FILES = [
  'orchestrator.sqlite',
  'agent-runs.sqlite',
  'sessions.sqlite',
  'memory/ame.sqlite',
  'autoloop.sqlite',
] as const

/** Plain files worth carrying across machines; credentials are handled separately. */
export const STATE_CONFIG_FILES = ['config.json', 'settings.json', 'rules.json'] as const

/** Subdirectory holding session transcripts; `spill/` under it is a cache and is not carried. */
const SESSION_DIR = 'sessions'
const SESSION_SUFFIX = '.jsonl'
const WINDOWS_DRIVE = /^[A-Za-z]:/

/**
 * Reject an archive path that could escape the state directory.
 * @param relativePath - path as written in the manifest.
 * @throws StateBackupError when the path is absolute, drive-qualified, empty, or contains `..`.
 */
export function assertSafeRelativePath(relativePath: string): void {
  const rejected = (why: string): never => {
    throw new StateBackupError(`backup entry ${JSON.stringify(relativePath)} is unsafe: ${why}`)
  }
  if (relativePath === '') rejected('empty path')
  if (relativePath.includes('\0')) rejected('contains a NUL byte')
  if (relativePath.includes('\\')) rejected('contains a backslash')
  if (isAbsolute(relativePath) || WINDOWS_DRIVE.test(relativePath)) rejected('is absolute')
  if (relativePath.startsWith('/')) rejected('is absolute')
  if (relativePath.split('/').some((segment) => segment === '..')) rejected('escapes the state directory')
  if (relativePath.split('/').some((segment) => segment === '.')) rejected('contains a dot segment')
}

/**
 * Join an archive path onto a root after validating it.
 * @param root - state directory the archive is restored into.
 * @param relativePath - path from the manifest.
 * @returns the absolute path the entry lands on.
 */
export function resolveInside(root: string, relativePath: string): string {
  assertSafeRelativePath(relativePath)
  const resolved = join(root, ...relativePath.split('/'))
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  if (!resolved.startsWith(prefix)) {
    throw new StateBackupError(`backup entry ${JSON.stringify(relativePath)} escapes the state directory`)
  }
  return resolved
}

/** One collected state file, before it is staged. */
export interface StateInventoryEntry {
  /** Forward-slashed path relative to the state directory. */
  readonly relativePath: string
  /** SQLite databases go through the online page copy instead of a plain read. */
  readonly sqlite: boolean
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * List what this state directory actually holds. A missing domain is skipped rather than
 * failing the export: a fresh install has fewer databases than a used one.
 * @param stateDir - absolute state directory.
 * @returns the inventory in a stable order (databases, then config, then transcripts).
 */
export async function collectStateInventory(stateDir: string): Promise<StateInventoryEntry[]> {
  const entries: StateInventoryEntry[] = []
  for (const name of STATE_SQLITE_FILES) {
    if (await isFile(join(stateDir, ...name.split('/')))) entries.push({ relativePath: name, sqlite: true })
  }
  for (const name of STATE_CONFIG_FILES) {
    if (await isFile(join(stateDir, name))) entries.push({ relativePath: name, sqlite: false })
  }
  const sessions = join(stateDir, SESSION_DIR)
  let names: string[]
  try {
    names = await readdir(sessions)
  } catch {
    return entries
  }
  for (const name of names.sort()) {
    if (!name.endsWith(SESSION_SUFFIX)) continue
    if (!(await isFile(join(sessions, name)))) continue
    entries.push({ relativePath: `${SESSION_DIR}/${name}`, sqlite: false })
  }
  return entries
}

/** Options for {@link remapPaths}. */
export interface RemapPathsOptions {
  /** State directory recorded in the manifest. */
  readonly sourceStateDir: string
  /** State directory the archive is being restored into. */
  readonly targetStateDir: string
  /** Old workspace root to new workspace root, as chosen by the user on the new machine. */
  readonly workspacePathMap?: Readonly<Record<string, string>>
}

/** Result of a config rewrite. */
export interface RemapPathsResult {
  readonly text: string
  /** Mapped workspace roots that do not exist on this machine; the restore still proceeds. */
  readonly missingWorkspaces: readonly string[]
}

function rewriteString(value: string, options: RemapPathsOptions): string {
  let next = value
  const { sourceStateDir, targetStateDir, workspacePathMap } = options
  if (sourceStateDir !== '' && next.startsWith(sourceStateDir)) {
    next = `${targetStateDir}${next.slice(sourceStateDir.length)}`
  }
  for (const [from, to] of Object.entries(workspacePathMap ?? {})) {
    if (from !== '' && next.startsWith(from)) next = `${to}${next.slice(from.length)}`
  }
  return next
}

function rewriteJsonValue(value: unknown, options: RemapPathsOptions): unknown {
  if (typeof value === 'string') return rewriteString(value, options)
  if (Array.isArray(value)) return value.map((item) => rewriteJsonValue(item, options))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, rewriteJsonValue(item, options)]),
    )
  }
  return value
}

/**
 * Rewrite the machine-bound paths a JSON config carries: the old state directory and any
 * mapped workspace root. A mapped workspace that is absent on this machine is reported, not
 * fatal — a laptop restore usually happens before the projects are cloned.
 * @param text - config file contents.
 * @param options - source and target roots plus the user's workspace map.
 * @returns the rewritten text (or the input unchanged when it is not JSON) and the missing roots.
 */
export async function remapPaths(text: string, options: RemapPathsOptions): Promise<RemapPathsResult> {
  const missingWorkspaces: string[] = []
  for (const target of Object.values(options.workspacePathMap ?? {})) {
    try {
      if (!(await stat(target)).isDirectory()) missingWorkspaces.push(target)
    } catch {
      missingWorkspaces.push(target)
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // A config this package cannot read is carried verbatim; rewriting it would corrupt it.
    return { text, missingWorkspaces }
  }
  return { text: JSON.stringify(rewriteJsonValue(parsed, options), null, 2), missingWorkspaces }
}

/** Whether a path is one of the SQLite databases this package knows how to check. */
export function isSqlitePath(relativePath: string): boolean {
  return relativePath.endsWith('.sqlite')
}

/** SQLite sidecar files that must travel with their database, and be swapped with it. */
export function sqliteSidecars(relativePath: string): string[] {
  return isSqlitePath(relativePath) ? [`${relativePath}-wal`, `${relativePath}-shm`] : []
}
