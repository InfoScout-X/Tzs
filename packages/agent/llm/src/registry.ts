/**
 * Canonical LLM provider registry (`LlmRegistry`), safe context budget profile
 * calculator (`computeModelContextProfile`), and unified Cordis + Typert
 * service plugin (`LlmService` / `LlmRuntime`) publishing `ctx.llm` with both
 * Tzs canonical dispatch and DSH event-sourced streaming + `prepareCall` support.
 * @module @tzs/llm/registry
 */

import { type Context } from '@tzs/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@tzs/typert-protocol'
import { TzsError } from '@tzs/error'
import { deepFreeze } from '@tzs/util-values'
import { resolveLowestEnabledEffort } from './normalizers.ts'
import { synthesizeStreamFromComplete } from './utils.ts'
import { normalizeLlmFailure } from './protocol/adapter-failure.ts'
import { callConfigEquals } from './protocol/call-config.ts'
import type { ConfigureCall, LlmCallConfig, LlmCallConfigAdapterDefaults } from './protocol/call-config.ts'
import {
  contentHasFile,
  contentHasImage,
  fileHandleText,
  projectFilesToText,
  projectImagesForTextModel,
  projectToolUpdates,
} from './protocol/content.ts'
import { LlmError } from './protocol/llm-error.ts'
import { freezeMessage } from './protocol/message.ts'
import { resolveRetryPolicy, type ResolvedRetryPolicy } from './protocol/retry-policy.ts'
import {
  LlmAdapter,
  adapterFailureChunk,
  detachDirectoryEntry,
  type AdapterRegistrationHandle,
  type DirectoryRegistrationHandle,
  type PreparedLlmCall,
} from './protocol/runtime.ts'
import { createProviderLlmAdapter } from './bridge.ts'
import type { FileAttachmentRef, ImageAttachmentRef, ImageRequestTarget } from '@tzs/attachment'
import type {
  CanonicalEffort,
  GenerateOptions,
  LlmCompletionResult,
  LlmConfigurableProvider,
  LlmDiscoveredModel,
  LlmImageRequestPricing,
  LlmModelContext,
  LlmModelDiscoveryRequest,
  LlmModelInfo,
  LlmProviderInfo,
  LlmRequest,
  LlmResolvedModelInfo,
  LlmStreamChunk,
  ModelContextProfile,
  ModelDescriptor,
  ModelModality,
  RequestMessage,
  StreamChunk,
  ToolSchema,
} from './types.ts'

declare module '@tzs/cordis' {
  interface Context {
    /** Canonical + DSH-compatible LLM provider registry and streaming service. */
    llm: LlmService
    /** Optional read-only file handle exposed by the host's execution tools. */
    attachmentReadPath?: (ref: FileAttachmentRef) => string | undefined
  }
  interface Events {
    /**
     * Fired whenever a provider adapter or configurable directory changes.
     * The payload is display metadata only: the event is forwarded to Clients,
     * so it cannot carry the adapters themselves.
     */
    'llm/adapters-updated'(providers: readonly LlmProviderInfo[]): void
    /** Fired whenever the catalog of available models changes or refreshes. */
    'llm/models-updated'(models: readonly ModelDescriptor[], providerId?: string): void
    /** Waterfall around every streaming model call (retry, replay, routing). */
    'llm/stream'(this: LlmService, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
  }
}

/** Error codes thrown by {@link LlmRegistry} / {@link LlmService}. */
export type LlmRegistryErrorCode =
  | 'LLM_INVALID_PROVIDER'
  | 'LLM_PROVIDER_NOT_FOUND'

/** Domain error raised by {@link LlmRegistry} operations. */
export class LlmRegistryError extends TzsError {
  override readonly code: LlmRegistryErrorCode

