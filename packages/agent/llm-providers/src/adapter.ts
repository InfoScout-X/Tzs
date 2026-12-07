// 复用形态: F2 | 来源: packages/agent/llm/src/normalizers.ts:755
import {
  normalizeUsage,
  type CanonicalEffort, type LlmCompletionResult, type LlmContentPart, type LlmProviderAdapter,
  type LlmRequest, type LlmStreamChunk, type LlmToolCallPart, type ModelDescriptor,
} from '@tzs/llm'
import { ProviderError } from './errors.ts'
import { readFrames, requestHttp } from './http.ts'
import { chatMessages, messagesBody, responsesInput, toolName } from './messages.ts'
import { StreamOutput, type StreamProtocol } from './streams.ts'

export interface ProviderModelConfig {
  readonly id: string
  readonly displayName?: string
  readonly tools?: boolean
  readonly vision?: boolean
  readonly reasoning?: boolean
  readonly reasoningEfforts?: readonly CanonicalEffort[]
  readonly defaultReasoningEffort?: CanonicalEffort
  readonly contextWindow?: number
  readonly realServingCeiling?: number
  readonly maxOutputTokens?: number
}

export interface ProviderModel extends ModelDescriptor {
  readonly tools: boolean
}

export interface ProviderOptions {
  readonly id?: string
  readonly displayName?: string
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly models?: readonly ProviderModelConfig[]
  readonly responseHeaderTimeoutMs?: number
}

export interface OpenAIProviderOptions extends ProviderOptions {
  readonly protocol?: 'openai-chat' | 'openai-responses'
  readonly includeStreamUsage?: boolean
}

export interface MessagesProviderOptions extends ProviderOptions {
  readonly apiVersion?: string
  readonly adaptiveThinking?: boolean
}

export interface OllamaProviderOptions extends ProviderOptions {
  readonly numCtx?: number
  readonly think?: boolean | 'low' | 'medium' | 'high'
}

export interface ByokProviderAdapter extends LlmProviderAdapter {
  refreshModels(): Promise<readonly ProviderModel[]>
  listModels(): readonly ProviderModel[]
  resolveModel(modelId: string): ProviderModel | undefined
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>
}

interface AdapterConfig {
  readonly id: string
  readonly displayName: string
  readonly local?: boolean
  readonly contextLimit?: number
  readonly protocol: StreamProtocol
  readonly baseUrl: string
  readonly endpoint: string
  readonly options: ProviderOptions
  readonly headers: HeadersInit
  readonly body: (request: LlmRequest, model: ProviderModel) => unknown
}

export function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

const noEffort: readonly CanonicalEffort[] = Object.freeze(['off'])
const reasoningEfforts: readonly CanonicalEffort[] = Object.freeze(['off', 'low', 'medium', 'high'])

function descriptor(config: AdapterConfig, model: ProviderModelConfig): ProviderModel {
  const wire = config.protocol === 'ollama' ? 'openai-chat' : config.protocol
  const messages = wire === 'messages-v1'
  const local = config.local === true
  const supported = model.reasoning === true
  const efforts = !supported ? noEffort : model.reasoningEfforts === undefined ? reasoningEfforts
    : Object.freeze<CanonicalEffort[]>([...new Set<CanonicalEffort>(['off', ...model.reasoningEfforts])])
  const defaultEffort = model.defaultReasoningEffort !== undefined && efforts.includes(model.defaultReasoningEffort)
    ? model.defaultReasoningEffort : 'off'
  const ceiling = config.contextLimit === undefined ? model.realServingCeiling
    : Math.min(model.realServingCeiling ?? Infinity, config.contextLimit)
  return Object.freeze({
    id: model.id,
    provider: config.id,
    origin: 'external',
    displayName: model.displayName ?? model.id,
    wire,
    tools: model.tools === true,
    contextWindow: positiveInteger(model.contextWindow) ?? config.contextLimit ?? 0,
    ...(ceiling === undefined ? {} : { realServingCeiling: ceiling }),
    maxOutputTokens: positiveInteger(model.maxOutputTokens) ?? 4096,
    vision: model.vision === true,
    isFree: local,
    wireOverheadTokens: 0,
    reasoning: Object.freeze({
      supported, canDisable: true, efforts,
      defaultEffort,
      dialect: !supported ? 'none' : messages ? 'token_ladder' : wire === 'openai-responses' ? 'reasoning_object' : 'reasoning_effort',
      alwaysThinkingFactor: 1,
    }),
    caching: Object.freeze({
      mode: config.protocol === 'ollama' ? 'none' : messages ? 'explicit-breakpoints' : 'implicit-prefix',
      accounting: messages ? 'disjoint' : 'inclusive', perAccountIsolated: false,
    }),
    pricing: Object.freeze({ kind: local ? 'free' : 'metered' }),
    quirks: Object.freeze({
      disallowDeveloperRole: messages || config.protocol === 'ollama', requireSystemHead: false,
      disallowToolChoiceNone: messages || config.protocol === 'ollama',
      dsmlRecovery: false, requiresStreamIncludeUsage: false,
    }),
  } satisfies ProviderModel)
}

