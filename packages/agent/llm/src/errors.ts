/**
 * Unified LLM error classifier covering WorkBuddy, OFM/Channel-Pack, ZCode,
 * Qoder, TRAE, and standard HTTP/network error codes, mapped cleanly onto the
 * `§8.0` error code table (`@tzs/contracts`).
 * @module @tzs/llm/errors
 */

import type { ErrorCode } from '@tzs/contracts'
import { redactSecrets } from '@tzs/outbound-guard'

/** Machine-routable failure category for an upstream LLM error. */
export type LlmErrorKind =
  | 'context_overflow'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'auth_failed'
  | 'account_disabled'
  | 'account_restricted'
  | 'risk_penalty'
  | 'content_refused'
  | 'invalid_request'
  | 'model_unavailable'
  | 'empty_response'
  | 'provider_unavailable'
  | 'network_error'
  | 'unknown'

/** Structured error input accepted by {@link classifyLlmError}. */
export interface LlmErrorInput {
  /** HTTP status code returned by the upstream gateway, if any. */
  readonly status?: number
  /** Numeric or string error code reported by the provider or runtime. */
  readonly code?: string | number
  /** Explicit provider-specific business error code (e.g. `11115`, `3012`, `4026`). */
  readonly providerCode?: string | number
  /** Error message text. */
  readonly message?: string
  /** Explicit retry delay hint in milliseconds. */
  readonly retryAfterMs?: number
  /** Optional response headers (inspected for `Retry-After`). */
  readonly headers?: Readonly<Record<string, string | undefined>>
  /** Optional parsed response body (inspected for nested error codes/messages). */
  readonly body?: unknown
}

/** Actionable routing, retry, compaction, and account-benching disposition. */
export interface LlmErrorDisposition {
  /** Classified failure kind. */
  readonly kind: LlmErrorKind
  /** Canonical `§8.0` management API error code. */
  readonly apiErrorCode: ErrorCode
  /** Whether the caller should compact conversation context before retrying. */
  readonly shouldCompact: boolean
  /** Whether the caller should rotate/fail over to another credential in the pool. */
  readonly shouldFailoverAccount: boolean
  /** Whether retrying on the same account after backoff is safe. */
  readonly shouldRetrySameAccount: boolean
  /** Recommended backoff delay in milliseconds before retrying. */
  readonly retryAfterMs?: number
  /** Duration in milliseconds to bench the current account (`0` for context overflow). */
  readonly benchAccountMs?: number
  /** Whether the current account must be permanently excluded from rotation. */
  readonly permanentExclude: boolean
  /** Sanitized English diagnostic summary (never contains raw credentials). */
  readonly detail: string
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRetryAfterHeader(headers: Readonly<Record<string, string | undefined>> | undefined): number | undefined {
  if (headers === undefined) return undefined
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'retry-after' || val === undefined) continue
    const trimmed = val.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return Math.max(0, Math.round(Number(trimmed) * 1000))
    }
    const parsedDate = Date.parse(trimmed)
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, parsedDate - Date.now())
    }
  }
  return undefined
}

interface ExtractedErrorSignals {
  readonly status: number | undefined
  readonly codes: readonly string[]
  readonly message: string
  readonly retryAfterMs: number | undefined
}

function collectCodesFromBody(body: unknown, codes: string[]): string | undefined {
  if (!isRecord(body)) return undefined
  let nestedMessage: string | undefined
  const directFields = ['code', 'errcode', 'errno', 'error_code', 'errorCode', 'status_code']
  for (const field of directFields) {
    const val = body[field]
    if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
      codes.push(String(val).trim())
    }
  }
  if (typeof body.message === 'string' && body.message.trim() !== '') {
    nestedMessage = body.message
  } else if (typeof body.msg === 'string' && body.msg.trim() !== '') {
    nestedMessage = body.msg
  }
  if (isRecord(body.error)) {
    const errMsg = collectCodesFromBody(body.error, codes)
    if (nestedMessage === undefined && errMsg !== undefined) {
      nestedMessage = errMsg
    }
  }
  return nestedMessage
}

