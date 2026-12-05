/**
 * In-process Executor port and read-only assignment snapshot contract (`§8.12`).
 *
 * The Executor only queues or runs worker turns and reports lifecycle facts back through
 * `EngineForExecutor`; it never writes to orchestration tables directly. `AssignmentSnapshot`
 * is the read-only view handed to `Watchdog.observe`.
 * @module @tzs/core/executor
 */

import type { AssignmentRecordValue, DeliveryReportPayload } from '@tzs/contracts'
import type { FindingKind, Severity } from '@tzs/orchestration-store'

/** Artifact reference produced by a worker turn (`§8.3`, `§8.12`). */
export interface TurnArtifactRef {
  /** Artifact category (for example `diff`, `log`, `pr`). */
  readonly kind: string
  /** Stable URI or reference path. */
  readonly uri: string
}

/** Optional structured payload accompanying a worker turn report (`§8.12`). */
export interface ReportPayload {
  readonly delivery?: DeliveryReportPayload
  /** Human-readable English summary of what the turn accomplished or why it paused. */
  readonly summary?: string
  /** Verifiable artifacts produced during the turn. */
  readonly artifacts?: readonly TurnArtifactRef[]
  /** Additional structured metadata (exit codes, error codes, diagnostics). */
  readonly detail?: Readonly<Record<string, unknown>>
}

/**
 * Executor port (`§8.12`).
 *
 * Implementations launch worker sessions, steer or deliver inputs, and request stop/cleanup
 * without mutating domain state directly.
 */
export interface Executor {
  /** Launch or enqueue execution for an assignment. */
  start(assignment: AssignmentRecordValue): void | Promise<void>
  /** Deliver a queued input to the active worker for `ticketId`. */
  deliver(ticketId: string, inputId: string): void | Promise<void>
  /** Stop the active worker and drain background resources for `ticketId`. */
  stop(ticketId: string): void | Promise<void>
}

/** Repeated identical activity observed inside a sliding window (`§9.4`). */
export interface RepeatedActivitySample {
  /** Number of matching occurrences inside `windowMs`. */
  readonly count: number
  /** Elapsed span in milliseconds covering those occurrences. */
  readonly windowMs: number
  /** Verifiable evidence reference (for example `session:worker-1/seq-12`). */
  readonly evidence?: string
}

/** Direct anomaly signal observed on an assignment (`§7.1`, `§9.4`). */
export interface AssignmentSignal {
  /** Finding classification from `§7.1`. */
  readonly kind: FindingKind
  /** Optional severity override; defaults to a kind-appropriate level. */
  readonly severity?: Severity
  /** Verifiable evidence reference or structured record. */
  readonly evidence: string | Readonly<Record<string, unknown>>
}

/**
 * Read-only snapshot of one assignment supplied to `Watchdog.observe` (`§8.12`, `§9.1.5`).
 *
 * Carries only facts observed from outside the domain writer so the Watchdog can evaluate
 * stall thresholds and lease epochs without touching `ticket` or `assignment` tables.
 */
export interface AssignmentSnapshot {
  /** Assignment identifier being observed. */
  readonly assignmentId: string
  /** Owning ticket identifier. */
  readonly ticketId: string
  /** Current lease epoch of the assignment (`§9.1.5`). */
  readonly leaseEpoch: number
  /** Observation instant in ISO 8601 UTC; defaults to the Watchdog clock. */
  readonly observedAt?: string
  /** Whether a person is actively working on the ticket (`§9.1.5`: observe only, never intervene). */
  readonly userActive?: boolean
  /** Process identity observed with this snapshot (`pid@start`); an intervention must re-check it. */
  readonly processIdentity?: string
  /** Whether the grace period since the previous intervention elapsed without progress. */
  readonly graceElapsed?: boolean
  /** Milliseconds elapsed since the last worker heartbeat (`no_heartbeat`). */
  readonly noHeartbeatMs?: number
  /** Milliseconds elapsed since the last verifiable business progress (`no_progress`). */
  readonly noProgressMs?: number
  /** Repeated identical tool call telemetry (`repeated_tool`). */
  readonly repeatedTool?: RepeatedActivitySample
  /** Repeated identical error telemetry (`repeated_error`). */
  readonly repeatedError?: RepeatedActivitySample
  /** Immediate anomaly signals (`orphaned_tree`, `budget_exceeded`, `scope_deviation`, `restart_inconsistent`, etc.). */
  readonly signals?: readonly AssignmentSignal[]
  /** When `false`, CPU/process sampling was unreadable and must be treated as hot (`§11.6`). */
  readonly cpuSampleReadable?: boolean
  /** Optional trace identifier propagated to audit events (`§7.8`). */
  readonly traceId?: string
}
