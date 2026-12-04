/**
 * 复用形态: F2 | 来源: packages/platform/state-backup/src/snapshot.ts:84-137
 *
 * `tzs backup <out>` and `tzs restore <archive>`: carry one state directory to
 * another machine.
 *
 * Backup re-seals nothing: `@tzs/state-backup` unwraps this machine's OS-sealed
 * credentials in memory and puts them inside the passphrase container. Restore
 * needs the target machine's seal backend to put them back, so a copy that lands
 * on a machine without DPAPI fails with `E18` instead of writing plaintext.
 * @module @tzs/cli/commands/backup
 */

import { parseArgs } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createStateBackup, restoreStateBackup, StateBackupError } from '@tzs/state-backup'
import { lockDirectory, type DirectoryLock } from '@tzs/orchestration-store'
import type { OsSealBackend } from '@tzs/contracts'
import { resolveOsSealBackend } from '@tzs/credentials-os-seal'
import {
  EXIT_OK,
  UsageError,
  err,
  out,
  printJson,
  readPassphrase,
  reportFailure,
  reportUsage,
  resolveStateDir,
} from './shared.ts'

const BACKUP_USAGE =
  'usage: tzs backup <output.tzs-backup> [--state-dir <dir>] [--credentials-file <path>] [--passphrase-env <ENV>] [--passphrase-file <path>] [--passphrase-stdin] [--json]'
const RESTORE_USAGE =
  'usage: tzs restore <archive.tzs-backup> [--target <dir>] [--map-workspace <old=new>]... [--passphrase-env <ENV>] [--passphrase-file <path>] [--passphrase-stdin] [--dry-run] [--json]'

/**
 * Write one encrypted archive of the state directory.
 * @param argv - arguments after the `backup` word.
 * @returns the process exit code.
 */