function extractSignals(input: unknown): ExtractedErrorSignals {
  const codes: string[] = []
  let status: number | undefined
  let message = ''
  let retryAfterMs: number | undefined

  if (typeof input === 'string') {
    message = input
  } else if (input instanceof Error) {
    message = input.message
    const rec = input as unknown as Record<string, unknown>
    if (typeof rec.status === 'number') status = rec.status
    if (typeof rec.statusCode === 'number' && status === undefined) status = rec.statusCode
    if (typeof rec.providerCode === 'number' || typeof rec.providerCode === 'string') {
      codes.push(String(rec.providerCode).trim())
    }
    if (typeof rec.code === 'number' || typeof rec.code === 'string') {
      codes.push(String(rec.code).trim())
    }
    if (typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs)) {
      retryAfterMs = Math.max(0, rec.retryAfterMs)
    }
    if (isRecord(rec.headers)) {
      retryAfterMs ??= parseRetryAfterHeader(rec.headers as Readonly<Record<string, string | undefined>>)
    }
    const bodyMsg = collectCodesFromBody(rec.body, codes)
    if (message === '' && bodyMsg !== undefined) {
      message = bodyMsg
    }
  } else if (isRecord(input)) {
    if (typeof input.status === 'number') status = input.status
    if (typeof input.statusCode === 'number' && status === undefined) status = input.statusCode
    if (typeof input.providerCode === 'number' || typeof input.providerCode === 'string') {
      codes.push(String(input.providerCode).trim())
    }
    if (typeof input.code === 'number' || typeof input.code === 'string') {
      codes.push(String(input.code).trim())
    }
    if (typeof input.message === 'string') {
      message = input.message
    }
    if (typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs)) {
      retryAfterMs = Math.max(0, input.retryAfterMs)
    }
    if (isRecord(input.headers)) {
      retryAfterMs ??= parseRetryAfterHeader(input.headers as Readonly<Record<string, string | undefined>>)
    }
    const bodyMsg = collectCodesFromBody(input.body, codes)
    if (message === '' && bodyMsg !== undefined) {
      message = bodyMsg
    }
  }

  return { status, codes, message, retryAfterMs }
}

function sanitizeDetail(prefix: string, rawMessage: string): string {
  const cleaned = redactSecrets(rawMessage).replace(/\s+/g, ' ').trim()
  if (cleaned === '') {
    return prefix
  }
  const truncated = cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned
  return `${prefix}: ${truncated}`
}

function contextOverflowDisposition(prefix: string, rawMessage: string): LlmErrorDisposition {
  return {
    kind: 'context_overflow',
    apiErrorCode: 'invalid-params',
    shouldCompact: true,
    shouldFailoverAccount: false,
    shouldRetrySameAccount: false,
    benchAccountMs: 0,
    permanentExclude: false,
    detail: sanitizeDetail(prefix, rawMessage),
  }
}

