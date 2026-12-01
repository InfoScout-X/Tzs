/**
 * Data retention policy enforcement (`§2.1 #12`, `§7.2`, `§7.7`, 12 R13).
 *
 * Enforces the `§7.7` retention table against the orchestration SQLite store:
 * - Ended `ticket` rows with `updated_at < cutoff90d` are archived as full
 *   `ticket + assignments + deliveries` JSON bundles to `<archiveDir>/tickets-<date>.json`
 *   before pruning from the active table (open tickets are never touched).
 * - Resolved `finding` rows with `updated_at < cutoff30d` are archived to
 *   `<archiveDir>/findings-<date>.json` before pruning from the active table.
 * - Dead/unroutable `outbox` rows older than 30 days preserve their database index
 *   for manual redelivery (`§7.7`) while reporting their count and IDs.
 *
 * All date cutoffs use standard calendar math via `addDays` from `@tzs/contracts` (`§7.2`).
 * @module @tzs/telemetry/retention
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { addDays, utcNow } from '@tzs/contracts'
import type { Store } from '@tzs/orchestration-store'
import { redactPayload } from './sanitize.ts'

/** Default retention window in days for ended tickets (`§7.7`). */
export const DEFAULT_TICKET_RETENTION_DAYS = 90

/** Default retention window in days for resolved findings (`§7.7`). */
export const DEFAULT_FINDING_RETENTION_DAYS = 30

/** Default age threshold in days for dead/unroutable outbox index inspection (`§7.7`). */
export const DEFAULT_OUTBOX_RETENTION_DAYS = 30

/** Options controlling one {@link applyRetentionPolicy} pass. */
export interface RetentionPolicyOptions {
  /** Directory receiving `tickets-YYYY-MM-DD.json` and `findings-YYYY-MM-DD.json` bundles. */
  readonly archiveDir: string
  /** Injected wall clock in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number
  /** Retention days for ended tickets (`§7.7` default: `90`). */
  readonly ticketRetentionDays?: number
  /** Retention days for resolved findings (`§7.7` default: `30`). */
  readonly findingRetentionDays?: number
  /** Age threshold in days for reporting dead/unroutable outbox rows (`§7.7` default: `30`). */
  readonly outboxRetentionDays?: number
  /** Permission mode for archive files; defaults to `0o600`. */
  readonly fileMode?: number
  /** Permission mode for archive directories; defaults to `0o700`. */
  readonly dirMode?: number
}

/** One archived ended ticket along with its assignments and deliveries. */
export interface ArchivedTicketBundle {
  readonly ticketId: string
  readonly updatedAt: string
  readonly ticket: Readonly<Record<string, unknown>>
  readonly assignments: readonly Readonly<Record<string, unknown>>[]
  readonly deliveries: readonly Readonly<Record<string, unknown>>[]
}

/** One archived resolved finding along with any attached interventions. */
export interface ArchivedFindingBundle {
  readonly findingId: string
  readonly updatedAt: string
  readonly finding: Readonly<Record<string, unknown>>
  readonly interventions: readonly Readonly<Record<string, unknown>>[]
}

/** On-disk JSON structure for archived ticket or finding bundles. */
export interface ArchiveDocument<TItem> {
  readonly kind: 'tickets' | 'findings'
  readonly archivedAt: string
  readonly cutoff: string
  readonly items: readonly TItem[]
}

/** Summary returned by {@link applyRetentionPolicy}. */
export interface RetentionPolicyResult {
  /** ISO 8601 UTC instant when the retention pass executed. */
  readonly executedAt: string
  /** UTC date stamp (`YYYY-MM-DD`) used for archive filenames. */
  readonly archiveDate: string
  /** Calendar cutoffs computed with `addDays(utcNow, -days)`. */
  readonly cutoffs: {
    readonly ticketsBefore: string
    readonly findingsBefore: string
    readonly outboxBefore: string
  }
  /** Ended ticket archival and pruning summary. */
  readonly tickets: {
    readonly archivedCount: number
    readonly archivedIds: readonly string[]
    readonly skippedSuccessorParentIds: readonly string[]
    readonly archivePath: string | null
  }
  /** Resolved finding archival and pruning summary. */
  readonly findings: {
    readonly archivedCount: number
    readonly archivedIds: readonly string[]
    readonly archivePath: string | null
  }
  /** Dead/unroutable outbox preservation report (rows are never deleted per `§7.7`). */
  readonly outbox: {
    readonly preservedDeadOrUnroutableCount: number
    readonly preservedIds: readonly string[]
  }
}

interface TicketRow {
  readonly id: string
  readonly updated_at: string
  readonly value: string
}

interface ValueRow {
  readonly value: string
}

