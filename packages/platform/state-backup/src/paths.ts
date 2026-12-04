/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:8-25 (MIT)
 * sync-upstream: no —— 该参考是只读快照，本仓不跟随其后续改动
 * State directory inventory, archive-path validation, and cross-machine path remapping.
 *
 * Archive paths are always forward-slashed and relative to the state directory. Every one
 * of them is re-validated on restore: a manifest is attacker-reachable data once the file
 * leaves the machine, so `..`, absolute paths, drive letters, alternate data streams and
 * reserved device names are rejected before a single byte is written. Collection and
 * restore both walk components with `lstat`, because a symlink or NTFS junction planted
 * below the state directory would otherwise let either side read or write outside it.
 * @module @tzs/state-backup/paths
 */

import type { Stats } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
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

/**
 * Single-file credential stores, relative to the state directory.
 *
 * `credentials.json` is the shape older builds wrote; it stays here so an archive from such a
 * build and a restore into a state directory that still has one both keep working.
 */
export const STATE_CREDENTIAL_FILES = ['credentials.json'] as const

/**
 * Directories whose `*.json` files are `CredentialVault` account records.
 *
 * The desktop Host points its vault at `llm/our-free-model/vault` (`apps/desktop-host/src/
 * llm-runtime.ts`), so backing up only a hard-coded `credentials.json` carried no credentials
 * at all on a real desktop. Each account file holds one sealed record.
 */
export const STATE_CREDENTIAL_DIRS = ['llm/our-free-model/vault'] as const

/**
 * YAML credential documents, relative to the state directory.
 *
 * The desktop Host hands `LocalCredentialProvider` `llm/.credentials.yaml`
 * (`apps/desktop-host/src/llm-runtime.ts`), which is where model keys the user typed into the
 * Host live. A backup that stops at the vault records loses exactly those.
 */
export const STATE_CREDENTIAL_DOCUMENTS = ['llm/.credentials.yaml'] as const

/** Subdirectory holding session transcripts; `spill/` under it is a cache and is not carried. */
const SESSION_DIR = 'sessions'
const SESSION_SUFFIX = '.jsonl'
/** A vault keeps its dismissal ledger beside the account records; it holds no secret to re-seal. */
const VAULT_LEDGER_FILE = '.dismissed.json'
const WINDOWS_DRIVE = /^[A-Za-z]:/
/** Device names Windows resolves before the filesystem, so `nul.json` would not be a file. */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
/** SQLite sidecars are swapped with their database, never carried as entries of their own. */
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

function unsafe(relativePath: string, why: string): never {
  throw new StateBackupError(`backup entry ${JSON.stringify(relativePath)} is unsafe: ${why}`)
}

/**
 * Reject an archive path that could escape the state directory or address something other
 * than a regular file inside it.
 * @param relativePath - path as written in the manifest.
 * @throws StateBackupError when the path is absolute, empty, ambiguous on Windows, or contains `..`.
 */
export function assertSafeRelativePath(relativePath: string): void {
  if (relativePath === '') unsafe(relativePath, 'empty path')
  if (relativePath.includes('\0')) unsafe(relativePath, 'contains a NUL byte')
  if (relativePath.includes('\\')) unsafe(relativePath, 'contains a backslash')
  if (isAbsolute(relativePath) || WINDOWS_DRIVE.test(relativePath) || relativePath.startsWith('/')) {
    unsafe(relativePath, 'is absolute')
  }
  // `name:stream` opens an NTFS alternate data stream, which is not the file the manifest names.
  if (relativePath.includes(':')) unsafe(relativePath, 'contains an alternate-data-stream separator')
  if (relativePath.endsWith('/')) unsafe(relativePath, 'ends with a separator')
  const segments = relativePath.split('/')
  if (segments.some((segment) => segment === '')) unsafe(relativePath, 'contains an empty segment')
  if (segments.some((segment) => segment === '..')) unsafe(relativePath, 'escapes the state directory')
  if (segments.some((segment) => segment === '.')) unsafe(relativePath, 'contains a dot segment')
  for (const segment of segments) {
    // Windows silently strips a trailing dot or space, so `config.json ` and `passwd.` name
    // files the manifest did not describe.
    if (segment !== segment.trimEnd() || segment.endsWith('.')) {
      unsafe(relativePath, 'has a trailing dot or space')
    }
    const stem = segment.split('.')[0] ?? ''
    if (RESERVED_DEVICE.test(stem)) unsafe(relativePath, 'uses a reserved device name')
  }
}