function classifyProviderCode(
  code: string,
  rawMessage: string,
  retryAfterMs: number | undefined,
): LlmErrorDisposition | undefined {
  const normalized = code.trim().toUpperCase()
  switch (normalized) {
    // --- WorkBuddy business error codes ---
    case '14018':
      return {
        kind: 'quota_exhausted',
        apiErrorCode: 'budget-exceeded',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 30 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy account quota exhausted (code 14018)', rawMessage),
      }

    case '12153':
      return {
        kind: 'rate_limited',
        apiErrorCode: 'provider-rate-limited',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 5_000,
        benchAccountMs: retryAfterMs ?? MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy rate limit exceeded (code 12153)', rawMessage),
      }

    case '11140':
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 15 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy session or token expired (code 11140)', rawMessage),
      }

    case '11128':
      return {
        kind: 'invalid_request',
        apiErrorCode: 'invalid-params',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: false,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy rejected request parameters or role (code 11128)', rawMessage),
      }

    case '14003':
      return {
        kind: 'content_refused',
        apiErrorCode: 'content-refused',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: false,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy content policy refused request (code 14003)', rawMessage),
      }

    case '6020':
    case '6021':
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 15 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail(`WorkBuddy authentication failed (code ${normalized})`, rawMessage),
      }

    case '6022':
      return {
        kind: 'account_disabled',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: DAY_MS,
        permanentExclude: true,
        detail: sanitizeDetail('WorkBuddy account disabled or permission denied (code 6022)', rawMessage),
      }

    case '6004':
      return {
        kind: 'provider_unavailable',
        apiErrorCode: 'provider-unavailable',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 3_000,
        benchAccountMs: 30_000,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy upstream temporarily unavailable (code 6004)', rawMessage),
      }

    case '11115':
      return contextOverflowDisposition('WorkBuddy context window exceeded (code 11115)', rawMessage)

    case '11133':
      return {
        kind: 'model_unavailable',
        apiErrorCode: 'provider-unavailable',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 5 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('WorkBuddy model unavailable on current account (code 11133)', rawMessage),
      }

    // --- OFM / Channel-Pack / ZCode / Qoder / TRAE error codes ---
    case '10605':
      return {
        kind: 'rate_limited',
        apiErrorCode: 'provider-rate-limited',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 5_000,
        benchAccountMs: retryAfterMs ?? MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream channel rate or concurrency limit exceeded (code 10605)', rawMessage),
      }

    case '110':
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 15 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream channel authentication expired (code 110)', rawMessage),
      }

    case '4026':
      return contextOverflowDisposition('Upstream context window exceeded (code 4026)', rawMessage)

    case '4008':
      return {
        kind: 'quota_exhausted',
        apiErrorCode: 'budget-exceeded',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: HOUR_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream account quota exhausted (code 4008)', rawMessage),
      }

    case '4011':
      return {
        kind: 'account_restricted',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: HOUR_MS,
        permanentExclude: true,
        detail: sanitizeDetail('Upstream account restricted or region-blocked (code 4011)', rawMessage),
      }

    case '3007':
      return {
        kind: 'rate_limited',
        apiErrorCode: 'provider-rate-limited',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 10_000,
        benchAccountMs: retryAfterMs ?? 2 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('ZCode rate limit exceeded (code 3007)', rawMessage),
      }

    case '3009':
      return {
        kind: 'quota_exhausted',
        apiErrorCode: 'budget-exceeded',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: HOUR_MS,
        permanentExclude: false,
        detail: sanitizeDetail('ZCode account quota exhausted (code 3009)', rawMessage),
      }

    case '3012':
      // ZCode risk control penalty: NEVER retry and permanently quarantine the account.
      return {
        kind: 'risk_penalty',
        apiErrorCode: 'provider-unavailable',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: false,
        benchAccountMs: DAY_MS,
        permanentExclude: true,
        detail: sanitizeDetail('ZCode risk penalty triggered; retries forbidden (code 3012)', rawMessage),
      }

    case '1005':
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 15 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream token invalid or expired (code 1005)', rawMessage),
      }

    case '1113':
      return {
        kind: 'quota_exhausted',
        apiErrorCode: 'budget-exceeded',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: HOUR_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream account balance or credit exhausted (code 1113)', rawMessage),
      }

    case 'CONTEXT_WINDOW':
    case 'CONTEXT_LENGTH_EXCEEDED':
      return contextOverflowDisposition('Model context window exceeded (CONTEXT_WINDOW)', rawMessage)

    case 'EMPTY_RESPONSE':
    case 'EMPTY-RESPONSE':
      return {
        kind: 'empty_response',
        apiErrorCode: 'empty-response',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 1_000,
        permanentExclude: false,
        detail: sanitizeDetail('Model returned empty content', rawMessage),
      }

    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_SOCKET':
      return {
        kind: 'network_error',
        apiErrorCode: 'provider-unavailable',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 2_000,
        permanentExclude: false,
        detail: sanitizeDetail(`Network transport error (${normalized})`, rawMessage),
      }

    default:
      return undefined
  }
}

const CONTEXT_OVERFLOW_PATTERN =
  /\b(?:CONTEXT_WINDOW|context_length_exceeded|maximum context length|prompt is too long|input is too long|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|token) (?:window|limit))\b/i

const CONTENT_REFUSED_PATTERN =
  /\b(?:content[_ -]?(?:policy|filter|refused|moderation)|safety[_ -]?filter|refused this request)\b/i

const NETWORK_MESSAGE_PATTERN =
  /\b(?:fetch failed|network error|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|timed out)\b/i

/**
 * Classify any upstream LLM provider error into a structured, actionable
 * {@link LlmErrorDisposition} aligned with `§8.0` error codes.
 *
 * Guarantees:
 * - `context_overflow` (`11115`, `4026`, `CONTEXT_WINDOW`, HTTP 413) sets
 *   `shouldCompact: true`, `shouldFailoverAccount: false`, `benchAccountMs: 0`.
 * - ZCode `3012` risk penalty sets `shouldRetrySameAccount: false`,
 *   `shouldFailoverAccount: false`, `permanentExclude: true`.
 * - All emitted `detail` text is in English and redacted via `@tzs/outbound-guard`.
 *
 * @param input - Thrown `Error`, structured {@link LlmErrorInput}, or unknown value.
 * @returns Canonical failure disposition for retry, compaction, and pool routing.
 */
