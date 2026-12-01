/**
 * Standalone CLI to create a consistent online backup of the Tzs orchestration SQLite database.
 *
 * Uses SQLite's `VACUUM INTO` via {@link snapshotDatabase} so backups stay consistent even while
 * the database is open in WAL mode.
 *
 * Usage:
 *   tsx scripts/db-backup.ts --dir <state-dir> [--output <snapshot-dir>] [--keep <count>]
 * @module scripts/db-backup
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { snapshotDatabase, type SnapshotOptions, type SnapshotResult } from '@tzs/orchestration-store/src/index.ts'

/** Parsed command-line options for {@link runBackup}. */
export interface BackupArguments {
  /** State directory containing `orchestrator.sqlite`. */
  readonly directory: string
  /** Optional target directory where the snapshot file will be written. */
  readonly outputDirectory?: string
  /** Optional retention count of snapshots to keep. */
  readonly keep?: number
  /** Whether to print usage text and exit without running. */
  readonly help: boolean
}

const USAGE = [
  'Usage: tsx scripts/db-backup.ts --dir <state-dir> [--output <snapshot-dir>] [--keep <count>]',
  '',
  'Options:',
  '  --dir <path>     State directory holding orchestrator.sqlite (required)',
  '  --output <path>  Directory where snapshots are written (default: <dir>/snapshots)',
  '  --keep <n>       Positive integer number of newest snapshots to retain (default: 8)',
  '  -h, --help       Show this help message',
].join('\n')

/**
 * Parses CLI arguments for `scripts/db-backup.ts`.
 * @param args - Arguments after the script path.
 * @returns Validated backup arguments.
 * @throws Error when required flags are missing or values are invalid.
 */
export function parseBackupArguments(args: readonly string[]): BackupArguments {
  const { values } = parseArgs({
    args: [...args],
    options: {
      dir: { type: 'string' },
      output: { type: 'string' },
      keep: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  })
  if (values.help) {
    return { directory: '', help: true }
  }
  if (values.dir === undefined || values.dir.trim() === '') {
    throw new Error('db-backup: --dir <state-dir> is required')
  }
  let keep: number | undefined
  if (values.keep !== undefined) {
    const parsed = Number.parseInt(values.keep, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== values.keep) {
      throw new Error(`db-backup: --keep must be a positive integer, got ${JSON.stringify(values.keep)}`)
    }
    keep = parsed
  }
  return {
    directory: resolve(values.dir),
    ...(values.output === undefined || values.output.trim() === '' ? {} : { outputDirectory: resolve(values.output) }),
    ...(keep === undefined ? {} : { keep }),
    help: false,
  }
}

/**
 * Executes a snapshot backup according to `parsed`.
 * @param parsed - Validated CLI arguments.
 * @returns The written snapshot path and retained file count.
 */
export function runBackup(parsed: BackupArguments): SnapshotResult {
  const options: SnapshotOptions = {
    ...(parsed.outputDirectory === undefined ? {} : { directory: parsed.outputDirectory }),
    ...(parsed.keep === undefined ? {} : { keep: parsed.keep }),
  }
  return snapshotDatabase(parsed.directory, options)
}

function main(argv: readonly string[]): number {
  try {
    const parsed = parseBackupArguments(argv)
    if (parsed.help) {
      process.stdout.write(`${USAGE}\n`)
      return 0
    }
    const result = runBackup(parsed)
    process.stdout.write(
      `db-backup: wrote ${result.path} (retained ${String(result.retained)} snapshot(s))\n`,
    )
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    return 1
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
