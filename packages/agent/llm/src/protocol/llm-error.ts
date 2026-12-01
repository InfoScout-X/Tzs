/**
 * Structured typed error for LLM failures carried in terminal stream chunks
 * and agent error recovery waterfalls.
 * @module @tzs/llm/protocol/llm-error
 */

import { TzsError, type BuiltinLlmFailureCode } from './error.ts'
import type { ProviderRequestId } from './brand.ts'
import type { LlmFailure } from './types.ts'

/** Structured provider facts and cause accepted by {@link LlmError}. */
export interface LlmErrorOptions extends ErrorOptions {
  /** Valid HTTP status observed at the provider boundary. */
  status?: number
  /** Positive finite provider-requested delay in milliseconds. */
  providerRetryAfterMs?: number
  /** Non-empty opaque provider request id. */
  requestId?: ProviderRequestId
  /** Positive count of additional oldest retained image occurrences to offload; only with `IMAGE_OFFLOAD_REQUIRED`. */
  offloadImages?: number
}

/**
 * Typed error for LLM-related failures. Extends {@link TzsError}, so the
 * `code` string (e.g. `AUTH`, `RATE_LIMIT`, `NO_ADAPTER`) is shared taxonomy.
 */
export class LlmError extends TzsError {
  /** Serializable facts retained beside this live Error. */
  readonly failure: LlmFailure

  constructor(message: string, code: BuiltinLlmFailureCode, options?: LlmErrorOptions) {
    if (typeof message !== 'string' || message.length === 0) throw new Error('LlmError message must be a non-empty string')
    if (typeof code !== 'string' || code.length === 0) throw new Error('LlmError code must be a non-empty string')
    if (options?.status !== undefined
      && (!Number.isInteger(options.status) || options.status < 100 || options.status > 599)) {
      throw new Error('LlmError status must be an integer from 100 through 599')
    }
    if (options?.providerRetryAfterMs !== undefined
      && (!Number.isFinite(options.providerRetryAfterMs) || options.providerRetryAfterMs <= 0)) {
      throw new Error('LlmError providerRetryAfterMs must be a positive finite number')
    }
    if (options?.requestId !== undefined
      && (typeof options.requestId !== 'string' || options.requestId.length === 0)) {
      throw new Error('LlmError requestId must be a non-empty string')
    }
    super(message, code, options)
    this.name = 'LlmError'
    this.failure = Object.freeze({
      message,
      code,
      ...options?.status === undefined ? {} : { status: options.status },
      ...options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs },
      ...options?.requestId === undefined ? {} : { requestId: options.requestId },
      ...options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages },
    })
  }

  /** Raise an observed failure again with its own code. */
  static fromFailure(failure: LlmFailure, options?: ErrorOptions): LlmError {
    return new LlmError(failure.message, failure.code as BuiltinLlmFailureCode, { ...failure, ...options })
  }
}
