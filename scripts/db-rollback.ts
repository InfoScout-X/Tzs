/**
 * Standalone CLI to roll back or reconcile the Tzs orchestration SQLite database per §11.5.
 *
 * Acquires the single-Host directory lock via {@link lockDirectory} before inspecting or touching
 * the database, ensuring no Host is writing concurrently. Supports both §11.5 rollback modes:
 *
 * - `--mode clean`: replaces the live database with the verified snapshot only when no newer
 *   domain writes exist (or when `--force` is explicitly provided).
 * - `--mode reconcile`: takes a pre-rollback backup of the live database, diffs all tracked
 *   domain collections by domain dedupe keys, and writes a deterministic JSON reconciliation
 *   export without overwriting the live database.
 *
 * Usage:
 *   tsx scripts/db-rollback.ts --dir <state-dir> --snapshot <file> [--mode clean|reconcile] [--output <file>] [--force]
 * @module scripts/db-rollback
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  SCHEMA_VERSION,
  lockDirectory,
  reconcileRollback,
  restoreSnapshot,
  type ReconcileResult,
  type RestoreResult,
} from '@tzs/orchestration-store/src/index.ts'

/** Supported rollback modes matching §11.5. */
export type RollbackMode = 'clean' | 'reconcile'

/** Parsed command-line options for {@link runRollback}. */
export interface RollbackArguments {
  /** State directory containing `orchestrator.sqlite`. */
  readonly directory: string
  /** Path to the snapshot `.sqlite` file to restore or reconcile against. */
  readonly snapshotPath: string
  /** Rollback strategy: `'clean'` (default) or `'reconcile'`. */
  readonly mode: RollbackMode
  /** Explicit JSON output path for `--mode reconcile`. */
  readonly outputPath?: string
  /** Override the newer-writes guard in `--mode clean`. */
  readonly force: boolean
  /** Lock wait budget in milliseconds; defaults to `0` so a running Host fails immediately. */
  readonly waitMs: number
  /** Whether to print usage text and exit without running. */
  readonly help: boolean
}

/** Result returned by {@link runRollback}. */
export type RollbackOutcome =
  | { readonly mode: 'clean'; readonly result: RestoreResult }
  | { readonly mode: 'reconcile'; readonly result: ReconcileResult }

const USAGE = [
  'Usage: tsx scripts/db-rollback.ts --dir <state-dir> --snapshot <file> [--mode clean|reconcile] [--output <file>] [--force]',
  '',
  'Options:',
  '  --dir <path>             State directory holding orchestrator.sqlite (required)',
  '  --snapshot <path>        Snapshot .sqlite file to roll back to (required)',
  '  --mode clean|reconcile   Rollback mode per §11.5 (default: clean)',
  '  --output <path>          Export path for --mode reconcile (default: <dir>/reconcile-<timestamp>.json)',
  '  --force                  Allow --mode clean to overwrite a live database with newer domain writes',
  '  --wait-ms <ms>           Non-negative integer milliseconds to wait for directory lock (default: 0)',
  '  -h, --help               Show this help message',
].join('\n')

/**
 * Parses CLI arguments for `scripts/db-rollback.ts`.
 * @param args - Arguments after the script path.
 * @returns Validated rollback arguments.
 * @throws Error when required flags are missing, modes are unknown, or incompatible options are combined.
 */
export function parseRollbackArguments(args: readonly string[]): RollbackArguments {
  const { values } = parseArgs({
    args: [...args],
    options: {
      dir: { type: 'string' },
      snapshot: { type: 'string' },
      mode: { type: 'string' },
      output: { type: 'string' },
      force: { type: 'boolean', default: false },
      'wait-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  })
  if (values.help) {
    return {
      directory: '',
      snapshotPath: '',
      mode: 'clean',
      force: false,
      waitMs: 0,
      help: true,
    }
  }
  if (values.dir === undefined || values.dir.trim() === '') {
    throw new Error('db-rollback: --dir <state-dir> is required')
  }
  if (values.snapshot === undefined || values.snapshot.trim() === '') {
    throw new Error('db-rollback: --snapshot <file> is required')
  }
  const modeRaw = values.mode ?? 'clean'
  if (modeRaw !== 'clean' && modeRaw !== 'reconcile') {
    throw new Error(`db-rollback: --mode must be "clean" or "reconcile", got ${JSON.stringify(modeRaw)}`)
  }
  const mode: RollbackMode = modeRaw
  if (mode === 'clean' && values.output !== undefined) {
    throw new Error('db-rollback: --output is only valid with --mode reconcile')
  }
  if (mode === 'reconcile' && values.force) {
    throw new Error('db-rollback: --force is only valid with --mode clean')
  }
  let waitMs = 0
  if (values['wait-ms'] !== undefined) {
    const parsed = Number.parseInt(values['wait-ms'], 10)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== values['wait-ms']) {
      throw new Error(`db-rollback: --wait-ms must be a non-negative integer, got ${JSON.stringify(values['wait-ms'])}`)
    }
    waitMs = parsed
  }
  return {
    directory: resolve(values.dir),
    snapshotPath: resolve(values.snapshot),
    mode,
    ...(values.output === undefined || values.output.trim() === '' ? {} : { outputPath: resolve(values.output) }),
    force: values.force,
    waitMs,
    help: false,
  }
}

/**
 * Acquires the single-Host lock on `parsed.directory` and runs the requested rollback mode.
 * @param parsed - Validated CLI arguments.
 * @returns The clean restore or reconciliation outcome.
 */
export async function runRollback(parsed: RollbackArguments): Promise<RollbackOutcome> {
  const lock = await lockDirectory(parsed.directory, { waitMs: parsed.waitMs })
  try {
    if (parsed.mode === 'clean') {
      const result = restoreSnapshot(parsed.snapshotPath, parsed.directory, SCHEMA_VERSION, { force: parsed.force })
      return { mode: 'clean', result }
    }
    const result = reconcileRollback(
      parsed.snapshotPath,
      parsed.directory,
      SCHEMA_VERSION,
      parsed.outputPath === undefined ? {} : { outputPath: parsed.outputPath },
    )
    return { mode: 'reconcile', result }
  } finally {
    await lock.release()
  }
}

async function main(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseRollbackArguments(argv)
    if (parsed.help) {
      process.stdout.write(`${USAGE}\n`)
      return 0
    }
    const outcome = await runRollback(parsed)
    if (outcome.mode === 'clean') {
      process.stdout.write(
        `db-rollback: restored ${outcome.result.restoredPath} from ${parsed.snapshotPath} `
          + `(mode=${outcome.result.mode}, newerWrites=${String(outcome.result.newerWriteCount)})\n`,
      )
    } else {
      process.stdout.write(
        `db-rollback: reconciled live database against ${parsed.snapshotPath} without overwriting live data\n`
          + `  pre-rollback snapshot: ${outcome.result.preRollbackSnapshot.path}\n`
          + `  reconciliation export: ${outcome.result.exportPath}\n`
          + `  new/modified records: ${String(outcome.result.totalNewRecords)}\n`,
      )
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    return 1
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then(code => {
    process.exitCode = code
  })
}
