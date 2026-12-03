/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:62-132 (MIT)
 * sync-upstream: no —— 只读参考快照，本仓不跟随其后续改动
 * Atomic restore of an archive into a state directory, with a full rollback on failure.
 *
 * Nothing in the target is touched until the archive has been decrypted, every entry has been
 * re-hashed and integrity-checked in a staging directory, the schema versions agree, and every
 * database the restore would overwrite has been probed for a live writer. Only then does the
 * swap move originals into `restore-before-<stamp>` and staged copies into place; any failure
 * puts the originals — including `-wal`/`-shm` sidecars — back exactly where they were.
 * @module @tzs/state-backup/restore
 */

import type { StateBackupManifest, StateRestoreResult } from '@tzs/contracts'
import { withFileLock, writeFileAtomic } from '@tzs/atomic-write'
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { unpackArchive } from './archive.ts'
import { decryptContainer } from './crypto.ts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'
import { sha256Hex } from './hash.ts'
import {
  assertArchivePaths,
  assertNoLinksBelow,
  detectMissingWorkspaces,
  isSqlitePath,
  remapPaths,
  resolveInside,
  sqliteSidecars,
} from './paths.ts'
import { resealCredentialFile } from './seal.ts'
import { isDatabaseInUse, readDatabaseHealth, readSchemaVersion, STATE_FILE_MODE } from './sqlite.ts'
import type { StateRestoreCallOptions } from './types.ts'

/** How long a second restore waits for the one already swapping files to finish. */
const SWAP_LOCK_WAIT_MS = 10_000

/**
 * A directory stamp safe on every platform, with random entropy.
 *
 * Two restores started in the same millisecond — or a retry after a crashed attempt — must not
 * share a staging or safety directory, or the rollback of one would move the other's files.
 */