  constructor(code: LlmRegistryErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

/** Adapter contract implemented by each LLM provider plugin (WorkBuddy, OFM, etc.). */
export interface LlmProviderAdapter {
  /** Stable provider identifier (e.g. `'workbuddy'`, `'our-free-model'`). */
  readonly id: string
  /** Human-readable provider display name. */
  readonly displayName: string
  /** Named routes or lanes served by this provider adapter. */
  readonly routes: readonly string[]
  /** Return the current catalog of models provided by this adapter. */
  listModels(): readonly ModelDescriptor[]
  /** Resolve one model descriptor by model ID, or `undefined` if unknown. */
  resolveModel(modelId: string): ModelDescriptor | undefined
  /** Optional dynamic catalog refresh returning the updated model list. */
  refreshModels?(): Promise<readonly ModelDescriptor[]>
  /** Execute a non-streaming completion request. */
  complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult>
  /** Execute a streaming completion request; optional (registry synthesizes fallback if omitted). */
  stream?(request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>
  /** Optional diagnostic snapshot of credential/account pool state. */
  poolStatus?(): unknown
}

/** Optional overrides for {@link computeModelContextProfile}. */
export interface ContextProfileOptions {
  /** Safety margin applied to available input tokens (default `0.9`, clamped `[0.1, 1.0]`). */
  readonly safetyRatio?: number
  /** Caller-requested output token budget (clamped to `model.maxOutputTokens`). */
  readonly requestedOutputTokens?: number
  /** Fraction of `safeInputBudget` at which compaction triggers (default `0.8`, clamped `[0.1, 0.99]`). */
  readonly compactionRatio?: number
}

/** Optional filter accepted by {@link LlmRegistry.listModels}. */
export interface ListModelsFilter {
  /** Restrict results to a single provider ID. */
  readonly provider?: string
  /** Include models flagged with `isHidden: true` (default `false`). */
  readonly includeHidden?: boolean
}

/** Optional event hooks notified by {@link LlmRegistry} mutations. */
export interface LlmRegistryHooks {
  readonly onAdaptersUpdated?: (providers: readonly LlmProviderAdapter[]) => void
  readonly onModelsUpdated?: (models: readonly ModelDescriptor[], providerId?: string) => void
}

interface AdapterRegistration {
  readonly adapter: LlmAdapter
  readonly provider: LlmProviderInfo
  readonly retryPolicy: ResolvedRetryPolicy
  /**
   * Set when the entry bridges a canonical `LlmProviderAdapter` through
   * `registerProvider`. Canonical entries keep dispatch and exact-route
   * metadata when an external source registers the same provider id (R13 row 2).
   */
  readonly canonical: boolean
  /**
   * Descriptor cache warm-up for adapter-only providers (R13). Adapters return
   * `LlmModelInfo`, which lacks the descriptor fields the Tzs catalog needs, so
   * `registerAdapter` resolves each model once and stores the result here.
   * Wrapped in a holder because the registration itself is immutable.
   */
  readonly models: {
    current: readonly ModelDescriptor[]
    picker: ReadonlyMap<string, LlmResolvedModelInfo>
  }
}

interface PreparedDispatch {
  readonly registration: AdapterRegistration
  readonly config: LlmCallConfig
  readonly modelInfo: LlmResolvedModelInfo
  readonly dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * Build the Tzs descriptor for one model of an adapter-only provider (R13).
 *
 * `LlmAdapter` reports a smaller surface than `ModelDescriptor`, so unknown
 * capabilities fall back to the neutral, explicitly-unsupported encoding rather
 * than being guessed: a wrong `wire` or `reasoning` dialect would change the
 * request the adapter sends. `resolved` only contributes the facts the adapter
 * actually declared.
 */
function projectAdapterModel(
  provider: string,
  info: LlmModelInfo,
  resolved: LlmResolvedModelInfo,
  origin: 'canonical' | 'external',
): ModelDescriptor {
  return {
    id: info.id,
    provider,
    origin,
    displayName: info.name,
    wire: 'openai-chat',
    contextWindow: resolved.context?.contextWindow ?? 0,
    maxOutputTokens: resolved.defaultMaxTokens ?? 0,
    vision: info.inputModalities?.includes('image') === true,
    wireOverheadTokens: 0,
    reasoning: {
      supported: false,
      canDisable: true,
      efforts: ['off'],
      defaultEffort: 'off',
      dialect: 'none',
      alwaysThinkingFactor: 1,
    },
    caching: { mode: 'none', accounting: 'inclusive', perAccountIsolated: false },
    pricing: { kind: 'free', inputPerTokenUsd: null, outputPerTokenUsd: null },
    quirks: {
      disallowDeveloperRole: false,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
  }
}

/**
 * Compute a safe context budget and compaction profile for `model`.
 */
export function computeModelContextProfile(
  model: ModelDescriptor,
  options?: ContextProfileOptions,
): ModelContextProfile {
  const effectiveContextWindow = Math.max(
    1,
    Math.floor(Math.min(model.contextWindow, model.realServingCeiling ?? model.contextWindow)),
  )
  const wireOverheadTokens = Math.max(0, Math.floor(model.wireOverheadTokens))
  const usableAfterOverhead = Math.max(0, effectiveContextWindow - wireOverheadTokens)

  const baseMaxOutput = Math.max(1, Math.floor(model.maxOutputTokens))
  const requestedOutput = options?.requestedOutputTokens !== undefined
    ? Math.min(Math.max(1, Math.floor(options.requestedOutputTokens)), baseMaxOutput)
    : baseMaxOutput

  const thinkingFactor = model.reasoning.supported && !model.reasoning.canDisable
    ? Math.max(2, model.reasoning.alwaysThinkingFactor)
    : Math.max(1, model.reasoning.alwaysThinkingFactor)

  const rawReservedOutput = Math.floor(requestedOutput * thinkingFactor)
  const maxSafeOutputReserve = usableAfterOverhead >= 2
    ? Math.floor(usableAfterOverhead * 0.5)
    : Math.max(0, usableAfterOverhead - 1)
  const reservedOutputTokens = Math.min(rawReservedOutput, maxSafeOutputReserve)

  const rawAvailableInput = Math.max(0, usableAfterOverhead - reservedOutputTokens)
  const safetyRatio = clamp(options?.safetyRatio ?? 0.9, 0.1, 1.0)
  const safeInputBudget = rawAvailableInput > 0
    ? Math.max(1, Math.floor(rawAvailableInput * safetyRatio))
    : 0

  const compactionRatio = clamp(options?.compactionRatio ?? 0.8, 0.1, 0.99)
  const compactionTriggerTokens = Math.floor(safeInputBudget * compactionRatio)

  const preservePrefixStability = model.caching.mode !== 'none' && model.caching.unstableCache !== true
  const compactionEffort: CanonicalEffort =
    model.reasoning.supported && !model.reasoning.canDisable
      ? resolveLowestEnabledEffort(model)
      : 'off'

  return {
    effectiveContextWindow,
    reservedOutputTokens,
    wireOverheadTokens,
    safeInputBudget,
    compactionTriggerTokens,
    ...(model.quirks.singleRequestThrottleTokens === undefined
      ? {}
      : { singleRequestThrottleTokens: model.quirks.singleRequestThrottleTokens }),
    ...(model.caching.maxSystemBlocks === undefined
      ? {}
      : { maxSystemBlocks: model.caching.maxSystemBlocks }),
    preservePrefixStability,
    compactionEffort,
    model,
  }
}

/**
 * Standalone LLM provider registry supporting provider registration/disposal,
 * catalog queries, context profile computation, dynamic catalog refresh,
 * completion/streaming dispatch, and pool diagnostics.
 */
export class LlmRegistry {
  private readonly providers = new Map<string, LlmProviderAdapter>()
  private readonly hooks: LlmRegistryHooks

  constructor(hooks: LlmRegistryHooks = {}) {
    this.hooks = hooks
  }

  /** Register a provider adapter and return an idempotent disposer. */
  registerProvider(adapter: LlmProviderAdapter): () => void {
    const id = adapter.id.trim()
    if (id === '') {
      throw new LlmRegistryError(
        'LLM_INVALID_PROVIDER',
        'Provider adapter id must be a non-empty string',
      )
    }
    this.providers.set(id, adapter)
    this.notifyProvidersAndModels(id)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.providers.get(id) === adapter) {
        this.providers.delete(id)
        this.notifyProvidersAndModels(id)
      }
    }
  }

  /** Unregister a provider adapter by ID. */
  unregisterProvider(providerId: string): boolean {
    const removed = this.providers.delete(providerId)
    if (removed) {
      this.notifyProvidersAndModels(providerId)
    }
    return removed
  }

  /** Look up a registered provider adapter by ID. */
  getProvider(providerId: string): LlmProviderAdapter | undefined {
    return this.providers.get(providerId)
  }

  /** List all currently registered provider adapters. */
  listProviders(): readonly LlmProviderAdapter[] {
    return [...this.providers.values()]
  }

  /** List models across registered providers. */
  listModels(filter?: ListModelsFilter): readonly ModelDescriptor[] {
    const includeHidden = filter?.includeHidden ?? false
    const adapters = filter?.provider !== undefined
      ? (() => {
          const single = this.providers.get(filter.provider)
          return single === undefined ? [] : [single]
        })()
      : [...this.providers.values()]

    const models: ModelDescriptor[] = []
    for (const adapter of adapters) {
      for (const model of adapter.listModels()) {
        if (!includeHidden && model.isHidden === true) {
          continue
        }
        models.push(model)
      }
    }
    return models
  }

  /** Resolve a single model descriptor from a specific provider. */
  resolveModel(provider: string, modelId: string): ModelDescriptor | undefined {
    const adapter = this.providers.get(provider)
    return adapter?.resolveModel(modelId)
  }

  /** Resolve a model descriptor and compute its {@link ModelContextProfile}. */
  getContextProfile(
    provider: string,
    modelId: string,
    options?: ContextProfileOptions,
  ): ModelContextProfile | undefined {
    const model = this.resolveModel(provider, modelId)
    if (model === undefined) {
      return undefined
    }
    return computeModelContextProfile(model, options)
  }

  /** Refresh model catalogs for one provider or all registered providers. */
  async refreshModels(provider?: string): Promise<readonly ModelDescriptor[]> {
    if (provider !== undefined) {
      const adapter = this.requireProvider(provider)
      const models = adapter.refreshModels !== undefined
        ? await adapter.refreshModels()
        : adapter.listModels()
      this.hooks.onModelsUpdated?.(models, provider)
      return models
    }

    const adapters = [...this.providers.values()]
    const results = await Promise.all(
      adapters.map(async adapter =>
        adapter.refreshModels !== undefined
          ? adapter.refreshModels()
          : adapter.listModels()),
    )
    const merged = results.flat()
    this.hooks.onModelsUpdated?.(merged)
    return merged
  }

  /** Execute a non-streaming completion through a registered provider adapter. */
  async complete(
    provider: string,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    const adapter = this.requireProvider(provider)
    return adapter.complete(request, signal)
  }

  /** Execute a streaming completion through a registered provider adapter. */
  stream(
    provider: string,
    request: LlmRequest,
    signal?: AbortSignal,
  ): AsyncIterable<LlmStreamChunk> {
    const adapter = this.requireProvider(provider)
    if (adapter.stream !== undefined) {
      return adapter.stream(request, signal)
    }
    return synthesizeStreamFromComplete(
      (req, sig) => adapter.complete(req, sig),
      request,
      signal,
    )
  }

  /** Collect optional pool status snapshots from registered providers. */
  listPoolStatuses(): Readonly<Record<string, unknown>> {
    const statuses: Record<string, unknown> = {}
    for (const [id, adapter] of this.providers.entries()) {
      if (adapter.poolStatus !== undefined) {
        statuses[id] = adapter.poolStatus()
      }
    }
    return statuses
  }

  /** Remove all registered provider adapters. */
  clear(): void {
    if (this.providers.size === 0) return
    this.providers.clear()
    this.notifyProvidersAndModels()
  }

  private requireProvider(providerId: string): LlmProviderAdapter {
    const adapter = this.providers.get(providerId)
    if (adapter === undefined) {
      throw new LlmRegistryError(
        'LLM_PROVIDER_NOT_FOUND',
        `LLM provider "${providerId}" is not registered`,
      )
    }
    return adapter
  }

  private notifyProvidersAndModels(providerId?: string): void {
    this.hooks.onAdaptersUpdated?.(this.listProviders())
    this.hooks.onModelsUpdated?.(this.listModels({ includeHidden: true }), providerId)
  }
}

/**
 * Unified Cordis + Typert LLM service publishing `ctx.llm` for both canonical
 * Tzs provider adapters (`registerProvider`) and event-sourced DSH loop callers
 * (`registerAdapter`, `prepareCall`, `resolveCallConfig`, `stream(GenerateOptions)`).
 */
export class LlmService extends TypertRemoteService {
  private readonly registry: LlmRegistry
  private readonly registryContext: Context
  /**
   * Route owners per provider, in registration order.
   *
   * R13 row 2 lets an external source and the canonical host share one provider
   * id, so each provider holds a list: the first entry owns dispatch and every
   * entry contributes its own catalog keys.
   */
  private readonly adapters = new Map<string, AdapterRegistration[]>()
  private readonly providerBridges = new Map<string, { adapter: LlmProviderAdapter; handle: AdapterRegistrationHandle }>()
  private readonly directory = new Map<string, LlmConfigurableProvider>()
  private readonly discoveries = new Map<
    string,
    (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>
  >()
  private suppressAdapterEventDepth = 0
  private pendingAdapterEvent = false

  constructor(ctx: Context) {
    super(ctx, 'llm')
    this.registryContext = ctx
    this.registry = new LlmRegistry({
      onAdaptersUpdated: () => {
        this.emitAdaptersUpdated()
      },
      onModelsUpdated: (models, providerId) => {
        this.registryContext.emit('llm/models-updated', models, providerId)
      },
    })
    this.ctx.effect(() => () => {
      this.runAtomicAdapterUpdate(() => {
        for (const entry of this.providerBridges.values()) {
          entry.handle()
        }
        this.providerBridges.clear()
        this.registry.clear()
      })
    }, 'llm: clear registered providers')
  }

  private runAtomicAdapterUpdate<T>(fn: () => T): T {
    this.suppressAdapterEventDepth += 1
    try {
      return fn()
    } finally {
      this.suppressAdapterEventDepth -= 1
      if (this.suppressAdapterEventDepth === 0 && this.pendingAdapterEvent) {
        this.pendingAdapterEvent = false
        this.emitAdaptersUpdated()
      }
    }
  }

  private emitAdaptersUpdated(): void {
    if (this.suppressAdapterEventDepth > 0) {
      this.pendingAdapterEvent = true
      return
    }
    const providers = this.listProviders()
    const args: unknown[] = ['llm/adapters-updated', providers]
    for (const listener of this.registryContext.events.dispatch('emit', args) as Array<(...callbackArgs: unknown[]) => unknown>) {
      try {
        const returned = listener(...args)
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            this.warnAdaptersListenerFailure(error)
          })
        }
      } catch (error) {
        this.warnAdaptersListenerFailure(error)
      }
    }
  }

  private warnAdaptersListenerFailure(error: unknown): void {
    this.ctx.logger.warn('llm: an llm/adapters-updated listener failed')
    this.ctx.logger.warn(error)
  }

  // ── Canonical Tzs provider adapter API (auto-bridged into LlmAdapter) ──

  /** Register a canonical provider adapter (WorkBuddy, OFM, etc.) and auto-bridge it into `LlmRuntime`. */
  registerProvider(adapter: LlmProviderAdapter): () => void {
    const id = adapter.id.trim()
    if (id === '') {
      throw new LlmRegistryError(
        'LLM_INVALID_PROVIDER',
        'Provider adapter id must be a non-empty string',
      )
    }
    let disposeReg!: () => void
    let bridgeHandle!: AdapterRegistrationHandle
    this.runAtomicAdapterUpdate(() => {
      const previousBridge = this.providerBridges.get(id)
      if (previousBridge !== undefined) {
        previousBridge.handle()
        this.providerBridges.delete(id)
      }

      disposeReg = this.registry.registerProvider(adapter)
      bridgeHandle = this.registerRoutes([id], createProviderLlmAdapter(adapter, (ref, signal) => {
        const store = this.ctx.get('attachments')
        if (store === undefined) throw new LlmError('Image attachment storage is unavailable', 'INVALID_REQUEST')
        return store.readImage(ref, signal)
      }), true)
      this.providerBridges.set(id, { adapter, handle: bridgeHandle })
    })

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.runAtomicAdapterUpdate(() => {
        const current = this.providerBridges.get(id)
        if (current?.adapter === adapter) {
          current.handle()
          this.providerBridges.delete(id)
        } else {
          bridgeHandle()
        }
        disposeReg()
      })
    }
  }

