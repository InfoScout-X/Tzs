/**
 * Public surface of `@tzs/context-forge` (ContextForge V2).
 *
 * Implements M1 Selection Ledger, M2 Budget Planner, M3 Multi-Source Ranker,
 * M5 Snapshot Validator, M6 Evaluation, M7 Token Calibration, and the end-to-end
 * `buildContext()` pipeline (`§9.3` step 1, `09 §2`). M4 structured memory is owned
 * by `@tzs/ame-memory` per `09 §1`.
 * @module @tzs/context-forge
 */

export {
  BUDGET_CATEGORIES,
  CANDIDATE_SOURCES,
  CONTENT_PROFILES,
  ContextForgeError,
  DROP_REASONS,
  resolveCandidateCategory,
  type BudgetCategory,
  type CandidateSource,
  type ContentProfile,
  type ContextCandidate,
  type ContextForgeErrorCode,
  type DropReason,
} from './types.ts'

export {
  createDefaultCategoryRules,
  planBudget,
  type BudgetPlan,
  type BudgetPlanInput,
  type CategoryBudgetRule,
  type CategoryGrant,
} from './budget.ts'

export {
  HEURISTIC_CHARS_PER_TOKEN,
  TokenCalibrator,
  detectContentProfile,
  estimateRawTokens,
  type CalibratedEstimate,
  type CalibrationSample,
  type ProfileCalibrationStats,
  type RecordCalibrationInput,
  type TokenCalibratorOptions,
} from './calibration.ts'

export {
  DEFAULT_RANKER_WEIGHTS,
  DEFAULT_RECENCY_HALF_LIFE_MS,
  DEFAULT_SOURCE_WEIGHTS,
  computeDedupeKey,
  deduplicateRanked,
  rankCandidates,
  validateCandidate,
  type DeduplicationResult,
  type DuplicateCandidate,
  type RankOptions,
  type RankedCandidate,
  type RankerWeights,
  type ScoreBreakdown,
  type ScoreFactors,
} from './ranker.ts'

export {
  EMPTY_BUILD_NOTE,
  SELECTION_LEDGER_DDL,
  SelectionLedger,
  type DroppedCandidateRecord,
  type LedgerCandidateRecord,
  type LedgerQueryOptions,
  type SelectionLedgerEntry,
  type SelectionLedgerOptions,
  type SelectionLedgerReplay,
} from './ledger.ts'

export {
  CompactionSnapshotSchema,
  EvidenceRefSchema,
  SNAPSHOT_SCHEMA_VERSION,
  StructuredEvidenceRefSchema,
  assertValidSnapshot,
  validateSnapshot,
  type CompactionSnapshot,
  type EvidenceRef,
  type SnapshotValidationResult,
} from './validator.ts'

export {
  buildContext,
  type BuildContextInput,
  type BuildContextResult,
  type ContextBuildConfig,
  type SelectedCandidate,
} from './pipeline.ts'

export {
  compareStrategies,
  evaluateStrategy,
  type CaseComparison,
  type CompareStrategiesInput,
  type EvaluateStrategyOptions,
  type EvaluationReport,
  type GoldenCase,
  type NamedStrategy,
  type StrategyCaseMetrics,
  type StrategyDiff,
  type StrategySummary,
} from './evaluation.ts'

export {
  OVERFLOW_CHUNK_FRACTION,
  OVERFLOW_MAX_ROUNDS,
  OVERFLOW_TARGET_FRACTION,
  buildContextForModel,
  compactForOverflow,
  createCompactionSnapshotPolicy,
  estimateMessageTokens,
  estimateMessagesTokens,
  planModelContextBudget,
  recordModelUsage,
  scaleCategoryRulesForBudget,
  type BuildContextForModelInput,
  type BuildContextForModelResult,
  type ModelBudgetOptions,
  type ModelContextBudgetPlan,
  type OverflowCompactionInput,
  type OverflowCompactionResult,
  type OverflowCompactionStatus,
  type OverflowRejectedSnapshot,
  type OverflowSummarizer,
  type OverflowSummarizerRequest,
  type RecordModelUsageInput,
  type RecordModelUsageResult,
  type UsageSkipReason,
} from './model-compat.ts'
