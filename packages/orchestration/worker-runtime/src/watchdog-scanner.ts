// 复用形态: F2 | 来源: packages/orchestration/core:src/watchdog-service.ts:123
/**
 * Periodic Watchdog scan over live worker leases (`§8.5`, `§9.1.5`, `§11.6`).
 *
 * One scan reads the assignments the database says are running, asks the process registry for
 * the worker that claims each lease, and hands the readable ones to the existing
 * `ProcessStallDetector` / `WatchdogService`. It never writes domain state and never signals a
 * process: findings and intervention requests are the whole output.
 *
 * A tick that arrives while the previous scan is still running is skipped and counted, not
 * queued. That is deliberate: a slow CPU sample must not build a backlog of stale observations
 * that all fire when it returns.
 *
 * @module @tzs/worker-runtime/watchdog-scanner
 */

import { randomUUID } from 'node:crypto'
import { THRESHOLDS } from '@tzs/core'
import type { WatchdogScanReport, WatchdogScanStats, WatchdogService } from '@tzs/core'
import type { Store } from '@tzs/orchestration-store'
import type { MonitoredWorkerProcess, ProcessInspectionResult } from './process-monitor.ts'
import type { WorkerProcessRegistry } from './worker-process-registry.ts'

/** What one assignment looked like to the scanner. */
export type WatchdogAssignmentClass =
  | 'active'
  | 'stalled'
  | 'hot'
  | 'user-active'
  | 'unreadable'
  | 'changed'

/** Per-assignment line in the scan report. */
export interface WatchdogAssignmentObservation {
  readonly assignmentId: string
  readonly ticketId: string
  readonly leaseEpoch: number
  readonly classification: WatchdogAssignmentClass
  readonly detail?: string
}

/** Full scan report; the persisted heartbeat carries the counters, this carries the evidence. */
export interface WatchdogScanReportWithObservations extends WatchdogScanReport {
  readonly assignments: readonly WatchdogAssignmentObservation[]
}

/** A scanner the Host can start and stop without knowing its internals. */
export interface WatchdogScannerPort {
  start(): void
  stop(): Promise<void>
  scanOnce(): Promise<WatchdogScanReportWithObservations>
  stats(): WatchdogScanStats
}

/** Structural probe so a test can hold a scan open without a real CPU sampler. */
export interface WorkerStallProbe {
  inspect(candidate: MonitoredWorkerProcess): Promise<ProcessInspectionResult>
}

/** Configuration for {@link WatchdogScanner}. */
export interface WatchdogScannerOptions {
  readonly store: Store
  readonly watchdog: WatchdogService
  readonly processes: WorkerProcessRegistry
  readonly detector: WorkerStallProbe
  /** Cadence between scans; defaults to 5 seconds (`§8.5`). */
  readonly intervalMs?: number
  /** A human input inside this window means "a person is active" (`§9.1.5`). */
  readonly userActiveWindowMs?: number
  /** Injectable wall clock returning epoch milliseconds. */
  readonly now?: () => number
}

const DEFAULT_SCAN_INTERVAL_MS = 5_000
const DEFAULT_USER_ACTIVE_WINDOW_MS = 2 * 60_000

interface ActiveAssignmentRow {
  readonly assignment_id: string
  readonly ticket_id: string
  readonly lease_epoch: number
  readonly started_at: string | null
  readonly ticket_value: string
}

/** Single-flight periodic scanner; construction does not start the timer. */
export class WatchdogScanner implements WatchdogScannerPort {
  private readonly intervalMs: number
  private readonly userActiveWindowMs: number
  private readonly now: () => number
  private readonly seenIdentity = new Map<string, string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight: Promise<WatchdogScanReportWithObservations> | undefined

  constructor(private readonly options: WatchdogScannerOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_SCAN_INTERVAL_MS
    this.userActiveWindowMs = options.userActiveWindowMs ?? DEFAULT_USER_ACTIVE_WINDOW_MS
    this.now = options.now ?? Date.now
  }

