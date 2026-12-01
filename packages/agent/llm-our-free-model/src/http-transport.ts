/**
 * Real OpenAI-compatible HTTP/SSE {@link AdapterTransport} for `@tzs/llm-our-free-model`
 * and its Channel-Pack routes (`our-free-model`, `our-free-model-region`, `qoder`,
 * `qodercn`, `trae`, `zcode`), closing the gap between catalog registration and live
 * upstream HTTP execution.
 *
 * @module @tzs/llm-our-free-model/http-transport
 */

import type {
  LlmContentPart,
  LlmFinishReason,
  LlmMessage,
  LlmStreamChunk,
  LlmToolCallPart,
  RawTokenUsage,
} from '@tzs/llm'
import { redactSecrets } from '@tzs/outbound-guard'
import type {
  AdapterTransport,
  PreparedLlmDispatch,
  RawTransportCompletion,
} from './adapter.ts'
import { ROUTE_MAIN, ROUTE_REGION } from './catalog.ts'
import type { ChannelPackProviderId } from './pool.ts'

/** Default upstream OpenAI-compatible gateway base URLs per route (overridable via config/env). */
export const DEFAULT_ROUTE_BASE_URLS: Readonly<
  Record<typeof ROUTE_MAIN | typeof ROUTE_REGION | ChannelPackProviderId, string>
> = {
  [ROUTE_MAIN]: 'https://opencode.ai/zen/v1',
  [ROUTE_REGION]: 'https://opencode.ai/zen/v1',
  qoder: 'https://api.qoder.com/v1',
  qodercn: 'https://api.qoder.cn/v1',
  trae: 'https://api.trae.ai/v1',
  zcode: 'https://open.bigmodel.cn/api/coding/paas/v4',
}

/** Configuration options for {@link createOpenAiCompatibleTransport}. */
export interface OpenAiHttpTransportOptions {
  /** Base URL (without trailing slash) for `/chat/completions`. */
  readonly baseUrl: string
  /** Optional static Bearer token / API key fallback when `dispatch.credential` omits one. */
  readonly apiKey?: string
  /** Optional static extra HTTP headers merged into every request. */
  readonly headers?: Readonly<Record<string, string>>
  /** Request timeout in milliseconds (default `120_000`). */
  readonly timeoutMs?: number
  /** Pluggable `fetch` implementation for tests or custom proxies. */
  readonly fetchImpl?: typeof fetch
}

/** Structured HTTP error thrown by {@link createOpenAiCompatibleTransport} for classifier & failover inspection. */
export class UpstreamHttpError extends Error {
  readonly status: number
  readonly providerCode: string | number | undefined
  readonly body: unknown
  readonly headers: Readonly<Record<string, string>>

  constructor(
    message: string,
    options: {
      readonly status: number
      readonly providerCode?: string | number
      readonly body?: unknown
      readonly headers?: Readonly<Record<string, string>>
    },
  ) {
    super(message)
    this.name = 'UpstreamHttpError'
    this.status = options.status
    this.providerCode = options.providerCode
    this.body = options.body
    this.headers = options.headers ?? {}
  }
}

function resolveAuthToken(
  dispatch: PreparedLlmDispatch,
  fallbackApiKey: string | undefined,
): string | undefined {
  const cred = dispatch.credential
  if (cred !== undefined) {
    for (const field of ['accessToken', 'access_token', 'token', 'apiKey', 'api_key', 'jwt']) {
      const value = cred[field]
      if (typeof value === 'string' && value.trim() !== '') {
        return value.trim()
      }
    }
  }
  if (fallbackApiKey !== undefined && fallbackApiKey.trim() !== '') {
    return fallbackApiKey.trim()
  }
  return undefined
}

function resolveBaseUrl(dispatch: PreparedLlmDispatch, defaultBaseUrl: string): string {
  const credBase = dispatch.credential?.['baseUrl']
  if (typeof credBase === 'string' && credBase.trim() !== '') {
    return credBase.trim().replace(/\/+$/u, '')
  }
  const metaBase = dispatch.metadata?.['baseUrl']
  if (typeof metaBase === 'string' && metaBase.trim() !== '') {
    return metaBase.trim().replace(/\/+$/u, '')
  }
  return defaultBaseUrl.replace(/\/+$/u, '')
}

