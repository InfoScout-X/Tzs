/**
 * Diagnostic bundle builder: probe, sanitize, gate, then write one ZIP atomically.
 *
 * Order matters and is deliberate: nothing reaches the filesystem until stage 2
 * has cleared every byte. A breach therefore leaves no partial archive behind —
 * the temp file is removed and the error propagates as `E28`.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— session-log-export 打的是会话记录且依赖 fflate，产物与门禁都不同
 * Q2 依赖方向合法吗 —— doctor 不得引用 session-query，构建顺序与中止语义必须自持
 * Q3 实例必须唯一吗 —— 每次调用独立，不存在构建器单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { createHash, randomBytes } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DoctorBundleSummary, DoctorCheckResult } from '@tzs/contracts'
import type { DoctorCheckOptions } from './types.ts'
import { resolveIdentityDefault, runDoctorChecks } from './runner.ts'
import {
  USER_HOME_PLACEHOLDER,
  assertZeroSecretLeak,
  sanitizeDiagnosticJson,
  sanitizeDiagnosticPayload,
  type SanitizeOptions,
} from './redact.ts'
import { buildZip, type ZipEntry } from './zip.ts'

/** Default ceiling for the finished archive. */
export const DEFAULT_MAX_BUNDLE_BYTES = 10 * 1024 * 1024

/** Bytes kept from the tail of an oversized log. */
const LOG_TAIL_BYTES = 64 * 1024

/** A log handed to the bundler; `name` becomes the file name under `redacted-logs/`. */
export interface DiagnosticLog {
  readonly name: string
  readonly text: string
}

/** Options for {@link buildDoctorBundle}. */
export interface DoctorBundleOptions extends DoctorCheckOptions {
  /** Final archive path; the parent directory must exist. */
  readonly outputPath: string
  /** Logs to redact and embed. Their content is never written verbatim. */
  readonly logs?: readonly DiagnosticLog[]
  /** Archive ceiling in bytes. */
  readonly maxBytes?: number
  /** Test seam forwarded to stage 1 so a leak can be forced through to stage 2. */
  readonly afterSanitize?: SanitizeOptions['afterSanitize']
}

interface ManifestFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function countByStatus(checks: readonly DoctorCheckResult[]): Record<string, number> {
  const counts: Record<string, number> = { pass: 0, warn: 0, fail: 0 }
  for (const check of checks) counts[check.status] = (counts[check.status] ?? 0) + 1
  return counts
}

function renderSummary(checks: readonly DoctorCheckResult[], generatedAt: string): string {
  const counts = countByStatus(checks)
  const lines = [
    '# Tzs doctor report',
    '',
    `generated: ${generatedAt}`,
    `checks: ${String(checks.length)} (pass ${String(counts['pass'])}, warn ${String(counts['warn'])}, fail ${String(counts['fail'])})`,
    '',
  ]
  for (const check of checks) {
    lines.push(`- [${check.status}] ${check.id}: ${check.summary}`)
    if (check.remediation !== undefined) lines.push(`  remediation: ${check.remediation}`)
  }
  lines.push('', `OS user paths are replaced with ${USER_HOME_PLACEHOLDER}.`, '')
  return lines.join('\n')
}

function tail(text: string): string {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= LOG_TAIL_BYTES) return text
  // Cut on a byte boundary then let the decoder drop a partial trailing scalar.
  return `[truncated to last ${String(LOG_TAIL_BYTES)} bytes]\n${buffer.subarray(buffer.length - LOG_TAIL_BYTES).toString('utf8')}`
}

/**
 * Unique archive path for one log.
 *
 * Two sources can share a basename (`a/app.log`, `b/app.log`); a ZIP with a
 * duplicate path is read inconsistently across extractors, and a path-keyed
 * gate would silently scan only the last one. Collisions get `-2`, `-3`, …
 */