export async function backupCommand(argv: readonly string[]): Promise<number> {
  let parsed: BackupArguments
  try {
    parsed = parseBackup(argv)
  } catch (error) {
    reportUsage(toUsageError(error), BACKUP_USAGE)
    return 2
  }
  try {
    const stateDir = resolveStateDir(parsed.stateDir)
    const passphrase = await readPassphrase({
      envName: parsed.passphraseEnv,
      file: parsed.passphraseFile,
      stdin: parsed.passphraseStdin,
    })
    const sourceSealBackend = await usableBackend()
    const credentialsFileName = parsed.credentialsFile
    const result = await createStateBackup({
      stateDir,
      outputPath: resolve(parsed.output),
      passphrase,
      ...(sourceSealBackend === undefined ? {} : { sourceSealBackend }),
      ...(credentialsFileName === undefined ? {} : { credentialsFileName }),
    })
    if (parsed.json) {
      printJson({ ok: true, ...result })
      return EXIT_OK
    }
    out(
      `tzs: wrote ${result.outputPath} (${String(result.manifest.files.length)} files, ${String(result.sealedCredentialCount)} sealed credentials)\n`,
    )
    if (sourceSealBackend === undefined) {
      err('tzs: no OS seal backend on this machine; credentials were left out of the archive\n')
    }
    return EXIT_OK
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

/**
 * Restore one archive, remapping workspace roots the target machine stores elsewhere.
 * @param argv - arguments after the `restore` word.
 * @returns the process exit code.
 */
export async function restoreCommand(argv: readonly string[]): Promise<number> {
  let parsed: RestoreArguments
  try {
    parsed = parseRestore(argv)
  } catch (error) {
    reportUsage(toUsageError(error), RESTORE_USAGE)
    return 2
  }
  let dryDir: string | undefined
  let targetLock: DirectoryLock | undefined
  try {
    const passphrase = await readPassphrase({
      envName: parsed.passphraseEnv,
      file: parsed.passphraseFile,
      stdin: parsed.passphraseStdin,
    })
    const targetSealBackend = await usableBackend()
    // A dry run restores into a throwaway directory: an archive that cannot be opened must
    // not look restorable, and the real target stays untouched either way.
    if (parsed.dryRun) dryDir = await mkdtemp(join(tmpdir(), 'tzs-restore-dry-'))
    const targetStateDir = dryDir ?? resolveStateDir(parsed.target)
    if (!parsed.dryRun) {
      try {
        targetLock = await lockDirectory(targetStateDir, { waitMs: 0 })
      } catch (error) {
        throw new StateBackupError('cannot restore: the target state directory could not be locked', { cause: error })
      }
    }
    const result = await restoreStateBackup(resolve(parsed.archive), {
      targetStateDir,
      passphrase,
      ...(Object.keys(parsed.workspacePathMap).length === 0 ? {} : { workspacePathMap: parsed.workspacePathMap }),
      ...(targetSealBackend === undefined ? {} : { targetSealBackend }),
    })
    if (parsed.json) {
      printJson({ ok: true, dryRun: parsed.dryRun, ...result })
    } else {
      out(`tzs: restored ${String(result.restoredFiles.length)} files; previous state kept in ${result.safetyDir}\n`)
    }
    // Warnings go to stderr in both modes so `--json` output stays parseable.
    for (const workspace of result.missingWorkspaces) {
      err(`tzs: warning: workspace ${workspace} is not on this machine\n`)
    }
    return EXIT_OK
  } catch (error) {
    return reportFailure(error, parsed.json)
  } finally {
    await targetLock?.release()
    if (dryDir !== undefined) await rm(dryDir, { recursive: true, force: true })
  }
}

/** The machine's seal backend, or undefined when it would only refuse. */
async function usableBackend(): Promise<OsSealBackend | undefined> {
  const backend = await resolveOsSealBackend()
  return (await backend.isAvailable()) ? backend : undefined
}

function toUsageError(error: unknown): UsageError {
  return error instanceof UsageError ? error : new UsageError(error instanceof Error ? error.message : String(error))
}

interface BackupArguments {
  readonly output: string
  readonly stateDir: string | undefined
  readonly credentialsFile: string | undefined
  readonly passphraseEnv: string | undefined
  readonly passphraseFile: string | undefined
  readonly passphraseStdin: boolean
  readonly json: boolean
}

function parseBackup(argv: readonly string[]): BackupArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string' },
      'state-dir': { type: 'string' },
      'credentials-file': { type: 'string' },
      'passphrase-env': { type: 'string' },
      'passphrase-file': { type: 'string' },
      'passphrase-stdin': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const output = positionals[0] ?? values.out
  if (output === undefined) throw new UsageError('an output path is required')
  return {
    output,
    stateDir: values['state-dir'],
    credentialsFile: values['credentials-file'],
    passphraseEnv: values['passphrase-env'],
    passphraseFile: values['passphrase-file'],
    passphraseStdin: values['passphrase-stdin'] === true,
    json: values.json === true,
  }
}

interface RestoreArguments {
  readonly archive: string
  readonly target: string | undefined
  readonly workspacePathMap: Readonly<Record<string, string>>
  readonly passphraseEnv: string | undefined
  readonly passphraseFile: string | undefined
  readonly passphraseStdin: boolean
  readonly dryRun: boolean
  readonly json: boolean
}

function parseRestore(argv: readonly string[]): RestoreArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      target: { type: 'string' },
      'map-workspace': { type: 'string', multiple: true },
      'passphrase-env': { type: 'string' },
      'passphrase-file': { type: 'string' },
      'passphrase-stdin': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const archive = positionals[0]
  if (archive === undefined) throw new UsageError('an archive path is required')
  return {
    archive,
    target: values.target,
    workspacePathMap: parseWorkspaceMap(values['map-workspace'] ?? []),
    passphraseEnv: values['passphrase-env'],
    passphraseFile: values['passphrase-file'],
    passphraseStdin: values['passphrase-stdin'] === true,
    dryRun: values['dry-run'] === true,
    json: values.json === true,
  }
}

function parseWorkspaceMap(entries: readonly string[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const entry of entries) {
    const separator = entry.indexOf('=')
    if (separator <= 0 || separator === entry.length - 1) {
      throw new UsageError(`--map-workspace expects <old=new>; got ${JSON.stringify(entry)}`)
    }
    map[entry.slice(0, separator)] = entry.slice(separator + 1)
  }
  return map
}
