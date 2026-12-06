/**
 * Public surface of the wire contract package: error table and envelope, request
 * schemas, response types, and the value rules both sides apply.
 * @module @tzs/contracts
 */

export {
  ApiError,
  ERROR_CODES,
  ERROR_TABLE,
  invalidParams,
  type ErrorCode,
  type ErrorDescriptor,
  type ErrorEnvelope,
  type RetryAdvice,
} from './errors.ts'

export { V03_ERROR_CODES, type V03ErrorCode, type V03ErrorId } from './v03-errors.ts'
export * from './v03-ports.ts'
export * from './delivery.ts'

export {
  DECIDE_ACTIONS,
  FINDING_STATUSES,
  FindingListQuery,
  InterventionDecideRequest,
  MemorySearchQuery,
  PluginInstallRequest,
  STAGE_FILTERS,
  TicketDecideRequest,
  TicketInputRequest,
  TicketListQuery,
  TicketStopRequest,
  TRIGRAM_MIN_LENGTH,
  TriggerRequest,
  parseRequest,
  resolveSearchQuery,
  type DecideAction,
  type FindingListQuery as FindingListQueryValue,
  type MemorySearchQuery as MemorySearchQueryValue,
  type PluginInstallRequest as PluginInstallRequestValue,
  type StageFilter,
  type TicketDecideRequest as TicketDecideRequestValue,
  type TicketInputRequest as TicketInputRequestValue,
  type TicketListQuery as TicketListQueryValue,
  type TicketStopRequest as TicketStopRequestValue,
  type TriggerRequest as TriggerRequestValue,
} from './api.ts'

export type {
  ApiFailure,
  AssignmentView,
  DecisionView,
  FindingView,
  HealthResponse,
  InputView,
  InterventionDecideResponse,
  MandateView,
  MemoryHit,
  Page,
  PluginInstallResponse,
  StateResponse,
  TicketDecideResponse,
  TicketDetail,
  TicketInputResponse,
  TicketModelSnapshotView,
  TicketStageView,
  TicketStopResponse,
  TicketSummary,
  TriggerResponse,
} from './responses.ts'

export { nextCursor } from './responses.ts'

export {
  COST_DISPLAY_DIGITS,
  COST_STORED_DIGITS,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  addDays,
  assertTokenCount,
  decodeCursor,
  encodeCursor,
  estimateCost,
  formatCost,
  launchEffectKey,
  newId,
  normalizeText,
  resolvePageLimit,
  roundCostDisplay,
  roundCostStorage,
  roundHalfUp,
  toUtcInstant,
  triggerDedupeKey,
  utcNow,
  workerSessionId,
  type PageCursor,
} from './values.ts'

export {
  AssignmentRecord,
  DeliveryRecord,
  DispositionRecord,
  EffectRecord,
  FindingRecord,
  InterventionRecord,
  MandateRecord,
  OutboxRecord,
  RECORD_SCHEMAS,
  RecordError,
  ReportRecord,
  ResidualRecord,
  TicketRecord,
  TriggerRecord,
  parseRecord,
  type ActorRef,
  type AssignmentRecord as AssignmentRecordValue,
  type ChannelRef,
  type DeliveryRecord as DeliveryRecordValue,
  type DispositionRecord as DispositionRecordValue,
  type EffectRecord as EffectRecordValue,
  type FindingRecord as FindingRecordValue,
  type InterventionRecord as InterventionRecordValue,
  type MandateRecord as MandateRecordValue,
  type OutboxRecord as OutboxRecordValue,
  type ResidualRecord as ResidualRecordValue,
  type TicketRecord as TicketRecordValue,
  type TriggerRecord as TriggerRecordValue,
} from './records.ts'

export { selectMany, selectOne, valueColumn } from './persistence.ts'

export type { DirectActor, DirectGoal, DirectGoalPlanTodoCard, DirectGoalPlanTodoSnapshot, DirectPlan, DirectPlanApproval, DirectPlanStep, DirectTodo, GoalStatus, PlanStatus, TodoCompletion, DirectPlanDecision, DirectPlanDecisionRequest } from './direct-goal-plan-todo.ts'