function uniqueLogPath(taken: Set<string>, name: string): string {
  const base = basename(name) || 'log'
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const extension = dot > 0 ? base.slice(dot) : ''
  let candidate = `redacted-logs/${base}`
  for (let suffix = 2; taken.has(candidate); suffix += 1) {
    candidate = `redacted-logs/${stem}-${String(suffix)}${extension}`
  }
  taken.add(candidate)
  return candidate
}

function buildEntries(
  checks: readonly DoctorCheckResult[],
  logs: readonly DiagnosticLog[],
  options: DoctorBundleOptions,
  generatedAt: string,
  maxBytes: number,
): ZipEntry[] {
  const baseOptions: SanitizeOptions = resolveIdentityDefault(options)
  // The seam exists so tests can force a leak into one log file; applying it to
  // the report as well would make the gate's diagnostic payload name ambiguous.
  const logOptions: SanitizeOptions = { ...baseOptions, afterSanitize: options.afterSanitize }

  const report = sanitizeDiagnosticJson(
    { generatedAt, checks, note: `OS user paths are replaced with ${USER_HOME_PLACEHOLDER}.` },
    baseOptions,
  )
  const reportJson = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8')
  // Probe summaries quote provider ids and paths, so the rendered summary is
  // sanitized like any other payload rather than trusted for being generated here.
  const summary = Buffer.from(sanitizeDiagnosticPayload(renderSummary(checks, generatedAt), baseOptions), 'utf8')

  const taken = new Set<string>(['doctor-report.json', 'summary.md', 'manifest.json'])
  const logEntries: ZipEntry[] = []
  let truncated = false
  for (const log of logs) {
    const redacted = sanitizeDiagnosticPayload(tail(log.text), logOptions)
    if (redacted.startsWith('[truncated to last')) truncated = true
    logEntries.push({ path: uniqueLogPath(taken, log.name), data: Buffer.from(redacted, 'utf8') })
  }

  const body: ZipEntry[] = [
    { path: 'doctor-report.json', data: reportJson },
    { path: 'summary.md', data: summary },
    ...logEntries,
  ]

  let payload = body
  let total = body.reduce((sum, entry) => sum + entry.data.length, 0)
  if (total > maxBytes) {
    // The report is the deliverable; logs are supporting evidence, so they go first.
    payload = body.filter((entry) => !entry.path.startsWith('redacted-logs/'))
    total = payload.reduce((sum, entry) => sum + entry.data.length, 0)
    truncated = true
  }

  const manifest = {
    generatedAt,
    truncated,
    maxBytes,
    uncompressedBytes: total,
    files: payload.map<ManifestFile>((entry) => ({
      path: entry.path,
      bytes: entry.data.length,
      sha256: digest(entry.data),
    })),
  }

  return [...payload, { path: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') }]
}

/**
 * Run the probes, redact everything, then write one ZIP atomically.
 *
 * Throws `E28 DOCTOR_REDACTION_BREACH` when the stage-2 gate finds key material
 * in any byte destined for the archive; in that case no output file survives.
 */
export async function buildDoctorBundle(options: DoctorBundleOptions): Promise<DoctorBundleSummary> {
  const now = options.now ?? Date.now
  const generatedAt = new Date(now()).toISOString()
  const checks = await runDoctorChecks(options)
  const entries = buildEntries(checks, options.logs ?? [], options, generatedAt, options.maxBytes ?? DEFAULT_MAX_BUNDLE_BYTES)

  // Fail-closed: scan every payload before a single byte is written. A list,
  // not a path-keyed map, so a duplicate path could never shadow a payload.
  const payloads = entries.map((entry) => [entry.path, entry.data.toString('utf8')] as const)
  assertZeroSecretLeak(payloads)

  const archive = buildZip(entries, now)
  // Two concurrent runs would otherwise share one temp name and interleave.
  const temporaryPath = `${options.outputPath}.${String(process.pid)}-${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporaryPath, archive)
    await rename(temporaryPath, options.outputPath)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    throw error
  }

  return { generatedAt, checks, bundlePath: options.outputPath }
}
