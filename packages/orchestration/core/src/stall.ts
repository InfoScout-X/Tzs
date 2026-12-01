import type { FindingKind, FindingStatus, Severity } from '@tzs/orchestration-store'
import { THRESHOLDS } from './limits.ts'

/**
 * The conditions `§9.4` gives a threshold.
 *
 * The other kinds (`budget_exceeded`, `scope_deviation`, `orphaned_tree`, `restart_inconsistent`)
 * are recorded the moment their producer sees them: there is no window to wait out, so judging
 * them here would invent a second rule for something already decidable.
 */
export type WatchedKind = 'no_heartbeat' | 'no_progress' | 'repeated_error' | 'repeated_tool'

/** One look at a running assignment, reduced to the numbers `§9.4` compares. */
export interface Sample {
  readonly kind: WatchedKind
  /** How long since the last sign of life this kind measures, in milliseconds. */
  readonly sinceMs: number
  /** Occurrences inside {@link THRESHOLDS.repeatedToolWindowMs}; only the counting kinds read it. */
  readonly count?: number
}

/**
 * Whether this sample is a stall yet.
 *
 * A heartbeat is activity, not progress (`§3` item 8): `no_progress` measures the last piece of
 * evidence a person could check, and streaming tokens do not reset it. The two counting kinds
 * need both enough occurrences and that they happened inside the window — five of the same tool
 * call spread over an hour is a slow ticket, not a loop.
 */
export function stallReached(sample: Sample): boolean {
  if (!Number.isFinite(sample.sinceMs) || sample.sinceMs < 0) {
    throw new RangeError(`sinceMs must be a non-negative finite number; got ${String(sample.sinceMs)}`)
  }
  switch (sample.kind) {
    case 'no_heartbeat':
      return sample.sinceMs >= THRESHOLDS.noHeartbeatWarningMs
    case 'no_progress':
      return sample.sinceMs >= THRESHOLDS.noProgressWarningMs
    case 'repeated_error':
    case 'repeated_tool': {
      const count = sample.count
      if (count === undefined) {
        throw new RangeError(`${sample.kind} needs a count; got none`)
      }
      if (!Number.isInteger(count) || count < 0) {
        throw new RangeError(`${sample.kind} count must be a non-negative integer; got ${String(count)}`)
      }
      return count >= THRESHOLDS.repeatedToolCount && sample.sinceMs <= THRESHOLDS.repeatedToolWindowMs
    }
    default:
      // Unreachable through the type, reachable through JSON from a store row.
      throw new RangeError(`no threshold is defined for the stall kind ${String(sample.kind)}`)
  }
}

/**
 * One thing the Watchdog saw, before it becomes a Finding.
 *
 * `evidence` is a reference the reader can follow (`artifact:…`, `session:…/seq-12`), not a
 * paraphrase: a Finding whose evidence is prose cannot be re-checked when it is reopened.
 */
export interface FindingObservation {
  readonly kind: FindingKind
  readonly assignmentId: string
  readonly leaseEpoch: number
  readonly severity: Severity
  readonly evidence: string
  readonly at: string
}

/** A Finding as it stands, in the shape `§7.12` records it. */
export interface FindingSnapshot {
  /** `(kind, assignmentId)`: the same symptom on the same attempt is the same finding. */
  readonly fingerprint: string
  readonly kind: FindingKind
  readonly assignmentId: string
  readonly leaseEpoch: number
  readonly severity: Severity
  readonly status: FindingStatus
  readonly statusRevision: number
  readonly occurrenceCount: number
  readonly firstObservedAt: string
  readonly lastObservedAt: string
  readonly evidence: readonly string[]
}

export type ObservationOutcome =
  | { readonly action: 'opened'; readonly finding: FindingSnapshot }
  | { readonly action: 'repeated'; readonly finding: FindingSnapshot }
  | {
      readonly action: 'superseded'
      readonly stale: FindingSnapshot
      readonly finding: FindingSnapshot
    }

/**
 * The identity of a finding.
 *
 * The lease epoch is deliberately absent: `§9.1.5` says a new epoch must open a new Finding and
 * retire the old one, which only works if the fingerprint survives the epoch change and the
 * comparison happens on the column. Folding the epoch in would leave the old finding looking
 * live forever, because nothing would ever be observed under its fingerprint again.
 */
export function fingerprintOf(kind: FindingKind, assignmentId: string): string {
  return `${kind}:${assignmentId}`
}

function withEvidence(evidence: readonly string[], addition: string): readonly string[] {
  // Repeated reports of one condition name the same evidence each time; repeating it in the
  // list would make the finding look like it has more support than it does.
  return evidence.includes(addition) ? evidence : [...evidence, addition]
}

/**
 * Fold a new observation into the finding it belongs to.
 *
 * Three outcomes, and the difference between the last two is the whole point: the same lease
 * epoch means the condition is still the same one and only its count moved; a different epoch
 * means the attempt it described is over, so the old finding is retired as `stale` and a new one
 * opens. Silently counting across attempts would let a ticket that fails every retry look like
 * one long incident.
 */
export function observe(
  previous: FindingSnapshot | undefined,
  observation: FindingObservation,
): ObservationOutcome {
  if (!Number.isInteger(observation.leaseEpoch) || observation.leaseEpoch < 0) {
    throw new RangeError(
      `leaseEpoch must be a non-negative integer; got ${String(observation.leaseEpoch)}`,
    )
  }
  const fingerprint = fingerprintOf(observation.kind, observation.assignmentId)
  const opened: FindingSnapshot = {
    fingerprint,
    kind: observation.kind,
    assignmentId: observation.assignmentId,
    leaseEpoch: observation.leaseEpoch,
    severity: observation.severity,
    status: 'open',
    statusRevision: 1,
    occurrenceCount: 1,
    firstObservedAt: observation.at,
    lastObservedAt: observation.at,
    evidence: [observation.evidence],
  }
  if (previous === undefined) return { action: 'opened', finding: opened }
  if (previous.fingerprint !== fingerprint) {
    throw new Error(
      `observation ${fingerprint} was folded into the finding ${previous.fingerprint}; the caller resolved the wrong row`,
    )
  }
  if (previous.leaseEpoch !== observation.leaseEpoch) {
    return {
      action: 'superseded',
      // `§10.8` allows `open → stale`; a finding already closed keeps the status it earned.
      stale:
        previous.status === 'open' || previous.status === 'acknowledged' || previous.status === 'mitigating'
          ? { ...previous, status: 'stale', statusRevision: previous.statusRevision + 1 }
          : previous,
      finding: opened,
    }
  }
  return {
    action: 'repeated',
    finding: {
      ...previous,
      // A repeated sighting can be more severe than the first (a warning that has now gone on
      // long enough to matter), but never less: a finding is not downgraded by re-observing it.
      severity: severityRank(observation.severity) > severityRank(previous.severity)
        ? observation.severity
        : previous.severity,
      statusRevision: previous.statusRevision + 1,
      occurrenceCount: previous.occurrenceCount + 1,
      lastObservedAt: observation.at,
      evidence: withEvidence(previous.evidence, observation.evidence),
    },
  }
}

/** `§7.1` orders severity; comparing ranks keeps that order in one place. */
export function severityRank(severity: Severity): number {
  switch (severity) {
    case 'info':
      return 0
    case 'warning':
      return 1
    case 'critical':
      return 2
    default:
      throw new RangeError(`unknown severity ${String(severity)}`)
  }
}
