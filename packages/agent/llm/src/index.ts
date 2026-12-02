/**
 * `@tzs/llm` — Canonical LLM provider registry, Cordis `ctx.llm` service,
 * `0o600` credential vault, 4-gate DSML recovery, unified error classifier,
 * and universal context/wire normalizers.
 * @module @tzs/llm
 */

export {
  CANONICAL_EFFORTS,
  LLM_WIRE_PROTOCOLS,
  REASONING_DIALECTS,
  type CanonicalEffort,
  type LlmCompletionResult,
  type LlmContentPart,
  type LlmFinishReason,
  type LlmImagePart,
  type LlmMessage,
  type LlmMessageRole,
  type LlmReasoningPart,
  type LlmRequest,
  type LlmRequestPurpose,
  type LlmStreamChunk,
  type LlmTextPart,
  type LlmToolCallPart,
  type LlmToolChoice,
  type LlmToolDefinition,
  type LlmToolResultPart,
  type LlmWireProtocol,
  type ModelCachingSpec,
  type ModelContextProfile,
  type ModelDescriptor,
  type ModelPricingSpec,
  type ModelQuirksSpec,
  type ModelReasoningSpec,
  type NormalizedTokenUsage,
  type ReasoningDialect,
} from './types.ts'

export {
  LlmRegistry,
  LlmRegistryError,
  LlmService,
  LlmService as LlmRuntime,
  computeModelContextProfile,
  type ContextProfileOptions,
  type ListModelsFilter,
  type LlmProviderAdapter,
  type LlmRegistryErrorCode,
  type LlmRegistryHooks,
} from './registry.ts'

export {
  LlmAdapter,
  type AdapterRegistrationHandle,
  type DirectoryRegistrationHandle,
  type PreparedAdapterCall,
  type PreparedLlmCall,
} from './protocol/runtime.ts'

export {
  createProviderLlmAdapter,
  projectCanonicalMessage,
  resolveDualSourceModelSelection,
  type DualSourceSelectionHost,
  type ResolvedDualSourceSelection,
} from './bridge.ts'

export {
  estimateUsageCostUsd,
  normalizeMessagesForModel,
  normalizeReasoningEffort,
  normalizeToolChoiceForModel,
  normalizeUsage,
  resolveLowestEnabledEffort,
  type NormalizedReasoningResult,
  type NormalizedToolConfig,
  type RawTokenUsage,
} from './normalizers.ts'

export {
  DsmlStreamBuffer,
  type DsmlEmitEvent,
  type DsmlStreamBufferOptions,
} from './dsml.ts'

export {
  classifyLlmError,
  type LlmErrorDisposition,
  type LlmErrorInput,
  type LlmErrorKind,
} from './errors.ts'

export {
  CredentialVault,
  CredentialVaultError,
  redactCredentialDiagnostics,
  validateAccountId,
  type CredentialVaultBackup,
  type CredentialVaultDiagnostics,
  type CredentialVaultErrorCode,
  type CredentialVaultOptions,
  type DismissedAccountEntry,
  type DismissedLedger,
  type EncryptedCredentialVaultBackup,
  type ImportBackupResult,
  type RedactedCredentialSummary,
  type SaveCredentialInput,
  type StoredCredential,
} from './vault.ts'

export {
  BoundedMap,
  extractSessionId,
  isEnoent,
  sleepWithSignal,
  synthesizeStreamFromComplete,
  type HealthReporter,
  type LlmPoolStatusSummary,
} from './utils.ts'

export { LlmService as default } from './registry.ts'

// API-key admission the ecosystem's adapter packages import from this package.
export {
  assertUsableApiKey,
  normalizeApiKey,
  type ApiKeyCheck,
  type ApiKeyRejection,
} from './api-key.ts'

// Additive DSH event-sourced LLM protocol vocabulary, message builders & stream assemblers
export * from './protocol/brand.ts'
export type * from './protocol/types.ts'
export * from './protocol/attribution.ts'
export * from './protocol/error.ts'
export * from './protocol/llm-error.ts'
export * from './protocol/content.ts'
export * from './protocol/assistant-stream.ts'
export type * from './protocol/message.ts'
export {
  CONTEXT_SUMMARY_MAX_CHARS,
  boundContextSummary,
  createAssistantMessage,
  createDeveloperMessage,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  freezeMessage,
} from './protocol/message.ts'
export * from './protocol/retry-policy.ts'
export { normalizeLlmFailure } from './protocol/adapter-failure.ts'
export { BlockAssembler } from './protocol/assembler.ts'
export { callConfigEquals, isAgentLoopRequest, markAgentLoopRequest } from './protocol/call-config.ts'
export type { ConfigureCall, LlmCallConfig, LlmCallConfigAdapterDefaults, LlmCallControls } from './protocol/call-config.ts'