  /** Begin the periodic loop; the first scan starts immediately. */
  start(): void {
    if (this.timer !== undefined) return
    void this.scanOnce().catch(() => undefined)
    this.timer = setInterval(() => {
      void this.scanOnce().catch(() => undefined)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Stop the timer and wait for a scan already in flight to finish. */
  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.inFlight?.catch(() => undefined)
  }

  /** Run one scan, or record the overlap and return without observing anything. */
  scanOnce(): Promise<WatchdogScanReportWithObservations> {
    if (this.inFlight !== undefined) {
      const at = this.iso()
      this.options.watchdog.recordScanSkipped(at)
      return Promise.resolve({
        scanId: randomUUID(),
        startedAt: at,
        finishedAt: at,
        result: 'skipped',
        activeCount: 0,
        observedCount: 0,
        unreadableCount: 0,
        changedCount: 0,
        stalledCount: 0,
        findingCount: 0,
        overlapSkipped: this.options.watchdog.scanStats().overlapSkipped,
        errors: [],
        assignments: [],
      })
    }
    const startedAt = this.iso()
    const run = this.runScan(startedAt).finally(() => {
      this.inFlight = undefined
    })
    this.inFlight = run
    return run
  }

  /** The heartbeat counters the last completed scan wrote. */
  stats(): WatchdogScanStats {
    return this.options.watchdog.scanStats()
  }

  private async runScan(startedAt: string): Promise<WatchdogScanReportWithObservations> {
    const assignments: WatchdogAssignmentObservation[] = []
    const errors: string[] = []
    let findingCount = 0
    let rows: ActiveAssignmentRow[] = []
    try {
      rows = this.options.store.all<ActiveAssignmentRow>(
        `SELECT a.id AS assignment_id, a.ticket_id, a.lease_epoch, a.started_at, t.value AS ticket_value
           FROM assignment a
           JOIN ticket t ON t.id = a.ticket_id
          WHERE a.state = 'running' AND t.ended = 0
          ORDER BY a.started_at ASC, a.id ASC`,
      )
      for (const row of rows) {
        try {
          const observation = await this.observeOne(row)
          assignments.push(observation.observation)
          findingCount += observation.findingCount
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          errors.push(`${row.assignment_id}: ${detail}`)
          assignments.push({
            assignmentId: row.assignment_id,
            ticketId: row.ticket_id,
            leaseEpoch: row.lease_epoch,
            classification: 'unreadable',
            detail,
          })
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }

    const finishedAt = this.iso()
    const activeCount = rows.length
    const unreadableCount = assignments.filter(item => item.classification === 'unreadable').length
    const changedCount = assignments.filter(item => item.classification === 'changed').length
    const stalledCount = assignments.filter(item => item.classification === 'stalled').length
    const observedCount = assignments.filter(
      item => item.classification !== 'unreadable' && item.classification !== 'changed',
    ).length
    this.options.watchdog.recordScan({
      startedAt,
      finishedAt,
      activeCount,
      observedCount,
      unreadableCount,
      changedCount,
      stalledCount,
      findingCount,
      overlapSkipped: this.options.watchdog.scanStats().overlapSkipped,
      errors,
    })
    return {
      scanId: randomUUID(),
      startedAt,
      finishedAt,
      result: errors.length > 0 ? 'degraded' : 'healthy',
      activeCount,
      observedCount,
      unreadableCount,
      changedCount,
      stalledCount,
      findingCount,
      overlapSkipped: this.options.watchdog.scanStats().overlapSkipped,
      errors,
      assignments,
    }
  }

  private async observeOne(row: ActiveAssignmentRow): Promise<{
    readonly observation: WatchdogAssignmentObservation
    readonly findingCount: number
  }> {
    const base = {
      assignmentId: row.assignment_id,
      ticketId: row.ticket_id,
      leaseEpoch: row.lease_epoch,
    }
    const candidate = this.options.processes.get(row.assignment_id)
    if (candidate === undefined) {
      return {
        observation: { ...base, classification: 'unreadable', detail: 'no live process candidate' },
        findingCount: 0,
      }
    }
    if (candidate.leaseEpoch !== row.lease_epoch) {
      return {
        observation: {
          ...base,
          classification: 'changed',
          detail: `candidate lease ${String(candidate.leaseEpoch)} != assignment lease ${String(row.lease_epoch)}`,
        },
        findingCount: 0,
      }
    }
    const seen = this.seenIdentity.get(row.assignment_id)
    if (seen !== undefined && seen !== candidate.processIdentity) {
      this.seenIdentity.delete(row.assignment_id)
      return {
        observation: {
          ...base,
          classification: 'changed',
          detail: `process identity ${candidate.processIdentity} != ${seen}`,
        },
        findingCount: 0,
      }
    }
    this.seenIdentity.set(row.assignment_id, candidate.processIdentity)

    const userActive = this.isUserActive(row.ticket_id)
    if (candidate.mode === 'process') {
      const inspection = await this.options.detector.inspect({
        assignmentId: candidate.assignmentId,
        ticketId: candidate.ticketId,
        leaseEpoch: candidate.leaseEpoch,
        pid: candidate.pid ?? 0,
        lastOutputAtMs: candidate.lastActivityAtMs,
        processIdentity: candidate.processIdentity,
        ...(userActive ? { userActive } : {}),
      })
      return {
        observation: {
          ...base,
          classification: userActive ? 'user-active' : inspection.status,
          detail: `silent ${String(Math.round(inspection.silentMs))}ms`,
        },
        findingCount: inspection.findings.length,
      }
    }

    const silentMs = Math.max(0, this.now() - candidate.lastActivityAtMs)
    if (silentMs < THRESHOLDS.noProgressWarningMs) {
      return {
        observation: {
          ...base,
          classification: userActive ? 'user-active' : 'active',
          detail: `silent ${String(Math.round(silentMs))}ms`,
        },
        findingCount: 0,
      }
    }
    const findings = this.options.watchdog.observe({
      assignmentId: candidate.assignmentId,
      ticketId: candidate.ticketId,
      leaseEpoch: candidate.leaseEpoch,
      observedAt: this.iso(),
      noProgressMs: silentMs,
      processIdentity: candidate.processIdentity,
      ...(userActive ? { userActive } : {}),
    })
    return {
      observation: {
        ...base,
        classification: userActive ? 'user-active' : 'stalled',
        detail: `silent ${String(Math.round(silentMs))}ms`,
      },
      findingCount: findings.length,
    }
  }

  private isUserActive(ticketId: string): boolean {
    const row = this.options.store.one<{ at: string | null }>(
      `SELECT max(d.created_at) AS at
         FROM delivery d
         JOIN trigger tr ON tr.id = json_extract(d.value, '$.triggerId')
        WHERE d.ticket_id = ? AND tr.human = 1`,
      ticketId,
    )
    if (row?.at === null || row?.at === undefined) return false
    return this.now() - Date.parse(row.at) < this.userActiveWindowMs
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }
}
