/**
 * Bidirectional adapter bridge connecting `@tzs/llm`'s canonical `LlmProviderAdapter`
 * implementations (WorkBuddy CN/Global, Our-Free-Model, channel packs) to the
 * event-sourced `LlmRuntime` (`GenerateOptions` / `StreamChunk`) and dual-source
 * priority model selector (§7.3).
 *
 * @module @tzs/llm/bridge
 */

import { brandString } from '@tzs/brand'
import type { AttachmentStore } from '@tzs/attachment'
import { synthesizeStreamFromComplete } from './utils.ts'
import { normalizeLlmFailure } from './protocol/adapter-failure.ts'
import { ToolCallId, type ReasoningEffortId } from './protocol/brand.ts'
import { LlmAdapter } from './protocol/runtime.ts'
import type {
  CanonicalEffort,
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmContentPart,
  LlmFinishReason,
  LlmMessage,
  LlmModelInfo,
  LlmProviderInfo,
  LlmRequest,
  LlmResolvedModelInfo,
  LlmStreamChunk,
  LlmToolDefinition,
  ModelDescriptor,
  ModelModality,
  NormalizedTokenUsage,
  RequestMessage,
  StreamChunk,
  TokenUsage,
} from './types.ts'
import type { LlmProviderAdapter } from './registry.ts'

const WORKBUDDY_CN_PROVIDERS = ['workbuddy-cn', 'workbuddy'] as const
const WORKBUDDY_GLOBAL_PROVIDERS = ['workbuddy-global'] as const
const OFM_PROVIDERS = ['our-free-model', 'our-free-model-global', 'qoder', 'qodercn', 'trae', 'zcode'] as const
const PREFERRED_WORKBUDDY_MODELS = ['hy4flash', 'hy4-flash', 'hy4-preview'] as const

const CANONICAL_EFFORT_SET = new Set<string>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function toModalities(model: Pick<ModelDescriptor, 'vision'>): ModelModality[] {
  return model.vision ? ['text', 'image'] : ['text']
}

function convertContentBlock(block: ContentBlock): LlmContentPart {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'reasoning':
      return { type: 'reasoning', text: block.text }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: String(block.id),
        name: block.name,
        arguments: block.arguments,
      }
    case 'image':
      return block.offloaded === true
        ? { type: 'text', text: `[offloaded image ${String(block.attachment.attachmentId)}]` }
        : {
            type: 'image',
            mimeType: block.attachment.mediaType,
            offloaded: false,
            offloadRef: String(block.attachment.attachmentId),
          }
    case 'file':
      return {
        type: 'text',
        text: `[file ${block.attachment.name} (${String(block.attachment.bytes)} bytes)]`,
      }
    case 'tool-addition':
      return { type: 'text', text: `[tool added: ${block.toolName}]` }
    case 'tool-removal':
      return { type: 'text', text: `[tool removed: ${block.toolName}]` }
    default:
      return { type: 'text', text: '' }
  }
}

/** Project a request message without reading attachment bytes. */
export function projectCanonicalMessage(
  message: RequestMessage,
  parts: LlmContentPart[] = message.content.map(convertContentBlock),
): LlmMessage {
  if (message.role !== 'tool') return { role: message.role, content: parts }
  const toolCallId = String(message.toolCallId)
  return {
    role: 'tool',
    toolCallId,
    content: [{
      type: 'tool-result',
      toolCallId,
      content: parts,
      ...(message.isError === true ? { isError: true } : {}),
    }],
  }
}

async function toCanonicalMessages(options: GenerateOptions, readImage?: AttachmentStore['readImage']): Promise<LlmMessage[]> {
  const out: LlmMessage[] = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    out.push({ role: 'system', content: options.system })
  }
  for (const msg of options.messages as readonly RequestMessage[]) {
    const parts: LlmContentPart[] = []
    for (const block of msg.content) {
      if (readImage !== undefined && block.type === 'image' && block.offloaded !== true) {
        const stored = await readImage(block.attachment, options.signal)
        parts.push({ type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') })
      } else {
        parts.push(convertContentBlock(block))
      }
    }
    out.push(projectCanonicalMessage(msg, parts))
  }
  return out
}

function toCanonicalTools(options: GenerateOptions): readonly LlmToolDefinition[] | undefined {
  if (!options.tools || options.tools.length === 0) return undefined
  return options.tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }))
}

