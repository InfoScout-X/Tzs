/**
 * 复用形态: F2 | 来源: packages/eval/eval-harness/src/extract.ts:69-120
 *
 * `tzs eval export|run|diff`: turn a recorded session into committable cases,
 * replay them offline, and compare two reports for regressions.
 *
 * Everything that decides case content, determinism or thresholds lives in
 * `@tzs/eval-harness`. This module only routes argv, writes files and maps the
 * regression verdict to an exit code.
 * @module @tzs/cli/commands/eval
 */

import { parseArgs } from 'node:util'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  EvalHarnessRunner,
  compareBaseline,
  extractEvalCaseFromSession,
  type RegressionThresholds,
} from '@tzs/eval-harness'
import type { EvalRunReport } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import {
  EXIT_FAILURE,
  EXIT_OK,
  UsageError,
  err,
  optionalNumber,
  out,
  printJson,
  reportFailure,
  reportUsage,
} from './shared.ts'

const USAGE =
  'usage: tzs eval <export|run|diff> ...  (export <session.jsonl> --out <dir> [--id-prefix <p>] | run <casesDir> [--out <report.json>] | diff <baseline.json> <current.json> [--token-growth <n>] [--latency-growth <n>] [--min-similarity <n>]) [--json]'

/**
 * Dispatch one `eval` subcommand.
 * @param argv - arguments after the `eval` word.
 * @returns the process exit code.
 */
export async function evalCommand(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand === 'export') return evalExport(rest)
  if (subcommand === 'run') return evalRun(rest)
  if (subcommand === 'diff') return evalDiff(rest)
  reportUsage(
    new UsageError(subcommand === undefined ? 'a subcommand is required' : `unknown subcommand ${JSON.stringify(subcommand)}`),
    USAGE,
  )
  return 2
}

async function evalExport(argv: readonly string[]): Promise<number> {
  let parsed: ExportArguments
  try {
    parsed = parseExport(argv)
  } catch (error) {
    reportUsage(toUsageError(error), USAGE)
    return 2
  }
  try {
    const cases = extractEvalCaseFromSession(await readFile(parsed.session, 'utf8'), {
      ...(parsed.idPrefix === undefined ? {} : { idPrefix: parsed.idPrefix }),
    })
    const directory = resolve(parsed.out)
    await mkdir(directory, { recursive: true })
    const written: string[] = []
    for (const item of cases) {
      const target = join(directory, `${safeName(item.id)}.eval.json`)
      await writeFile(target, `${JSON.stringify(item, null, 2)}\n`, 'utf8')
      written.push(target)
    }
    if (parsed.json) {
      printJson({ ok: true, out: directory, cases: written.length, files: written })
    } else {
      out(`tzs: extracted ${String(written.length)} eval cases into ${directory}\n`)
      if (written.length === 0) out('tzs: no turn carried both a human prompt and a tool call\n')
    }
    return EXIT_OK
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

async function evalRun(argv: readonly string[]): Promise<number> {
  let parsed: RunArguments
  try {
    parsed = parseRun(argv)
  } catch (error) {
    reportUsage(toUsageError(error), USAGE)
    return 2
  }
  try {
    const casesDir = resolve(parsed.casesDir)
    const report = await new EvalHarnessRunner({ casesDir }).runSuite()
    if (parsed.out !== undefined) {
      await writeFile(resolve(parsed.out), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }
    if (parsed.json) {
      printJson({ ok: true, casesDir, ...report })
    } else {
      printReport(report)
    }
    return EXIT_OK
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

async function evalDiff(argv: readonly string[]): Promise<number> {
  let parsed: DiffArguments
  try {
    parsed = parseDiff(argv)
  } catch (error) {
    reportUsage(toUsageError(error), USAGE)
    return 2
  }
  try {
    const baseline = await readReport(parsed.baseline)
    const current = await readReport(parsed.current)
    const thresholds: RegressionThresholds = {
      ...(parsed.tokenGrowth === undefined ? {} : { tokenGrowthRatio: parsed.tokenGrowth }),
      ...(parsed.latencyGrowth === undefined ? {} : { latencyGrowthRatio: parsed.latencyGrowth }),
      ...(parsed.minSimilarity === undefined ? {} : { minToolSequenceSimilarity: parsed.minSimilarity }),
    }
    const diff = compareBaseline(baseline, current, thresholds)
    if (diff.status === 'pass') {
      if (parsed.json) printJson({ ok: true, status: 'pass' })
      else out('tzs: no regression against the baseline\n')
      return EXIT_OK
    }
    if (parsed.json) {
      printJson({ ok: false, code: V03_ERROR_CODES.E30, status: diff.status, regressions: diff.regressions })
    } else {
      printReport(current)
      // Degradation detail belongs on stderr: it is the error, not the result.
      err('tzs: regression against the baseline\n')
      for (const regression of diff.regressions) {
        err(`tzs:   ${regression.caseId}: ${regression.reason}\n`)
      }
    }
    return EXIT_FAILURE
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

function printReport(report: EvalRunReport): void {
  for (const entry of report.cases) {
    out(
      `${entry.status.padEnd(4)} ${entry.caseId} (${String(entry.tokens)} tokens, ${String(entry.latencyMs)}ms, similarity ${entry.toolSequenceSimilarity.toFixed(2)})\n`,
    )
  }
  const failed = report.cases.filter((entry) => entry.status === 'fail').length
  out(`tzs: ${String(report.cases.length)} cases, ${String(failed)} failed\n`)
}

async function readReport(path: string): Promise<EvalRunReport> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { cases?: unknown }).cases)) {
    throw new UsageError(`${path} is not an eval report: expected a "cases" array`)
  }
  return parsed as EvalRunReport
}

/** Case ids carry `#` and the session id, neither of which belongs in a file name. */
function safeName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned.length === 0 ? 'case' : cleaned
}

function toUsageError(error: unknown): UsageError {
  return error instanceof UsageError ? error : new UsageError(error instanceof Error ? error.message : String(error))
}

interface ExportArguments {
  readonly session: string
  readonly out: string
  readonly idPrefix: string | undefined
  readonly json: boolean
}

function parseExport(argv: readonly string[]): ExportArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string' },
      'id-prefix': { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const session = positionals[0]
  if (session === undefined) throw new UsageError('a session .jsonl path is required')
  if (values.out === undefined) throw new UsageError('--out <dir> is required')
  return { session, out: values.out, idPrefix: values['id-prefix'], json: values.json === true }
}

interface RunArguments {
  readonly casesDir: string
  readonly out: string | undefined
  readonly json: boolean
}

function parseRun(argv: readonly string[]): RunArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const casesDir = positionals[0]
  if (casesDir === undefined) throw new UsageError('a cases directory is required')
  return { casesDir, out: values.out, json: values.json === true }
}

interface DiffArguments {
  readonly baseline: string
  readonly current: string
  readonly tokenGrowth: number | undefined
  readonly latencyGrowth: number | undefined
  readonly minSimilarity: number | undefined
  readonly json: boolean
}

function parseDiff(argv: readonly string[]): DiffArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      'token-growth': { type: 'string' },
      'latency-growth': { type: 'string' },
      'min-similarity': { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const baseline = positionals[0]
  const current = positionals[1]
  if (baseline === undefined || current === undefined) throw new UsageError('a baseline and a current report are required')
  return {
    baseline,
    current,
    tokenGrowth: optionalNumber('token-growth', values['token-growth']),
    latencyGrowth: optionalNumber('latency-growth', values['latency-growth']),
    minSimilarity: optionalNumber('min-similarity', values['min-similarity']),
    json: values.json === true,
  }
}
