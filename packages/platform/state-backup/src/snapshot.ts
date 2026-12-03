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

import type { StateBackupManifest } from '@tzs/contracts'
import { utcNow } from '@tzs/contracts'
import { writeFileAtomic } from '@tzs/atomic-write'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { packArchive, type ArchivedCredentialFile } from './archive.ts'
import { BACKUP_FORMAT, encryptContainer } from './crypto.ts'
import { StateBackupError } from './errors.ts'
import { sha256File } from './hash.ts'
import { assertArchivePaths, collectStateInventory, lstatInside, resolveInside } from './paths.ts'
import { unsealCredentialFile } from './seal.ts'
import { copyDatabaseOnline, readDatabaseHealth, STATE_FILE_MODE } from './sqlite.ts'
import type { StateBackupExportOptions, StateBackupExportResult } from './types.ts'

/**
 * Credential stores inside the state directory that an export carries when none is named.
 *
 * `credentials.json` is this package's own fixture. The Host writes the other three:
 * `llm/.credentials.yaml` for provider references and records, `llm/our-free-model/vault` for
 * per-account API keys, and `channel-pack-vault` for the plugin's own vault. A backup that only
 * looked at the first one shipped without any of the credentials a desktop machine actually uses.
 */
const DEFAULT_CREDENTIALS_PATHS = [
  'credentials.json',
  'llm/.credentials.yaml',
  'llm/our-free-model/vault',
  'channel-pack-vault',
] as const

/** Credential records are JSON; a vault directory is read as every `.json` directly inside it. */
const CREDENTIAL_SUFFIX = '.json'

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
 * List the credential files an export should carry, given one path flag.
 *
 * A path naming a directory is a vault: the Host keeps one sealed record per account
 * (`llm/our-free-model/vault/<accountId>.json`), so pointing the flag at that directory has to
 * pick up every record inside it or a restored machine would come back missing accounts.
 * @param stateDir - absolute state directory.
 * @param relativePath - path the export was pointed at.
 * @returns forward-slashed paths of JSON files, sorted; empty when the path is absent.
 * @throws StateBackupError when the path is not a file or a directory below `stateDir`.
 */
async function expandCredentialPath(stateDir: string, relativePath: string): Promise<string[]> {
  const info = await lstatInside(stateDir, relativePath)
  if (info === undefined) return []
  if (info.isFile()) return [relativePath]
  if (!info.isDirectory()) {
    throw new StateBackupError(`credentials path ${JSON.stringify(relativePath)} is not a file or a directory`)
  }
  const names = await readdir(resolveInside(stateDir, relativePath))
  const files: string[] = []
  for (const name of names.sort()) {
    if (!name.endsWith(CREDENTIAL_SUFFIX)) continue
    const child = `${relativePath}/${name}`
    // `lstatInside` rejects a link at any component, so a planted record cannot be read here.
    if ((await lstatInside(stateDir, child))?.isFile() === true) files.push(child)
  }
  return files
}

/**
 * Unwrap this machine's sealed credentials for the archive.
 *
 * Path safety is checked before the backend, so an export pointed outside the state directory
 * fails on every platform instead of being silently ignored where no sealer exists.
 * @returns one template per credential file, plus the paths that were found but left out.
 * @throws StateBackupError when a named path is unsafe or not a file or a directory.
 */
async function collectCredentials(
  stateDir: string,
  options: StateBackupExportOptions,
): Promise<{ credentials: ArchivedCredentialFile[]; skipped: string[] }> {
  const named = options.credentialsFileName
  const candidates = named === undefined ? DEFAULT_CREDENTIALS_PATHS : [named]
  const paths: string[] = []
  for (const candidate of candidates) {
    paths.push(...(await expandCredentialPath(stateDir, candidate)))
  }
  const backend = options.sourceSealBackend
  if (backend === undefined) return { credentials: [], skipped: paths }
  const credentials: ArchivedCredentialFile[] = []
  for (const fileName of paths) {
    const text = (await readStateFile(stateDir, fileName)).toString('utf8')
    const file = await unsealCredentialFile(fileName, text, backend)
    if (file !== null) credentials.push(file)
  }
  return { credentials, skipped: [] }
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

    const { credentials, skipped } = await collectCredentials(stateDir, options)
    assertArchivePaths(
      files.map((file) => file.path),
      credentials.map((file) => file.fileName),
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
      sealedCredentialCount: credentials.reduce((total, file) => total + file.slots.length, 0),
      skippedCredentials: skipped,
    }
  } finally {
    // Whether the export succeeded or threw, no plaintext state or credential stays on disk.
    await rm(staging, { recursive: true, force: true })
  }
}