function toCanonicalEffort(effort: ReasoningEffortId | undefined): CanonicalEffort | undefined {
  if (effort === undefined) return undefined
  const raw = String(effort)
  return CANONICAL_EFFORT_SET.has(raw) ? (raw as CanonicalEffort) : undefined
}

function toProtocolUsage(u: NormalizedTokenUsage): TokenUsage {
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    ...(Number.isFinite(u.totalTokens) ? { totalTokens: u.totalTokens } : {}),
    ...(u.cacheReadTokens > 0 ? { cacheReadTokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens > 0 ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
    ...(u.reasoningTokens > 0 ? { reasoningTokens: u.reasoningTokens } : {}),
  }
}

function toFinishReason(finishReason: LlmFinishReason, sawToolCall: boolean): FinishReason {
  switch (finishReason) {
    case 'length':
      return { kind: 'max-tokens' }
    case 'tool-calls':
      return { kind: 'tool-calls' }
    case 'cancelled':
      return { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } }
    case 'content-filter':
      return { kind: 'error', failure: { message: 'Response refused by content filter', code: 'CONTENT_REFUSED' } }
    case 'error':
      return { kind: 'error', failure: { message: 'Provider finished with error', code: 'SERVER' } }
    case 'stop':
    case 'unknown':
    default:
      return sawToolCall ? { kind: 'tool-calls' } : { kind: 'stop' }
  }
}

/**
 * Wrap a canonical {@link LlmProviderAdapter} inside a DSH-compatible {@link LlmAdapter}
 * so `ReactLoopAgent`, `LlmRetry`, `TokenMeter`, and `CompactionBasic` can stream
 * directly through WorkBuddy, Our-Free-Model, and channel-pack adapters.
 */
