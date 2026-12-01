/**
 * Daily JSONL audit log sink with mandatory secret redaction and 30-day rolling
 * calendar retention (`§7.2`, `§7.7`, `§7.8`, T7).
 *
 * Every payload passes through `@tzs/outbound-guard` (`redactUnknown` + `redactSecrets`)
 * and credential-key scrubbing before any byte is written to disk, ensuring Bearer tokens,
 * `Authorization` headers, API keys, and passwords never enter log files.
 * @module @tzs/telemetry/audit-log
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { addDays, toUtcInstant, utcNow } from '@tzs/contracts'
import { redactPayload, stringifyRedactedJson } from './sanitize.ts'

/** Default rolling log retention window in days (`§7.7`). */
export const DEFAULT_LOG_RETENTION_DAYS = 30

const AUDIT_FILENAME_PATTERN = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/u

/** Configuration options for {@link JsonlAuditSink}. */
export interface JsonlAuditSinkOptions {
  /** Directory storing daily `audit-YYYY-MM-DD.jsonl` files. */
  readonly dir: string
  /** Injected wall clock in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number
  /** File mode applied when creating log files; defaults to `0o600`. */
  readonly fileMode?: number
  /** Directory mode applied when creating `dir`; defaults to `0o700`. */
  readonly dirMode?: number
}

/** Structured audit entry accepted by {@link JsonlAuditSink.write}. */
export interface AuditLogEntry {
  /** Optional ISO 8601 timestamp with timezone; defaults to current UTC instant. */
  readonly at?: string
  /** Optional log severity level (for example `info`, `warn`, `error`). */
  readonly level?: string
  /** Optional event name or category. */
  readonly event?: string
  /** Optional trace identifier linking to the domain event chain. */
  readonly traceId?: string
  /** Optional English diagnostic message. */
  readonly message?: string
  /** Additional arbitrary structured fields; all values are redacted before writing. */
  readonly [key: string]: unknown
}

/** Result returned after writing one redacted JSONL audit entry. */
export interface AuditWriteResult {
  /** Absolute or resolved path of the daily JSONL file written. */
  readonly filePath: string
  /** UTC date stamp (`YYYY-MM-DD`) of the target file. */
  readonly date: string
  /** Final redacted single-line JSON written to disk (without trailing newline). */
  readonly line: string
  /** Whether any secret was scrubbed before persistence. */
  readonly redacted: boolean
}

/** Result returned by {@link JsonlAuditSink.pruneOldLogs}. */
export interface PruneLogsResult {
  /** Filenames removed because their date predates `cutoffDate`. */
  readonly deleted: readonly string[]
  /** Matching audit log filenames retained within the window. */
  readonly kept: readonly string[]
  /** Inclusive earliest UTC date (`YYYY-MM-DD`) retained by the policy. */
  readonly cutoffDate: string
}