export function classifyLlmError(input: unknown): LlmErrorDisposition {
  const { status, codes, message, retryAfterMs } = extractSignals(input)

  // 1. Exact provider/business codes take highest precedence over generic HTTP status.
  for (const code of codes) {
    const matched = classifyProviderCode(code, message, retryAfterMs)
    if (matched !== undefined) {
      return matched
    }
  }

  // 2. Semantic message detection for context window overflow and content refusal.
  if (CONTEXT_OVERFLOW_PATTERN.test(message)) {
    return contextOverflowDisposition('Model context window exceeded', message)
  }

  if (CONTENT_REFUSED_PATTERN.test(message)) {
    return {
      kind: 'content_refused',
      apiErrorCode: 'content-refused',
      shouldCompact: false,
      shouldFailoverAccount: false,
      shouldRetrySameAccount: false,
      permanentExclude: false,
      detail: sanitizeDetail('Model refused request due to content policy', message),
    }
  }

  // 3. HTTP status classification.
  if (status !== undefined) {
    if (status === 401) {
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 15 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream authentication failed (HTTP 401)', message),
      }
    }
    if (status === 402) {
      return {
        kind: 'quota_exhausted',
        apiErrorCode: 'budget-exceeded',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: HOUR_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream billing or quota exhausted (HTTP 402)', message),
      }
    }
    if (status === 403) {
      return {
        kind: 'auth_failed',
        apiErrorCode: 'unauthorized',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 30 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream access forbidden (HTTP 403)', message),
      }
    }
    if (status === 404) {
      return {
        kind: 'model_unavailable',
        apiErrorCode: 'not-found',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: false,
        benchAccountMs: 5 * MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Requested model or route not found (HTTP 404)', message),
      }
    }
    if (status === 405) {
      return {
        kind: 'invalid_request',
        apiErrorCode: 'invalid-params',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: false,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream endpoint rejected HTTP method (HTTP 405)', message),
      }
    }
    if (status === 413) {
      return contextOverflowDisposition('Request payload exceeded upstream limit (HTTP 413)', message)
    }
    if (status === 429) {
      return {
        kind: 'rate_limited',
        apiErrorCode: 'provider-rate-limited',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 5_000,
        benchAccountMs: retryAfterMs ?? MINUTE_MS,
        permanentExclude: false,
        detail: sanitizeDetail('Upstream provider rate-limited request (HTTP 429)', message),
      }
    }
    if (status >= 500 && status <= 599) {
      return {
        kind: 'provider_unavailable',
        apiErrorCode: 'provider-unavailable',
        shouldCompact: false,
        shouldFailoverAccount: true,
        shouldRetrySameAccount: true,
        retryAfterMs: retryAfterMs ?? 3_000,
        benchAccountMs: 30_000,
        permanentExclude: false,
        detail: sanitizeDetail(`Upstream provider error (HTTP ${String(status)})`, message),
      }
    }
    if (status >= 400 && status < 500) {
      return {
        kind: 'invalid_request',
        apiErrorCode: 'invalid-params',
        shouldCompact: false,
        shouldFailoverAccount: false,
        shouldRetrySameAccount: false,
        permanentExclude: false,
        detail: sanitizeDetail(`Upstream rejected client request (HTTP ${String(status)})`, message),
      }
    }
  }

  // 4. Generic network failure fallback.
  if (NETWORK_MESSAGE_PATTERN.test(message)) {
    return {
      kind: 'network_error',
      apiErrorCode: 'provider-unavailable',
      shouldCompact: false,
      shouldFailoverAccount: true,
      shouldRetrySameAccount: true,
      retryAfterMs: retryAfterMs ?? 2_000,
      permanentExclude: false,
      detail: sanitizeDetail('Network transport error while contacting provider', message),
    }
  }

  return {
    kind: 'unknown',
    apiErrorCode: 'internal',
    shouldCompact: false,
    shouldFailoverAccount: false,
    shouldRetrySameAccount: false,
    permanentExclude: false,
    detail: sanitizeDetail('Unclassified LLM provider error', message),
  }
}