  /** Unregister a provider adapter by ID (and remove its bridged `LlmAdapter`). */
  unregisterProvider(providerId: string): boolean {
    return this.runAtomicAdapterUpdate(() => {
      const current = this.providerBridges.get(providerId)
      if (current !== undefined) {
        current.handle()
        this.providerBridges.delete(providerId)
      }
      return this.registry.unregisterProvider(providerId)
    })
  }

  /** Look up a registered canonical provider adapter by ID. */
  getProvider(providerId: string): LlmProviderAdapter | undefined {
    return this.registry.getProvider(providerId)
  }

  /** Compute the context budget profile for a resolved canonical provider model. */
  getContextProfile(
    provider: string,
    modelId: string,
    options?: ContextProfileOptions,
  ): ModelContextProfile | undefined {
    return this.registry.getContextProfile(provider, modelId, options)
  }

  /** Resolve an exact model from the canonical registry or the live adapter's cached catalog. */
  resolveModel(provider: string, modelId: string): ModelDescriptor | undefined {
    return this.registry.resolveModel(provider, modelId)
      ?? this.dispatchOwner(provider)?.models.current.find(model => model.provider === provider && model.id === modelId)
  }

  /**
   * Refresh model catalogs for one provider or all providers.
   *
   * Adapter-only providers keep their catalog in {@link AdapterRegistration}, so
   * a refresh has to warm that cache; `LlmRegistry` only knows canonical
   * providers and would throw `LLM_PROVIDER_NOT_FOUND` for them.
   */
  async refreshModels(provider?: string): Promise<readonly ModelDescriptor[]> {
    if (provider !== undefined) {
      for (const registration of this.owners(provider)) await this.warmAdapterModels(registration)
      if (this.registry.getProvider(provider) !== undefined) await this.registry.refreshModels(provider)
      return this.listModels({ provider, includeHidden: true })
    }
    await Promise.all(this.allRegistrations().map(async registration => this.warmAdapterModels(registration)))
    await this.registry.refreshModels()
    return this.listModels({ includeHidden: true })
  }

