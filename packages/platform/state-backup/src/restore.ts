/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:62-132 (MIT)
 * sync-upstream: no —— 只读参考快照，本仓不跟随其后续改动
 * Atomic restore of an archive into a state directory, with a full rollback on failure.
 *
 * Nothing in the target is touched until the archive has been decrypted, every entry has
 * been re-hashed and integrity-checked in a staging directory, and every database the
 * restore would overwrite has been probed for a live writer. The swap then moves originals
 * into `restore-before-<stamp>` and staged copies into place; any failure puts the originals
 * — including `-wal`/`-shm` sidecars — back exactly where they were.
 * @module @tzs/state-backup/restore
 */

import type { StateBackupManifest, StateRestoreResult } from '@tzs/contracts'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { unpackArchive } from './archive.ts'
import { decryptContainer } from './crypto.ts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'
import { sha256Hex } from './hash.ts'
import { collectStateInventory, remapPaths, resolveInside, sqliteSidecars } from './paths.ts'
import { resealCredentials } from './seal.ts'
import { isDatabaseInUse, readDatabaseHealth, STATE_FILE_MODE } from './sqlite.ts'
import type { StateRestoreCallOptions } from './types.ts'

/** A stamp safe for a directory name on every platform. */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Move a file, creating its parent. A missing source is a no-op. */
async function moveIfPresent(from: string, to: string): Promise<boolean> {
  if (!(await pathExists(from))) return false
  await mkdir(dirname(to), { recursive: true })
  await rename(from, to)
  return true
}

/** A verified copy waiting in the staging directory. */
interface StagedEntry {
  readonly relativePath: string
  readonly stagedPath: string
}

/**
 * Verify and write every archive entry into the staging directory.
 * @param root - staging directory.
 * @param manifest - inventory whose digests and sizes must match.
 * @param bodies - payload bodies in manifest order.
 * @returns staged entries in archive order.
 * @throws StateBackupError when a digest, size or SQLite integrity check disagrees.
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
    await mkdir(dirname(stagedPath), { recursive: true })
    await writeFile(stagedPath, body, { mode: STATE_FILE_MODE })
    if (file.path.endsWith('.sqlite')) readDatabaseHealth(stagedPath)
    staged.push({ relativePath: file.path, stagedPath })
  }
  return staged
}

/**
 * Refuse the restore while a process still has a state database open.
 * @param targetStateDir - directory about to be replaced.
 * @throws StateBackupError (E29) when any database there is locked; nothing has been modified.
 */
async function assertTargetIdle(targetStateDir: string): Promise<void> {
  for (const entry of await collectStateInventory(targetStateDir)) {
    if (!entry.sqlite) continue
    const path = resolveInside(targetStateDir, entry.relativePath)
    if (isDatabaseInUse(path)) {
      throw new StateBackupError(`cannot restore: ${entry.relativePath} is in use by another process; close it and retry`)
    }
  }
}

/**
 * Restore an archive into a state directory.
 * @param archivePath - the `.tzs-backup` container.
 * @param options - target directory, passphrase, workspace map, optional target seal backend.
 * @returns restored paths, the safety directory holding the originals, and mapped workspaces missing here.
 * @throws StateBackupError (E29) on a corrupt archive, an unsafe entry, a busy target, or a failed swap.
 * @throws StateSealUnavailableError (E18) when credentials must be re-sealed and no backend is usable.
 */
export async function restoreStateBackup(
  archivePath: string,
  options: StateRestoreCallOptions,
): Promise<StateRestoreResult> {
  const targetStateDir = resolve(options.targetStateDir)
  const payload = unpackArchive(decryptContainer(await readFile(archivePath), options.passphrase))
  const { manifest, bodies, credentials } = payload

  // Validate every archive path before touching the disk: a manifest is attacker-reachable
  // data once the file leaves the machine.
  for (const file of manifest.files) resolveInside(targetStateDir, file.path)
  if (credentials !== null) {
    if (typeof credentials.fileName !== 'string') throw new StateBackupError('backup credentials carry no file name')
    resolveInside(targetStateDir, credentials.fileName)
  }

  await assertTargetIdle(targetStateDir)

  const dirStamp = stamp()
  const stagedDir = join(targetStateDir, `restore-new-${dirStamp}`)
  const safetyDir = join(targetStateDir, `restore-before-${dirStamp}`)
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
      if (remapped.text !== text) await writeFile(entry.stagedPath, remapped.text, { mode: STATE_FILE_MODE })
    }

    if (credentials !== null) {
      const backend = options.targetSealBackend
      if (backend === undefined) {
        // Dropping credentials silently would lose the user's logins; refusing is recoverable.
        throw new StateSealUnavailableError(
          'this archive carries credentials that must be re-sealed; no sealing backend was provided',
        )
      }
      const storePath = resolveInside(stagedDir, credentials.fileName)
      await mkdir(dirname(storePath), { recursive: true })
      await writeFile(storePath, await resealCredentials(credentials, backend), { mode: STATE_FILE_MODE })
      staged.push({ relativePath: credentials.fileName, stagedPath: storePath })
    }

    const replaced = new Set(staged.map((entry) => entry.relativePath))
    const moved: string[] = []
    const placed: string[] = []
    try {
      await mkdir(safetyDir, { recursive: true, mode: 0o700 })
      // Originals first, sidecars included: a stale -wal beside a fresh database is corruption.
      for (const relativePath of replaced) {
        for (const candidate of [relativePath, ...sqliteSidecars(relativePath)]) {
          if (await moveIfPresent(resolveInside(targetStateDir, candidate), resolveInside(safetyDir, candidate))) {
            moved.push(candidate)
          }
        }
      }
      for (const entry of staged) {
        await options.faults?.beforePlace?.(entry.relativePath)
        const to = resolveInside(targetStateDir, entry.relativePath)
        await mkdir(dirname(to), { recursive: true })
        await rename(entry.stagedPath, to)
        placed.push(entry.relativePath)
      }
    } catch (error) {
      // Put the originals back before reporting: a half-swapped state directory is worse
      // than a restore that failed cleanly.
      for (const relativePath of placed) await rm(resolveInside(targetStateDir, relativePath), { force: true })
      for (const relativePath of moved) {
        await moveIfPresent(resolveInside(safetyDir, relativePath), resolveInside(targetStateDir, relativePath))
      }
      await rm(safetyDir, { recursive: true, force: true })
      throw error instanceof StateBackupError
        ? error
        : new StateBackupError('restore failed and the previous state was rolled back', { cause: error })
    }

    return { restoredFiles: placed, safetyDir, missingWorkspaces }
  } finally {
    await rm(stagedDir, { recursive: true, force: true })
  }
}
