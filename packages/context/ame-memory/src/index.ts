/**
 * Public surface of `@tzs/ame-memory` — the AME cross-session memory engine (`§7.1`,
 * `§7.4`, `§7.7`, `§8.9`, `§12.1` Sample E, `09-context-and-memory.md` §3).
 * @module @tzs/ame-memory
 */

export {
  AME_SCHEMA_VERSION,
  AmeMemoryStore,
  MemoryDatabaseVersionError,
  type AmeMemoryStoreOptions,
  type ListEpisodesOptions,
  type ListMemoriesOptions,
  type MemoryStoreStats,
  type MemoryTimelineChange,
  type MemoryTimelinePoint,
} from './store.ts'

export {
  EPISODE_OUTCOMES,
  EpisodeInputSchema,
  EvidenceRefSchema,
  MAX_EXCERPT_LENGTH,
  MEMORY_ENTRY_SELECT,
  MEMORY_OP_TYPES,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MemoryCandidateSchema,
  applyMemoryOperation,
  archiveMemoryEntry,
  buildFtsContent,
  parseEvidenceRefsJson,
  parseMemoryCandidate,
  parseSnapshotJson,
  rollbackMemoryEntry,
  rowToMemoryEntry,
  rowToMemoryOperation,
  syncMemoryFts,
  type ArchiveOperationInput,
  type ConflictOperationInput,
  type CreateOperationInput,
  type Episode,
  type EpisodeInput,
  type EpisodeOutcome,
  type EvidenceRef,
  type MemoryCandidate,
  type MemoryDb,
  type MemoryEntry,
  type MemoryEntryRow,
  type MemoryOpType,
  type MemoryOperation,
  type MemoryOperationInput,
  type MemoryOperationRow,
  type MemorySnapshot,
  type MemoryStats,
  type MemoryStatus,
  type MemoryType,
  type OperationResult,
  type ResolveOperationInput,
  type RollbackOperationInput,
  type SqlParam,
  type UpdateOperationInput,
} from './operations.ts'

export {
  buildFtsTrigramQuery,
  buildLikePattern,
  createMemorySearchHandler,
  searchMemory,
  searchMemoryWithDiagnostics,
  type MemorySearchDiagnostics,
  type MemorySearchEngine,
  type MemorySearchHandlerFn,
  type MemorySearchHandlerInput,
  type MemorySearchItem,
  type MemorySearchParams,
  type MemorySearchResponse,
  type MemorySearchable,
} from './search.ts'

export {
  defaultTokenEstimator,
  formatContextSnippet,
  selectForContext,
  type ContextMemorySnippet,
  type SelectForContextOptions,
} from './inject.ts'

export {
  ConsolidatePayloadSchema,
  createConsolidateEffectHandler,
  runConsolidationTask,
  type ConsolidateHandlerOptions,
  type ConsolidatePayload,
  type ConsolidateResult,
  type EpisodeCandidateExtractor,
} from './consolidate.ts'

export {
  DAY_MS,
  DEFAULT_ACCESS_WEIGHT,
  DEFAULT_DECAY_THRESHOLD,
  DEFAULT_HALF_LIFE_MS,
  DEFAULT_RECENT_PROTECTION_MS,
  computeDecayScore,
  isDecayEligible,
  isWithinRecentProtection,
  lastActivityMs,
  pinMemoryEntry,
  recomputeDecayScores,
  recordMemoryAccessBatch,
  resolveDecayPolicy,
  type DecayScoringOptions,
  type RecomputeDecayOptions,
  type RecomputeDecayResult,
} from './decay.ts'

export {
  MemoryConsolidationConflictError,
  consolidateDecayedMemories,
  defaultConsolidationSummary,
  unconsolidateMemoryEntry,
  type ConsolidateDecayedOptions,
  type ConsolidationSummary,
  type MemorySummarizer,
  type UnconsolidateResult,
} from './consolidation-engine.ts'

export type { MemoryConsolidationResult, MemoryDecayPolicy } from '@tzs/contracts'

export {
  MEMORY_TOOL_NAMES,
  createMemoryTools,
  type MemoryInspectResult,
  type MemoryToolDefinition,
  type MemoryToolName,
  type MemoryTools,
} from './tools.ts'
