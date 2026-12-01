/**
 * Abstract adapter seam, prepared-call contracts, and stream normalization
 * helpers backing `@tzs/llm`'s `LlmRuntime` surface.
 *
 * @module @tzs/llm/protocol/runtime
 */

import type { ImageAttachmentRef, ImageRequestTarget } from '@tzs/attachment'
import type { LlmCallConfig, LlmCallConfigAdapterDefaults } from './call-config.ts'
import { normalizeLlmFailure } from './adapter-failure.ts'
import type { ResolvedRetryPolicy } from './retry-policy.ts'
import type {
  GenerateOptions,
  LlmConfigurableProvider,
  LlmImageRequestPricing,
  LlmModelContext,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  StreamChunk,
  SystemPromptUpdate,
  ToolUpdate,
} from './types.ts'

/** One model call whose config and adapter registration were resolved together. */
export interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[]
  /** Exact model system prompt update mode captured with the adapter dispatch generation. */
  readonly systemPromptUpdate?: SystemPromptUpdate
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
  /** Dispatch this prepared call once through the captured adapter registration. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** One adapter-owned model-resolution generation bound to its eventual stream call. */
export interface PreparedAdapterCall {
  /** Exact model metadata from the same adapter generation as {@link stream}. */
  readonly model: LlmResolvedModelInfo
  /** Dispatch through that generation without re-reading dynamic connection facts. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * Provider-wire adapter for the harness message and stream vocabulary.
 */
export abstract class LlmAdapter {
  /** Describe one provider route owned by this adapter. */
  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  /** Return the provider-owned retry policy captured with this route. */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  /** Resolve provider-side request-image pricing for one exact model route. */
  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined
  }

  /** Resolve the image dimensions and byte target this adapter sends to the model. */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** List models this adapter can currently advertise for one owned provider. */
  listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  /** Resolve all metadata available for one exact model. */
  resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  /** Bind exact model metadata and eventual request dispatch to one adapter generation. */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  /** Stream one model call as raw chunks (token-level deltas). */
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** Disposable and atomically replaceable adapter registration handle. */
export interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void
  /** Atomically replace this registration's routes keeping the same adapter instance. */
  replace(providers: string[]): void
}

/** Disposable and atomically replaceable configurable-provider directory handle. */
export interface DirectoryRegistrationHandle {
  /** Withdraw every entry this registration currently holds. */
  (): void
  /** Atomically replace this registration's directory entries. */
  replace(entries: readonly LlmConfigurableProvider[]): void
}

/** Convert one adapter throw into the stream protocol's terminal outcome. */
export function adapterFailureChunk(error: unknown, signal?: AbortSignal): StreamChunk {
  const failure = normalizeLlmFailure(error)
  return {
    type: 'finish',
    reason: signal?.aborted || failure.code === 'ABORTED'
      ? { kind: 'aborted', failure }
      : { kind: 'error', failure },
  }
}

/** Copy a directory entry cleanly so neither side can mutate the other's copy. */
export function detachDirectoryEntry(entry: LlmConfigurableProvider): LlmConfigurableProvider {
  const { nativeAuth } = entry
  return {
    ...entry,
    settingsPath: [...entry.settingsPath],
    ...(entry.baseURLEnv === undefined ? {} : { baseURLEnv: [...entry.baseURLEnv] }),
    ...(nativeAuth === undefined ? {} : { nativeAuth: { ...nativeAuth, env: [...nativeAuth.env] } }),
  }
}