function serializeMessage(msg: LlmMessage): Record<string, unknown> {
  if (typeof msg.content === 'string') {
    return {
      role: msg.role,
      content: msg.content,
      ...(msg.name === undefined ? {} : { name: msg.name }),
      ...(msg.toolCallId === undefined ? {} : { tool_call_id: msg.toolCallId }),
    }
  }

  const textParts: string[] = []
  const toolCalls: Record<string, unknown>[] = []
  const multiParts: Record<string, unknown>[] = []
  let hasImage = false

  for (const part of msg.content) {
    switch (part.type) {
      case 'text':
        textParts.push(part.text)
        multiParts.push({ type: 'text', text: part.text })
        break
      case 'image':
        hasImage = true
        multiParts.push({
          type: 'image_url',
          image_url: { url: part.url ?? (part.data !== undefined ? `data:${part.mimeType ?? 'image/png'};base64,${part.data}` : '') },
        })
        break
      case 'tool-call':
        toolCalls.push({
          id: part.id,
          type: 'function',
          function: { name: part.name, arguments: part.arguments },
        })
        break
      case 'tool-result':
        textParts.push(typeof part.content === 'string' ? part.content : JSON.stringify(part.content))
        break
      case 'reasoning':
        break
    }
  }

  return {
    role: msg.role,
    content: hasImage ? multiParts : textParts.join('\n'),
    ...(msg.name === undefined ? {} : { name: msg.name }),
    ...(msg.toolCallId === undefined ? {} : { tool_call_id: msg.toolCallId }),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  }
}

function buildRequestBody(dispatch: PreparedLlmDispatch, stream: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: dispatch.model.id,
    messages: dispatch.messages.map(serializeMessage),
    stream,
    ...(stream && dispatch.model.quirks.requiresStreamIncludeUsage
      ? { stream_options: { include_usage: true } }
      : {}),
    ...(dispatch.maxOutputTokens === undefined ? {} : { max_tokens: dispatch.maxOutputTokens }),
    ...(dispatch.temperature === undefined ? {} : { temperature: dispatch.temperature }),
    ...(dispatch.topP === undefined ? {} : { top_p: dispatch.topP }),
    ...(dispatch.stopSequences === undefined ? {} : { stop: dispatch.stopSequences }),
    ...(dispatch.tools !== undefined && dispatch.tools.length > 0
      ? {
          tools: dispatch.tools.map(t => ({
            type: 'function',
            function: {
              name: t.name,
              ...(t.description === undefined ? {} : { description: t.description }),
              parameters: t.parameters,
            },
          })),
        }
      : {}),
    ...(dispatch.toolChoice === undefined ? {} : { tool_choice: dispatch.toolChoice }),
    ...dispatch.reasoningWirePayload,
  }
  return payload
}

function mapFinishReason(raw: unknown): LlmFinishReason {
  switch (raw) {
    case 'stop':
      return 'stop'
    case 'length':
    case 'max_tokens':
      return 'length'
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls'
    case 'content_filter':
      return 'content-filter'
    default:
      return 'unknown'
  }
}

function extractBusinessCodeFromBody(body: unknown): string | number | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const rec = body as Record<string, unknown>
  for (const field of ['code', 'errcode', 'error_code', 'errorCode']) {
    const val = rec[field]
    if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
      return val
    }
  }
  const nested = rec['error']
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    const errRec = nested as Record<string, unknown>
    for (const field of ['code', 'errcode', 'type']) {
      const val = errRec[field]
      if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
        return val
      }
    }
  }
  return undefined
}

async function throwHttpFailure(route: string, response: Response): Promise<never> {
  let rawText = ''
  try {
    rawText = await response.text()
  } catch {
    rawText = ''
  }
  let parsedBody: unknown = rawText
  try {
    parsedBody = JSON.parse(rawText)
  } catch {
    // Keep text body.
  }
  const headers: Record<string, string> = {}
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter !== null) headers['retry-after'] = retryAfter
  const providerCode = extractBusinessCodeFromBody(parsedBody)
  const sanitized = redactSecrets(rawText).slice(0, 300)
  throw new UpstreamHttpError(
    `${route}: upstream HTTP ${String(response.status)}${sanitized === '' ? '' : `: ${sanitized}`}`,
    {
      status: response.status,
      ...(providerCode === undefined ? {} : { providerCode }),
      body: parsedBody,
      headers,
    },
  )
}