  /** Execute a non-streaming completion on a canonical provider. */
  complete(
    provider: string,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    return this.registry.complete(provider, request, signal)
  }

  /** Collect pool diagnostics from registered canonical providers. */
  listPoolStatuses(): Readonly<Record<string, unknown>> {
    return this.registry.listPoolStatuses()
  }

  // ── DSH LlmRuntime adapter & directory API ──

  /** IDs live external adapters claimed, not merely names found in a manifest. */
  listExternalAdapterProviders(): readonly string[] {
    return Array.from(this.adapters).flatMap(([id, rows]) => rows.some(row => !row.canonical) ? [id] : [])
  }

  /** Read the already published picker metadata; catalog RPCs never execute adapter code. */
  getPublishedModelInfo(provider: string, model: string): LlmResolvedModelInfo | undefined {
    for (const owner of this.owners(provider)) {
      if (owner.canonical) continue
      const info = owner.models.picker.get(model)
      if (info !== undefined) return info
    }
    return undefined
  }

  /** Subscribe on the registry owner even when callers resolve it from another Cordis tree. */
  onCatalogChanged(callback: () => void): () => void {
    const offAdapters = this.registryContext.on('llm/adapters-updated', callback)
    const offModels = this.registryContext.on('llm/models-updated', callback)
    return () => { offAdapters(); offModels() }
  }

  /** An explicit account or settings operation changed advertised capability. */
  notifyCatalogChanged(): void {
    this.emitAdaptersUpdated()
  }

  /** Bridge live catalog notifications to the separate desktop model consumers' tree. */
  forwardCatalogEvents(target: Context): () => void {
    const offAdapters = this.registryContext.on('llm/adapters-updated', providers => {
      target.emit('llm/adapters-updated', providers)
    })
    const offModels = this.registryContext.on('llm/models-updated', (models, provider) => {
      target.emit('llm/models-updated', models, provider)
    })
    return () => { offAdapters(); offModels() }
  }

  /** Register a DSH {@link LlmAdapter} for the given provider routes. */
  registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle {
    return this.registerRoutes(providers, adapter, false)
  }

  /**
   * Shared body of {@link registerAdapter} and the canonical bridge.
   *
   * Entries append to their provider's owner list instead of replacing it, so an
   * external package may register a provider the Host already serves (R13 row 2).
   * @param canonical - the route bridges a canonical `LlmProviderAdapter`.
   */
  private registerRoutes(providers: string[], adapter: LlmAdapter, canonical: boolean): AdapterRegistrationHandle {
    const held: AdapterRegistration[] = []
    let released = false
    const dispose = this.ctx.effect(function* (this: LlmService) {
      if (providers.length === 0) throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER')
      this.commitRoutes(held, this.prepareRoutes(providers, adapter, canonical))
      yield () => {
        released = true
        this.releaseRoutes(held)
        this.emitAdaptersUpdated()
      }
    }.bind(this), 'llm.registerAdapter()')
    const handle = (() => void dispose()) as AdapterRegistrationHandle
    handle.replace = (next: string[]): void => {
      if (released) {
        throw new LlmError('a disposed adapter registration cannot replace its routes', 'REGISTRATION_DISPOSED')
      }
      this.commitRoutes(held, this.prepareRoutes(next, adapter, canonical))
    }
    return handle
  }

  private prepareRoutes(providers: string[], adapter: LlmAdapter, canonical: boolean): AdapterRegistration[] {
    const unique = new Set<string>()
    const registrations: AdapterRegistration[] = []
    for (const provider of providers) {
      if (provider.length === 0) throw new LlmError('adapter provider names must be non-empty', 'INVALID_ADAPTER')
      if (unique.has(provider)) {
        throw new LlmError(`adapter listed provider "${provider}" twice in one registration`, 'DUPLICATE_ADAPTER')
      }
      const info = adapter.providerInfo(provider)
      if (typeof info.id !== 'string' || info.id !== provider || typeof info.name !== 'string' || info.name.length === 0) {
        throw new LlmError(`adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`, 'INVALID_ADAPTER')
      }
      unique.add(provider)
      const retryPolicy = adapter.providerRetryPolicy(provider)
        ?? resolveRetryPolicy(undefined, `llm: provider "${provider}" retryPolicy`)
      registrations.push({
        adapter,
        provider: { id: info.id, name: info.name },
        retryPolicy,
        canonical,
        models: { current: [], picker: new Map() },
      })
    }
    return registrations
  }

  private commitRoutes(held: AdapterRegistration[], registrations: readonly AdapterRegistration[]): void {
    this.releaseRoutes(held)
    for (const registration of registrations) {
      const owned = this.adapters.get(registration.provider.id)
      if (owned === undefined) this.adapters.set(registration.provider.id, [registration])
      else owned.push(registration)
      held.push(registration)
    }
    this.emitAdaptersUpdated()
    for (const registration of registrations) void this.warmAdapterModels(registration)
  }