interface FindingRow {
  readonly id: string
  readonly updated_at: string
  readonly value: string
}

interface OutboxIdRow {
  readonly id: string
}

function assertRetentionDays(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative integer; got ${String(value)}`)
  }
  return value
}

function parseRedactedObject(json: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(json)
  const clean = redactPayload(parsed).value
  if (typeof clean === 'object' && clean !== null && !Array.isArray(clean)) {
    return clean as Record<string, unknown>
  }
  return { value: clean }
}

function writeArchiveAtomic<TItem>(
  filePath: string,
  kind: 'tickets' | 'findings',
  archivedAt: string,
  cutoff: string,
  newItems: readonly TItem[],
  keyOf: (item: TItem) => string,
  fileMode: number,
  dirMode: number,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode })

  const merged = new Map<string, TItem>()
  if (existsSync(filePath)) {
    const existing = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ArchiveDocument<TItem>>
    if (Array.isArray(existing.items)) {
      for (const item of existing.items) {
        merged.set(keyOf(item), item)
      }
    }
  }
  for (const item of newItems) {
    merged.set(keyOf(item), item)
  }

  const document: ArchiveDocument<TItem> = {
    kind,
    archivedAt,
    cutoff,
    items: [...merged.values()],
  }
  const content = `${JSON.stringify(document, null, 2)}\n`
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: fileMode, flag: 'wx' })
    renameSync(tempPath, filePath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/**
 * Determine which candidate ticket IDs can be safely pruned without violating
 * `ticket.successor_of` foreign keys held by non-archived tickets.
 */
function partitionArchivableTickets(
  store: Store,
  candidates: readonly TicketRow[],
): {
  readonly archivable: readonly TicketRow[]
  readonly skippedIds: readonly string[]
} {
  if (candidates.length === 0) {
    return { archivable: [], skippedIds: [] }
  }

  const candidateIds = new Set(candidates.map(row => row.id))
  const successorLinks = store.all<{ readonly id: string; readonly successor_of: string }>(
    'SELECT id, successor_of FROM ticket WHERE successor_of IS NOT NULL',
  )

  // Any candidate referenced by a ticket outside the archivable set must stay so FK integrity
  // holds. Repeat to fixed point in case a chain of ended tickets anchors an active successor.
  const blocked = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const link of successorLinks) {
      const childStays = !candidateIds.has(link.id) || blocked.has(link.id)
      if (childStays && candidateIds.has(link.successor_of) && !blocked.has(link.successor_of)) {
        blocked.add(link.successor_of)
        changed = true
      }
    }
  }

  const archivable: TicketRow[] = []
  const skippedIds: string[] = []
  for (const row of candidates) {
    if (blocked.has(row.id)) skippedIds.push(row.id)
    else archivable.push(row)
  }
  return { archivable, skippedIds }
}

/**
 * Enforce `§7.7` data retention rules on the orchestration store.
 *
 * Archives are written to disk before active database rows are pruned so an I/O failure
 * never causes data loss. Active (non-ended) tickets and dead/unroutable outbox index rows
 * are never deleted.
 * @param store - Orchestration SQLite store.
 * @param options - Archive directory, clock, and optional retention windows.
 * @returns Detailed summary of archived tickets, archived findings, and preserved outbox rows.
 * @throws RangeError when `archiveDir` is empty or any retention day count is negative/non-integer.
 */
export function applyRetentionPolicy(
  store: Store,
  options: RetentionPolicyOptions,
): RetentionPolicyResult {
  const archiveDir = options.archiveDir.trim()
  if (archiveDir === '') {
    throw new RangeError('archiveDir must not be empty')
  }

  const ticketDays = assertRetentionDays(
    options.ticketRetentionDays ?? DEFAULT_TICKET_RETENTION_DAYS,
    'ticketRetentionDays',
  )
  const findingDays = assertRetentionDays(
    options.findingRetentionDays ?? DEFAULT_FINDING_RETENTION_DAYS,
    'findingRetentionDays',
  )
  const outboxDays = assertRetentionDays(
    options.outboxRetentionDays ?? DEFAULT_OUTBOX_RETENTION_DAYS,
    'outboxRetentionDays',
  )
  const fileMode = options.fileMode ?? 0o600
  const dirMode = options.dirMode ?? 0o700

  const executedAt = utcNow(options.now ?? Date.now)
  const archiveDate = executedAt.slice(0, 10)
  const cutoffTickets = addDays(executedAt, -ticketDays)
  const cutoffFindings = addDays(executedAt, -findingDays)
  const cutoffOutbox = addDays(executedAt, -outboxDays)

  // 1. Ended tickets older than 90 days -> archive full bundle (ticket + assignments + deliveries), then prune.
  const endedCandidates = store.all<TicketRow>(
    `SELECT id, updated_at, value
       FROM ticket
      WHERE ended = 1 AND updated_at < ?
      ORDER BY updated_at ASC, id ASC`,
    cutoffTickets,
  )
  const { archivable: ticketsToArchive, skippedIds: skippedSuccessorParentIds } =
    partitionArchivableTickets(store, endedCandidates)

  let ticketArchivePath: string | null = null
  const archivedTicketIds: string[] = []

  if (ticketsToArchive.length > 0) {
    const ticketBundles: ArchivedTicketBundle[] = ticketsToArchive.map(row => {
      const assignmentRows = store.all<ValueRow>(
        'SELECT value FROM assignment WHERE ticket_id = ? ORDER BY attempt ASC, id ASC',
        row.id,
      )
      const deliveryRows = store.all<ValueRow>(
        'SELECT value FROM delivery WHERE ticket_id = ? ORDER BY seq ASC, id ASC',
        row.id,
      )
      return {
        ticketId: row.id,
        updatedAt: row.updated_at,
        ticket: parseRedactedObject(row.value),
        assignments: assignmentRows.map(a => parseRedactedObject(a.value)),
        deliveries: deliveryRows.map(d => parseRedactedObject(d.value)),
      }
    })

    ticketArchivePath = join(archiveDir, `tickets-${archiveDate}.json`)
    writeArchiveAtomic(
      ticketArchivePath,
      'tickets',
      executedAt,
      cutoffTickets,
      ticketBundles,
      item => item.ticketId,
      fileMode,
      dirMode,
    )

    store.atomic(() => {
      // Clear intra-batch successor_of pointers before deletion (already captured in archive bundle).
      for (const row of ticketsToArchive) {
        store.run('UPDATE ticket SET successor_of = NULL WHERE id = ?', row.id)
      }
      for (const row of ticketsToArchive) {
        store.run('DELETE FROM ticket WHERE id = ? AND ended = 1', row.id)
        archivedTicketIds.push(row.id)
      }
    })
  }

  // 2. Resolved findings older than 30 days -> archive, then prune.
  const findingsToArchive = store.all<FindingRow>(
    `SELECT id, updated_at, value
       FROM finding
      WHERE status = 'resolved' AND updated_at < ?
      ORDER BY updated_at ASC, id ASC`,
    cutoffFindings,
  )

  let findingArchivePath: string | null = null
  const archivedFindingIds: string[] = []

  if (findingsToArchive.length > 0) {
    const findingBundles: ArchivedFindingBundle[] = findingsToArchive.map(row => {
      const interventionRows = store.all<ValueRow>(
        'SELECT value FROM intervention WHERE finding_id = ? ORDER BY created_at ASC, request_id ASC',
        row.id,
      )
      return {
        findingId: row.id,
        updatedAt: row.updated_at,
        finding: parseRedactedObject(row.value),
        interventions: interventionRows.map(i => parseRedactedObject(i.value)),
      }
    })

    findingArchivePath = join(archiveDir, `findings-${archiveDate}.json`)
    writeArchiveAtomic(
      findingArchivePath,
      'findings',
      executedAt,
      cutoffFindings,
      findingBundles,
      item => item.findingId,
      fileMode,
      dirMode,
    )

    store.atomic(() => {
      for (const row of findingsToArchive) {
        store.run("DELETE FROM finding WHERE id = ? AND status = 'resolved'", row.id)
        archivedFindingIds.push(row.id)
      }
    })
  }

  // 3. Dead/unroutable outbox rows older than 30 days -> preserve index (§7.7), report count only.
  const preservedOutboxRows = store.all<OutboxIdRow>(
    `SELECT id
       FROM outbox
      WHERE status IN ('dead', 'unroutable') AND created_at < ?
      ORDER BY created_at ASC, id ASC`,
    cutoffOutbox,
  )

  return {
    executedAt,
    archiveDate,
    cutoffs: {
      ticketsBefore: cutoffTickets,
      findingsBefore: cutoffFindings,
      outboxBefore: cutoffOutbox,
    },
    tickets: {
      archivedCount: archivedTicketIds.length,
      archivedIds: archivedTicketIds,
      skippedSuccessorParentIds,
      archivePath: ticketArchivePath,
    },
    findings: {
      archivedCount: archivedFindingIds.length,
      archivedIds: archivedFindingIds,
      archivePath: findingArchivePath,
    },
    outbox: {
      preservedDeadOrUnroutableCount: preservedOutboxRows.length,
      preservedIds: preservedOutboxRows.map(row => row.id),
    },
  }
}