export function bearer(apiKey: string | undefined): HeadersInit {
  return apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }
}

export function baseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw ProviderError.normalize(error, 'INVALID_REQUEST')
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw ProviderError.normalize(undefined, 'INVALID_REQUEST')
  }
  return url.href.replace(/\/+$/, '')
}

export type ModelDiscovery = () => Promise<readonly ProviderModelConfig[]>

export class HttpProviderAdapter implements ByokProviderAdapter {
  readonly id: string
  readonly displayName: string
  readonly routes = Object.freeze(['default'])
  readonly #headers: HeadersInit
  readonly #config: AdapterConfig
  readonly #discover: ModelDiscovery | undefined
  readonly #timeout: number | undefined
  readonly #configured: readonly ProviderModelConfig[]
  #models: readonly ProviderModel[]
  #refresh: Promise<readonly ProviderModel[]> | undefined

  constructor(config: AdapterConfig, discover?: ModelDiscovery) {
    this.id = config.options.id ?? config.id
    this.displayName = config.options.displayName ?? config.displayName
    this.#config = { ...config, id: this.id, baseUrl: baseUrl(config.options.baseUrl ?? config.baseUrl) }
    this.#headers = { 'content-type': 'application/json', ...config.headers }
    this.#discover = discover
    this.#timeout = config.options.responseHeaderTimeoutMs ?? (config.protocol === 'ollama' ? 120_000 : undefined)
    if (this.#timeout !== undefined && (positiveInteger(this.#timeout) === undefined || this.#timeout > 2_147_483_647)) {
      throw ProviderError.normalize(undefined, 'INVALID_REQUEST')
    }
    this.#configured = (config.options.models ?? []).map(model => ({ ...model }))
    this.#models = this.catalog([])
  }