export function createProviderLlmAdapter(adapter: LlmProviderAdapter, readImage?: AttachmentStore['readImage']): LlmAdapter {
  class ProviderBridgeAdapter extends LlmAdapter {
    override providerInfo(provider: string): LlmProviderInfo {
      return { id: provider, name: adapter.displayName || provider }
    }

    override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
      return adapter.listModels()
        .filter(m => m.isHidden !== true)
        .map(m => ({
          provider,
          id: m.id,
          name: m.displayName || m.id,
          inputModalities: toModalities(m),
        }))
    }

    override async resolveModel(
      provider: string,
      model: string,
      _signal?: AbortSignal,
    ): Promise<LlmResolvedModelInfo> {
      const desc = adapter.resolveModel(model)
      if (!desc) {
        return { provider, id: model, name: model, inputModalities: ['text'] }
      }
      const contextWindow = Math.max(
        1,
        Math.floor(Math.min(desc.contextWindow, desc.realServingCeiling ?? desc.contextWindow)),
      )
      return {
        provider,
        id: desc.id,
        name: desc.displayName || desc.id,
        inputModalities: toModalities(desc),
        context: { contextWindow },
        ...(desc.maxOutputTokens > 0 ? { defaultMaxTokens: desc.maxOutputTokens } : {}),
        ...(desc.reasoning.supported && desc.reasoning.efforts.length > 0
          ? {
              reasoning: {
                efforts: desc.reasoning.efforts.map(e => ({
                  id: brandString<ReasoningEffortId>(e),
                  name: e,
                })),
                defaultEffort: brandString<ReasoningEffortId>(desc.reasoning.defaultEffort),
              },
            }
          : {}),
      }
    }

    override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      const tools = toCanonicalTools(options)
      const reasoningEffort = toCanonicalEffort(options.reasoningEffort)
      const request: LlmRequest = {
        model: options.model,
        messages: await toCanonicalMessages(options, readImage),
        stream: true,
        ...(tools !== undefined ? { tools } : {}),
        ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.stop !== undefined ? { stopSequences: options.stop } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
        ...(options.sessionId !== undefined ? { metadata: { sessionId: String(options.sessionId) } } : {}),
      }

      const rawStream: AsyncIterable<LlmStreamChunk> = adapter.stream !== undefined
        ? adapter.stream(request, options.signal)
        : synthesizeStreamFromComplete((req, sig) => adapter.complete(req, sig), request, options.signal)

      type OpenBlock =
        | { index: number; kind: 'reasoning'; text: string }
        | { index: number; kind: 'text'; text: string }
        | { index: number; kind: 'tool-call'; id: string; name: string; arguments: string }

      let nextIndex = 0
      let open: OpenBlock | undefined
      let sawToolCall = false
      let usageEmitted = false

      const flushOpen = function* (): Generator<StreamChunk> {
        if (!open) return
        if (open.kind === 'reasoning') {
          yield { type: 'block-end', index: open.index, block: { type: 'reasoning', text: open.text } }
        } else if (open.kind === 'text') {
          yield { type: 'block-end', index: open.index, block: { type: 'text', text: open.text } }
        } else {
          yield {
            type: 'block-end',
            index: open.index,
            block: {
              type: 'tool-call',
              id: ToolCallId(open.id),
              name: open.name,
              arguments: open.arguments,
            },
          }
        }
        open = undefined
      }

      let finished = false
      for await (const chunk of rawStream) {
        if (options.signal?.aborted) {
          yield* flushOpen()
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Aborted', code: 'ABORTED' } } }
          return
        }
        switch (chunk.type) {
          case 'reasoning-delta': {
            if (open !== undefined && open.kind !== 'reasoning') {
              yield* flushOpen()
              open = undefined
            }
            let block: Extract<OpenBlock, { kind: 'reasoning' }>
            if (open === undefined) {
              const index = nextIndex++
              block = { index, kind: 'reasoning', text: '' }
              open = block
              yield { type: 'block-start', index, blockType: 'reasoning' }
            } else {
              block = open
            }
            block.text += chunk.text
            yield { type: 'reasoning-delta', index: block.index, text: chunk.text }
            break
          }
          case 'text-delta': {
            if (open !== undefined && open.kind !== 'text') {
              yield* flushOpen()
              open = undefined
            }
            let block: Extract<OpenBlock, { kind: 'text' }>
            if (open === undefined) {
              const index = nextIndex++
              block = { index, kind: 'text', text: '' }
              open = block
              yield { type: 'block-start', index, blockType: 'text' }
            } else {
              block = open
            }
            block.text += chunk.text
            yield { type: 'text-delta', index: block.index, text: chunk.text }
            break
          }
          case 'tool-call-delta': {
            if (open !== undefined && (open.kind !== 'tool-call' || open.id !== chunk.id)) {
              yield* flushOpen()
              open = undefined
            }
            sawToolCall = true
            let block: Extract<OpenBlock, { kind: 'tool-call' }>
            if (open === undefined) {
              const index = nextIndex++
              block = {
                index,
                kind: 'tool-call',
                id: chunk.id,
                name: chunk.name ?? '',
                arguments: '',
              }
              open = block
              yield { type: 'block-start', index, blockType: 'tool-call' }
            } else {
              block = open
              if (chunk.name && !block.name) {
                block.name = chunk.name
              }
            }
            block.arguments += chunk.argumentsDelta
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(chunk.id),
              ...(chunk.name !== undefined ? { name: chunk.name } : {}),
              argumentsDelta: chunk.argumentsDelta,
            }
            break
          }
          case 'tool-call': {
            yield* flushOpen()
            sawToolCall = true
            const index = nextIndex++
            const callId = ToolCallId(chunk.id)
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index,
              id: callId,
              name: chunk.name,
              argumentsDelta: chunk.arguments,
            }
            yield {
              type: 'block-end',
              index,
              block: { type: 'tool-call', id: callId, name: chunk.name, arguments: chunk.arguments },
            }
            break
          }
          case 'usage': {
            yield* flushOpen()
            usageEmitted = true
            yield { type: 'usage', usage: toProtocolUsage(chunk.usage) }
            break
          }
          case 'error': {
            yield* flushOpen()
            finished = true
            yield { type: 'finish', reason: { kind: 'error', failure: normalizeLlmFailure(chunk.error) } }
            return
          }
          case 'finish': {
            yield* flushOpen()
            if (chunk.usage && !usageEmitted) {
              usageEmitted = true
              yield { type: 'usage', usage: toProtocolUsage(chunk.usage) }
            }
            finished = true
            yield { type: 'finish', reason: toFinishReason(chunk.finishReason, sawToolCall) }
            return
          }
        }
      }

      if (!finished) {
        yield* flushOpen()
        yield { type: 'finish', reason: sawToolCall ? { kind: 'tool-calls' } : { kind: 'stop' } }
      }
    }
  }

  return new ProviderBridgeAdapter()
}

