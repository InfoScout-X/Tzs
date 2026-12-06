/**
 * 复用形态: F6 | 四问全否：Q1 仓内没有把这四类插件/上游失败分开的判别器 / Q2 属于插件管理 UI 的呈现层，依赖方向合法 / Q3 纯函数，无单例要求 / Q4 无上游实现可跟随
 *
 * Spec 35 §7.8 failure taxonomy for the plugin settings surfaces. One function
 * turns what a save, an enable, or an upstream route answered into exactly one
 * of: a local settings-save failure, a package-integrity refusal, an upstream
 * 401, or an upstream 429. A 429 is retryable only when it carries
 * `Retry-After`; no default delay is invented.
 */

/** The four failures this module exists to keep apart. */
export type PluginFailureCode =
  | 'PLUGIN_LOCAL_SAVE_FAILED'
  | 'PLUGIN_INTEGRITY_MISMATCH'
  | 'UPSTREAM_AUTH_FAILED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'PLUGIN_UNKNOWN'

/** One classifier decision, ready to render. */
export interface PluginFailure {
  readonly code: PluginFailureCode
  readonly message: string
  /** Only present when the upstream sent a usable `Retry-After`. */
  readonly retryAfterMs?: number
  readonly retryable: boolean
}

/** What a caller knows about a failed operation. */
export interface PluginFailureInput {
  readonly status?: number
  readonly code?: string
  readonly message?: string
  /** `settings-save` marks the local settings write path. */
  readonly operation?: 'settings-save' | 'plugin-toggle' | 'upstream'
  /** Raw `Retry-After` header value, when the caller read one. */
  readonly retryAfter?: string | null
  /** A delay the Host already parsed from the upstream response. */
  readonly retryAfterMs?: number
  /** Clock injection for tests. */
  readonly now?: number
}

const DEFAULTS: Readonly<Record<PluginFailureCode, string>> = {
  PLUGIN_LOCAL_SAVE_FAILED: 'The settings could not be saved; the previous value is unchanged',
  PLUGIN_INTEGRITY_MISMATCH: 'Plugin package integrity check failed; enablement blocked',
  UPSTREAM_AUTH_FAILED: 'Upstream sign-in failed; sign in again or update the credentials',
  UPSTREAM_RATE_LIMITED: 'Upstream rate limit reached; retry after the stated delay',
  PLUGIN_UNKNOWN: 'The plugin operation failed',
}

/**
 * Parse an HTTP `Retry-After` value: delay seconds or an HTTP date.
 * @param value - header value as received.
 * @param now - current epoch milliseconds, injectable for tests.
 * @returns the delay in milliseconds, or undefined when absent/unusable.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  if (/^\d+$/u.test(text)) {
    const seconds = Number(text)
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined
  }
  const date = Date.parse(text)
  if (Number.isNaN(date)) return undefined
  const delay = date - now
  return delay >= 0 ? delay : undefined
}

/**
 * Decide which §7.8 failure a result represents.
 * @param input - status/code/message plus the context of the operation.
 * @returns the classified failure; `retryable` is true only for a 429 with `Retry-After`.
 */
export function classifyPluginFailure(input: PluginFailureInput): PluginFailure {
  const message = input.message !== undefined && input.message.trim().length > 0
    ? input.message
    : undefined

  if (input.code === 'PLUGIN_INTEGRITY_MISMATCH') {
    return { code: 'PLUGIN_INTEGRITY_MISMATCH', message: message ?? DEFAULTS.PLUGIN_INTEGRITY_MISMATCH, retryable: false }
  }
  if (input.status === 429 || input.code === 'UPSTREAM_RATE_LIMITED') {
    const retryAfterMs = input.retryAfterMs ?? parseRetryAfter(input.retryAfter, input.now)
    return {
      code: 'UPSTREAM_RATE_LIMITED',
      message: message ?? DEFAULTS.UPSTREAM_RATE_LIMITED,
      ...retryAfterMs === undefined ? {} : { retryAfterMs },
      retryable: retryAfterMs !== undefined,
    }
  }
  if (input.status === 401 || input.code === 'UPSTREAM_AUTH_FAILED' || input.code === 'unauthorized') {
    return { code: 'UPSTREAM_AUTH_FAILED', message: message ?? DEFAULTS.UPSTREAM_AUTH_FAILED, retryable: false }
  }
  if (input.operation === 'settings-save' || input.code === 'stale-revision' || input.code === 'conflict') {
    return { code: 'PLUGIN_LOCAL_SAVE_FAILED', message: message ?? DEFAULTS.PLUGIN_LOCAL_SAVE_FAILED, retryable: false }
  }
  return { code: 'PLUGIN_UNKNOWN', message: message ?? DEFAULTS.PLUGIN_UNKNOWN, retryable: false }
}