/**
 * Join an archive path onto a root after validating it.
 * @param root - state directory the archive is restored into.
 * @param relativePath - path from the manifest.
 * @returns the absolute path the entry lands on.
 */
export function resolveInside(root: string, relativePath: string): string {
  assertSafeRelativePath(relativePath)
  const base = resolve(root)
  const resolved = resolve(base, ...relativePath.split('/'))
  if (resolved === base || !resolved.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)) {
    throw new StateBackupError(`backup entry ${JSON.stringify(relativePath)} escapes the state directory`)
  }
  return resolved
}

/**
 * Validate a whole manifest's path list as one set.
 *
 * A manifest can list the same file twice under different casing, which on a
 * case-insensitive volume means the second body silently wins, and it can name the
 * credentials store the restore is about to write.
 * @param relativePaths - every entry path in the manifest, in order.
 * @param reserved - paths written by the restore itself (the credentials store).
 * @throws StateBackupError on an unsafe, duplicated, sidecar or colliding path.
 */
export function assertArchivePaths(relativePaths: readonly string[], reserved: readonly string[] = []): void {
  const seen = new Map<string, string>()
  for (const relativePath of relativePaths) {
    assertSafeRelativePath(relativePath)
    for (const suffix of SIDECAR_SUFFIXES) {
      if (relativePath.endsWith(suffix)) unsafe(relativePath, 'is a SQLite sidecar, not an entry')
    }
    const key = relativePath.normalize('NFC').toLowerCase()
    const previous = seen.get(key)
    if (previous !== undefined) {
      throw new StateBackupError(
        `backup entry ${JSON.stringify(relativePath)} is listed twice (also as ${JSON.stringify(previous)})`,
      )
    }
    seen.set(key, relativePath)
  }
  for (const relativePath of reserved) {
    assertSafeRelativePath(relativePath)
    const previous = seen.get(relativePath.normalize('NFC').toLowerCase())
    if (previous !== undefined) {
      throw new StateBackupError(
        `backup entry ${JSON.stringify(previous)} collides with the credentials store ${JSON.stringify(relativePath)}`,
      )
    }
  }
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch {
    return undefined
  }
}

/**
 * Stat one archive path below `root` without following a link.
 * @param root - directory the path must stay inside.
 * @param relativePath - forward-slashed path below `root`.
 * @returns the leaf's `lstat`, or undefined when the entry or a parent is missing.
 * @throws StateBackupError when any component is a symbolic link or NTFS junction.
 */
export async function lstatInside(root: string, relativePath: string): Promise<Stats | undefined> {
  assertSafeRelativePath(relativePath)
  const segments = relativePath.split('/')
  let current = resolve(root)
  let leaf: Stats | undefined
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const info = await lstatOrUndefined(current)
    if (info === undefined) return undefined
    if (info.isSymbolicLink()) {
      const link = segments.slice(0, index + 1).join('/')
      throw new StateBackupError(
        `refusing to follow ${JSON.stringify(link)}: a symbolic link inside ${JSON.stringify(relativePath)} can point outside the state directory`,
      )
    }
    if (!info.isDirectory() && index < segments.length - 1) return undefined
    leaf = info
  }
  return leaf
}

/** One collected state file, before it is staged. */
export interface StateInventoryEntry {
  /** Forward-slashed path relative to the state directory. */
  readonly relativePath: string
  /** SQLite databases go through the online page copy instead of a plain read. */
  readonly sqlite: boolean
}

async function isRegularFile(root: string, relativePath: string): Promise<boolean> {
  const info = await lstatInside(root, relativePath)
  return info?.isFile() ?? false
}

