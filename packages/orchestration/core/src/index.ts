/**
 * The rule engine's public surface.
 *
 * Everything here is a pure function of its arguments: no clock, no store, no network. That
 * is what makes the decisions reproducible in a test and replayable after a restart, and it
 * keeps the rules reviewable against `§9` one table at a time.
 * @module @tzs/core
 */

export {
  ADMISSION_OPTIONS,
  admit,
  type Admission,
  type AdmissionInput,
  type AdmissionResult,
} from './admission.ts'

export {
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  backoffWindowMs,
  effectAvailableAt,
  effectDelayMs,
} from './backoff.ts'

export {
  calibrate,
  allocate,
  type Allocation,
  type ContextCategory,
  type Grant,
} from './context.ts'

export {
  checkBudget,
  priceRun,
  storableCost,
  type BudgetCheck,
  type BudgetRefusal,
  type RunCost,
  type TokenUsage,
} from './cost.ts'

export {
  COST_PRECISION,
  PAGE_LIMITS,
  THRESHOLDS,
  refuseWorker,
  type CapacityRefusal,
  type WorkerLoad,
} from './limits.ts'

export {
  EffectQueue,
  type ClaimedEffect,
  type EffectHandler,
  type EffectHandlers,
  type EffectQueueOptions,
  type EffectStats,
  type EffectTask,
} from './effects.ts'
export {
  Engine,
  type CommandContext,
  type DecisionInput,
  type Disposition,
  type EngineForExecutor,
  type EngineForPeople,
  type EngineForSources,
  type EnginePorts,
  type InterventionDecideOptions,
  type InterventionDecision,
  type TicketDecision,
  type TriggerInput,
} from './engine.ts'

export { readDeliveryContract } from './delivery-acceptance.ts'

export {
  type AssignmentSignal,
  type AssignmentSnapshot,
  type Executor,
  type RepeatedActivitySample,
  type ReportPayload,
  type TurnArtifactRef,
} from './executor.ts'

export {
  HealthBoard,
  sanitizeHealthDetail,
  type HealthBoardOptions,
  type HealthCheck,
  type HealthCheckStatus,
  type HealthStatus,
} from './health.ts'

export {
  OutboxService,
  type OutboxEnqueueOptions,
  type OutboxReconcileResult,
  type OutboxRequeueOptions,
  type OutboxSendResult,
  type OutboxServiceOptions,
  type OutboxTransport,
} from './outbox.ts'

export {
  DEFAULT_PASS_INTERVAL_MS,
  Passes,
  type PassEvaluator,
  type PassesOptions,
} from './passes.ts'

export {
  IDEMPOTENCY_WINDOW_DAYS,
  canonicalJson,
  pruneIdempotency,
  recall,
  remember,
  requestHash,
  type Recall,
} from './idempotency.ts'

export { noticeReason, type NoticeInput, type NoticeReason } from './notify.ts'

export {
  ASSIGNMENT,
  DELIVERY,
  EFFECT,
  FINDING,
  INTERVENTION,
  IllegalTransitionError,
  MACHINES,
  OUTBOX,
  TICKET,
  TRIGGER,
  advance,
  assertTransition,
  isTerminal,
  type Edge,
  type Machine,
  type MachineId,
  type Refusal,
  type RefusalReason,
  type Step,
} from './machines.ts'

export {
  LAYERS,
  adjudicate,
  trimSurface,
  type LayerRules,
  type PermissionDecision,
  type PermissionLayers,
  type ToolSurface,
  type Verdict,
} from './permissions.ts'

export {
  Queries,
  type QueryOptions,
  type RuntimeStateResponse,
  type TraceEvent,
} from './queries.ts'

export {
  recover,
  recoveryOrder,
  type RecoveryAction,
} from './recovery.ts'

export {
  assertCommand,
  objection,
  type CommandFacts,
  type Principal,
} from './decider.ts'

export {
  STOP_WINDOW_MS,
  converged,
  residualsFrom,
  type ReapOutcome,
  type Residual,
} from './residual.ts'

export {
  helperRoute,
  routerRoute,
  workerRoute,
  type Route,
  type RouteCandidate,
  type RouteDecision,
  type RouteInputs,
} from './routing.ts'

export {
  canRetry,
  latestAssignment,
  latestReport,
  ticketStage,
  waitsForPerson,
  type InputMarker,
  type TicketStage,
} from './stage.ts'

export {
  fingerprintOf,
  observe,
  severityRank,
  stallReached,
  type FindingObservation,
  type FindingSnapshot,
  type ObservationOutcome,
  type Sample,
  type WatchedKind,
} from './stall.ts'

export { WorkerSlots, type SlotOutcome, type SlotRequest, type WorkerSlotSnapshot } from './slots.ts'

export {
  MAX_DESTRUCTIVE_ATTEMPTS,
  REQUEST_STATUS_AT,
  escalate,
  exhaustedStatus,
  type Escalation,
  type EscalationInput,
} from './watchdog.ts'

export {
  WatchdogService,
  type HeartbeatStatus,
  type InterventionReceipt,
  type InterventionRequestOptions,
  type MarkProgressOptions,
  type Watchdog,
  type WatchdogHeartbeat,
  type WatchdogScanRecord,
  type WatchdogScanReport,
  type WatchdogScanResult,
  type WatchdogScanStats,
  type WatchdogServiceOptions,
} from './watchdog-service.ts'
