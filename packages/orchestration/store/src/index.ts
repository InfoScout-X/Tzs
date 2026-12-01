import { ENUMS } from './schema.ts'

export {
  SCHEMA_VERSION,
  OLDEST_SCHEMA,
  ENUMS,
  checkIn,
  normalizeDdl,
  DDL,
  TABLES,
  INDEXES,
  type EnumValues,
} from './schema.ts'

/**
 * Vocabulary types for the rules that read them. Named individually because a rule that says
 * `AcceptMode` should not reach through `ENUMS['acceptMode'][number]` at every signature.
 */
export type AdmissionCell = (typeof ENUMS)['admissionCell'][number]
export type AcceptMode = (typeof ENUMS)['acceptMode'][number]
export type Strength = (typeof ENUMS)['strength'][number]
export type InterventionAction = (typeof ENUMS)['interventionAction'][number]
export type FindingStatus = (typeof ENUMS)['findingStatus'][number]
export type Severity = (typeof ENUMS)['severity'][number]
export type TicketOutcome = (typeof ENUMS)['ticketOutcome'][number]
export type TicketEndBy = (typeof ENUMS)['ticketEndBy'][number]
export type ReportState = (typeof ENUMS)['reportState'][number]
export type AssignmentState = (typeof ENUMS)['assignmentState'][number]
export type DeliveryState = (typeof ENUMS)['deliveryState'][number]
export type EffectKind = (typeof ENUMS)['effectKind'][number]
export type EffectState = (typeof ENUMS)['effectState'][number]
export type OutboxStatus = (typeof ENUMS)['outboxStatus'][number]
export type FindingKind = (typeof ENUMS)['findingKind'][number]
export type TriggerStatus = (typeof ENUMS)['triggerStatus'][number]
export type DecisionKind = (typeof ENUMS)['decisionKind'][number]
export type InterventionState = (typeof ENUMS)['interventionState'][number]
export { Store, KV, DatabaseVersionError, readSchemaVersion, type MigrationRecord, type SqlValue } from './store.ts'
export {
  lockDirectory,
  lockHeldBySomeone,
  DirectoryLockedError,
  LOCK_FILE,
  DEFAULT_STALE_MS,
  DEFAULT_WAIT_MS,
  type DirectoryLock,
  type LockOptions,
} from './lock.ts'
export {
  snapshotDatabase,
  restoreSnapshot,
  reconcileRollback,
  SnapshotError,
  DATABASE_FILE,
  RECONCILE_TABLES,
  type ReconcileCounts,
  type ReconcileExport,
  type ReconcileOptions,
  type ReconcileRecord,
  type ReconcileResult,
  type ReconcileScalar,
  type ReconcileTable,
  type RestoreOptions,
  type RestoreResult,
  type SnapshotOptions,
  type SnapshotResult,
} from './snapshot.ts'
export { openStateDirectory, needsMigration, type OpenedState, type StateOptions } from './state.ts'
