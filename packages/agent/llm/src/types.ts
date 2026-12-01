/**
 * Canonical types for `@tzs/llm`: wire protocols, reasoning efforts & dialects,
 * model descriptors, computed context profiles, normalized messages, tool
 * contracts, streaming chunks, and normalized token usage.
 * @module @tzs/llm/types
 */

/** Supported LLM wire protocol families across all provider adapters. */
export const LLM_WIRE_PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'messages-v1',
  'qoder-sse',
  'trae-solo',
] as const

/** One of the supported LLM wire protocols. */
export type LlmWireProtocol = (typeof LLM_WIRE_PROTOCOLS)[number]

/** Canonical reasoning effort levels ordered from disabled to maximum. */
export const CANONICAL_EFFORTS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

/** Canonical reasoning effort level understood across every adapter. */
export type CanonicalEffort = (typeof CANONICAL_EFFORTS)[number]

/** Supported wire serialization dialects for reasoning configuration. */
export const REASONING_DIALECTS = [
  'none',
  'reasoning_effort',
  'output_config',
  'reasoning_object',
  'token_ladder',
  'qoder_effort',
  'trae_effort',
] as const

/** Reasoning parameter wire dialect used by a model or gateway. */
export type ReasoningDialect = (typeof REASONING_DIALECTS)[number]

/** Re-export DSH event-sourced LLM protocol types (including unified `LlmRequestPurpose`). */
import type { LlmRequestPurpose } from './protocol/types.ts'
export * from './protocol/types.ts'

/** Model reasoning capability and wire encoding specification. */
export interface ModelReasoningSpec {
  /** Whether the model exposes reasoning / thinking controls. */
  readonly supported: boolean
  /** Whether reasoning can be disabled (`false` for always-thinking models). */
  readonly canDisable: boolean
  /** Supported canonical effort levels for this model. */
  readonly efforts: readonly CanonicalEffort[]
  /** Default canonical effort when the caller does not specify one. */
  readonly defaultEffort: CanonicalEffort
  /** Wire dialect used to serialize the resolved effort. */
  readonly dialect: ReasoningDialect
  /** Output headroom multiplier (`2` when `supported && !canDisable`, else `1`). */
  readonly alwaysThinkingFactor: number
}

/** Prompt caching behavior and token accounting mode for a model. */
export interface ModelCachingSpec {
  /** Caching mechanism supported by the upstream route. */
  readonly mode: 'implicit-prefix' | 'explicit-breakpoints' | 'none'
  /**
   * Whether `prompt_tokens` includes cached tokens (`'inclusive'`) or counts
   * uncached input tokens separately (`'disjoint'`).
   */
  readonly accounting: 'inclusive' | 'disjoint'
  /** Whether prompt caches are isolated per upstream credential/account. */
  readonly perAccountIsolated: boolean
  /** Maximum number of system blocks allowed by the upstream route (e.g. 3 for ZCode). */
  readonly maxSystemBlocks?: number
  /** Maximum number of explicit cache breakpoints supported on the wire. */
  readonly cacheBreakpoints?: number
  /** Whether upstream prefix caching is known to be unstable across calls. */
  readonly unstableCache?: boolean
}

/** Pricing and billing metadata for a model (used for display and §7.3 cost estimation). */
export interface ModelPricingSpec {
  /** Billing classification for the route. */
  readonly kind: 'free' | 'credits' | 'metered'
  /** Credit multiplier applied on credit-based routes. */
  readonly creditMultiplier?: number
  /** Relative price factor compared to a baseline tier. */
  readonly priceFactor?: number
  /** Input token unit price in USD, or `null` when unavailable (§7.3/§7.5). */
  readonly inputPerTokenUsd?: number | null
  /** Output token unit price in USD, or `null` when unavailable (§7.3/§7.5). */
  readonly outputPerTokenUsd?: number | null
  /** Whether the upstream provider advertises an off-peak discount window. */
  readonly offPeakDiscount?: boolean
}

/** Upstream compatibility quirks and workarounds for a model. */
export interface ModelQuirksSpec {
  /** Convert `role: 'developer'` to `role: 'system'` before dispatch. */
  readonly disallowDeveloperRole: boolean
  /** Require the message list to begin with a `role: 'system'` message. */
  readonly requireSystemHead: boolean
  /** Omit `tool_choice: 'none'` (in addition to dropping tools) when tool use is disabled. */
  readonly disallowToolChoiceNone: boolean
  /** Optional output token ceiling when reasoning effort is below `'max'`. */
  readonly maxNonMaxOutputTokens?: number
  /** Optional single-request input throttle threshold enforced by the upstream gateway. */
  readonly singleRequestThrottleTokens?: number
  /** Sanitize inflated multimodal token usage counts exceeding `contextWindow`. */
  readonly sanitizeInflatedUsage?: boolean
  /** Enable 4-gate streaming DSML-in-text tool call recovery. */
  readonly dsmlRecovery: boolean
  /** Include `stream_options: { include_usage: true }` on streaming chat requests. */
  readonly requiresStreamIncludeUsage: boolean
  /** Whether response token compression / toolkit mode is enabled by default. */
  readonly rtkDefaultOn?: boolean
}

