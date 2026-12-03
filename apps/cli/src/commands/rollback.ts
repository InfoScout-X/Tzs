/**
 * 复用形态: F2 | 来源: packages/deliverables/turn-checkpoint/src/recorder.ts:219-254
 *
 * `tzs rollback <sessionId> --turn <n>`: cancel a turn and every turn after it,
 * or replay a safety snapshot with `--redo`.
 *
 * The recorder owns the transaction; this module only turns argv into its
 * arguments and the thrown `E16`/`E17` into a report a human can act on.
 * @module @tzs/cli/commands/rollback
 */

import { parseArgs } from 'node:util'
import { TurnCheckpointRecorder } from '@tzs/turn-checkpoint'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import {
  EXIT_OK,
  UsageError,
  err,
  mergeFileList,
  out,
  printJson,
  reportFailure,
  reportUsage,
  requireCount,
  resolveStateDir,
} from './shared.ts'

const USAGE =
  'usage: tzs rollback <sessionId> --turn <n> [--file <path>]... [--files <a,b>] [--force] [--redo <checkpointId>] [--state-dir <dir>] [--json]'

/**
 * Run one rollback and report what moved.
 * @param argv - arguments after the `rollback` word.
 * @returns the process exit code.
 */
export async function rollbackCommand(argv: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseRollback>
  try {
    parsed = parseRollback(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      reportUsage(error, USAGE)
      return 2
    }
    if (error instanceof Error && 'code' in error) {
      reportUsage(new UsageError(error.message), USAGE)
      return 2
    }
    err(`tzs: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  try {
    const stateDir = resolveStateDir(parsed.stateDir)
    const recorder = new TurnCheckpointRecorder({ stateDir })
    const outcome =
      parsed.redo === undefined
        ? await recorder.rollback(parsed.sessionId, parsed.turn, {
            ...(parsed.files.length === 0 ? {} : { files: parsed.files }),
            ...(parsed.force ? { force: true } : {}),
          })
        : await recorder.redo(parsed.sessionId, parsed.redo)
    if (parsed.json) {
      printJson({ ok: true, sessionId: parsed.sessionId, ...outcome })
      return EXIT_OK
    }
    out(
      `tzs: rolled back ${String(outcome.restoredFiles.length)} restored, ${String(outcome.deletedFiles.length)} deleted; undo checkpoint ${outcome.undoCheckpointId}\n`,
    )
    for (const conflict of outcome.conflicts) out(`tzs: warned ${conflict.path} (${conflict.reason})\n`)
    return EXIT_OK
  } catch (error) {
    return reportRollbackFailure(error, parsed.json)
  }
}

/** `E16` names the files and offers `--force`; every other failure is generic. */
function reportRollbackFailure(error: unknown, json: boolean): number {
  if (error instanceof TzsError && error.code === V03_ERROR_CODES.E16) {
    if (json) {
      printJson({ ok: false, code: error.code, error: error.message, hint: 're-run with --force to overwrite' })
    } else {
      err(`tzs: ${error.code}: ${error.message}\n`)
      err('tzs: --force overwrites those files; re-run with it if that is intended\n')
    }
    return 1
  }
  return reportFailure(error, json)
}

interface RollbackArguments {
  readonly sessionId: string
  readonly turn: number
  readonly files: readonly string[]
  readonly force: boolean
  readonly redo: string | undefined
  readonly stateDir: string | undefined
  readonly json: boolean
}

function parseRollback(argv: readonly string[]): RollbackArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      turn: { type: 'string' },
      file: { type: 'string', multiple: true },
      files: { type: 'string' },
      force: { type: 'boolean' },
      redo: { type: 'string' },
      'state-dir': { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const sessionId = positionals[0]
  if (sessionId === undefined) throw new UsageError('a session id is required')
  // `--redo` replays a safety snapshot, so it carries its own target and `--turn` is moot.
  const turn = values.turn === undefined && values.redo !== undefined ? 0 : requireCount('turn', values.turn)
  return {
    sessionId,
    turn,
    files: mergeFileList(values.files, values.file),
    force: values.force === true,
    redo: values.redo,
    stateDir: values['state-dir'],
    json: values.json === true,
  }
}
