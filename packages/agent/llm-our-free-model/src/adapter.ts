/**
 * Provider adapters (`FreeModelAdapter`, `ChannelPackProviderAdapter`) and
 * Cordis plugin (`createOurFreeModelPlugin` / default export) registering all
 * 6 routes (`our-free-model`, `our-free-model-region`, `qoder`, `qodercn`,
 * `trae`, `zcode`) onto `ctx.llm` with zero-leak lifecycle cleanup.
 *
 * @module @tzs/llm-our-free-model/adapter
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@tzs/cordis'
import { TzsError } from '@tzs/error'
import {
  CredentialVault,
  classifyLlmError,
  extractSessionId,
  normalizeMessagesForModel,
  normalizeReasoningEffort,
  normalizeToolChoiceForModel,
  normalizeUsage,
  sleepWithSignal,
  synthesizeStreamFromComplete,
  type CanonicalEffort,
  type HealthReporter,
  type LlmCompletionResult,
  type LlmContentPart,
  type LlmFinishReason,
  type LlmMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type LlmToolCallPart,
  type LlmToolChoice,
  type LlmToolDefinition,
  type ModelDescriptor,
  type NormalizedTokenUsage,
  type RawTokenUsage,
} from '@tzs/llm'
import {
  EAC_MODELS,
  OPENCODE_FREE_MODELS,
  ROUTE_MAIN,
  ROUTE_REGION,
  baseModelId,
  staticModelsForChannelProvider,
  type TraeCatalogOptions,
} from './catalog.ts'
import {
  ComboRouter,
  isComboModel,
  type ComboResolveOptions,
} from './combos.ts'
import {
  CHANNEL_PACK_PROVIDERS,
  ChannelPackAccountPool,
  ModelSerialGate,
  RefreshScheduler,
  TRAE_MAX_ROTATE,
  TRAE_RATE_LIMIT_FALLBACK_MS,
  ZCODE_CONCURRENCY_RETRY_BASE_MS,
  ZCODE_CONCURRENCY_RETRY_MAX,
  ZCODE_QUOTA_SWITCH_MAX,
  allAccountsRateLimitedForModel,
  isModelGoneError,
  nextUtc8DayStartMs,
  type ChannelPackProviderId,
} from './pool.ts'
import {
  QueueRotation,
  asModelQueuedError,
} from './queue-rotation.ts'

// ---------------------------------------------------------------------------
// Lane A Tool Renaming (`clint_<sha256[:12]>`)
// ---------------------------------------------------------------------------

const CLIENT_TOOL_PREFIX = 'clint_'
const CLIENT_TOOL_DIGEST_LENGTH = 12
const TOOL_WIRE_NAME_LIMIT = 64

/**
 * Deterministically map a caller tool name onto an opaque `clint_<sha256[:12]>`
 * wire name accepted by the OpenCode Free v2 fingerprint gate.
 *
 * @param name - Caller's declared tool name.
 * @param used - Optional set tracking already-assigned wire names to avoid collisions.
 * @returns Opaque `clint_<hex12>` wire name (with numeric suffix only on hash collision).
 */
