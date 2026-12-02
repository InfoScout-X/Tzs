/**
 * 复用形态: F4 | 来源: agent-autoloop-main/cli/backup.ts:26-60 (MIT)
 * sync-upstream: no —— 只读参考快照，本仓不跟随其后续改动
 * One-shot export of the state domains into a single encrypted archive.
 *
 * Databases are copied through the SQLite online-backup API so a running Host is never
 * asked to stop; every copy is integrity-checked and schema-versioned before it is hashed.
 * The staging directory is removed on both the success and the failure path, so no
 * plaintext copy of user state survives an interrupted backup.
 * @module @tzs/state-backup/snapshot
 */

import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { StateBackupManifest } from '@tzs/contracts'
import { utcNow } from '@tzs/contracts'
import { packArchive } from './archive.ts'
import type { ArchivedCredentials } from './archive.ts'
import { BACKUP_FORMAT, encryptContainer } from './crypto.ts'
import { StateBackupError } from './errors.ts'
import { sha256File } from './hash.ts'
import { collectStateInventory, resolveInside } from './paths.ts'
import { unsealCredentials } from './seal.ts'
import { copyDatabaseOnline, readDatabaseHealth, STATE_FILE_MODE } from './sqlite.ts'
import type { StateBackupExportOptions, StateBackupExportResult } from './types.ts'

/** Default sealed-credential store inside the state directory. */
const DEFAULT_CREDENTIALS_FILE = 'credentials.json'

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Collect the plaintexts of every sealed credential, in memory only.
 * @returns the credentials bundle, or null when nothing needs re-sealing.
 */
async function collectCredentials(
  stateDir: string,
  options: StateBackupExportOptions,
): Promise<ArchivedCredentials | null> {
  const backend = options.sourceSealBackend
  if (backend === undefined) return null
  const fileName = options.credentialsFileName ?? DEFAULT_CREDENTIALS_FILE
  const storePath = resolveInside(stateDir, fileName)
  if (!(await isFile(storePath))) return null
  return unsealCredentials(fileName, await readFile(storePath, 'utf8'), backend)
}

/**
 * Take a consistent encrypted snapshot of a state directory.
 * @param options - state directory, archive destination, passphrase, optional seal backend.
 * @returns the archive path, the manifest it carries, and how many credentials were unwrapped.
 * @throws StateBackupError when a database cannot be copied or fails its integrity check.
 */
export async function createStateBackup(options: StateBackupExportOptions): Promise<StateBackupExportResult> {
  const stateDir = resolve(options.stateDir)
  const outputPath = resolve(options.outputPath)
  const inventory = await collectStateInventory(stateDir)
  if (inventory.length === 0) {
    throw new StateBackupError(`state directory ${stateDir} holds nothing to back up`)
  }

  const staging = await mkdtemp(join(tmpdir(), 'tzs-state-backup-'))
  try {
    await chmod(staging, 0o700)
    const files: { path: string; sha256: string; sizeBytes: number }[] = []
    const schemaVersions: Record<string, number> = {}

    for (const entry of inventory) {
      const stagedPath = resolveInside(staging, entry.relativePath)
      await mkdir(dirname(stagedPath), { recursive: true, mode: 0o700 })
      if (entry.sqlite) {
        await copyDatabaseOnline(resolveInside(stateDir, entry.relativePath), stagedPath)
        schemaVersions[entry.relativePath] = readDatabaseHealth(stagedPath).schemaVersion
      } else {
        await writeFile(stagedPath, await readFile(resolveInside(stateDir, entry.relativePath)), {
          mode: STATE_FILE_MODE,
        })
      }
      files.push({
        path: entry.relativePath,
        sha256: await sha256File(stagedPath),
        sizeBytes: (await stat(stagedPath)).size,
      })
    }

    const credentials = await collectCredentials(stateDir, options)
    const manifest: StateBackupManifest = {
      format: BACKUP_FORMAT,
      createdAt: utcNow(),
      sourceStateDir: stateDir,
      files,
      schemaVersions,
    }
    const bodies: Buffer[] = []
    for (const file of files) bodies.push(await readFile(resolveInside(staging, file.path)))
    const container = encryptContainer(packArchive({ manifest, credentials, bodies }), options.passphrase)
    // Written beside the destination and renamed, so an interrupted export never leaves a
    // half-written archive where the user expects a complete one.
    const partial = join(dirname(outputPath), `.${basename(outputPath)}.partial`)
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 })
    await writeFile(partial, container, { mode: STATE_FILE_MODE })
    await rename(partial, outputPath)
    return { outputPath, manifest, sealedCredentialCount: credentials?.entries.length ?? 0 }
  } finally {
    // Plaintext copies are the one thing this package must never leave behind.
    await rm(staging, { recursive: true, force: true })
  }
}