function parseJsonCompletion(doc: Record<string, unknown>): RawTransportCompletion {
  const choices = Array.isArray(doc['choices']) ? doc['choices'] : []
  const first = choices[0] as Record<string, unknown> | undefined
  const message = (first?.['message'] as Record<string, unknown> | undefined) ?? {}
  const text = typeof message['content'] === 'string' ? message['content'] : ''
  const reasoningText = typeof message['reasoning_content'] === 'string'
    ? message['reasoning_content']
    : typeof message['reasoning'] === 'string'
      ? message['reasoning']
      : undefined
  const rawToolCalls = Array.isArray(message['tool_calls']) ? message['tool_calls'] : []
  const toolCalls: LlmToolCallPart[] = []
  for (let idx = 0; idx < rawToolCalls.length; idx += 1) {
    const item = rawToolCalls[idx] as Record<string, unknown> | undefined
    const fn = item?.['function'] as Record<string, unknown> | undefined
    const name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
    if (name === '') continue
    toolCalls.push({
      type: 'tool-call',
      id: typeof item?.['id'] === 'string' && item['id'] !== '' ? item['id'] : `call_${String(idx)}`,
      name,
      arguments: typeof fn?.['arguments'] === 'string' ? fn['arguments'] : '{}',
    })
  }
  const content: LlmContentPart[] = [
    ...(reasoningText !== undefined && reasoningText !== ''
      ? [{ type: 'reasoning' as const, text: reasoningText }]
      : []),
    ...(text !== '' ? [{ type: 'text' as const, text }] : []),
    ...toolCalls,
  ]
  const rawUsage = doc['usage']
  const usage = typeof rawUsage === 'object' && rawUsage !== null && !Array.isArray(rawUsage)
    ? (rawUsage as RawTokenUsage)
    : undefined

  return {
    ...(typeof doc['id'] === 'string' ? { id: doc['id'] } : {}),
    text,
    ...(reasoningText === undefined ? {} : { reasoningText }),
    toolCalls,
    content,
    finishReason: mapFinishReason(first?.['finish_reason']),
    ...(usage === undefined ? {} : { usage }),
  }
}