/**
 * Refuse a path whose existing components below `root` include a link.
 *
 * `resolveInside` proves the string cannot escape; this proves the filesystem agrees. A
 * junction or symbolic link planted at `sessions` or at `config.json` would otherwise send
 * the write somewhere else entirely — on Windows a junction needs no privilege at all.
 * @param root - state directory the restore writes into.
 * @param relativePath - path from the manifest.
 * @throws StateBackupError when a component below `root` is a symbolic link or junction.
 */
export async function assertNoLinksBelow(root: string, relativePath: string): Promise<void> {
  const base = resolve(root)
  const segments = relativePath.split('/')
  let current = base
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const info = await lstatOrUndefined(current)
    // Nothing below the first missing component can exist yet, so there is nothing to follow.
    if (info === undefined) return
    if (info.isSymbolicLink()) {
      const link = segments.slice(0, index + 1).join('/')
      throw new StateBackupError(
        `refusing to write through ${JSON.stringify(link)}: a symbolic link inside ${JSON.stringify(relativePath)} can point outside the state directory`,
      )
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw new StateBackupError(`refusing to write through ${JSON.stringify(current)}: it is not a directory`)
    }
  }
}

/**
 * List the credential stores this state directory holds.
 *
 * These never enter `manifest.files`: their contents are sealed to the source machine, so they
 * travel as plaintext inside the encrypted header and are re-sealed by the target instead.
 * @param stateDir - absolute state directory.
 * @returns relative paths in a stable order; empty when the machine has no credentials.
 */
export async function collectCredentialInventory(stateDir: string): Promise<string[]> {
  const relativePaths: string[] = []
  for (const name of STATE_CREDENTIAL_FILES) {
    if (await isRegularFile(stateDir, name)) relativePaths.push(name)
  }
  for (const name of STATE_CREDENTIAL_DOCUMENTS) {
    if (await isRegularFile(stateDir, name)) relativePaths.push(name)
  }
  for (const dir of STATE_CREDENTIAL_DIRS) {
    // A vault that is a link would have its records read from outside the state directory.
    if ((await lstatInside(stateDir, dir))?.isDirectory() !== true) continue
    let names: string[]
    try {
      names = await readdir(join(stateDir, dir))
    } catch {
      continue
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.json') || name === VAULT_LEDGER_FILE || name.startsWith('.')) continue
      const relativePath = `${dir}/${name}`
      if (!(await isRegularFile(stateDir, relativePath))) continue
      relativePaths.push(relativePath)
    }
  }
  return relativePaths
}

/**
 * List what this state directory actually holds. A missing domain is skipped rather than
 * failing the export: a fresh install has fewer databases than a used one.
 * @param stateDir - absolute state directory.
 * @returns the inventory in a stable order (databases, then config, then transcripts).
 * @throws StateBackupError when a listed entry or the sessions directory is a link.
 */
