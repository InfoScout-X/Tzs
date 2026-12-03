/**
 * 复用形态: F2 | 来源: packages/platform/doctor/src/bundle.ts:180-203
 *
 * `tzs doctor`: run the eight probes and, on request, write the redacted bundle.
 *
 * The probe order, the per-probe deadline and the two-stage redaction all belong
 * to `@tzs/doctor`. This module only decides the exit code: `--strict` turns a
 * `fail` into a non-zero exit, and a bundle that fails its own leak gate (`E28`)
 * never reaches disk.
 * @module @tzs/cli/commands/doctor
 */

import { parseArgs } from 'node:util'
import { buildDoctorBundle, runDoctorChecks } from '@tzs/doctor'
import type { DoctorCheckResult } from '@tzs/contracts'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import {
  EXIT_FAILURE,
  EXIT_OK,
  UsageError,
  out,
  printJson,
  reportFailure,
  reportUsage,
  resolveStateDir,
} from './shared.ts'

const USAGE = 'usage: tzs doctor [--state-dir <dir>] [--json] [--bundle <path.zip>] [--strict]'

/**
 * Run the checks and print them, optionally shipping a bundle.
 * @param argv - arguments after the `doctor` word.
 * @returns the process exit code.
 */
export async function doctorCommand(argv: readonly string[]): Promise<number> {
  let parsed: DoctorArguments
  try {
    parsed = parseDoctor(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      reportUsage(error, USAGE)
      return 2
    }
    // parseArgs rejects an unknown flag with its own TypeError; that is still a usage mistake.
    reportUsage(new UsageError(error instanceof Error ? error.message : String(error)), USAGE)
    return 2
  }
  const stateDir = resolveStateDir(parsed.stateDir)
  try {
    const checks = await runDoctorChecks({ stateDir })
    const failing = checks.filter((check) => check.status === 'fail').length
    let bundlePath: string | undefined
    if (parsed.bundle !== undefined) {
      const bundleOutput = resolve(parsed.bundle)
      // The builder writes next to the destination without creating its parent.
      await mkdir(dirname(bundleOutput), { recursive: true })
      // The bundle re-runs the probes, so its own report is the authoritative one.
      const summary = await buildDoctorBundle({ stateDir, outputPath: bundleOutput })
      bundlePath = summary.bundlePath
    }
    if (parsed.json) {
      printJson(bundlePath === undefined ? { ok: true, stateDir, checks } : { ok: true, stateDir, checks, bundlePath })
    } else {
      printChecks(checks)
      out(`tzs: ${summarize(checks)}${bundlePath === undefined ? '' : `; bundle ${bundlePath}`}\n`)
    }
    return parsed.strict && failing > 0 ? EXIT_FAILURE : EXIT_OK
  } catch (error) {
    return reportFailure(error, parsed.json)
  }
}

function printChecks(checks: readonly DoctorCheckResult[]): void {
  for (const check of checks) {
    out(`${check.status.padEnd(4)} ${check.id}: ${check.summary}\n`)
    if (check.remediation !== undefined) out(`     fix: ${check.remediation}\n`)
  }
}

function summarize(checks: readonly DoctorCheckResult[]): string {
  const count = (status: DoctorCheckResult['status']): number => checks.filter((check) => check.status === status).length
  return `${String(checks.length)} checks (pass ${String(count('pass'))}, warn ${String(count('warn'))}, fail ${String(count('fail'))})`
}

interface DoctorArguments {
  readonly stateDir: string | undefined
  readonly json: boolean
  readonly bundle: string | undefined
  readonly strict: boolean
}

function parseDoctor(argv: readonly string[]): DoctorArguments {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      'state-dir': { type: 'string' },
      json: { type: 'boolean' },
      bundle: { type: 'string' },
      strict: { type: 'boolean' },
    },
  })
  if (positionals.length > 0) throw new UsageError(`unexpected argument ${JSON.stringify(positionals[0])}`)
  // `resolve('')` is the working directory, so an empty path would aim the bundle at a directory.
  if (values.bundle !== undefined && values.bundle.trim() === '') throw new UsageError('--bundle needs a file path')
  return {
    stateDir: values['state-dir'],
    json: values.json === true,
    bundle: values.bundle,
    strict: values.strict === true,
  }
}