/** Minimal surface required by {@link resolveDualSourceModelSelection}. */
export interface DualSourceSelectionHost {
  listProviders(): readonly { readonly id: string }[]
  listModels(provider: string): Promise<readonly { readonly id: string }[]>
  getProvider?(providerId: string): LlmProviderAdapter | undefined
}

/** Resolved dual-source model route for an Agent session (§7.3). */
export interface ResolvedDualSourceSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortId
}

/**
 * Resolve default `(provider, model, reasoningEffort)` following §7.3 priority:
 * 1. Explicit `(provider, model)` when registered;
 * 2. WorkBuddy CN (`workbuddy` / `workbuddy-cn`) preferring `hy4flash` / `hy4-flash` / `hy4-preview`;
 * 3. WorkBuddy Global (`workbuddy-global`) preferring `hy4flash` / `hy4-flash` / `hy4-preview`;
 * 4. WorkBuddy CN primary (first advertised model);
 * 5. Our-Free-Model healthy pool (`our-free-model`, `our-free-model-global`, `qoder`, `qodercn`, `trae`, `zcode`);
 * 6. Any other registered provider's first advertised model.
 */
export async function resolveDualSourceModelSelection(
  llm: DualSourceSelectionHost,
  explicit?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: ReasoningEffortId },
): Promise<ResolvedDualSourceSelection | undefined> {
  const registered = new Set(llm.listProviders().map(p => p.id))

  if (explicit?.provider && explicit.model && registered.has(explicit.provider)) {
    return {
      provider: explicit.provider,
      model: explicit.model,
      ...(explicit.reasoningEffort !== undefined ? { reasoningEffort: explicit.reasoningEffort } : {}),
    }
  }

  const modelsFor = async (providerId: string): Promise<readonly { readonly id: string }[]> => {
    const adapter = llm.getProvider?.(providerId)
    if (adapter !== undefined) {
      const visible = adapter.listModels().filter(m => m.isHidden !== true)
      if (visible.length > 0) return visible
    }
    try {
      return await llm.listModels(providerId)
    } catch {
      return []
    }
  }

  const pickPreferred = (
    models: readonly { readonly id: string }[],
    preferredIds: readonly string[],
  ): string | undefined => {
    for (const wanted of preferredIds) {
      const hit = models.find(m => m.id === wanted || m.id.toLowerCase().includes(wanted))
      if (hit) return hit.id
    }
    return undefined
  }

  // Tier 2: WorkBuddy CN preferring fast hy4flash models
  for (const pid of WORKBUDDY_CN_PROVIDERS) {
    if (!registered.has(pid)) continue
    const models = await modelsFor(pid)
    const fast = pickPreferred(models, PREFERRED_WORKBUDDY_MODELS)
    if (fast) return { provider: pid, model: fast }
  }

  // Tier 3: WorkBuddy Global preferring hy4flash/hy4-flash/hy4-preview, then any model
  for (const pid of WORKBUDDY_GLOBAL_PROVIDERS) {
    if (!registered.has(pid)) continue
    const models = await modelsFor(pid)
    const fast = pickPreferred(models, PREFERRED_WORKBUDDY_MODELS)
    if (fast) return { provider: pid, model: fast }
    if (models[0]) return { provider: pid, model: models[0].id }
  }

  // Tier 4: WorkBuddy CN primary model
  for (const pid of WORKBUDDY_CN_PROVIDERS) {
    if (!registered.has(pid)) continue
    const models = await modelsFor(pid)
    if (models[0]) return { provider: pid, model: models[0].id }
  }

  // Tier 5: Our-Free-Model / channel packs
  for (const pid of OFM_PROVIDERS) {
    if (!registered.has(pid)) continue
    const models = await modelsFor(pid)
    if (models[0]) return { provider: pid, model: models[0].id }
  }

  // Tier 6: Any other registered provider
  for (const pid of registered) {
    const models = await modelsFor(pid)
    if (models[0]) return { provider: pid, model: models[0].id }
  }

  return undefined
}