async function* parseSseFrames(response: Response): AsyncIterable<Record<string, unknown>> {
  const body = response.body
  if (body === null) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value !== undefined) {
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/gu, '\n')
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const data = trimmed.slice(5).trim()
          if (data === '' || data === '[DONE]') continue
          try {
            const parsed: unknown = JSON.parse(data)
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              yield parsed as Record<string, unknown>
            }
          } catch {
            // Skip keepalive or malformed comment frames.
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Create a live OpenAI-compatible HTTP/SSE {@link AdapterTransport}.
 *
 * @param options - Base URL, optional API key, headers, timeout, and fetch implementation.
 * @returns {@link AdapterTransport} supporting both `complete()` and `stream()`.
 */
export function createOpenAiCompatibleTransport(
  options: OpenAiHttpTransportOptions,
): AdapterTransport {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 120_000

  function buildHeaders(dispatch: PreparedLlmDispatch, accept: string): Record<string, string> {
    const token = resolveAuthToken(dispatch, options.apiKey)
    return {
      'Content-Type': 'application/json',
      Accept: accept,
      ...(options.headers ?? {}),
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    }
  }

  function combinedSignal(signal: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs)
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  }

  return {
    async complete(dispatch, signal): Promise<RawTransportCompletion> {
      const url = `${resolveBaseUrl(dispatch, options.baseUrl)}/chat/completions`
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(dispatch, 'application/json'),
        body: JSON.stringify(buildRequestBody(dispatch, false)),
        signal: combinedSignal(signal),
      })
      if (!response.ok) {
        await throwHttpFailure(dispatch.route, response)
      }
      const doc = (await response.json()) as Record<string, unknown>
      return parseJsonCompletion(doc)
    },

    async *stream(dispatch, signal): AsyncIterable<LlmStreamChunk> {
      const url = `${resolveBaseUrl(dispatch, options.baseUrl)}/chat/completions`
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(dispatch, 'text/event-stream'),
        body: JSON.stringify(buildRequestBody(dispatch, true)),
        signal: combinedSignal(signal),
      })
      if (!response.ok) {
        await throwHttpFailure(dispatch.route, response)
      }

      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('application/json')) {
        const parsed = parseJsonCompletion((await response.json()) as Record<string, unknown>)
        if (parsed.reasoningText !== undefined && parsed.reasoningText !== '') {
          yield { type: 'reasoning-delta', text: parsed.reasoningText }
        }
        if (parsed.text !== undefined && parsed.text !== '') {
          yield { type: 'text-delta', text: parsed.text }
        }
        for (const call of parsed.toolCalls ?? []) {
          yield { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }
        }
        yield { type: 'finish', finishReason: parsed.finishReason ?? 'stop' }
        return
      }

      const toolAccum = new Map<number, { id: string; name: string; arguments: string }>()
      let finishReason: LlmFinishReason = 'stop'

      for await (const frame of parseSseFrames(response)) {
        const choices = Array.isArray(frame['choices']) ? frame['choices'] : []
        const first = choices[0] as Record<string, unknown> | undefined
        if (first?.['finish_reason'] !== undefined && first['finish_reason'] !== null) {
          finishReason = mapFinishReason(first['finish_reason'])
        }
        const delta = first?.['delta'] as Record<string, unknown> | undefined
        if (delta !== undefined) {
          const reasoning = typeof delta['reasoning_content'] === 'string'
            ? delta['reasoning_content']
            : typeof delta['reasoning'] === 'string'
              ? delta['reasoning']
              : undefined
          if (reasoning !== undefined && reasoning.length > 0) {
            yield { type: 'reasoning-delta', text: reasoning }
          }
          if (typeof delta['content'] === 'string' && delta['content'].length > 0) {
            yield { type: 'text-delta', text: delta['content'] }
          }
          const deltaTools = delta['tool_calls']
          if (Array.isArray(deltaTools)) {
            for (const rawCall of deltaTools) {
              if (typeof rawCall !== 'object' || rawCall === null) continue
              const rec = rawCall as Record<string, unknown>
              const idx = typeof rec['index'] === 'number' ? rec['index'] : 0
              const entry = toolAccum.get(idx) ?? {
                id: typeof rec['id'] === 'string' && rec['id'] !== '' ? rec['id'] : `call_${String(idx)}`,
                name: '',
                arguments: '',
              }
              if (typeof rec['id'] === 'string' && rec['id'] !== '') entry.id = rec['id']
              const fn = rec['function'] as Record<string, unknown> | undefined
              if (typeof fn?.['name'] === 'string') entry.name += fn['name']
              if (typeof fn?.['arguments'] === 'string') entry.arguments += fn['arguments']
              toolAccum.set(idx, entry)
            }
          }
        }
      }

      for (const idx of [...toolAccum.keys()].sort((a, b) => a - b)) {
        const call = toolAccum.get(idx)
        if (call !== undefined && call.name !== '') {
          yield { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }
        }
      }
      yield { type: 'finish', finishReason }
    },
  }
}

/**
 * Construct default live HTTP transports for all 6 routes registered by
 * `@tzs/llm-our-free-model`, optionally overriding per-route base URLs or `fetchImpl`.
 */
export function createDefaultOurFreeModelTransports(options?: {
  readonly baseUrls?: Partial<Readonly<Record<keyof typeof DEFAULT_ROUTE_BASE_URLS, string>>>
  readonly fetchImpl?: typeof fetch
}): Readonly<Record<keyof typeof DEFAULT_ROUTE_BASE_URLS, AdapterTransport>> {
  const routes = Object.keys(DEFAULT_ROUTE_BASE_URLS) as (keyof typeof DEFAULT_ROUTE_BASE_URLS)[]
  const map = {} as Record<keyof typeof DEFAULT_ROUTE_BASE_URLS, AdapterTransport>
  for (const route of routes) {
    map[route] = createOpenAiCompatibleTransport({
      baseUrl: options?.baseUrls?.[route] ?? DEFAULT_ROUTE_BASE_URLS[route],
      ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    })
  }
  return map
}