function isValidIsoDate(dateStr: string): boolean {
  const parsed = new Date(`${dateStr}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().slice(0, 10) === dateStr
}

/**
 * Daily JSONL audit log writer with pre-write credential redaction and calendar-based pruning.
 */
export class JsonlAuditSink {
  /** Directory where daily audit log files are written. */
  readonly dir: string

  private readonly now: () => number
  private readonly fileMode: number
  private readonly dirMode: number

  /**
   * @param options - Target directory, optional clock, and file modes.
   * @throws RangeError when `options.dir` is empty.
   */
  constructor(options: JsonlAuditSinkOptions) {
    const trimmedDir = options.dir.trim()
    if (trimmedDir === '') {
      throw new RangeError('Audit log directory must not be empty')
    }
    this.dir = trimmedDir
    this.now = options.now ?? Date.now
    this.fileMode = options.fileMode ?? 0o600
    this.dirMode = options.dirMode ?? 0o700
  }

  /**
   * Resolve the daily JSONL file path for a given UTC date or the current clock instant.
   * @param utcDate - Optional `YYYY-MM-DD` UTC date; defaults to today's UTC date from the clock.
   * @returns File path `<dir>/audit-YYYY-MM-DD.jsonl`.
   */
  filePathForDate(utcDate?: string): string {
    const date = utcDate ?? utcNow(this.now).slice(0, 10)
    if (!isValidIsoDate(date)) {
      throw new RangeError(`Invalid UTC date for audit log filename: ${JSON.stringify(date)}`)
    }
    return join(this.dir, `audit-${date}.jsonl`)
  }

  /**
   * Redact all secrets from `entry` and append one JSONL line to today's UTC audit file.
   * @param entry - Structured log payload; never mutated.
   * @returns File path, UTC date, serialized redacted line, and redaction indicator.
   */
  write(entry: AuditLogEntry): AuditWriteResult {
    const nowInstant = utcNow(this.now)
    const utcDate = nowInstant.slice(0, 10)
    const normalizedAt = entry.at === undefined ? nowInstant : toUtcInstant(entry.at)

    const envelope: Record<string, unknown> = {
      ...entry,
      at: normalizedAt,
    }

    const firstPass = redactPayload(envelope)
    const serialized = stringifyRedactedJson(firstPass.value)

    mkdirSync(this.dir, { recursive: true, mode: this.dirMode })
    const filePath = this.filePathForDate(utcDate)
    appendFileSync(filePath, `${serialized.json}\n`, { encoding: 'utf8', mode: this.fileMode })

    return {
      filePath,
      date: utcDate,
      line: serialized.json,
      redacted: firstPass.redacted || serialized.redacted,
    }
  }

  /**
   * Delete daily audit log files older than `retentionDays` using standard calendar math
   * (`addDays` from `@tzs/contracts`, never manual `86_400_000` addition per `§7.2`).
   * @param retentionDays - Rolling window in whole days (`§7.7` default: `30`).
   * @returns Lists of deleted and kept audit log filenames plus the cutoff date.
   * @throws RangeError when `retentionDays` is not a non-negative integer.
   */
  pruneOldLogs(retentionDays = DEFAULT_LOG_RETENTION_DAYS): PruneLogsResult {
    if (!Number.isInteger(retentionDays) || retentionDays < 0) {
      throw new RangeError(`retentionDays must be a non-negative integer; got ${String(retentionDays)}`)
    }
    const todayUtc = utcNow(this.now).slice(0, 10)
    const cutoffDate = addDays(`${todayUtc}T00:00:00.000Z`, -retentionDays).slice(0, 10)

    if (!existsSync(this.dir)) {
      return { deleted: [], kept: [], cutoffDate }
    }

    const deleted: string[] = []
    const kept: string[] = []
    const entries = readdirSync(this.dir).sort()

    for (const filename of entries) {
      const match = AUDIT_FILENAME_PATTERN.exec(filename)
      if (match === null) continue
      const fileDate = match[1] ?? ''
      if (!isValidIsoDate(fileDate)) continue

      if (fileDate < cutoffDate) {
        unlinkSync(join(this.dir, filename))
        deleted.push(filename)
      } else {
        kept.push(filename)
      }
    }

    return { deleted, kept, cutoffDate }
  }

  /**
   * Read and parse every JSONL entry stored in the audit file for a given UTC date.
   * @param utcDate - Optional `YYYY-MM-DD` UTC date; defaults to today's UTC date.
   * @returns Parsed entries in file order, or an empty array when the file does not exist.
   */
  readEntries(utcDate?: string): Record<string, unknown>[] {
    const filePath = this.filePathForDate(utcDate)
    if (!existsSync(filePath)) return []
    const content = readFileSync(filePath, 'utf8')
    const lines = content.split(/\r?\n/u).filter(line => line.trim() !== '')
    return lines.map(line => JSON.parse(line) as Record<string, unknown>)
  }
}