function archiveStamp(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function removeIfPresent(path: string): Promise<void> {
  await rm(path, { force: true, recursive: false })
}

/**
 * Copy one file into place through an atomic replace.
 *
 * `writeFileAtomic` writes an exclusive random-suffix sibling and renames it over the target,
 * retrying the transient `EACCES`/`EBUSY`/`EPERM` that Windows reports while another handle is
 * closing — a bare `rename` would give up on the first one and turn a normal restore into a
 * rollback.
 */
async function copyInto(from: string, to: string): Promise<void> {
  await writeFileAtomic(to, await readFile(from), { mode: STATE_FILE_MODE, dirMode: 0o700 })
}

/** Move a file aside, leaving the original absent only once its copy is durable in `safetyDir`. */
async function moveAside(from: string, to: string): Promise<boolean> {
  if (!(await pathExists(from))) return false
  await copyInto(from, to)
  await removeIfPresent(from)
  return true
}

/** A verified copy waiting in the staging directory. */
interface StagedEntry {
  readonly relativePath: string
  readonly stagedPath: string
  /** Schema version read back from the staged database; absent for non-SQLite entries. */
  readonly schemaVersion?: number
}

/**
 * Verify and write every archive entry into the staging directory.
 *
 * The digest and size come from the manifest, so checking them proves the payload is the one
 * that was sealed; the integrity check proves the database inside is readable; the schema
 * version comparison proves the archive and the manifest describe the same database.
 * @param root - staging directory.
 * @param manifest - inventory whose digests, sizes and schema versions must match.
 * @param bodies - payload bodies in manifest order.
 * @returns staged entries in archive order.
 * @throws StateBackupError when a digest, size, integrity check or schema version disagrees.
 */
async function stageArchive(
  root: string,
  manifest: StateBackupManifest,
  bodies: readonly Buffer[],
): Promise<StagedEntry[]> {
  if (bodies.length !== manifest.files.length) {
    throw new StateBackupError('backup payload does not carry every entry the manifest lists')
  }
  const staged: StagedEntry[] = []
  for (const [index, file] of manifest.files.entries()) {
    const body = bodies[index]
    if (body === undefined) throw new StateBackupError(`backup entry ${file.path} is missing from the payload`)
    // Digest first: everything after this line trusts `body`.
    if (sha256Hex(body) !== file.sha256) {
      throw new StateBackupError(`backup entry ${file.path} does not match its recorded digest`)
    }
    if (body.length !== file.sizeBytes) {
      throw new StateBackupError(`backup entry ${file.path} does not match its recorded size`)
    }
    const stagedPath = resolveInside(root, file.path)
    await mkdir(resolve(root, ...file.path.split('/').slice(0, -1)), { recursive: true, mode: 0o700 })
    await writeFileAtomic(stagedPath, body, { mode: STATE_FILE_MODE, dirMode: 0o700 })
    if (isSqlitePath(file.path)) {
      const health = readDatabaseHealth(stagedPath)
      const recorded = manifest.schemaVersions[file.path]
      if (recorded === undefined) {
        throw new StateBackupError(`backup entry ${file.path} carries no recorded schema version`)
      }
      if (recorded !== health.schemaVersion) {
        throw new StateBackupError(
          `backup entry ${file.path} holds schema ${health.schemaVersion} but the manifest records ${recorded}`,
        )
      }
      staged.push({ relativePath: file.path, stagedPath, schemaVersion: health.schemaVersion })
      continue
    }
    staged.push({ relativePath: file.path, stagedPath })
  }
  return staged
}

/**
 * Refuse the restore while a process still has any database the archive would replace open.
 *
 * This runs after everything else has been validated, because the probe is not free of
 * side effects: it opens the file read-write, and only `ROLLBACK` keeps it from checkpointing.
 * @param targetStateDir - directory about to be replaced.
 * @param manifest - archive inventory; every `.sqlite` it lists is probed, whether or not the
 * target inventory would have found it.
 * @throws StateBackupError (E29) when any of them is locked; nothing has been modified.
 */
async function assertTargetIdle(targetStateDir: string, manifest: StateBackupManifest): Promise<void> {
  for (const file of manifest.files) {
    if (!isSqlitePath(file.path)) continue
    const path = resolveInside(targetStateDir, file.path)
    if (!(await pathExists(path))) continue
    if (isDatabaseInUse(path)) {
      throw new StateBackupError(`cannot restore: ${file.path} is in use by another process; close it and retry`)
    }
  }
}

/**
 * Refuse to overwrite a database whose schema is not the one the archive was written with.
 *
 * A host running a newer schema holds migrations the archive knows nothing about; writing the
 * archive over it would silently drop whatever those migrations added. A host running an older
 * schema is just as bad in the other direction: the code on this machine would then read
 * columns that are not there.
 * @param targetStateDir - directory about to be replaced.
 * @param staged - entries whose staged schema version was verified.
 * @throws StateBackupError when an existing host database disagrees with the archive.
 */
async function assertHostSchema(targetStateDir: string, staged: readonly StagedEntry[]): Promise<void> {
  for (const entry of staged) {
    if (entry.schemaVersion === undefined) continue
    const target = resolveInside(targetStateDir, entry.relativePath)
    if (!(await pathExists(target))) continue
    const host = await readSchemaVersion(target)
    if (host === undefined) continue
    if (host > entry.schemaVersion) {
      throw new StateBackupError(
        `refusing to restore ${entry.relativePath}: the archive holds schema ${entry.schemaVersion} but this machine already runs ${host}`,
      )
    }
    if (host < entry.schemaVersion) {
      throw new StateBackupError(
        `refusing to restore ${entry.relativePath}: the archive holds schema ${entry.schemaVersion} but this machine runs ${host}`,
      )
    }
  }
}

/**
 * Prove the filesystem agrees with the path strings, for every path the swap will write.
 * @param targetStateDir - directory about to be written.
 * @param relativePaths - entry paths, sidecars included where applicable.
 * @throws StateBackupError when a component below the target is a symbolic link or junction.
 */
async function assertTargetsUnlinked(targetStateDir: string, relativePaths: readonly string[]): Promise<void> {
  for (const relativePath of relativePaths) {
    for (const candidate of [relativePath, ...sqliteSidecars(relativePath)]) {
      await assertNoLinksBelow(targetStateDir, candidate)
    }
  }
}

/** What a failed swap left behind. */
interface RollbackReport {
  readonly failures: readonly string[]
}

/**
 * Put every original back, one file at a time.
 *
 * A single failing step must not abandon the rest — one locked file would otherwise leave
 * every remaining original stranded in the safety directory — so each step is isolated and
 * only a clean sweep deletes it.
 * @param targetStateDir - directory being restored.
 * @param safetyDir - directory holding the originals.
 * @param placed - paths already written from the archive.
 * @param moved - paths already moved aside.
 * @returns the paths that could not be restored.
 */
async function rollbackSwap(
  targetStateDir: string,
  safetyDir: string,
  placed: readonly string[],
  moved: readonly string[],
): Promise<RollbackReport> {
  const failures: string[] = []
  for (const relativePath of placed) {
    try {
      await removeIfPresent(resolveInside(targetStateDir, relativePath))
    } catch {
      failures.push(relativePath)
    }
  }
  for (const relativePath of moved) {
    try {
      const safe = resolveInside(safetyDir, relativePath)
      await copyInto(safe, resolveInside(targetStateDir, relativePath))
      await removeIfPresent(safe)
    } catch {
      failures.push(relativePath)
    }
  }
  if (failures.length === 0) await rm(safetyDir, { recursive: true, force: true })
  return { failures }
}

/**
 * Restore an archive into a state directory.
 * @param archivePath - the `.tzs-backup` container.
 * @param options - target directory, passphrase, workspace map, optional target seal backend.
 * @returns restored paths, the safety directory holding the originals, and mapped workspaces missing here.
 * @throws StateBackupError (E29) on a corrupt archive, an unsafe entry, a busy target, a schema
 * mismatch, or a failed swap.
 * @throws StateSealUnavailableError (E18) when credentials must be re-sealed and no backend is usable.
 */
export async function restoreStateBackup(
  archivePath: string,
  options: StateRestoreCallOptions,
): Promise<StateRestoreResult> {
  const targetStateDir = resolve(options.targetStateDir)
  let archiveBytes: Buffer
  try {
    archiveBytes = await readFile(archivePath)
  } catch (error) {
    throw new StateBackupError(`could not read backup ${archivePath}`, { cause: error })
  }
  const payload = unpackArchive(decryptContainer(archiveBytes, options.passphrase))
  const { manifest, bodies, credentials } = payload

  // Validate the whole path list as a set, then each path against the target root: a manifest
  // is attacker-reachable data once the file leaves the machine.
  assertArchivePaths(
    manifest.files.map((file) => file.path),
    credentials.map((file) => file.fileName),
  )
  for (const file of manifest.files) resolveInside(targetStateDir, file.path)
  for (const file of credentials) resolveInside(targetStateDir, file.fileName)

  const stamp = archiveStamp()
  const stagedDir = join(targetStateDir, `restore-new-${stamp}`)
  const safetyDir = join(targetStateDir, `restore-before-${stamp}`)
  const missingWorkspaces: string[] = []

  try {
    await mkdir(stagedDir, { recursive: true, mode: 0o700 })
    const staged = await stageArchive(stagedDir, manifest, bodies)

    // Machine-bound paths live in JSON configs; rewrite the staged copies so a failure here
    // still leaves the target untouched.
    for (const entry of staged) {
      if (!entry.relativePath.endsWith('.json')) continue
      const text = await readFile(entry.stagedPath, 'utf8')
      const remapped = await remapPaths(text, {
        sourceStateDir: manifest.sourceStateDir,
        targetStateDir,
        ...(options.workspacePathMap === undefined ? {} : { workspacePathMap: options.workspacePathMap }),
      })
      for (const missing of remapped.missingWorkspaces) {
        if (!missingWorkspaces.includes(missing)) missingWorkspaces.push(missing)
      }
      if (remapped.text !== text) {
        await writeFileAtomic(entry.stagedPath, remapped.text, { mode: STATE_FILE_MODE })
      }
    }
    // An archive of databases alone still has to warn about a workspace this machine lacks.
    for (const missing of await detectMissingWorkspaces(options.workspacePathMap)) {
      if (!missingWorkspaces.includes(missing)) missingWorkspaces.push(missing)
    }

    if (credentials.length > 0) {
      const backend = options.targetSealBackend
      if (backend === undefined) {
        // Dropping credentials silently would lose the user's logins; refusing is recoverable.
        throw new StateSealUnavailableError(
          'this archive carries credentials that must be re-sealed; no sealing backend was provided',
        )
      }
      for (const file of credentials) {
        const storePath = resolveInside(stagedDir, file.fileName)
        await writeFileAtomic(storePath, await resealCredentialFile(file, backend), {
          mode: STATE_FILE_MODE,
          dirMode: 0o700,
        })
        staged.push({ relativePath: file.fileName, stagedPath: storePath })
      }
    }

    // Only now — every archive check passed — probe the target for a live writer and for a
    // schema this archive would clobber.
    await assertTargetIdle(targetStateDir, manifest)
    await assertHostSchema(targetStateDir, staged)
    await assertTargetsUnlinked(
      targetStateDir,
      staged.map((entry) => entry.relativePath),
    )

    const replaced = new Set(staged.map((entry) => entry.relativePath))
    const moved: string[] = []
    const placed: string[] = []
    try {
      await mkdir(targetStateDir, { recursive: true, mode: 0o700 })
      // One restore at a time per state directory: a second one interleaving its safety
      // directory with this one would make the rollback move the wrong bytes.
      await withFileLock(
        join(targetStateDir, 'state-backup-restore'),
        async () => {
          await mkdir(safetyDir, { recursive: true, mode: 0o700 })
          // Originals first, sidecars included: a stale -wal beside a fresh database is corruption.
          for (const relativePath of replaced) {
            for (const candidate of [relativePath, ...sqliteSidecars(relativePath)]) {
              if (await moveAside(resolveInside(targetStateDir, candidate), resolveInside(safetyDir, candidate))) {
                moved.push(candidate)
              }
            }
          }
          for (const entry of staged) {
            await options.faults?.beforePlace?.(entry.relativePath)
            await copyInto(entry.stagedPath, resolveInside(targetStateDir, entry.relativePath))
            placed.push(entry.relativePath)
            await removeIfPresent(entry.stagedPath)
          }
        },
        { waitMs: SWAP_LOCK_WAIT_MS },
      )
    } catch (error) {
      // Put the originals back before reporting: a half-swapped state directory is worse
      // than a restore that failed cleanly.
      const report = await rollbackSwap(targetStateDir, safetyDir, placed, moved)
      if (report.failures.length > 0) {
        throw new StateBackupError(
          `restore failed and ${String(report.failures.length)} file(s) could not be rolled back; the originals are kept in ${safetyDir}`,
        )
      }
      throw error instanceof StateBackupError
        ? error
        : new StateBackupError('restore failed and the previous state was rolled back', { cause: error })
    }

    return { restoredFiles: placed, safetyDir, missingWorkspaces }
  } finally {
    await rm(stagedDir, { recursive: true, force: true })
  }
}