/** Canonical descriptor for one LLM model exposed by a provider adapter. */
export interface ModelDescriptor {
  /** Provider-scoped model identifier. */
  readonly id: string
  /** Registered provider adapter identifier. */
  readonly provider: string
  /**
   * Who published this descriptor: `canonical` for the built-in catalog,
   * `external` for a descriptor projected from an externally registered
   * provider adapter (a plugin). Absent means `canonical` — cached catalogs
   * written before this field existed stay valid.
   */
  readonly origin?: 'canonical' | 'external'
  /**
   * Whether an external registration also lists this `(provider, model)` key
   * without owning the descriptor (R13 row 1 keeps the canonical entry). Lets a
   * caller attribute a catalog entry to a plugin even when the plugin reuses the
   * Host's own provider ids, where `origin` alone says `canonical`.
   */
  readonly contested?: boolean
  /** Optional routing lane or sub-channel identifier. */
  readonly lane?: string
  /** Human-readable display name. */
  readonly displayName: string
  /** Canonical underlying model family/identity for cross-model reasoning checks. */
  readonly modelIdentity?: string
  /** Wire protocol spoken by the provider route for this model. */
  readonly wire: LlmWireProtocol
  /** Advertised context window in tokens. */
  readonly contextWindow: number
  /** Observed effective serving ceiling when lower than `contextWindow`. */
  readonly realServingCeiling?: number
  /** Maximum output tokens accepted by the model. */
  readonly maxOutputTokens: number
  /** Whether the model accepts image inputs. */
  readonly vision: boolean
  /** Whether the model is free to invoke. */
  readonly isFree?: boolean
  /** Whether the model is hidden from default model pickers. */
  readonly isHidden?: boolean
  /** Whether access depends on geographic / egress region. */
  readonly regionSensitive?: boolean
  /** Fixed upstream system/wire prompt overhead in tokens. */
  readonly wireOverheadTokens: number
  /** Reasoning capability specification. */
  readonly reasoning: ModelReasoningSpec
  /** Prompt caching and usage accounting specification. */
  readonly caching: ModelCachingSpec
  /** Pricing metadata. */
  readonly pricing: ModelPricingSpec
  /** Compatibility quirks and safeguards. */
  readonly quirks: ModelQuirksSpec
}

/** Computed safe context budget and compaction profile for a model. */
export interface ModelContextProfile {
  /** Effective context window (`min(contextWindow, realServingCeiling)`). */
  readonly effectiveContextWindow: number
  /** Output tokens reserved (scaled by `alwaysThinkingFactor` and clamped safely). */
  readonly reservedOutputTokens: number
  /** Fixed upstream wire overhead subtracted from the usable budget. */
  readonly wireOverheadTokens: number
  /** Safe usable input token budget after overhead, output reserve, and safety margin. */
  readonly safeInputBudget: number
  /** Input token threshold at which compaction should trigger. */
  readonly compactionTriggerTokens: number
  /** Upstream single-request throttle limit if configured on the model. */
  readonly singleRequestThrottleTokens?: number
  /** Maximum allowed system blocks if constrained by the upstream gateway. */
  readonly maxSystemBlocks?: number
  /** Whether callers should preserve leading prefix stability for cache hits. */
  readonly preservePrefixStability: boolean
  /** Safe reasoning effort for compaction turns (never `'off'` when `canDisable` is `false`). */
  readonly compactionEffort: CanonicalEffort
  /** Underlying model descriptor from which this profile was computed. */
  readonly model: ModelDescriptor
}

/** Supported message roles in canonical LLM requests. */
export type LlmMessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool'

/** Plain text content part. */
export interface LlmTextPart {
  readonly type: 'text'
  readonly text: string
  /** Optional hint to keep this block pinned during system-block merging. */
  readonly pinned?: boolean
  /** Optional cache breakpoint hint. */
  readonly cacheControl?: 'ephemeral'
}

/** Reasoning / thinking trace content part. */
export interface LlmReasoningPart {
  readonly type: 'reasoning'
  readonly text: string
  /** Provider or model identity that generated this reasoning trace. */
  readonly originProvider?: string
  /** Specific model identifier that generated this reasoning trace. */
  readonly originModel?: string
  /** Whether the reasoning trace carries a provider cryptographic signature. */
  readonly signed?: boolean
  /** Optional opaque signature returned by the provider. */
  readonly signature?: string
}