  private catalog(discovered: readonly ProviderModelConfig[]): readonly ProviderModel[] {
    const models = new Map(discovered.map(model => [model.id, model]))
    for (const model of this.#configured) models.set(model.id, { ...models.get(model.id), ...model })
    return Object.freeze([...models.values()].map(model => descriptor(this.#config, model)))
  }

  listModels(): readonly ProviderModel[] {
    return this.#models
  }

  resolveModel(modelId: string): ProviderModel | undefined {
    return this.#models.find(model => model.id === modelId)
  }

  async refreshModels(): Promise<readonly ProviderModel[]> {
    if (this.#discover === undefined) return this.#models
    this.#refresh ??= this.#discover().then(models => {
      this.#models = this.catalog(models)
      return this.#models
    }).catch((error: unknown) => {
      throw ProviderError.normalize(error)
    }).finally(() => { this.#refresh = undefined })
    return this.#refresh
  }

  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncGenerator<LlmStreamChunk> {
    const config = this.#config
    try {
      if (signal?.aborted) throw ProviderError.normalize(undefined, 'ABORTED')
      const model = this.resolveModel(request.model) ?? descriptor(config, { id: request.model })
      const body = config.body(request, model)
      const response = await requestHttp(config.baseUrl + config.endpoint, this.#headers, body, signal, this.#timeout)
      const output = new StreamOutput(config.protocol)
      let hasContent = false
      for await (const frame of readFrames(response, config.protocol !== 'ollama')) {
        for (const chunk of output.read(frame)) {
          hasContent ||= isContentChunk(chunk)
          yield chunk
        }
        if (output.finish !== undefined && config.protocol !== 'openai-chat') break
      }
      if (output.finish !== undefined) {
        for (const chunk of output.finishTools()) {
          hasContent = true
          yield chunk
        }
      }
      if (!hasContent) throw ProviderError.normalize(undefined, 'EMPTY_RESPONSE')
      if (output.finish === undefined) throw ProviderError.normalize(undefined, 'STREAM_CLOSED')
      yield { type: 'finish', finishReason: output.finish, usage: normalizeUsage(output.usage, model) }
    } catch (error) {
      throw ProviderError.normalize(error, signal?.aborted ? 'ABORTED' : undefined)
    }
  }

  async complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult> {
    const content: LlmContentPart[] = []
    const toolCalls: LlmToolCallPart[] = []
    let text = ''
    let reasoningText = ''
    for await (const chunk of this.stream(request, signal)) {
      const last = content.at(-1)
      if (chunk.type === 'text-delta') {
        text += chunk.text
        if (last?.type === 'text') content[content.length - 1] = { type: 'text', text: last.text + chunk.text }
        else content.push({ type: 'text', text: chunk.text })
      } else if (chunk.type === 'reasoning-delta') {
        reasoningText += chunk.text
        const signature = chunk.signature ?? (last?.type === 'reasoning' ? last.signature : undefined)
        const reasoning: LlmContentPart = {
          type: 'reasoning', text: (last?.type === 'reasoning' ? last.text : '') + chunk.text,
          ...(signature === undefined ? {} : { signature, signed: true }),
          originProvider: this.id, originModel: request.model,
        }
        if (last?.type === 'reasoning') content[content.length - 1] = reasoning
        else content.push(reasoning)
      } else if (chunk.type === 'tool-call') {
        content.push(chunk)
        toolCalls.push(chunk)
      } else if (chunk.type === 'finish' && chunk.usage !== undefined) {
        return {
          text, content, toolCalls, model: request.model, provider: this.id,
          ...(reasoningText === '' ? {} : { reasoningText }),
          finishReason: chunk.finishReason, usage: chunk.usage,
        }
      }
    }
    throw ProviderError.normalize(undefined, 'STREAM_CLOSED')
  }
}

export function isContentChunk(chunk: LlmStreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta': case 'reasoning-delta': return chunk.text.length > 0
    case 'tool-call': return chunk.name.length > 0
    case 'tool-call-delta': return Boolean(chunk.name || chunk.argumentsDelta)
    default: return false
  }
}

function openAIBody(request: LlmRequest, responses: boolean, includeUsage: boolean): unknown {
  const name = toolName(request.toolChoice)
  const tools = request.tools?.map(tool => {
    const fn = { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict }
    return responses ? { type: 'function', ...fn } : { type: 'function', function: fn }
  })
  const choice = name === undefined ? request.toolChoice
    : responses ? { type: 'function', name } : { type: 'function', function: { name } }
  const effort = request.reasoningEffort === 'off' ? 'none' : request.reasoningEffort === 'max' ? 'xhigh' : request.reasoningEffort
  return {
    model: request.model, stream: true, temperature: request.temperature, top_p: request.topP, tools, tool_choice: choice,
    ...(responses ? {
      input: responsesInput(request), max_output_tokens: request.maxOutputTokens,
      ...(effort === undefined ? {} : { reasoning: { effort } }),
    } : {
      messages: chatMessages(request), max_tokens: request.maxOutputTokens, stop: request.stopSequences,
      reasoning_effort: effort, ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
    }),
  }
}

export function createOpenAICompatibleProvider(options: OpenAIProviderOptions = {}): ByokProviderAdapter {
  const responses = options.protocol === 'openai-responses'
  return new HttpProviderAdapter({
    id: 'openai-compatible', displayName: 'OpenAI Compatible',
    protocol: options.protocol ?? 'openai-chat', baseUrl: 'https://api.openai.com/v1',
    endpoint: responses ? '/responses' : '/chat/completions',
    options, headers: bearer(options.apiKey),
    body: request => openAIBody(request, responses, options.includeStreamUsage ?? true),
  })
}

export function createMessagesProvider(options: MessagesProviderOptions & { readonly baseUrl: string }): ByokProviderAdapter {
  return new HttpProviderAdapter({
    id: 'anthropic-messages', displayName: 'Anthropic Messages', protocol: 'messages-v1',
    baseUrl: options.baseUrl, endpoint: '/messages', options,
    headers: { 'anthropic-version': options.apiVersion ?? '2023-06-01', ...(options.apiKey === undefined ? {} : { 'x-api-key': options.apiKey }) },
    body: (request, model) => messagesBody(request, request.maxOutputTokens ?? model.maxOutputTokens, options.adaptiveThinking ?? false),
  })
}

export function createLocalChatProvider(options: OpenAIProviderOptions, discover: ModelDiscovery): ByokProviderAdapter {
  return new HttpProviderAdapter({
    id: 'lm-studio', displayName: 'LM Studio', protocol: 'openai-chat', local: true, baseUrl: 'http://127.0.0.1:1234/v1',
    endpoint: '/chat/completions', options, headers: bearer(options.apiKey),
    body: request => openAIBody(request, false, options.includeStreamUsage ?? true),
  }, discover)
}