  private releaseRoutes(held: AdapterRegistration[]): void {
    for (const registration of held) {
      const owned = this.adapters.get(registration.provider.id)
      if (owned === undefined) continue
      const at = owned.indexOf(registration)
      if (at !== -1) owned.splice(at, 1)
      if (owned.length === 0) this.adapters.delete(registration.provider.id)
    }
    held.length = 0
  }

  /** Every live registration, in provider then registration order. */
  private allRegistrations(): AdapterRegistration[] {
    const out: AdapterRegistration[] = []
    for (const owned of this.adapters.values()) out.push(...owned)
    return out
  }

  /** Registrations currently owning one provider route. */
  private owners(provider: string): readonly AdapterRegistration[] {
    return this.adapters.get(provider) ?? []
  }

  /**
   * The registration that dispatches calls for one provider.
   *
   * R13 row 2 keeps the canonical host in charge of routing when an external
   * source shares its provider id; an external-only provider falls back to its
   * first owner.
   */
  private dispatchOwner(provider: string): AdapterRegistration | undefined {
    const owned = this.owners(provider)
    return owned.find(registration => registration.canonical) ?? owned[0]
  }

  /**
   * Resolve an adapter-only provider's catalog into {@link ModelDescriptor}s.
   *
   * `LlmAdapter.listModels` returns `LlmModelInfo`, which omits `contextWindow`,
   * `maxOutputTokens` and reasoning, so the catalog projection costs one extra
   * `resolveModel` per model. R13 requires those descriptors in the synchronous
   * `listModels(filter)` result, and the registry cannot await here, so the work
   * runs once at registration and `listModels(filter)` reads the cache.
   *
   * A failure keeps the previous cache and only warns: §6.4 requires the last
   * good catalog to survive a broken refresh, and an adapter that never succeeded
   * stays empty rather than inventing models.
   */
  private async warmAdapterModels(registration: AdapterRegistration): Promise<void> {
    const provider = registration.provider.id
    try {
      const infos = await registration.adapter.listModels(provider)
      const origin = registration.canonical ? 'canonical' as const : 'external' as const
      const models: ModelDescriptor[] = []
      const picker = new Map<string, LlmResolvedModelInfo>()
      for (const info of infos) {
        try {
          const resolved = await this.resolveModelInfoFor(registration, info.id)
          models.push(projectAdapterModel(provider, info, resolved, origin))
          picker.set(info.id, { ...resolved, ...info })
        } catch (error) {
          this.ctx.logger.warn(`llm: adapter provider "${provider}" model "${info.id}" could not be described`)
          this.ctx.logger.warn(error)
        }
      }
      // The route may have been replaced or released while we awaited.
      if (!this.owns(registration)) return
      registration.models.current = models
      registration.models.picker = picker
      this.registryContext.emit('llm/models-updated', this.listModels({ includeHidden: true }), provider)
    } catch (error) {
      this.ctx.logger.warn(`llm: adapter provider "${provider}" could not list its models`)
      this.ctx.logger.warn(error)
    }
  }

  /** Whether a registration still owns its provider route. */
  private owns(registration: AdapterRegistration): boolean {
    return this.adapters.get(registration.provider.id)?.includes(registration) === true
  }