/** Image content part (inline base64, URL, or offloaded reference). */
export interface LlmImagePart {
  readonly type: 'image'
  readonly mimeType: string
  readonly data?: string
  readonly url?: string
  /** Whether the binary payload has been offloaded out of inline context. */
  readonly offloaded?: boolean
  /** Reference URI or handle when `offloaded` is `true`. */
  readonly offloadRef?: string
}

/** Tool invocation part emitted by an assistant turn. */
export interface LlmToolCallPart {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  /** Serialized JSON arguments string. */
  readonly arguments: string
}

/** Tool execution result part paired to a prior {@link LlmToolCallPart}. */
export interface LlmToolResultPart {
  readonly type: 'tool-result'
  readonly toolCallId: string
  readonly name?: string
  readonly content: string | readonly LlmContentPart[]
  readonly isError?: boolean
}

/** Union of all structured content parts in an {@link LlmMessage}. */
export type LlmContentPart =
  | LlmTextPart
  | LlmReasoningPart
  | LlmImagePart
  | LlmToolCallPart
  | LlmToolResultPart

/** Canonical message passed to and normalized by `@tzs/llm`. */
export interface LlmMessage {
  readonly role: LlmMessageRole
  readonly content: string | readonly LlmContentPart[]
  readonly name?: string
  readonly toolCallId?: string
  /** Optional hint marking a system message as pinned at the head during block merging. */
  readonly pinned?: boolean
  /** Optional cache breakpoint hint. */
  readonly cacheControl?: 'ephemeral'
}

/** Canonical JSON-schema tool definition exposed to the model. */
export interface LlmToolDefinition {
  readonly name: string
  readonly description?: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly strict?: boolean
}

/** Canonical tool choice directive across wire protocols. */
export type LlmToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { readonly type: 'tool'; readonly name: string }
  | { readonly type: 'function'; readonly name: string }
  | { readonly type: 'function'; readonly function: { readonly name: string } }

/** Canonical non-streaming or streaming completion request. */
export interface LlmRequest {
  readonly model: string
  readonly messages: readonly LlmMessage[]
  readonly tools?: readonly LlmToolDefinition[]
  readonly toolChoice?: LlmToolChoice
  readonly maxOutputTokens?: number
  readonly temperature?: number
  readonly topP?: number
  readonly stopSequences?: readonly string[]
  readonly reasoningEffort?: CanonicalEffort
  readonly purpose?: LlmRequestPurpose
  readonly stream?: boolean
  readonly accountId?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Canonical finish reason for a model completion. */
export type LlmFinishReason =
  | 'stop'
  | 'length'
  | 'tool-calls'
  | 'content-filter'
  | 'error'
  | 'cancelled'
  | 'unknown'

/** Normalized, non-negative integer token usage (§7.3). */
export interface NormalizedTokenUsage {
  /** Uncached prompt input tokens. */
  readonly inputTokens: number
  /** Generated output tokens. */
  readonly outputTokens: number
  /** Prompt tokens served from cache. */
  readonly cacheReadTokens: number
  /** Prompt tokens written into cache. */
  readonly cacheWriteTokens: number
  /** Reasoning / thinking tokens billed or reported separately. */
  readonly reasoningTokens: number
  /** Total prompt tokens (`inputTokens + cacheReadTokens + cacheWriteTokens`). */
  readonly totalPromptTokens: number
  /** Total tokens across prompt and output. */
  readonly totalTokens: number
  /** Optional credit consumption reported by credit-based providers. */
  readonly credit?: number
  /** `true` when the upstream response omitted usage metrics entirely. */
  readonly noUsage?: boolean
  /** `true` when inflated multimodal usage was sanitized against `contextWindow`. */
  readonly usageSanitized?: boolean
}

/** Incremental event emitted by streaming provider adapters. */
export type LlmStreamChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string; readonly signature?: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }
  | { readonly type: 'tool-call-delta'; readonly id: string; readonly name?: string; readonly argumentsDelta: string }
  | { readonly type: 'usage'; readonly usage: NormalizedTokenUsage }
  | { readonly type: 'finish'; readonly finishReason: LlmFinishReason; readonly usage?: NormalizedTokenUsage }
  | { readonly type: 'error'; readonly error: unknown }

/** Completed non-streaming response returned by a provider adapter. */
export interface LlmCompletionResult {
  readonly id?: string
  readonly model: string
  readonly provider: string
  readonly content: readonly LlmContentPart[]
  readonly text: string
  readonly reasoningText?: string
  readonly toolCalls: readonly LlmToolCallPart[]
  readonly finishReason: LlmFinishReason
  readonly usage: NormalizedTokenUsage
  readonly accountId?: string
}
