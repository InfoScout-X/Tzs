/**
 * 复用形态: F2 | 来源: apps/cli/src/bin.ts:26-28
 *
 * Shared plumbing for the `tzs` maintenance subcommands: one owner for the
 * stdout/stderr shape, the `--json` switch, the passphrase sources and the exit
 * codes, so every family reports failures the same way and no command invents
 * its own secret handling.
 *
 * Passphrase rule: a secret never rides argv. It comes from an environment
 * variable, a file, or stdin — the three channels that do not appear in
 * `Get-Process` or a shell history.
 * @module @tzs/cli/commands/shared
 */

import { readFile } from 'node:fs/promises'
import { TzsError } from '@tzs/error'
import { resolveTzsHome } from '@tzs/home-paths'

/** No failures to report. */
export const EXIT_OK = 0

/** The command ran and refused: a domain failure, not a usage mistake. */
export const EXIT_FAILURE = 1

/** The invocation itself was wrong; same code the launcher uses for a bad flag. */
export const EXIT_USAGE = 2

/** Environment variable consulted when `--passphrase-env` names nothing else. */
export const DEFAULT_PASSPHRASE_ENV = 'TZS_BACKUP_PASSPHRASE'

/** A malformed invocation: reported with the command's usage line. */
export class UsageError extends Error {}

/** Write one already-formatted chunk to stdout. */
export function out(text: string): void {
  process.stdout.write(text)
}

/** Write one already-formatted chunk to stderr. */
export function err(text: string): void {
  process.stderr.write(text)
}

/** Print one value as pretty JSON plus the trailing newline scripts expect. */
export function printJson(value: unknown): void {
  out(`${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Resolve the state directory a command operates on.
 * @param flag - `--state-dir` value, when supplied.
 * @returns the flag when given, else `$TZS_HOME`, else `~/.tzs`.
 */
export function resolveStateDir(flag: string | undefined): string {
  return resolveTzsHome(flag, process.env)
}

/**
 * Read a non-negative integer flag.
 * @param name - flag name without dashes, for the error message.
 * @param value - raw flag value.
 * @returns the parsed integer.
 * @throws {UsageError} when the value is absent or not a non-negative safe integer.
 */
export function requireCount(name: string, value: string | undefined): number {
  if (value === undefined) throw new UsageError(`--${name} is required`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative integer; got ${JSON.stringify(value)}`)
  }
  return parsed
}

/**
 * Read an optional non-negative number flag.
 * @param name - flag name without dashes.
 * @param value - raw flag value.
 * @returns the parsed number, or undefined when the flag was absent.
 */
export function optionalNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative number; got ${JSON.stringify(value)}`)
  }
  return parsed
}

/**
 * Merge the two spellings of a file list: `--files a,b` and repeated `--file c`.
 * @param files - comma-separated list, when the caller used `--files`.
 * @param single - repeated `--file` values.
 * @returns the de-duplicated list in argument order.
 */
export function mergeFileList(
  files: string | undefined,
  single: readonly string[] | undefined,
): readonly string[] {
  const merged: string[] = []
  for (const entry of [...(files ?? '').split(','), ...(single ?? [])]) {
    const trimmed = entry.trim()
    if (trimmed.length > 0 && !merged.includes(trimmed)) merged.push(trimmed)
  }
  return merged
}

/** Where a passphrase comes from; any one channel is enough. */
export interface PassphraseSources {
  /** Environment variable name; defaults to {@link DEFAULT_PASSPHRASE_ENV}. */
  readonly envName: string | undefined
  /** File whose first line is the passphrase. */
  readonly file: string | undefined
  /** Read stdin even when it is not a terminal. */
  readonly stdin: boolean
}

/**
 * Read the archive passphrase without ever putting it on a command line.
 * @param sources - environment name, file, and the explicit stdin request.
 * @returns the passphrase, unstripped of inner characters but without the trailing newline.
 * @throws {UsageError} when every channel is empty.
 */
export async function readPassphrase(sources: PassphraseSources): Promise<string> {
  const target = sources.file
  if (target !== undefined) {
    const text = await readFile(target, 'utf8')
    const fromFile = text.split(/\r?\n/u)[0] ?? ''
    if (fromFile.trim().length === 0) throw new UsageError(`passphrase file ${target} is empty`)
    return fromFile
  }
  const envName = sources.envName ?? DEFAULT_PASSPHRASE_ENV
  const fromEnv = process.env[envName]
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  if (sources.stdin || process.stdin.isTTY === true) {
    if (process.stdin.isTTY === true) err('passphrase: ')
    const text = await readStdin()
    const line = text.split(/\r?\n/u)[0] ?? ''
    if (line.length === 0) throw new UsageError('no passphrase on stdin')
    return line
  }
  throw new UsageError(
    `no passphrase: set $${envName}, pass --passphrase-env <ENV> or --passphrase-file <path>, or pipe it with --passphrase-stdin`,
  )
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Report a command failure and turn it into an exit code.
 *
 * The message is the error's own text; Tzs errors carry a stable code, usage
 * mistakes map to {@link EXIT_USAGE}, everything else to {@link EXIT_FAILURE}.
 * @param error - whatever the command threw.
 * @param json - whether the caller asked for machine-readable output.
 * @returns the process exit code.
 */
export function reportFailure(error: unknown, json: boolean): number {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof TzsError ? error.code : undefined
  if (json) {
    printJson(code === undefined ? { ok: false, error: message } : { ok: false, code, error: message })
  } else {
    err(`tzs: ${code === undefined ? '' : `${code}: `}${message}\n`)
  }
  return error instanceof UsageError ? EXIT_USAGE : EXIT_FAILURE
}

/**
 * Print a usage error plus the command's own usage line.
 * @param error - the usage failure.
 * @param usage - the one-line synopsis.
 */
export function reportUsage(error: UsageError, usage: string): void {
  err(`tzs: ${error.message}\n${usage}\n`)
}
