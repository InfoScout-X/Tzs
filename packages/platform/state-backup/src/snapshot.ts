/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:26-60 (MIT)
 * sync-upstream: no —— 只读参考快照，本仓不跟随其后续改动
 * Export one encrypted archive of the local state directory.
 *
 * The export runs while the Host may still be writing: every database is copied through the
 * SQLite page-copy API, integrity-checked, and recorded with its digest and schema version.
 * Credentials sealed by this machine's OS backend are unwrapped in memory and only ever
 * exist inside the container, never on the staging disk and never in an error message. The
 * staging directory is removed on every exit path, successful or not.
 * @module @tzs/state-backup/snapshot
 */

import type { OsSealBackend, StateBackupManifest } from '@tzs/contracts'
import { utcNow } from '@tzs/contracts'
import { writeFileAtomic } from '@tzs/atomic-write'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { packArchive, type ArchivedCredentials } from './archive.ts'
import { BACKUP_FORMAT, encryptContainer } from './crypto.ts'
import { StateBackupError, StateSealUnavailableError } from './errors.ts'
import { sha256File } from './hash.ts'
import { assertArchivePaths, collectCredentialInventory, collectStateInventory, lstatInside, resolveInside } from './paths.ts'
import { unsealCredentials } from './seal.ts'
import { copyDatabaseOnline, readDatabaseHealth, STATE_FILE_MODE } from './sqlite.ts'
import type { StateBackupExportOptions, StateBackupExportResult } from './types.ts'

/**
 * Read a literal state file without following a link at any component.
 *
 * `lstatInside` walks the components itself, so a symlink or junction planted at
 * `config.json` — or at a directory above it — cannot put a file from outside the state
 * directory into the archive.
 * @throws StateBackupError when an entry or one of its parents is a link, or is not a file.
 */
async function readStateFile(stateDir: string, relativePath: string): Promise<Buffer> {
  if ((await lstatInside(stateDir, relativePath))?.isFile() !== true) {
    throw new StateBackupError(`state entry ${relativePath} is no longer a regular file`)
  }
  return readFile(resolveInside(stateDir, relativePath))
}

/**
 * Unwrap the one credential file `--credentials-file` named.
 *
 * The path is validated before anything else: an operator who names a file is asking for that
 * file, so a path that escapes the state directory, is absolute, runs through a link or is not
 * a regular file has to fail the export. Doing this before the seal-backend check is what stops
 * a machine without a backend from writing an archive that silently omits the credentials it
 * was told to carry.
 * @throws StateBackupError (E29) when the path is unsafe, missing or not a regular file.
 * @throws StateSealUnavailableError (E18) when the file is fine but this machine cannot seal.
 */
async function collectNamedCredentials(
  stateDir: string,
  relativePath: string,
  backend: OsSealBackend | undefined,
): Promise<ArchivedCredentials[]> {
  const info = await lstatInside(stateDir, relativePath)
  if (info === undefined) {
    throw new StateBackupError(`credentials file ${JSON.stringify(relativePath)} is not in the state directory`)
  }
  if (!info.isFile()) {
    throw new StateBackupError(`credentials file ${JSON.stringify(relativePath)} is not a regular file`)
  }
  const text = (await readStateFile(stateDir, relativePath)).toString('utf8')
  if (backend === undefined) {
    throw new StateSealUnavailableError(
      `cannot back up ${JSON.stringify(relativePath)}: no OS seal backend on this machine`,
    )
  }
  const store = await unsealCredentials(relativePath, text, backend)
  return store === null ? [] : [store]
}

/**
 * Unwrap this machine's sealed credentials for the archive.
 *
 * Every credential store the state directory holds travels as plaintext inside the encrypted
 * container, because the envelopes themselves are bound to this machine. A store that holds no
 * envelope — a vault record written before sealing, say — contributes nothing and is skipped.
 *
 * Without `--credentials-file` a machine that cannot seal simply carries none and says so; with
 * it, the named file is checked first and its absence from the archive is an error, never a
 * warning.
 * @returns one entry per store, or an empty list when the export found no credentials.
 */
