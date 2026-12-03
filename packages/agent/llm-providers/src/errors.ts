// 复用形态: F2 | 来源: packages/agent/llm/src/errors.ts:500
import {
  classifyLlmError, EMPTY_RESPONSE_CODE, LlmError,
  type BuiltinLlmFailureCode, type LlmErrorKind,
} from '@tzs/llm'

const codes: Record<LlmErrorKind, BuiltinLlmFailureCode> = {
  context_overflow: 'CONTEXT_WINDOW_EXCEEDED',
  rate_limited: 'RATE_LIMIT',
  quota_exhausted: 'QUOTA',
  auth_failed: 'AUTH',
  account_disabled: 'AUTH',
  account_restricted: 'AUTH',
  risk_penalty: 'AUTH',
  content_refused: 'CONTENT_REFUSED',
  invalid_request: 'INVALID_REQUEST',
  model_unavailable: 'MODEL_UNSUPPORTED',
  empty_response: EMPTY_RESPONSE_CODE,
  provider_unavailable: 'SERVER',
  network_error: 'TRANSPORT',
  unknown: 'UNKNOWN',
}

const messages: Partial<Record<BuiltinLlmFailureCode, string>> = {
  EMPTY_RESPONSE: 'Provider returned no text, reasoning or tool calls',
  TIMEOUT: 'Provider response headers timed out',
  ABORTED: 'Provider request was cancelled',
  AUTH: 'Provider authentication failed',
  RATE_LIMIT: 'Provider rate limit reached',
  QUOTA: 'Provider quota exhausted',
  SERVER: 'Provider is unavailable',
  STREAM_CLOSED: 'Provider stream ended before its terminal event',
  MALFORMED_RESPONSE: 'Provider returned a malformed response',
  CONTEXT_WINDOW_EXCEEDED: 'Model context window exceeded',
  INVALID_REQUEST: 'Provider rejected the request',
  TRANSPORT: 'Provider connection failed',
  UNSUPPORTED_CONTENT: 'Provider cannot encode the request content',
  UNSUPPORTED_REASONING_EFFORT: 'Provider cannot enable reasoning within the requested output budget',
}

export class ProviderError extends LlmError {
  readonly status?: number
  readonly retryAfterMs?: number
  readonly limitedUntil?: string

  private constructor(code: BuiltinLlmFailureCode, status?: number, retryAfterMs?: number, limitedUntil?: string) {
    super(messages[code] ?? 'Provider request failed', code, {
      ...(status === undefined ? {} : { status }),
      ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { providerRetryAfterMs: retryAfterMs } : {}),
    })
    if (status !== undefined) this.status = status
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
    if (limitedUntil !== undefined) this.limitedUntil = limitedUntil
  }

  static normalize(value: unknown, forcedCode?: BuiltinLlmFailureCode): ProviderError {
    if (value instanceof ProviderError && forcedCode === undefined) return value
    const source = record(value)
    const failure = record(source.failure)
    const body = record(source.body)
    const headers = source.headers
    const header = headers instanceof Headers
      ? headers.get('retry-after') ?? undefined
      : Object.entries(record(headers)).find(([key]) => key.toLowerCase() === 'retry-after')?.[1]
    const retryAfter = typeof header === 'string' ? header.trim() : undefined
    const seconds = retryAfter !== undefined && /^\d+(?:\.\d+)?$/.test(retryAfter)
      ? Number(retryAfter) : undefined
    const date = source.limitedUntil ?? body.limitedUntil ?? record(body.error).limitedUntil
      ?? (seconds === undefined ? retryAfter : undefined)
    const time = typeof date === 'string' ? Date.parse(date) : Number.NaN
    const limitedUntil = Number.isFinite(time) ? new Date(time).toISOString() : undefined
    const status = Number(source.status ?? source.statusCode ?? failure.status)
    const validStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
    const classified = classifyLlmError({
      ...source,
      message: typeof value === 'string' ? value : source.message ?? failure.message,
      status: validStatus,
      retryAfterMs: source.retryAfterMs ?? failure.providerRetryAfterMs ?? (seconds === undefined ? undefined : seconds * 1000),
    })
    const upstreamCode = source.code ?? failure.code ?? source.name
    let code = codes[classified.kind]
    switch (upstreamCode) {
      case EMPTY_RESPONSE_CODE: case 'ABORTED': case 'AUTH': case 'QUOTA': case 'RATE_LIMIT':
      case 'SERVER': case 'STREAM_CLOSED': case 'MALFORMED_RESPONSE': case 'TRANSPORT':
        code = upstreamCode
        break
      case 'TimeoutError': case 'ETIMEDOUT': case 'TIMEOUT':
        code = 'TIMEOUT'
        break
      case 'AbortError':
        code = 'ABORTED'
        break
    }
    if (validStatus === 429 && code !== 'QUOTA') code = 'RATE_LIMIT'
    if (validStatus !== undefined && validStatus >= 500) code = 'SERVER'
    if (validStatus === 401 || validStatus === 403) code = 'AUTH'
    const delay = classified.retryAfterMs
    return new ProviderError(
      forcedCode ?? code, validStatus, delay !== undefined && Number.isFinite(delay) && delay >= 0 ? delay : undefined, limitedUntil,
    )
  }
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

export function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : []
}
