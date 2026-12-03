/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/04-SLICES-S23-TO-S26.md:226-236
 *
 * `<stateDir>/updater/state.json`: the A/B slot record, the pending-verification
 * counter and the version blacklist. Every mutation runs as a
 * `withFileLock` + `writeFileAtomic` cycle so concurrent Hosts cannot lose an
 * update, and every path is proved to stay inside `<stateDir>/updater`.
 * @module @tzs/updater/state
 */

import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import { TzsError } from '@tzs/error'

/** Which half of the A/B pair a build runs from. */
export type UpdateSlot = 'A' | 'B'

/** One installed build. `artifactPath` is relative to `<stateDir>/updater`. */
export interface SlotRecord {
  readonly version: string
  readonly artifactPath: string
  readonly sha256: string
  readonly installedAt: string
}

/** The last automatic rollback, kept for the Wave 2B report dialog. */
export interface UpdateRollbackRecord {
  readonly fromVersion: string
  readonly toVersion: string
  readonly rolledBackTo: UpdateSlot
  readonly at: string
}

/** Everything `state.json` persists. */
export interface UpdaterState {
  readonly activeSlot: UpdateSlot
  readonly slots: { readonly A?: SlotRecord; readonly B?: SlotRecord }
  readonly pendingVerification: boolean
  readonly bootAttempts: number
  readonly blacklistedVersions: readonly string[]
  readonly lastRollback?: UpdateRollbackRecord
}

/** A state path that would leave `<stateDir>/updater`, or a symlink standing in for one. */
export class UpdateStateError extends TzsError {
  override readonly code: 'UPDATE_STATE_UNSAFE_PATH'

  constructor(message: string, options?: ErrorOptions) {
    super(message, 'UPDATE_STATE_UNSAFE_PATH', options)
    this.code = 'UPDATE_STATE_UNSAFE_PATH'
  }
}

/** The state of an installation that has never updated. */
export const EMPTY_UPDATER_STATE: UpdaterState = Object.freeze({
  activeSlot: 'A',
  slots: {},
  pendingVerification: false,
  bootAttempts: 0,
  blacklistedVersions: [],
})

/** Absolute locations inside one updater root. */
export interface UpdaterPaths {
  readonly root: string
  readonly statePath: string
  readonly stagingDir: string
  readonly slotsDir: string
}

/** Resolve the updater tree under a Host state directory. */
export function updaterPaths(stateDir: string): UpdaterPaths {
  const root = join(resolve(stateDir), 'updater')
  return {
    root,
    statePath: join(root, 'state.json'),
    stagingDir: join(root, 'staging'),
    slotsDir: join(root, 'slots'),
  }
}

/** The `state.json`-recorded path of a slot artifact. */
export function relativeArtifactPath(slot: UpdateSlot, version: string): string {
  return `slots/${slot}/${version}.bin`
}

function assertInside(root: string, target: string): string {
  const resolved = resolve(target)
  const rel = relative(resolve(root), resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new UpdateStateError(`updater path escapes its state directory: ${target}`)
  }
  return resolved
}

/**
 * Resolve a path recorded in `state.json` to an absolute one, refusing anything
 * that would leave `<stateDir>/updater`.
 * @param stateDir - the Host state directory.
 * @param recordedPath - the relative path exactly as persisted.
 * @returns the absolute artifact path.
 * @throws {UpdateStateError} when the recorded path escapes the updater root.
 */
export function resolveRecordedPath(stateDir: string, recordedPath: string): string {
  return assertInside(updaterPaths(stateDir).root, join(updaterPaths(stateDir).root, recordedPath))
}

/**
 * The absolute path of a slot artifact, proved to sit in that slot's directory.
 * @param stateDir - the Host state directory.
 * @param slot - the slot receiving the artifact.
 * @param version - an already-validated version.
 * @returns the absolute destination.
 * @throws {UpdateStateError} when the resolved path leaves `<updater>/slots/<slot>`.
 */
export function resolveSlotArtifactPath(stateDir: string, slot: UpdateSlot, version: string): string {
  const slotDir = join(updaterPaths(stateDir).slotsDir, slot)
  const destination = assertInside(slotDir, join(slotDir, `${version}.bin`))
  return destination
}

/**
 * Refuse a symlink or junction at `target` or at any component between `root`
 * and it: one redirected directory anywhere on the way would let a write land
 * outside the updater root. Absence is fine — the first run creates the tree,
 * and a missing component means nothing below it can be a link either.
 * @param root - the updater root the path must stay under.
 * @param target - the absolute path about to be read or written.
 * @returns the resolved `target`, proven to be inside `root`.
 * @throws {UpdateStateError} when the path escapes `root` or any component is a link.
 */