export async function collectStateInventory(stateDir: string): Promise<StateInventoryEntry[]> {
  const entries: StateInventoryEntry[] = []
  for (const name of STATE_SQLITE_FILES) {
    if (await isRegularFile(stateDir, name)) entries.push({ relativePath: name, sqlite: true })
  }
  for (const name of STATE_CONFIG_FILES) {
    if (await isRegularFile(stateDir, name)) entries.push({ relativePath: name, sqlite: false })
  }
  // A `sessions` that is a link to somewhere else would have its transcripts read from outside.
  if ((await lstatInside(stateDir, SESSION_DIR))?.isDirectory() !== true) return entries
  let names: string[]
  try {
    names = await readdir(join(stateDir, SESSION_DIR))
  } catch {
    return entries
  }
  for (const name of names.sort()) {
    if (!name.endsWith(SESSION_SUFFIX)) continue
    const relativePath = `${SESSION_DIR}/${name}`
    if (!(await isRegularFile(stateDir, relativePath))) continue
    entries.push({ relativePath, sqlite: false })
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

function trimTrailingSeparators(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  return trimmed === '' ? value : trimmed
}

/** Rewrite the tail with the separator style the replacement root already uses. */
function separatorFor(to: string): '\\' | '/' {
  return to.includes('\\') && !to.includes('/') ? '\\' : '/'
}

interface RemapPair {
  /** Forward-slashed, separator-trimmed prefix to match. */
  readonly from: string
  readonly to: string
}

/**
 * Longest prefix first, all compared on forward slashes so a config written with `\` and a
 * map written with `/` still match.
 */
function remapPairs(options: RemapPathsOptions): RemapPair[] {
  const pairs: RemapPair[] = []
  if (options.sourceStateDir !== '') pairs.push({ from: options.sourceStateDir, to: options.targetStateDir })
  for (const [from, to] of Object.entries(options.workspacePathMap ?? {})) {
    if (from !== '') pairs.push({ from, to })
  }
  return pairs
    .map((pair) => ({ from: trimTrailingSeparators(pair.from).replaceAll('\\', '/'), to: trimTrailingSeparators(pair.to) }))
    .filter((pair) => pair.from !== '')
    .sort((left, right) => right.from.length - left.from.length)
}

/**
 * Rewrite one string once: the longest matching prefix wins, and a prefix only matches on a
 * separator boundary, so `/home/u/proj` never rewrites `/home/u/project-x`.
 */
function rewriteString(value: string, pairs: readonly RemapPair[]): string {
  const probe = value.replaceAll('\\', '/')
  for (const { from, to } of pairs) {
    if (probe !== from && !probe.startsWith(from)) continue
    const rest = probe.slice(from.length)
    if (rest !== '' && !rest.startsWith('/')) continue
    const separator = separatorFor(to)
    return to + (separator === '\\' ? rest.replaceAll('/', '\\') : rest)
  }
  return value
}

function rewriteJsonValue(value: unknown, pairs: readonly RemapPair[]): unknown {
  if (typeof value === 'string') return rewriteString(value, pairs)
  if (Array.isArray(value)) return value.map((item) => rewriteJsonValue(item, pairs))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, rewriteJsonValue(item, pairs)]),
    )
  }
  return value
}

/**
 * Report the mapped workspace roots this machine does not have.
 *
 * A laptop restore usually happens before the projects are cloned, so the restore continues;
 * the caller surfaces the list as a warning.
 * @param workspacePathMap - old root to new root.
 * @returns the missing targets, in map order.
 */
export async function detectMissingWorkspaces(
  workspacePathMap: Readonly<Record<string, string>> | undefined,
): Promise<string[]> {
  const missing: string[] = []
  for (const target of Object.values(workspacePathMap ?? {})) {
    let present = false
    try {
      present = (await stat(target)).isDirectory()
    } catch {
      present = false
    }
    if (!present && !missing.includes(target)) missing.push(target)
  }
  return missing
}

/**
 * Rewrite the machine-bound paths a JSON config carries: the old state directory and any
 * mapped workspace root.
 * @param text - config file contents.
 * @param options - source and target roots plus the user's workspace map.
 * @returns the rewritten text (or the input unchanged when it is not JSON) and the missing roots.
 */
export async function remapPaths(text: string, options: RemapPathsOptions): Promise<RemapPathsResult> {
  const missingWorkspaces = await detectMissingWorkspaces(options.workspacePathMap)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // A config this package cannot read is carried verbatim; rewriting it would corrupt it.
    return { text, missingWorkspaces }
  }
  return { text: JSON.stringify(rewriteJsonValue(parsed, remapPairs(options)), null, 2), missingWorkspaces }
}

/** Whether a path is one of the SQLite databases this package knows how to check. */
export function isSqlitePath(relativePath: string): boolean {
  return relativePath.endsWith('.sqlite')
}

/** SQLite sidecar files that must travel with their database, and be swapped with it. */
export function sqliteSidecars(relativePath: string): string[] {
  return isSqlitePath(relativePath) ? SIDECAR_SUFFIXES.map(suffix => relativePath + suffix) : []
}
