/**
 * `@tzs/telemetry` — local-only telemetry collector, redacted JSONL audit sink,
 * chronological trace chain inspector, and `§7.7` data retention policy engine.
 * @module @tzs/telemetry
 */

export {
  DEFAULT_MAX_LATENCY_SAMPLES,
  TelemetryCollector,
  TelemetryError,
  effectsFailureRate,
  snapshotEffectsFromStore,
  type EffectsCountsInput,
  type EffectsTelemetrySnapshot,
  type HttpLatencySnapshot,
  type HttpLatencySummary,
  type RecordTokensInput,
  type RouteHttpLatencySummary,
  type TelemetryCollectorOptions,
  type TelemetrySnapshot,
  type TokenUsageSummary,
} from './collector.ts'

export {
  DEFAULT_LOG_RETENTION_DAYS,
  JsonlAuditSink,
  type AuditLogEntry,
  type AuditWriteResult,
  type JsonlAuditSinkOptions,
  type PruneLogsResult,
} from './audit-log.ts'

export {
  inspectTraceChain,
  type RedactedTraceEvent,
  type TraceChainInspection,
} from './trace.ts'

export {
  DEFAULT_FINDING_RETENTION_DAYS,
  DEFAULT_OUTBOX_RETENTION_DAYS,
  DEFAULT_TICKET_RETENTION_DAYS,
  applyRetentionPolicy,
  type ArchiveDocument,
  type ArchivedFindingBundle,
  type ArchivedTicketBundle,
  type RetentionPolicyOptions,
  type RetentionPolicyResult,
} from './retention.ts'