export async function assertSafePath(root: string, target: string): Promise<string> {
  const resolved = assertInside(root, target)
  const base = resolve(root)
  const components = [base]
  for (const part of relative(base, resolved).split(sep).filter((name) => name !== '')) {
    components.push(join(components[components.length - 1] ?? base, part))
  }
  for (const candidate of components) {
    let info
    try {
      info = await lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
    if (info.isSymbolicLink()) throw new UpdateStateError(`updater path is a symlink: ${candidate}`)
  }
  return resolved
}

function readSlot(value: unknown): SlotRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const { version, artifactPath, sha256, installedAt } = record
  if (typeof version !== 'string' || typeof artifactPath !== 'string') return undefined
  if (typeof sha256 !== 'string' || typeof installedAt !== 'string') return undefined
  return { version, artifactPath, sha256, installedAt }
}

function readRollback(value: unknown): UpdateRollbackRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const { fromVersion, toVersion, rolledBackTo, at } = record
  if (typeof fromVersion !== 'string' || typeof toVersion !== 'string' || typeof at !== 'string') return undefined
  if (rolledBackTo !== 'A' && rolledBackTo !== 'B') return undefined
  return { fromVersion, toVersion, rolledBackTo, at }
}

function parseState(text: string): UpdaterState | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const activeSlot = record.activeSlot === 'B' ? 'B' : record.activeSlot === 'A' ? 'A' : undefined
  if (activeSlot === undefined) return undefined
  const slotsSource = typeof record.slots === 'object' && record.slots !== null
    ? record.slots as Record<string, unknown>
    : {}
  const A = readSlot(slotsSource.A)
  const B = readSlot(slotsSource.B)
  const blacklist = Array.isArray(record.blacklistedVersions)
    ? record.blacklistedVersions.filter((entry): entry is string => typeof entry === 'string')
    : []
  const lastRollback = readRollback(record.lastRollback)
  const bootAttempts = typeof record.bootAttempts === 'number' && Number.isSafeInteger(record.bootAttempts)
    ? record.bootAttempts
    : 0
  return {
    activeSlot,
    slots: { ...A === undefined ? {} : { A }, ...B === undefined ? {} : { B } },
    pendingVerification: record.pendingVerification === true,
    bootAttempts,
    blacklistedVersions: blacklist,
    ...lastRollback === undefined ? {} : { lastRollback },
  }
}

/**
 * Read the persisted state. A missing file is the fresh-installation state;
 * `shortcut: a corrupt state.json is also read as fresh, accepting the loss of
 * the version blacklist, upgrade when a corrupt record must be preserved for
 * diagnosis instead of being silently replaced on the next write`.
 * @param stateDir - the Host state directory.
 * @returns the current state, never `undefined`.
 */
export async function readUpdaterState(stateDir: string): Promise<UpdaterState> {
  const { root, statePath } = updaterPaths(stateDir)
  await assertSafePath(root, statePath)
  let text: string
  try {
    text = await readFile(statePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_UPDATER_STATE
    throw error
  }
  return parseState(text) ?? EMPTY_UPDATER_STATE
}

/** The next state plus the value the caller asked for. */
export interface StateMutation<T> {
  readonly state: UpdaterState
  readonly result: T
}

/**
 * Run one read-modify-write cycle on `state.json` under the writer lock, so two
 * Hosts can never resurrect a state the other just replaced.
 * @param stateDir - the Host state directory.
 * @param mutate - computes the next state and the caller's result.
 * @param options - lock wait override for operations that also do file work.
 * @returns whatever `mutate` reported.
 * @throws {UpdateStateError} when a state path escapes or is a symlink.
 * @throws {FileLockError} `FILE_LOCK_TIMEOUT` when another writer still holds the lock.
 */
export async function updateUpdaterState<T>(
  stateDir: string,
  mutate: (state: UpdaterState) => StateMutation<T> | Promise<StateMutation<T>>,
  options?: { readonly waitMs?: number },
): Promise<T> {
  const { root, statePath } = updaterPaths(stateDir)
  await assertSafePath(root, statePath)
  return withFileLock(
    statePath,
    async () => {
      const { state, result } = await mutate(await readUpdaterState(stateDir))
      await writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      return result
    },
    options,
  )
}