async function collectCredentials(
  stateDir: string,
  options: StateBackupExportOptions,
): Promise<ArchivedCredentials[]> {
  const backend = options.sourceSealBackend
  if (options.credentialsFileName !== undefined) {
    return collectNamedCredentials(stateDir, options.credentialsFileName, backend)
  }
  if (backend === undefined) return []
  const stores: ArchivedCredentials[] = []
  for (const relativePath of await collectCredentialInventory(stateDir)) {
    if ((await lstatInside(stateDir, relativePath))?.isFile() !== true) continue
    const store = await unsealCredentials(relativePath, (await readStateFile(stateDir, relativePath)).toString('utf8'), backend)
    if (store !== null) stores.push(store)
  }
  return stores
}

/**
 * Write the archive through an atomic replace: a random-suffix sibling opened exclusively,
 * then renamed over the destination, so a reader never sees half a container and a failed
 * export leaves no `.partial` behind.
 * @throws StateBackupError when the destination cannot be written.
 */
async function writeArchive(outputPath: string, container: Buffer): Promise<void> {
  try {
    await writeFileAtomic(outputPath, container, { mode: STATE_FILE_MODE, dirMode: 0o700 })
  } catch (error) {
    throw new StateBackupError(`could not write ${outputPath}`, { cause: error })
  }
}

/**
 * Back up every state domain this machine actually has into one encrypted archive.
 * @param options - state directory, destination, passphrase, and optional source seal backend.
 * @returns the archive path, the manifest that was sealed into it, and how many credentials travelled.
 * @throws StateBackupError (E29) when the directory holds nothing, a database fails integrity,
 * an entry is a link, or the container cannot be written.
 */
export async function createStateBackup(options: StateBackupExportOptions): Promise<StateBackupExportResult> {
  const stateDir = resolve(options.stateDir)
  const outputPath = resolve(options.outputPath)
  const inventory = await collectStateInventory(stateDir)
  if (inventory.length === 0) throw new StateBackupError(`state directory ${stateDir} holds nothing to back up`)

  const staging = await mkdtemp(join(tmpdir(), 'tzs-state-backup-'))
  try {
    await chmod(staging, 0o700)
    const schemaVersions: Record<string, number> = {}
    const files: { path: string; sha256: string; sizeBytes: number }[] = []
    for (const entry of inventory) {
      const sourcePath = resolveInside(stateDir, entry.relativePath)
      const stagedPath = resolveInside(staging, entry.relativePath)
      if (entry.sqlite) {
        // The page copy writes the destination itself; only its directory has to exist.
        await mkdir(dirname(stagedPath), { recursive: true, mode: 0o700 })
        await copyDatabaseOnline(sourcePath, stagedPath)
        schemaVersions[entry.relativePath] = readDatabaseHealth(stagedPath).schemaVersion
      } else {
        await writeFileAtomic(stagedPath, await readStateFile(stateDir, entry.relativePath), {
          mode: STATE_FILE_MODE,
          dirMode: 0o700,
        })
      }
      files.push({
        path: entry.relativePath,
        sha256: await sha256File(stagedPath),
        sizeBytes: (await lstat(stagedPath)).size,
      })
    }

    const credentials = await collectCredentials(stateDir, options)
    assertArchivePaths(
      files.map((file) => file.path),
      credentials.map((store) => store.fileName),
    )
    const manifest: StateBackupManifest = {
      format: BACKUP_FORMAT,
      createdAt: utcNow(),
      sourceStateDir: stateDir,
      files,
      schemaVersions,
    }
    const bodies: Buffer[] = []
    for (const file of manifest.files) bodies.push(await readFile(resolveInside(staging, file.path)))

    await writeArchive(outputPath, encryptContainer(packArchive({ manifest, credentials, bodies }), options.passphrase))
    return {
      outputPath,
      manifest,
      sealedCredentialCount: credentials.reduce((total, store) => total + store.entries.length, 0),
    }
  } finally {
    // Whether the export succeeded or threw, no plaintext state or credential stays on disk.
    await rm(staging, { recursive: true, force: true })
  }
}