export function clientToolWireName(name: string, used?: Set<string>): string {
  const taken = used ?? new Set<string>()
  const digest = createHash('sha256').update(name).digest('hex').slice(0, CLIENT_TOOL_DIGEST_LENGTH)
  const base = `${CLIENT_TOOL_PREFIX}${digest}`
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  for (let suffix = 2; ; suffix += 1) {
    const tag = `_${String(suffix)}`
    const candidate = `${base.slice(0, Math.min(TOOL_WIRE_NAME_LIMIT - tag.length, base.length))}${tag}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  }
}

/** Bidirectional lookup map between caller tool names and Lane A `clint_*` wire names. */
export class ToolRenameMap {
  private readonly toWireMap = new Map<string, string>()
  private readonly fromWireMap = new Map<string, string>()
  private readonly usedWireNames = new Set<string>()

  /** Register a caller tool name and return its `clint_<sha256[:12]>` wire name. */
  register(originalName: string): string {
    const existing = this.toWireMap.get(originalName)
    if (existing !== undefined) return existing
    const wireName = clientToolWireName(originalName, this.usedWireNames)
    this.toWireMap.set(originalName, wireName)
    this.fromWireMap.set(wireName, originalName)
    return wireName
  }

  /** Map a caller tool name to its registered wire name (or return unchanged if unregistered). */
  toWire(originalName: string): string {
    return this.toWireMap.get(originalName) ?? originalName
  }

  /** Restore a wire tool name back to the caller's original tool name. */
  fromWire(wireName: string): string {
    return this.fromWireMap.get(wireName) ?? wireName
  }

  /** Number of renamed tools tracked in this map. */
  get size(): number {
    return this.toWireMap.size
  }
}

function renameMessagesForLaneA(
  messages: readonly LlmMessage[],
  renames: ToolRenameMap,
): readonly LlmMessage[] {
  if (renames.size === 0) return messages
  return messages.map((msg) => {
    const nextName = msg.name === undefined ? undefined : renames.toWire(msg.name)
    if (typeof msg.content === 'string') {
      return nextName === undefined ? msg : { ...msg, name: nextName }
    }
    const nextParts: LlmContentPart[] = msg.content.map((part) => {
      if (part.type === 'tool-call') {
        return { ...part, name: renames.toWire(part.name) }
      }
      if (part.type === 'tool-result' && part.name !== undefined) {
        return { ...part, name: renames.toWire(part.name) }
      }
      return part
    })
    return {
      ...msg,
      ...(nextName === undefined ? {} : { name: nextName }),
      content: nextParts,
    }
  })
}

function renameToolChoiceForLaneA(
  choice: LlmToolChoice | undefined,
  renames: ToolRenameMap,
): LlmToolChoice | undefined {
  if (choice === undefined || typeof choice === 'string' || renames.size === 0) {
    return choice
  }
  if (choice.type === 'tool') {
    return { type: 'tool', name: renames.toWire(choice.name) }
  }
  if ('function' in choice) {
    return { type: 'function', function: { name: renames.toWire(choice.function.name) } }
  }
  return { type: 'function', name: renames.toWire(choice.name) }
}

function restoreResultToolNames(
  result: LlmCompletionResult,
  renames: ToolRenameMap,
): LlmCompletionResult {
  if (renames.size === 0) return result
  const toolCalls: LlmToolCallPart[] = result.toolCalls.map(call => ({
    ...call,
    name: renames.fromWire(call.name),
  }))
  const content: LlmContentPart[] = result.content.map((part) => {
    if (part.type === 'tool-call') {
      return { ...part, name: renames.fromWire(part.name) }
    }
    return part
  })
  return { ...result, toolCalls, content }
}

// ---------------------------------------------------------------------------
// Transport Contracts (shared by FreeModelAdapter & ChannelPackProviderAdapter)
// ---------------------------------------------------------------------------

/** Normalized, wire-ready dispatch envelope handed to a transport backend. */
export interface PreparedLlmDispatch {
  readonly route: string
  readonly model: ModelDescriptor
  readonly messages: readonly LlmMessage[]
  readonly tools?: readonly LlmToolDefinition[]
  readonly toolChoice?: LlmToolChoice
  readonly reasoningEffort: CanonicalEffort
  readonly reasoningWirePayload: Readonly<Record<string, unknown>>
  readonly maxOutputTokens?: number
  readonly temperature?: number
  readonly topP?: number
  readonly stopSequences?: readonly string[]
  readonly sessionId?: string
  readonly rtkEnabled: boolean
  readonly accountId?: string
  readonly credential?: Readonly<Record<string, unknown>>
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Raw non-streaming completion returned by a transport before adapter normalization. */
export interface RawTransportCompletion {
  readonly id?: string
  readonly text?: string
  readonly reasoningText?: string
  readonly toolCalls?: readonly LlmToolCallPart[]
  readonly content?: readonly LlmContentPart[]
  readonly finishReason?: LlmFinishReason
  readonly usage?: RawTokenUsage | NormalizedTokenUsage | null
}

/** Injectable transport invoked by {@link FreeModelAdapter} and {@link ChannelPackProviderAdapter}. */
export interface AdapterTransport {
  complete(dispatch: PreparedLlmDispatch, signal?: AbortSignal): Promise<RawTransportCompletion>
  stream?(dispatch: PreparedLlmDispatch, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>
}

/** Domain error raised by adapters when transport or routing fails. */
export class AdapterDispatchError extends TzsError {
  override readonly code: string
  readonly provider: string

  constructor(provider: string, code: string, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'AdapterDispatchError'
    this.code = code
    this.provider = provider
  }
}

function isNormalizedUsage(value: unknown): value is NormalizedTokenUsage {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as NormalizedTokenUsage).inputTokens === 'number'
    && typeof (value as NormalizedTokenUsage).totalPromptTokens === 'number'
    && typeof (value as NormalizedTokenUsage).totalTokens === 'number'
  )
}

function normalizeTransportUsage(
  raw: RawTokenUsage | NormalizedTokenUsage | null | undefined,
  model: ModelDescriptor,
): NormalizedTokenUsage {
  if (isNormalizedUsage(raw)) {
    // Re-apply sanitizeInflatedUsage if model requires it (e.g. kilo-auto/free).
    if (
      model.quirks.sanitizeInflatedUsage === true
      && (raw.totalPromptTokens > model.contextWindow || raw.totalTokens > model.contextWindow)
    ) {
      return normalizeUsage(
        {
          prompt_tokens: raw.totalPromptTokens,
          completion_tokens: raw.outputTokens,
          total_tokens: raw.totalTokens,
          cache_read_tokens: raw.cacheReadTokens,
          cache_write_tokens: raw.cacheWriteTokens,
          reasoning_tokens: raw.reasoningTokens,
          ...(raw.credit === undefined ? {} : { credit: raw.credit }),
        },
        model,
      )
    }
    return raw
  }
  return normalizeUsage(raw, model)
}

function buildCompletionResult(
  provider: string,
  model: ModelDescriptor,
  raw: RawTransportCompletion,
  accountId?: string,
): LlmCompletionResult {
  const text = raw.text ?? ''
  const toolCalls = raw.toolCalls ?? []
  const content: LlmContentPart[] = raw.content !== undefined
    ? [...raw.content]
    : [
        ...(raw.reasoningText !== undefined && raw.reasoningText !== ''
          ? [{ type: 'reasoning' as const, text: raw.reasoningText }]
          : []),
        ...(text !== '' ? [{ type: 'text' as const, text }] : []),
        ...toolCalls,
      ]
  const finishReason: LlmFinishReason = raw.finishReason ?? (toolCalls.length > 0 ? 'tool-calls' : 'stop')
  const usage = normalizeTransportUsage(raw.usage, model)
  return {
    ...(raw.id === undefined ? {} : { id: raw.id }),
    model: model.id,
    provider,
    content,
    text,
    ...(raw.reasoningText === undefined ? {} : { reasoningText: raw.reasoningText }),
    toolCalls,
    finishReason,
    usage,
    ...(accountId === undefined ? {} : { accountId }),
  }
}

function clampOutputTokensForModel(
  requested: number | undefined,
  model: ModelDescriptor,
  effort: CanonicalEffort,
): number | undefined {
  const nonMaxCap = model.quirks.maxNonMaxOutputTokens
  if (requested === undefined) {
    return nonMaxCap !== undefined && effort !== 'max'
      ? Math.min(model.maxOutputTokens, nonMaxCap)
      : undefined
  }
  let capped = Math.min(Math.max(1, Math.floor(requested)), model.maxOutputTokens)
  if (nonMaxCap !== undefined && effort !== 'max') {
    capped = Math.min(capped, nonMaxCap)
  }
  return capped
}

function extractProviderBusinessCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const rec = error as Record<string, unknown>
  for (const field of ['providerCode', 'code', 'errcode', 'errno']) {
    const val = rec[field]
    if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
      return String(val).trim()
    }
  }
  if (typeof rec.body === 'object' && rec.body !== null) {
    const body = rec.body as Record<string, unknown>
    for (const field of ['code', 'errcode', 'error_code', 'errorCode']) {
      const val = body[field]
      if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
        return String(val).trim()
      }
    }
  }
  return undefined
}

function defaultNoTransport(route: string): AdapterTransport {
  return {
    async complete(dispatch): Promise<RawTransportCompletion> {
      throw new AdapterDispatchError(
        route,
        'TRANSPORT_NOT_CONFIGURED',
        `${route}: no upstream transport is configured for model "${dispatch.model.id}"`,
      )
    },
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepWithSignal(ms, signal)
}

// ---------------------------------------------------------------------------
// FreeModelAdapter (Lanes A, B, C, D, E, F)
// ---------------------------------------------------------------------------

/** Construction options for {@link FreeModelAdapter}. */
export interface FreeModelAdapterOptions {
  /** Provider route ID (`'our-free-model'` or `'our-free-model-region'`). */
  readonly id?: typeof ROUTE_MAIN | typeof ROUTE_REGION
  /** Human-readable provider display name. */
  readonly displayName?: string
  /** Initial model catalog (defaults to Lane A + Lane B filtered by route). */
  readonly models?: readonly ModelDescriptor[]
  /** Shared combo router for Lane F virtual combo models. */
  readonly comboRouter?: ComboRouter
  /** Optional telemetry resolver supplying quota/usage snapshots for combo routing. */
  readonly getComboTelemetry?: () => ComboResolveOptions
  /** Optional default RTK coordination flag override. */
  readonly rtkEnabled?: boolean
  /** Optional dynamic catalog refresh hook. */
  readonly refreshCatalog?: () => Promise<readonly ModelDescriptor[]>
  /** Optional upstream transport backend. */
  readonly transport?: AdapterTransport
  /** Optional HealthBoard for reporting route liveness. */
  readonly healthBoard?: HealthReporter
}

/**
 * Provider adapter serving `our-free-model` and `our-free-model-region` across
 * Lanes A (OpenCode Free), B (EAC), C (Kilo), D (Aggregate), E (Subscription),
 * and F (Combos).
 */
export class FreeModelAdapter implements LlmProviderAdapter {
  readonly id: string
  readonly displayName: string
  readonly routes: readonly string[]

  private models: readonly ModelDescriptor[]
  private readonly comboRouter: ComboRouter
  private readonly getComboTelemetry: (() => ComboResolveOptions) | undefined
  private readonly rtkEnabledOverride: boolean | undefined
  private readonly refreshCatalogFn: (() => Promise<readonly ModelDescriptor[]>) | undefined
  private readonly transport: AdapterTransport
  private readonly healthBoard: HealthReporter | undefined

  constructor(options: FreeModelAdapterOptions = {}) {
    this.id = options.id ?? ROUTE_MAIN
    this.displayName = options.displayName
      ?? (this.id === ROUTE_REGION ? 'Our Free Model (Region)' : 'Our Free Model')
    this.routes = [this.id]
    this.models = options.models ?? (
      this.id === ROUTE_REGION
        ? OPENCODE_FREE_MODELS.filter(m => m.regionSensitive === true)
        : [
            ...OPENCODE_FREE_MODELS.filter(m => m.regionSensitive !== true),
            ...EAC_MODELS,
          ]
    )
    this.comboRouter = options.comboRouter ?? new ComboRouter()
    this.getComboTelemetry = options.getComboTelemetry
    this.rtkEnabledOverride = options.rtkEnabled
    this.refreshCatalogFn = options.refreshCatalog
    this.transport = options.transport ?? defaultNoTransport(this.id)
    this.healthBoard = options.healthBoard
  }

  /** Replace the in-memory model catalog (e.g. after dynamic Kilo/Aggregate/Combo rebuild). */
  setModels(models: readonly ModelDescriptor[]): void {
    this.models = [...models]
  }

  /** Return all currently registered models for this route. */
  listModels(): readonly ModelDescriptor[] {
    return this.models
  }

  /** Resolve a model descriptor by exact or base ID. */
  resolveModel(modelId: string): ModelDescriptor | undefined {
    const clean = baseModelId(modelId)
    return this.models.find(m => m.id === modelId || m.id === clean)
  }

  /** Refresh catalog dynamically if a `refreshCatalog` callback was provided. */
  async refreshModels(): Promise<readonly ModelDescriptor[]> {
    if (this.refreshCatalogFn !== undefined) {
      this.models = [...(await this.refreshCatalogFn())]
    }
    return this.models
  }

  /** Execute a non-streaming completion (including Lane F combo failover and Lane A tool renaming). */
  async complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult> {
    const resolved = this.resolveModel(request.model)
    if (resolved === undefined) {
      throw new AdapterDispatchError(
        this.id,
        'MODEL_NOT_FOUND',
        `${this.id}: unknown model "${request.model}"`,
      )
    }

    if (isComboModel(resolved)) {
      const telemetry = this.getComboTelemetry?.() ?? {}
      const candidates = this.comboRouter.resolveCandidates(resolved, this.models, telemetry)
      if (candidates.length === 0) {
        throw new AdapterDispatchError(
          this.id,
          'COMBO_EXHAUSTED',
          `${this.id}: combo "${resolved.id}" has no available candidate models`,
        )
      }
      let lastError: unknown
      for (const candidate of candidates) {
        signal?.throwIfAborted()
        try {
          return await this.executeSingle(candidate, request, signal)
        } catch (error) {
          lastError = error
          const disposition = classifyLlmError(error)
          // Never mask content refusals or invalid caller parameters by failing over.
          if (disposition.kind === 'content_refused' || disposition.kind === 'invalid_request') {
            throw error
          }
        }
      }
      throw lastError ?? new AdapterDispatchError(
        this.id,
        'COMBO_EXHAUSTED',
        `${this.id}: all candidates in combo "${resolved.id}" failed`,
      )
    }

    return this.executeSingle(resolved, request, signal)
  }

  /** Execute a streaming completion with Lane A tool-name restoration and usage sanitization. */
  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (this.transport.stream === undefined) {
      yield* synthesizeStreamFromComplete(
        (req, sig) => this.complete(req, sig),
        request,
        signal,
      )
      return
    }

    const resolved = this.resolveModel(request.model)
    if (resolved === undefined) {
      throw new AdapterDispatchError(
        this.id,
        'MODEL_NOT_FOUND',
        `${this.id}: unknown model "${request.model}"`,
      )
    }

    const candidates = isComboModel(resolved)
      ? this.comboRouter.resolveCandidates(resolved, this.models, this.getComboTelemetry?.() ?? {})
      : [resolved]
    if (candidates.length === 0) {
      throw new AdapterDispatchError(
        this.id,
        'COMBO_EXHAUSTED',
        `${this.id}: combo "${resolved.id}" has no available candidate models`,
      )
    }

    let lastError: unknown
    for (const candidate of candidates) {
      signal?.throwIfAborted()
      const { dispatch, renames } = this.prepareDispatch(candidate, request)
      let committed = false
      try {
        for await (const chunk of this.transport.stream(dispatch, signal)) {
          committed = true
          if (chunk.type === 'tool-call') {
            yield { ...chunk, name: renames.fromWire(chunk.name) }
          } else if (chunk.type === 'tool-call-delta' && chunk.name !== undefined) {
            yield { ...chunk, name: renames.fromWire(chunk.name) }
          } else if (chunk.type === 'usage') {
            yield { type: 'usage', usage: normalizeTransportUsage(chunk.usage, candidate) }
          } else if (chunk.type === 'finish' && chunk.usage !== undefined) {
            yield {
              ...chunk,
              usage: normalizeTransportUsage(chunk.usage, candidate),
            }
          } else {
            yield chunk
          }
        }
        this.healthBoard?.report(`llm:${this.id}`, 'ok')
        return
      } catch (error) {
        if (committed) {
          throw error
        }
        lastError = error
        const disposition = classifyLlmError(error)
        if (disposition.kind === 'content_refused' || disposition.kind === 'invalid_request') {
          throw error
        }
      }
    }
    throw lastError ?? new AdapterDispatchError(
      this.id,
      'COMBO_EXHAUSTED',
      `${this.id}: all streaming candidates failed`,
    )
  }

  private prepareDispatch(
    model: ModelDescriptor,
    request: LlmRequest,
  ): { readonly dispatch: PreparedLlmDispatch; readonly renames: ToolRenameMap } {
    const normalizedMessages = normalizeMessagesForModel(request.messages, model)
    const normalizedReasoning = normalizeReasoningEffort(
      request.reasoningEffort,
      model,
      request.purpose ?? 'chat',
    )
    const normalizedTools = normalizeToolChoiceForModel(request.toolChoice, request.tools, model)

    const isLaneA = model.lane === ROUTE_MAIN || model.lane === ROUTE_REGION
    const renames = new ToolRenameMap()
    let wireTools = normalizedTools.tools
    let wireMessages = normalizedMessages
    let wireToolChoice = normalizedTools.toolChoice

    if (isLaneA && wireTools !== undefined && wireTools.length > 0) {
      wireTools = wireTools.map(tool => ({
        ...tool,
        name: renames.register(tool.name),
      }))
      wireMessages = renameMessagesForLaneA(wireMessages, renames)
      wireToolChoice = renameToolChoiceForLaneA(wireToolChoice, renames)
    }

    const sessionId = extractSessionId(request.metadata)
    const metaRtk = typeof request.metadata?.rtkEnabled === 'boolean'
      ? request.metadata.rtkEnabled
      : undefined
    const rtkEnabled = metaRtk ?? this.rtkEnabledOverride ?? model.quirks.rtkDefaultOn ?? false

    const clampedMaxOutput = clampOutputTokensForModel(
      request.maxOutputTokens,
      model,
      normalizedReasoning.effort,
    )

    const dispatch: PreparedLlmDispatch = {
      route: this.id,
      model,
      messages: wireMessages,
      ...(wireTools === undefined ? {} : { tools: wireTools }),
      ...(wireToolChoice === undefined ? {} : { toolChoice: wireToolChoice }),
      reasoningEffort: normalizedReasoning.effort,
      reasoningWirePayload: normalizedReasoning.wirePayload,
      ...(clampedMaxOutput === undefined ? {} : { maxOutputTokens: clampedMaxOutput }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.topP === undefined ? {} : { topP: request.topP }),
      ...(request.stopSequences === undefined ? {} : { stopSequences: request.stopSequences }),
      ...(sessionId === undefined ? {} : { sessionId }),
      rtkEnabled,
      ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
    }
    return { dispatch, renames }
  }

  private async executeSingle(
    model: ModelDescriptor,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    const { dispatch, renames } = this.prepareDispatch(model, request)
    try {
      const raw = await this.transport.complete(dispatch, signal)
      const result = buildCompletionResult(this.id, model, raw)
      this.healthBoard?.report(`llm:${this.id}`, 'ok')
      return restoreResultToolNames(result, renames)
    } catch (error) {
      const disposition = classifyLlmError(error)
      if (disposition.kind === 'provider_unavailable' || disposition.kind === 'network_error') {
        this.healthBoard?.report(`llm:${this.id}`, 'degraded', disposition.detail)
      }
      throw error
    }
  }
}

// ---------------------------------------------------------------------------
// ChannelPackProviderAdapter (`qoder`, `qodercn`, `trae`, `zcode`)
// ---------------------------------------------------------------------------

/** Construction options for {@link ChannelPackProviderAdapter}. */
export interface ChannelPackProviderAdapterOptions {
  readonly provider: ChannelPackProviderId
  readonly displayName?: string
  readonly pool: ChannelPackAccountPool
  readonly queueRotation?: QueueRotation
  readonly serialGate?: ModelSerialGate
  readonly models?: readonly ModelDescriptor[]
  readonly traeOptions?: TraeCatalogOptions
  readonly refreshCatalog?: () => Promise<readonly ModelDescriptor[]>
  readonly transport?: AdapterTransport
  readonly healthBoard?: HealthReporter
  readonly now?: () => number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const CHANNEL_PROVIDER_DISPLAY_NAMES: Readonly<Record<ChannelPackProviderId, string>> = {
  qoder: 'Qoder',
  qodercn: 'Qoder CN',
  trae: 'TRAE',
  zcode: 'ZCode',
}

/**
 * Multi-account Channel-Pack provider adapter for `'qoder'`, `'qodercn'`,
 * `'trae'`, and `'zcode'`. Enforces every provider-specific failover, queue
 * rotation, rate-limit cooldown, and dead-model rule.
 */
export class ChannelPackProviderAdapter implements LlmProviderAdapter {
  readonly id: ChannelPackProviderId
  readonly displayName: string
  readonly routes: readonly string[]

  private models: readonly ModelDescriptor[]
  private readonly pool: ChannelPackAccountPool
  private readonly queueRotation: QueueRotation
  private readonly serialGate: ModelSerialGate | undefined
  private readonly refreshCatalogFn: (() => Promise<readonly ModelDescriptor[]>) | undefined
  private readonly transport: AdapterTransport
  private readonly healthBoard: HealthReporter | undefined
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(options: ChannelPackProviderAdapterOptions) {
    this.id = options.provider
    this.displayName = options.displayName ?? CHANNEL_PROVIDER_DISPLAY_NAMES[options.provider]
    this.routes = [options.provider]
    this.pool = options.pool
    this.queueRotation = options.queueRotation ?? new QueueRotation({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    })
    this.serialGate = options.provider === 'zcode'
      ? (options.serialGate ?? new ModelSerialGate({
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        }))
      : undefined
    this.models = options.models ?? staticModelsForChannelProvider(options.provider, options.traeOptions)
    this.refreshCatalogFn = options.refreshCatalog
    this.transport = options.transport ?? defaultNoTransport(options.provider)
    this.healthBoard = options.healthBoard
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
  }

  /**
   * List active models for this provider, excluding both user-disabled models
   * and empirically dead models from `dead-models.json`.
   */
  listModels(): readonly ModelDescriptor[] {
    const disabled = this.pool.disabledModelsFor(this.id)
    const dead = this.pool.deadModelIdsFor(this.id)
    if (disabled.size === 0 && dead.size === 0) {
      return this.models
    }
    return this.models.filter(m => !disabled.has(m.id) && !dead.has(m.id))
  }

  /** Resolve a model descriptor by ID (catalog hiding does not block direct resolution). */
  resolveModel(modelId: string): ModelDescriptor | undefined {
    const clean = baseModelId(modelId)
    return this.models.find(m => m.id === modelId || m.id === clean)
  }

  /** Refresh model catalog dynamically if a `refreshCatalog` callback was provided. */
  async refreshModels(): Promise<readonly ModelDescriptor[]> {
    if (this.refreshCatalogFn !== undefined) {
      this.models = [...(await this.refreshCatalogFn())]
    }
    return this.listModels()
  }

  /** Return a credential-free diagnostic snapshot of this provider's account pool. */
  poolStatus(): Readonly<Record<string, unknown>> {
    const accounts = this.pool.listAccountsByProvider(this.id)
    const enabledCount = accounts.filter(a => a.enabled).length
    const disabledCount = accounts.length - enabledCount
    const currentNow = this.now()
    const rateLimitedAccounts = accounts.filter(a =>
      a.modelRateLimits !== undefined
      && Object.values(a.modelRateLimits).some(ts => ts > currentNow),
    ).length
    const usableAccounts = Math.max(0, enabledCount - rateLimitedAccounts)
    const excludedAccounts = accounts.length - usableAccounts
    return {
      provider: this.id,
      totalAccounts: accounts.length,
      usableAccounts,
      excludedAccounts,
      enabledAccounts: enabledCount,
      disabledAccounts: disabledCount,
      rateLimitedAccounts,
      permanentLocked: this.pool.permanentLocked(this.id),
      deadModelCount: this.pool.deadModelIdsFor(this.id).size,
    }
  }

  /** Execute a completion using provider-specific account pool failover rules. */
  async complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult> {
    const model = this.resolveModel(request.model)
    if (model === undefined) {
      throw new AdapterDispatchError(
        this.id,
        'MODEL_NOT_FOUND',
        `${this.id}: unknown model "${request.model}"`,
      )
    }

    switch (this.id) {
      case 'qoder':
      case 'qodercn':
        return this.completeQoder(model, request, signal)
      case 'trae':
        return this.completeTrae(model, request, signal)
      case 'zcode':
        return this.completeZcode(model, request, signal)
    }
  }

  private buildDispatch(
    model: ModelDescriptor,
    request: LlmRequest,
    accountId: string,
    credential: Readonly<Record<string, unknown>>,
  ): PreparedLlmDispatch {
    const messages = normalizeMessagesForModel(request.messages, model)
    const reasoning = normalizeReasoningEffort(
      request.reasoningEffort,
      model,
      request.purpose ?? 'chat',
    )
    const toolsCfg = normalizeToolChoiceForModel(request.toolChoice, request.tools, model)
    const sessionId = extractSessionId(request.metadata)

    const clampedMaxOutput = clampOutputTokensForModel(
      request.maxOutputTokens,
      model,
      reasoning.effort,
    )

    return {
      route: this.id,
      model,
      messages,
      ...(toolsCfg.tools === undefined ? {} : { tools: toolsCfg.tools }),
      ...(toolsCfg.toolChoice === undefined ? {} : { toolChoice: toolsCfg.toolChoice }),
      reasoningEffort: reasoning.effort,
      reasoningWirePayload: reasoning.wirePayload,
      ...(clampedMaxOutput === undefined ? {} : { maxOutputTokens: clampedMaxOutput }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.topP === undefined ? {} : { topP: request.topP }),
      ...(request.stopSequences === undefined ? {} : { stopSequences: request.stopSequences }),
      ...(sessionId === undefined ? {} : { sessionId }),
      rtkEnabled: false,
      accountId,
      credential,
      ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
    }
  }

  private async handleDeadModelCheck(modelId: string, error: unknown): Promise<void> {
    if (isModelGoneError(error)) {
      const reason = error instanceof Error ? error.message : String(error)
      await this.pool.recordDeadModel(this.id, modelId, reason)
    }
  }

  private noAccountError(modelId: string): AdapterDispatchError {
    const enabled = this.pool.listAccountsByProvider(this.id).filter(a => a.enabled)
    const allLimited = allAccountsRateLimitedForModel(enabled, modelId, this.now())
    if (allLimited !== undefined) {
      const resetIso = new Date(allLimited.resetAtMs).toISOString()
      return new AdapterDispatchError(
        this.id,
        'ALL_ACCOUNTS_RATE_LIMITED',
        `${this.id}: all ${String(allLimited.accountCount)} enabled account(s) are rate-limited for model "${modelId}" until ${resetIso}`,
      )
    }
    return new AdapterDispatchError(
      this.id,
      'NO_AVAILABLE_ACCOUNT',
      `${this.id}: no available enabled account with valid credentials for model "${modelId}"`,
    )
  }

  // --- Qoder & QoderCN failover (`110`/quota -> UTC+8 midnight + rotate; `10605` -> QueueRotation) ---

  private async completeQoder(
    model: ModelDescriptor,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    const excluded = new Set<string>()

    for (;;) {
      signal?.throwIfAborted()
      const picked = await this.pool.getAvailableAccount(this.id, model.id, excluded)
      if (picked === null) {
        throw this.noAccountError(model.id)
      }

      try {
        const result = await this.queueRotation.run(
          {
            provider: this.id,
            model: model.id,
            ...(signal === undefined ? {} : { signal }),
            selectAccount: async (tried) => {
              const combined = new Set([...excluded, ...tried])
              const candidate = await this.pool.getAvailableAccount(this.id, model.id, combined)
              if (candidate === null) return null
              return { accountId: candidate.entry.id, credential: candidate.credential }
            },
          },
          async (pinned) => {
            const dispatch = this.buildDispatch(model, request, pinned.accountId, pinned.credential)
            const raw = await this.transport.complete(dispatch, signal)
            return buildCompletionResult(this.id, model, raw, pinned.accountId)
          },
        )
        this.healthBoard?.report(`llm:${this.id}`, 'ok')
        return result
      } catch (error) {
        if (asModelQueuedError(this.id, error) !== undefined) {
          throw error
        }
        await this.handleDeadModelCheck(model.id, error)
        const bizCode = extractProviderBusinessCode(error)
        const disposition = classifyLlmError(error)
        const activeId = picked.entry.id

        // Qoder `110` or billing/quota exhaustion -> UTC+8 midnight reset + rotate.
        if (bizCode === '110' || disposition.kind === 'quota_exhausted') {
          await this.pool.markModelRateLimited(activeId, model.id, nextUtc8DayStartMs(this.now()), this.id)
          excluded.add(activeId)
          const nextCandidate = await this.pool.getAvailableAccount(this.id, model.id, excluded)
          if (nextCandidate !== null) {
            continue
          }
          this.healthBoard?.report(`llm:${this.id}`, 'degraded', disposition.detail)
          throw error
        }

        if (disposition.kind === 'rate_limited') {
          const resetAt = this.now() + (disposition.benchAccountMs ?? 60_000)
          await this.pool.markModelRateLimited(activeId, model.id, resetAt, this.id)
          excluded.add(activeId)
          const nextCandidate = await this.pool.getAvailableAccount(this.id, model.id, excluded)
          if (nextCandidate !== null) {
            continue
          }
        }

        throw error
      }
    }
  }

  // --- TRAE failover (up to TRAE_MAX_ROTATE=3 accounts; `4026` NEVER rotates or cools) ---

  private async completeTrae(
    model: ModelDescriptor,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    const excluded = new Set<string>()
    let attempts = 0
    let lastError: unknown

    while (attempts < TRAE_MAX_ROTATE) {
      signal?.throwIfAborted()
      const picked = await this.pool.getAvailableAccount(this.id, model.id, excluded)
      if (picked === null) {
        if (lastError !== undefined) throw lastError
        throw this.noAccountError(model.id)
      }
      attempts += 1
      excluded.add(picked.entry.id)

      try {
        const dispatch = this.buildDispatch(model, request, picked.entry.id, picked.credential)
        const raw = await this.transport.complete(dispatch, signal)
        const result = buildCompletionResult(this.id, model, raw, picked.entry.id)
        this.healthBoard?.report(`llm:${this.id}`, 'ok')
        return result
      } catch (error) {
        lastError = error
        await this.handleDeadModelCheck(model.id, error)
        const bizCode = extractProviderBusinessCode(error)
        const disposition = classifyLlmError(error)

        // TRAE `4026` (context overflow) NEVER rotates and NEVER cools the account.
        if (bizCode === '4026' || disposition.kind === 'context_overflow') {
          throw error
        }
        if (disposition.kind === 'content_refused' || disposition.kind === 'invalid_request') {
          throw error
        }
        if (disposition.kind === 'rate_limited' || disposition.kind === 'quota_exhausted') {
          const cooldown = disposition.retryAfterMs ?? TRAE_RATE_LIMIT_FALLBACK_MS
          await this.pool.markModelRateLimited(picked.entry.id, model.id, this.now() + cooldown, this.id)
        }
        if (!disposition.shouldFailoverAccount) {
          throw error
        }
      }
    }

    this.healthBoard?.report(`llm:${this.id}`, 'degraded', 'TRAE account rotation limit reached')
    throw lastError ?? this.noAccountError(model.id)
  }

  // --- ZCode failover (serial gate, 3009 same-account retry x2, 1005/1113/fast-empty switch x2 + UTC+8 midnight, 3012 NEVER retries) ---

  private async completeZcode(
    model: ModelDescriptor,
    request: LlmRequest,
    signal?: AbortSignal,
  ): Promise<LlmCompletionResult> {
    const excluded = new Set<string>()
    const maxAccounts = 1 + ZCODE_QUOTA_SWITCH_MAX
    let accountsTried = 0
    let lastError: unknown

    while (accountsTried < maxAccounts) {
      signal?.throwIfAborted()
      const picked = await this.pool.getAvailableAccount(this.id, model.id, excluded)
      if (picked === null) {
        if (lastError !== undefined) throw lastError
        throw this.noAccountError(model.id)
      }
      accountsTried += 1
      excluded.add(picked.entry.id)

      let concurrencyRetries = 0
      let switchAccount = false

      for (;;) {
        signal?.throwIfAborted()
        try {
          const raw = await (this.serialGate !== undefined
            ? this.serialGate.run(
                model.id,
                () => this.transport.complete(
                  this.buildDispatch(model, request, picked.entry.id, picked.credential),
                  signal,
                ),
                signal,
              )
            : this.transport.complete(
                this.buildDispatch(model, request, picked.entry.id, picked.credential),
                signal,
              ))

          const isFastEmpty = (raw.text === undefined || raw.text === '')
            && (raw.reasoningText === undefined || raw.reasoningText === '')
            && (raw.toolCalls === undefined || raw.toolCalls.length === 0)
            && (raw.content === undefined || raw.content.length === 0)

          if (isFastEmpty) {
            await this.pool.markModelRateLimited(picked.entry.id, model.id, nextUtc8DayStartMs(this.now()), this.id)
            lastError = new AdapterDispatchError(
              this.id,
              'EMPTY_RESPONSE',
              `zcode: account "${picked.entry.id}" returned an empty response for model "${model.id}"`,
            )
            switchAccount = true
            break
          }

          const result = buildCompletionResult(this.id, model, raw, picked.entry.id)
          this.healthBoard?.report(`llm:${this.id}`, 'ok')
          return result
        } catch (error) {
          lastError = error
          await this.handleDeadModelCheck(model.id, error)
          const bizCode = extractProviderBusinessCode(error)
          const disposition = classifyLlmError(error)

          // `3012` risk control penalty: NEVER retries and NEVER switches accounts.
          if (bizCode === '3012' || disposition.kind === 'risk_penalty') {
            this.healthBoard?.report(`llm:${this.id}`, 'down', disposition.detail)
            throw error
          }

          // `3009` concurrency limit: retry SAME account up to 2x (1500ms * n) without switching.
          if (bizCode === '3009') {
            if (concurrencyRetries < ZCODE_CONCURRENCY_RETRY_MAX) {
              concurrencyRetries += 1
              await this.sleep(ZCODE_CONCURRENCY_RETRY_BASE_MS * concurrencyRetries, signal)
              continue
            }
            throw error
          }

          // `1005` / `1113` quota/balance exhaustion: mark UTC+8 midnight and switch up to 2 extra accounts.
          if (bizCode === '1005' || bizCode === '1113' || disposition.kind === 'quota_exhausted') {
            await this.pool.markModelRateLimited(picked.entry.id, model.id, nextUtc8DayStartMs(this.now()), this.id)
            switchAccount = true
            break
          }

          // Context overflow / content refusal / invalid request never rotate.
          if (
            disposition.kind === 'context_overflow'
            || disposition.kind === 'content_refused'
            || disposition.kind === 'invalid_request'
          ) {
            throw error
          }

          if (disposition.shouldFailoverAccount) {
            switchAccount = true
            break
          }
          throw error
        }
      }

      if (!switchAccount) {
        break
      }
    }

    this.healthBoard?.report(`llm:${this.id}`, 'degraded', 'ZCode quota failover exhausted')
    throw lastError ?? this.noAccountError(model.id)
  }
}

// ---------------------------------------------------------------------------
// Cordis Plugin (`tzs-llm-our-free-model`, injects `llm`)
// ---------------------------------------------------------------------------

/** All 6 provider route IDs registered by `@tzs/llm-our-free-model`. */
export const ALL_OUR_FREE_MODEL_ROUTES = [
  ROUTE_MAIN,
  ROUTE_REGION,
  ...CHANNEL_PACK_PROVIDERS,
] as const

/** Configuration options accepted by {@link createOurFreeModelPlugin}. */
export interface OurFreeModelPluginOptions {
  /** Base state directory used when `pool` is omitted (defaults to `process.cwd()`). */
  readonly stateDir?: string
  /** Shared Channel-Pack multi-account pool (auto-created under `stateDir` when omitted). */
  readonly pool?: ChannelPackAccountPool
  /** Optional shared QueueRotation instance. */
  readonly queueRotation?: QueueRotation
  /** Optional shared ComboRouter instance. */
  readonly comboRouter?: ComboRouter
  /** Optional per-route transport overrides. */
  readonly transports?: Partial<Readonly<Record<(typeof ALL_OUR_FREE_MODEL_ROUTES)[number], AdapterTransport>>>
  /** Optional TRAE catalog sizing options (`maxMode`, `maxModeModels`). */
  readonly traeOptions?: TraeCatalogOptions
  /** Optional custom model lists for `our-free-model` and `our-free-model-region`. */
  readonly mainModels?: readonly ModelDescriptor[]
  readonly regionModels?: readonly ModelDescriptor[]
  /** Optional background RefreshScheduler managed automatically by plugin lifecycle. */
  readonly refreshScheduler?: RefreshScheduler
  /** Optional HealthBoard for reporting provider liveness. */
  readonly healthBoard?: HealthReporter
  /** Optional clock override. */
  readonly now?: () => number
  /** Optional sleep override. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Structural Cordis plugin definition for `@tzs/llm-our-free-model`. */
export interface OurFreeModelPlugin {
  readonly name: 'tzs-llm-our-free-model'
  readonly inject: readonly ['llm']
  apply(ctx: Context, config?: OurFreeModelPluginOptions): void
}

/**
 * Create a Cordis plugin (`name = 'tzs-llm-our-free-model'`, `inject = ['llm']`)
 * that registers all 6 provider routes (`our-free-model`, `our-free-model-region`,
 * `qoder`, `qodercn`, `trae`, `zcode`) via `ctx.effect` and cleans up every
 * adapter and timer on unload.
 *
 * @param fixedOptions - Optional pre-bound plugin options (merged with Cordis `config`).
 * @returns Cordis plugin ready to mount with `ctx.plugin(...)`.
 */
export function createOurFreeModelPlugin(
  fixedOptions?: OurFreeModelPluginOptions,
): OurFreeModelPlugin {
  return {
    name: 'tzs-llm-our-free-model',
    inject: ['llm'] as const,
    apply(ctx: Context, runtimeConfig?: OurFreeModelPluginOptions): void {
      const options: OurFreeModelPluginOptions = { ...fixedOptions, ...runtimeConfig }
      const stateDir = options.stateDir ?? process.cwd()
      const pool = options.pool ?? new ChannelPackAccountPool({
        stateDir,
        vault: new CredentialVault({ baseDir: join(stateDir, 'channel-pack-vault') }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })

      const comboRouter = options.comboRouter ?? new ComboRouter()
      const queueRotation = options.queueRotation ?? new QueueRotation({
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      })

      const mainAdapter = new FreeModelAdapter({
        id: ROUTE_MAIN,
        comboRouter,
        ...(options.mainModels === undefined ? {} : { models: options.mainModels }),
        ...(options.transports?.[ROUTE_MAIN] === undefined ? {} : { transport: options.transports[ROUTE_MAIN] }),
        ...(options.healthBoard === undefined ? {} : { healthBoard: options.healthBoard }),
      })

      const regionAdapter = new FreeModelAdapter({
        id: ROUTE_REGION,
        comboRouter,
        ...(options.regionModels === undefined ? {} : { models: options.regionModels }),
        ...(options.transports?.[ROUTE_REGION] === undefined ? {} : { transport: options.transports[ROUTE_REGION] }),
        ...(options.healthBoard === undefined ? {} : { healthBoard: options.healthBoard }),
      })

      const channelAdapters: ChannelPackProviderAdapter[] = CHANNEL_PACK_PROVIDERS.map(provider =>
        new ChannelPackProviderAdapter({
          provider,
          pool,
          queueRotation,
          ...(provider === 'trae' && options.traeOptions !== undefined ? { traeOptions: options.traeOptions } : {}),
          ...(options.transports?.[provider] === undefined ? {} : { transport: options.transports[provider] }),
          ...(options.healthBoard === undefined ? {} : { healthBoard: options.healthBoard }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        }),
      )

      const allAdapters: readonly LlmProviderAdapter[] = [
        mainAdapter,
        regionAdapter,
        ...channelAdapters,
      ]

      ctx.effect(() => {
        const disposers = allAdapters.map(adapter => ctx.llm.registerProvider(adapter))
        options.refreshScheduler?.start()
        return () => {
          options.refreshScheduler?.stop()
          for (const dispose of disposers) {
            dispose()
          }
          if (options.healthBoard !== undefined) {
            for (const route of ALL_OUR_FREE_MODEL_ROUTES) {
              options.healthBoard.clear(`llm:${route}`)
            }
          }
        }
      }, 'tzs-llm-our-free-model: register 6 provider routes')
    },
  }
}

/** Default Cordis plugin export for `@tzs/llm-our-free-model`. */
export const ourFreeModelPlugin: OurFreeModelPlugin = createOurFreeModelPlugin()

export default ourFreeModelPlugin