  /**
   * Merge canonical and adapter catalogs for the synchronous Tzs contract.
   *
   * Canonical descriptors win on a `(provider, model)` collision (R13 / §7 row 7),
   * an external source fills only the keys it alone lists, hidden models are
   * dropped unless requested, and the result sorts by provider then model id so
   * the projection is deterministic.
   */
  private mergeModelCatalog(filter?: ListModelsFilter): readonly ModelDescriptor[] {
    const includeHidden = filter?.includeHidden ?? false
    const merged = new Map<string, ModelDescriptor>()
    for (const model of this.registry.listModels({ ...filter, includeHidden: true })) {
      // Canonical catalogs predate the `origin` field, so stamp it here rather
      // than trusting every built-in descriptor to carry it.
      merged.set(`${model.provider}\u0000${model.id}`, model.origin === 'canonical' ? model : { ...model, origin: 'canonical' })
    }
    for (const registration of this.allRegistrations()) {
      if (filter?.provider !== undefined && filter.provider !== registration.provider.id) continue
      for (const model of registration.models.current) {
        const key = `${model.provider}\u0000${model.id}`
        const winner = merged.get(key)
        if (winner === undefined) {
          merged.set(key, model)
          continue
        }
        // An external source that reuses the Host's provider id loses every
        // colliding key to the canonical descriptor, so `origin` alone cannot
        // show the plugin listed it. Mark the overlap — but only from the
        // external side: a canonical registration rewarming its own route must
        // not contest itself.
        if (registration.canonical || winner.contested === true) continue
        merged.set(key, { ...winner, contested: true })
      }
    }
    const out = [...merged.values()].filter(model => includeHidden || model.isHidden !== true)
    out.sort((left, right) => left.provider < right.provider ? -1
      : left.provider > right.provider ? 1
        : left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    return out
  }

  /**
   * Describe provider routes with a registered adapter (both DSH and canonical
   * Tzs adapters).
   *
   * Not a Remote method: the entries carry the adapter itself — `listModels`,
   * `complete`, `stream` and friends — and a Remote boundary may not transport
   * callable data. {@link listProviders} is the wire-facing projection; this is
   * the in-process view the management port and the event payload read.
   */
  listAdapters(): Array<LlmProviderAdapter & LlmProviderInfo> {
    const wrapCanonical = (canonical: LlmProviderAdapter, name?: string): LlmProviderAdapter & LlmProviderInfo => ({
      id: canonical.id,
      name: name ?? (canonical.displayName || canonical.id),
      displayName: canonical.displayName,
      routes: canonical.routes,
      listModels: () => canonical.listModels(),
      resolveModel: (modelId: string) => canonical.resolveModel(modelId),
      complete: (req: LlmRequest, sig?: AbortSignal) => canonical.complete(req, sig),
      ...(canonical.refreshModels ? { refreshModels: () => canonical.refreshModels!() } : {}),
      ...(canonical.stream ? { stream: (req: LlmRequest, sig?: AbortSignal) => canonical.stream!(req, sig) } : {}),
      ...(canonical.poolStatus ? { poolStatus: () => canonical.poolStatus!() } : {}),
    })
    const seen = new Set<string>()
    const result: Array<LlmProviderAdapter & LlmProviderInfo> = []
    for (const provider of this.adapters.keys()) {
      const owner = this.dispatchOwner(provider)
      if (owner === undefined) continue
      seen.add(provider)
      const canonical = this.registry.getProvider(provider)
      if (canonical) {
        result.push(wrapCanonical(canonical, owner.provider.name))
      } else {
        result.push({
          id: owner.provider.id,
          name: owner.provider.name,
          displayName: owner.provider.name,
          routes: [owner.provider.id],
          listModels: () => [],
          resolveModel: () => undefined,
          complete: async () => {
            throw new LlmError(`Provider "${owner.provider.id}" supports streaming calls only`, 'UNSUPPORTED_OPTION')
          },
        })
      }
    }
    for (const canonical of this.registry.listProviders()) {
      if (seen.has(canonical.id)) continue
      result.push(wrapCanonical(canonical))
    }
    return result
  }

  /**
   * Describe provider routes with a registered adapter, as plain data.
   *
   * This is the Remote face of {@link listAdapters}: it publishes the display
   * metadata and nothing else, so the value survives a wire hop and a
   * reflection artifact.
   * @returns detached provider metadata in registration order.
   */
  @Remote
  listProviders(): LlmProviderInfo[] {
    return this.listAdapters().map(({ id, name }) => ({ id, name }))
  }

  /** Declare configurable provider routes. */
  registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle {
    let held: LlmConfigurableProvider[] = []
    let disposed = false
    const commit = (candidates: readonly LlmConfigurableProvider[]): void => {
      const detached: LlmConfigurableProvider[] = []
      const own = new Set(held.map(entry => entry.provider))
      for (const entry of candidates) {
        if (entry.provider.length === 0 || entry.displayName.length === 0 || entry.settingsNs.length === 0) {
          throw new LlmError('configurable providers need a non-empty provider, displayName, and settingsNs', 'INVALID_DIRECTORY')
        }
        if (entry.settingsPath.some(segment => segment.length === 0)) {
          throw new LlmError(`configurable provider "${entry.provider}" has an empty settingsPath segment`, 'INVALID_DIRECTORY')
        }
        if ((this.directory.has(entry.provider) && !own.has(entry.provider))
          || detached.some(seen => seen.provider === entry.provider)) {
          throw new LlmError(`configurable provider "${entry.provider}" is already declared`, 'DUPLICATE_DIRECTORY')
        }
        detached.push(detachDirectoryEntry(entry))
      }
      for (const entry of held) this.directory.delete(entry.provider)
      for (const entry of detached) this.directory.set(entry.provider, entry)
      held = detached
      this.emitAdaptersUpdated()
    }

    const dispose = this.ctx.effect(function* (this: LlmService) {
      if (entries.length === 0) {
        throw new LlmError('a configurable-provider registration must declare at least one provider', 'INVALID_DIRECTORY')
      }
      commit(entries)
      yield () => {
        disposed = true
        for (const entry of held) this.directory.delete(entry.provider)
        held = []
        this.emitAdaptersUpdated()
      }
    }.bind(this), 'llm.registerConfigurableProviders()')

    const handle = ((): void => void dispose()) as DirectoryRegistrationHandle
    handle.replace = (next: readonly LlmConfigurableProvider[]): void => {
      if (disposed) {
        throw new LlmError('this configurable-provider registration was disposed', 'REGISTRATION_DISPOSED')
      }
      commit(next)
    }
    return handle
  }

  /** List every declared configurable provider. */
  @Remote
  listConfigurableProviders(): LlmConfigurableProvider[] {
    return [...this.directory.values()].map(detachDirectoryEntry)
  }

  /** Offer to interrogate provider endpoints on behalf of a settings namespace. */
  registerModelDiscovery(
    settingsNs: string,
    discover: (
      request: LlmModelDiscoveryRequest,
      signal?: AbortSignal,
    ) => Promise<readonly LlmDiscoveredModel[]>,
  ): () => void {
    const dispose = this.ctx.effect(function* (this: LlmService) {
      if (settingsNs.length === 0) {
        throw new LlmError('model discovery needs a non-empty settings namespace', 'INVALID_DISCOVERY')
      }
      if (this.discoveries.has(settingsNs)) {
        throw new LlmError(`model discovery for "${settingsNs}" is already registered`, 'DUPLICATE_DISCOVERY')
      }
      this.discoveries.set(settingsNs, discover)
      yield () => {
        this.discoveries.delete(settingsNs)
      }
    }.bind(this), 'llm.registerModelDiscovery()')
    return () => void dispose()
  }

  /** Interrogate one provider endpoint for advertised models. */
  async discoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal?: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    const discover = this.discoveries.get(settingsNs)
    if (discover === undefined) {
      throw new LlmError(`no model discovery is registered for "${settingsNs}"`, 'NO_DISCOVERY')
    }
    if ((request.provider ?? '').length === 0 && (request.baseURL ?? '').length === 0) {
      throw new LlmError('model discovery needs a provider route or a baseURL', 'INVALID_DISCOVERY')
    }
    const discovered = signal === undefined
      ? await discover(request)
      : await discover(request, signal)
    const seen = new Set<string>()
    const models: LlmDiscoveredModel[] = []
    for (const model of discovered) {
      if (typeof model.id !== 'string' || model.id.length === 0 || seen.has(model.id)) continue
      seen.add(model.id)
      models.push({
        id: model.id,
        ...(model.name === undefined ? {} : { name: model.name }),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
        ...(model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] }),
      })
    }
    return models
  }

  /** Remote adapter for draft provider interrogation. */
  @Remote('discoverModels')
  async remoteDiscoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    try {
      return await this.discoverModels(settingsNs, request, signal)
    } catch (error: unknown) {
      throw new RemoteError(
        'llm/model-discovery-rejected',
        error instanceof Error ? error.message : String(error),
        {
          settingsNs,
          ...(request.baseURL === undefined ? {} : { baseURL: request.baseURL }),
        },
        { cause: error },
      )
    }
  }

  /** Resolve retry policy captured for one provider route. */
  providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return this.registration(provider).retryPolicy
  }

  /** Resolve provider-side request-image pricing. */
  imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    return this.dispatchOwner(provider)?.adapter.imageRequestPricing(provider, model)
  }

  /** Resolve the image projection for an exact registered model route. */
  imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return this.registration(provider).adapter.imageRequestTarget(provider, model, image)
  }

  /** Resolve deterministic file handle text in the current execution environment. */
  fileRequestText(ref: FileAttachmentRef): string {
    return fileHandleText(ref, this.fileReadPath(ref))
  }

  private detachedModalities(modalities: readonly ModelModality[] | undefined): ModelModality[] | undefined {
    return modalities === undefined ? undefined : [...modalities]
  }

  /** Async per-provider model list (DSH contract). */
  listModels(provider: string): Promise<LlmModelInfo[]>
  /** Sync filtered model descriptor list (Tzs contract). */
  listModels(filter?: ListModelsFilter): readonly ModelDescriptor[]
  listModels(arg?: string | ListModelsFilter): Promise<LlmModelInfo[]> | readonly ModelDescriptor[] {
    if (typeof arg === 'string') {
      return this.listAdapterModels(arg)
    }
    return this.mergeModelCatalog(arg)
  }

  private async listAdapterModels(provider: string): Promise<LlmModelInfo[]> {
    const adapter = this.registration(provider).adapter
    const models = await adapter.listModels(provider)
    const seen = new Set<string>()
    return models.map((model) => {
      if (
        typeof model.provider !== 'string'
        || model.provider !== provider
        || typeof model.id !== 'string'
        || model.id.length === 0
        || typeof model.name !== 'string'
        || model.name.length === 0
        || (model.description !== undefined && typeof model.description !== 'string')
        || seen.has(model.id)
      ) {
        throw new LlmError(`adapter returned invalid or duplicate model metadata for provider "${provider}"`, 'INVALID_CATALOG')
      }
      seen.add(model.id)
      const inputModalities = this.detachedModalities(model.inputModalities)
      const badge = model.badge
      return {
        provider: model.provider,
        id: model.id,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(inputModalities === undefined ? {} : { inputModalities }),
        ...(badge === undefined ? {} : {
          badge: { text: typeof badge.text === 'string' ? badge.text : { ...badge.text }, tone: badge.tone },
        }),
      }
    })
  }

  /** Resolve exact-route metadata from the registered adapter. */
  async resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return this.resolveModelInfoFor(this.registration(provider), model, signal)
  }

  private async resolveModelInfoFor(
    registration: AdapterRegistration,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const resolved = await registration.adapter.resolveModel(registration.provider.id, model, signal)
    return this.normalizeModelInfo(registration, model, resolved)
  }

  private normalizeModelInfo(
    registration: AdapterRegistration,
    model: string,
    resolved: LlmResolvedModelInfo,
  ): LlmResolvedModelInfo {
    const provider = registration.provider.id
    if (
      typeof resolved.provider !== 'string'
      || resolved.provider !== provider
      || typeof resolved.id !== 'string'
      || resolved.id !== model
      || typeof resolved.name !== 'string'
      || resolved.name.length === 0
      || (resolved.description !== undefined && typeof resolved.description !== 'string')
    ) {
      throw new LlmError(
        `adapter returned invalid exact model metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const context = resolved.context
    if (context !== undefined && (!Number.isInteger(context.contextWindow) || context.contextWindow <= 0)) {
      throw new LlmError(
        `adapter returned invalid context metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_CONTEXT',
      )
    }
    const inputModalities = this.detachedModalities(resolved.inputModalities)
    const systemPromptUpdate: string | undefined = resolved.systemPromptUpdate
    if (systemPromptUpdate !== undefined && systemPromptUpdate !== 'in-history') {
      throw new LlmError(
        `adapter returned invalid system prompt update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const toolUpdate: string | undefined = resolved.toolUpdate
    if (toolUpdate !== undefined && toolUpdate !== 'in-history' && toolUpdate !== 'addition-only') {
      throw new LlmError(
        `adapter returned invalid tool update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const defaultMaxTokens = resolved.defaultMaxTokens
    if (defaultMaxTokens !== undefined
      && (!Number.isSafeInteger(defaultMaxTokens) || defaultMaxTokens <= 0)) {
      throw new LlmError(
        `adapter returned invalid default maxTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_MAX_TOKENS',
      )
    }
    const info: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: resolved.name,
      ...(resolved.description === undefined ? {} : { description: resolved.description }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(context === undefined ? {} : { context: { contextWindow: context.contextWindow } }),
      ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
      ...(resolved.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: resolved.systemPromptUpdate }),
      ...(resolved.toolUpdate === undefined ? {} : { toolUpdate: resolved.toolUpdate }),
    }
    const reasoning = resolved.reasoning
    if (reasoning === undefined) return info
    if (reasoning.efforts.length === 0) {
      throw new LlmError(
        `adapter returned invalid reasoning metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    const seen = new Set<string>()
    const efforts = reasoning.efforts.map((effort) => {
      if (
        typeof effort.id !== 'string'
        || effort.id.length === 0
        || typeof effort.name !== 'string'
        || effort.name.length === 0
        || (effort.description !== undefined && typeof effort.description !== 'string')
        || seen.has(effort.id)
      ) {
        throw new LlmError(
          `adapter returned invalid or duplicate reasoning effort metadata for provider "${provider}" model "${model}"`,
          'INVALID_MODEL_REASONING',
        )
      }
      seen.add(effort.id)
      return {
        id: effort.id,
        name: effort.name,
        ...(effort.description === undefined ? {} : { description: effort.description }),
      }
    })
    if (reasoning.defaultEffort !== undefined && !seen.has(reasoning.defaultEffort)) {
      throw new LlmError(
        `adapter returned an unknown default reasoning effort for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    return {
      ...info,
      reasoning: {
        efforts,
        ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      },
    }
  }

  /** Validate call config against exact model capability and materialize adapter defaults. */
  async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> {
    const registration = this.registration(config.provider)
    const info = await this.resolveModelInfoFor(registration, config.model, signal)
    return this.resolveCallWithInfo(config, info).config
  }

  private resolveCallWithInfo(
    config: LlmCallConfig,
    info: LlmResolvedModelInfo,
  ): { config: LlmCallConfig; context?: LlmModelContext; modelInfo: LlmResolvedModelInfo } {
    const defaulted = config.maxTokens === undefined && info.defaultMaxTokens !== undefined
      ? { ...config, maxTokens: info.defaultMaxTokens }
      : config
    const reasoning = info.reasoning
    const requested = defaulted.reasoningEffort
    let resolvedConfig = defaulted
    if (reasoning === undefined) {
      if (requested !== undefined) {
        throw new LlmError(
          `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${requested}"`,
          'UNSUPPORTED_REASONING_EFFORT',
        )
      }
    } else {
      const effective = requested ?? reasoning.defaultEffort
      if (effective !== undefined) {
        if (!reasoning.efforts.some(effort => effort.id === effective)) {
          throw new LlmError(
            `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${effective}"`,
            'UNSUPPORTED_REASONING_EFFORT',
          )
        }
        if (requested !== effective) resolvedConfig = { ...defaulted, reasoningEffort: effective }
      }
    }
    return {
      config: resolvedConfig,
      ...(info.context === undefined ? {} : { context: info.context }),
      modelInfo: info,
    }
  }

  /** Resolve one call under its current adapter registration and bind dispatch to that generation. */
  async prepareCall(
    config: LlmCallConfig,
    signal?: AbortSignal,
    configure?: ConfigureCall,
  ): Promise<PreparedLlmCall> {
    signal?.throwIfAborted()
    const { provider, model, ...controls } = config
    const registration = this.registration(provider)
    const adapterCall = await registration.adapter.prepareCall(provider, model, signal)
    signal?.throwIfAborted()
    const modelInfo = this.normalizeModelInfo(registration, model, adapterCall.model)
    const proposed = configure === undefined
      ? config
      : { ...configure(deepFreeze(structuredClone(controls)), deepFreeze(modelInfo)), provider, model }
    signal?.throwIfAborted()
    const resolved = this.resolveCallWithInfo(proposed, modelInfo)
    const resolvedConfig = deepFreeze(structuredClone(resolved.config))
    const context = resolved.context === undefined
      ? undefined
      : deepFreeze(structuredClone(resolved.context))
    const adapterDefaults = deepFreeze<LlmCallConfigAdapterDefaults>({
      ...(proposed.reasoningEffort === undefined && resolvedConfig.reasoningEffort !== undefined
        ? { reasoningEffort: true }
        : {}),
      ...(proposed.maxTokens === undefined && resolvedConfig.maxTokens !== undefined
        ? { maxTokens: true }
        : {}),
    })
    let dispatched = false
    return Object.freeze({
      config: resolvedConfig,
      retryPolicy: registration.retryPolicy,
      adapterDefaults,
      ...(context === undefined ? {} : { context }),
      ...(modelInfo.inputModalities === undefined
        ? {}
        : { inputModalities: Object.freeze([...modelInfo.inputModalities]) }),
      ...(modelInfo.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: modelInfo.systemPromptUpdate }),
      ...(modelInfo.toolUpdate === undefined ? {} : { toolUpdate: modelInfo.toolUpdate }),
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
        if (dispatched) {
          throw new LlmError('a prepared LLM call can only be dispatched once', 'INVALID_PREPARED_CALL')
        }
        if (!callConfigEquals(options, resolvedConfig)) {
          throw new LlmError(
            'prepared LLM call config changed before adapter dispatch',
            'INVALID_PREPARED_CALL',
          )
        }
        dispatched = true
        return this.streamWithRegistration(options, {
          registration,
          config: resolvedConfig,
          modelInfo,
          dispatch: opts => adapterCall.stream(opts),
        })
      },
    })
  }

  private registration(provider: string): AdapterRegistration {
    const registration = this.dispatchOwner(provider)
    if (!registration) throw new LlmError(`no adapter registered for provider "${provider}"`, 'NO_ADAPTER')
    return registration
  }

  private forAdapter(options: GenerateOptions, adapter: LlmAdapter): GenerateOptions {
    const messages: RequestMessage[] = options.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const source = message.source
      if (source.replayState === undefined) return message
      if (this.owners(source.provider).some(registration => registration.adapter === adapter)) return message
      return freezeMessage({
        ...message,
        source: { kind: 'model', provider: source.provider, model: source.model },
      })
    })
    if (messages.every((message, index) => message === options.messages[index])) return options
    const filtered = { ...options, messages }
    return Object.isFrozen(options) ? deepFreeze(filtered) : filtered
  }

  private fileReadPath(ref: FileAttachmentRef): string | undefined {
    const configured = this.ctx.get('attachmentReadPath')
    if (configured !== undefined) return configured(ref)
    let hostPath: string | undefined
    try {
      hostPath = (this.ctx.get('attachments') as { fileHostPath(ref: FileAttachmentRef): string | undefined } | undefined)?.fileHostPath(ref)
    } catch {
      return undefined
    }
    if (hostPath === undefined) return undefined
    const fs = this.ctx.get('fs') as { processPathFromHostPath(hostPath: string): string | undefined } | undefined
    return fs?.processPathFromHostPath(hostPath)
  }

  private async * adapterStream(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
  ): AsyncGenerator<StreamChunk> {
    let iterator: AsyncIterator<StreamChunk>
    try {
      const registration = prepared?.registration ?? this.registration(options.provider)
      const adapter = registration.adapter
      let modelInfo: LlmResolvedModelInfo
      let resolvedConfig: LlmCallConfig
      let dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>
      if (prepared === undefined) {
        const adapterCall = await adapter.prepareCall(options.provider, options.model, options.signal)
        modelInfo = this.normalizeModelInfo(registration, options.model, adapterCall.model)
        resolvedConfig = this.resolveCallWithInfo(options, modelInfo).config
        dispatch = opts => adapterCall.stream(opts)
      } else {
        modelInfo = prepared.modelInfo
        resolvedConfig = prepared.config
        dispatch = prepared.dispatch
      }
      if (prepared !== undefined && !callConfigEquals(options, resolvedConfig)) {
        throw new LlmError(
          'prepared LLM call config changed before adapter dispatch',
          'INVALID_PREPARED_CALL',
        )
      }
      const resolvedOptions = callConfigEquals(options, resolvedConfig)
        ? options
        : Object.isFrozen(options)
          ? deepFreeze({ ...options, ...resolvedConfig })
          : { ...options, ...resolvedConfig }
      let projectedMessages: readonly RequestMessage[] = resolvedOptions.messages
      if (projectedMessages.some(message => contentHasFile(message.content))) {
        projectedMessages = projectFilesToText(projectedMessages, ref => this.fileReadPath(ref))
      }
      if (modelInfo.inputModalities !== undefined
        && !modelInfo.inputModalities.includes('image')
        && projectedMessages.some(message => contentHasImage(message.content))) {
        projectedMessages = projectImagesForTextModel(projectedMessages)
      }
      const projectedTools = projectToolUpdates(projectedMessages, resolvedOptions.tools, modelInfo.toolUpdate, resolvedOptions.toolHistory)
      projectedMessages = projectedTools.messages
      let projectedOptions = resolvedOptions
      if (projectedMessages !== resolvedOptions.messages || projectedTools.tools !== resolvedOptions.tools) {
        projectedOptions = {
          ...resolvedOptions,
          messages: projectedMessages as RequestMessage[],
          ...(projectedTools.tools === undefined ? {} : { tools: projectedTools.tools as ToolSchema[] }),
        }
        if (Object.isFrozen(resolvedOptions)) deepFreeze(projectedOptions)
      }
      const stream = dispatch(this.forAdapter(projectedOptions, adapter))
      iterator = stream[Symbol.asyncIterator]()
    } catch (error: unknown) {
      yield adapterFailureChunk(error, options.signal)
      return
    }

    let completed = false
    try {
      while (true) {
        let item: { done: true } | { done: false; value: StreamChunk }
        try {
          const next = await iterator.next()
          item = next.done
            ? { done: true }
            : { done: false, value: next.value }
        } catch (error: unknown) {
          completed = true
          yield adapterFailureChunk(error, options.signal)
          return
        }
        if (item.done) {
          completed = true
          return
        }
        yield item.value
      }
    } finally {
      if (!completed) {
        const close = iterator.return?.bind(iterator)
        if (close) await close()
      }
    }
  }

  /** Stream one DSH event-sourced model call (interceptable by `llm/stream` waterfall). */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  /** Stream one canonical Tzs provider request. */
  stream(provider: string, request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>
  stream(
    arg0: GenerateOptions | string,
    request?: LlmRequest,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> | AsyncIterable<LlmStreamChunk> {
    if (typeof arg0 === 'string') {
      return this.registry.stream(arg0, request!, signal)
    }
    return this.streamWithRegistration(arg0)
  }

  private streamWithRegistration(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
  ): AsyncIterable<StreamChunk> {
    return this.ctx.waterfall(
      this,
      'llm/stream',
      options,
      () => this.adapterStream(options, prepared),
    )
  }
}

export { normalizeLlmFailure }
export default LlmService
