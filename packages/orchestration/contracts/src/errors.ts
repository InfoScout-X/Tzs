/**
 * The `§8.0` error table: every code the management API may answer with, plus the
 * HTTP status, the operator-facing sentence, and whether a client may retry.
 * @module @tzs/contracts/errors
 */

import { TzsError } from '@tzs/error'

/**
 * Codes the management API may return. The list is closed: a code that is not
 * here cannot be sent to a client, so a new failure mode has to be named.
 */
export const ERROR_CODES = [
  'unauthorized',
  'invalid-params',
  'empty-query',
  'not-found',
  'ticket-ended',
  'TICKET_ACCEPTANCE_NOT_READY',
  'not-terminal',
  'stale-revision',
  'lease-epoch-mismatch',
  'conflict',
  'intervention-expired',
  'compat-preflight-failed',
  'content-refused',
  'queue-full',
  'budget-exceeded',
  'rate-limited',
  'provider-rate-limited',
  'provider-unavailable',
  'empty-response',
  'watchdog-action-failed',
  'internal',
  // V3 execution & plugin host error codes (Spec §6.1)
  'approval-timeout',
  'sandbox-denied',
  'lsp-server-unavailable',
  'browser-driver-unavailable',
  'plugin-host-load-failed',
  // Bundle management (Spec §6.5)
  'bundle-management-unavailable',
  'capability-report-unavailable',
  'compaction-unavailable',
  'bundle-not-found',
  'bundle-patch-missing',
  'bundle-install-failed',
  // Spec 35 §7.8 plugin settings / upstream classification
  'PLUGIN_INTEGRITY_MISMATCH',
  'UPSTREAM_AUTH_FAILED',
  'UPSTREAM_RATE_LIMITED',
  // Spec 35 §7.8: the bound model was deleted, removed, or is no longer authorized.
  'MODEL_ROUTE_INVALID',
] as const

/** One of the codes in {@link ERROR_CODES}. */
export type ErrorCode = (typeof ERROR_CODES)[number]

/** Retry advice a client can follow without understanding the failure. */
export type RetryAdvice =
  /** Never retry this request; the inputs or the state make it fail the same way. */
  | { readonly retryable: false }
  /** Retry after the stated delay; the failure is transient. */
  | { readonly retryable: true; readonly retryAfterMs?: number }

/** The static facts about one error code. */
export interface ErrorDescriptor {
  /** HTTP status the management API answers with. */
  readonly status: number
  /** Operator-facing sentence; the API sends this verbatim as `message`. */
  readonly message: string
  /** Whether a client may retry, and after how long. */
  readonly retry: RetryAdvice
}

/**
 * The `§8.0` table. `queue-full` carries the 30 s retry delay the specification
 * names; `conflict` is retryable but without a fixed delay because the winning
 * writer may take any amount of time.
 */
export const ERROR_TABLE = {
  unauthorized: { status: 401, message: 'Please reconnect the application', retry: { retryable: false } },
  'invalid-params': { status: 400, message: 'Invalid request parameters', retry: { retryable: false } },
  'empty-query': { status: 400, message: 'Search query must not be empty', retry: { retryable: false } },
  'not-found': { status: 404, message: 'Resource not found or archived', retry: { retryable: false } },
  TICKET_ACCEPTANCE_NOT_READY: { status: 409, message: 'Ticket delivery is not ready for acceptance', retry: { retryable: false } },
  'ticket-ended': { status: 409, message: 'Ticket has already ended', retry: { retryable: false } },
  'not-terminal': { status: 409, message: 'Operation is not allowed in the current state', retry: { retryable: false } },
  'stale-revision': { status: 409, message: 'State has changed; please refresh', retry: { retryable: false } },
  'lease-epoch-mismatch': { status: 409, message: 'Task lease epoch has changed; please refresh', retry: { retryable: false } },
  conflict: { status: 409, message: 'Operation conflict; please retry', retry: { retryable: true } },
  'intervention-expired': { status: 410, message: 'Intervention request has expired', retry: { retryable: false } },
  'compat-preflight-failed': { status: 422, message: 'Plugin compatibility preflight failed', retry: { retryable: false } },
  'content-refused': { status: 422, message: 'Model refused this request; please rephrase', retry: { retryable: false } },
  'queue-full': { status: 503, message: 'Scheduling queue is full; please retry later', retry: { retryable: true, retryAfterMs: 30_000 } },
  'budget-exceeded': { status: 429, message: 'Budget limit reached; please extend or start a new ticket', retry: { retryable: false } },
  'rate-limited': { status: 429, message: 'Too many requests; please retry later', retry: { retryable: true } },
  'provider-rate-limited': { status: 502, message: 'Model provider rate-limited; retrying automatically', retry: { retryable: true } },
  'provider-unavailable': { status: 502, message: 'Model provider is temporarily unavailable', retry: { retryable: true } },
  'empty-response': { status: 502, message: 'Model returned empty content; retrying', retry: { retryable: true } },
  'watchdog-action-failed': { status: 500, message: 'Watchdog intervention failed and was recorded', retry: { retryable: true } },
  internal: { status: 500, message: 'Internal error', retry: { retryable: false } },
  'approval-timeout': { status: 408, message: 'Tool approval timed out; action denied', retry: { retryable: false } },
  'sandbox-denied': { status: 403, message: 'Operation blocked by sandbox boundary', retry: { retryable: false } },
  'lsp-server-unavailable': { status: 503, message: 'Language server is unavailable for this file type', retry: { retryable: false } },
  'browser-driver-unavailable': { status: 503, message: 'Browser automation driver is unavailable', retry: { retryable: false } },
  'plugin-host-load-failed': { status: 422, message: 'External plugin failed to load on the host', retry: { retryable: false } },
  // "恢复后" — the executor is restarting or compensating, so a later attempt can succeed.
  'bundle-management-unavailable': { status: 503, message: 'Bundle management is unavailable', retry: { retryable: true } },
  'capability-report-unavailable': { status: 503, message: 'Capability reporting is not wired on this host', retry: { retryable: false } },
  'compaction-unavailable': { status: 503, message: 'Context compaction is unavailable', retry: { retryable: false } },
  'bundle-not-found': { status: 404, message: 'Bundle is not installed in this profile', retry: { retryable: false } },
  'bundle-patch-missing': { status: 422, message: 'Bundle patch file is missing from the package', retry: { retryable: false } },
  'bundle-install-failed': { status: 422, message: 'Bundle installation failed; the profile was restored', retry: { retryable: false } },
  PLUGIN_INTEGRITY_MISMATCH: { status: 422, message: 'Plugin package integrity check failed; enablement blocked', retry: { retryable: false } },
  UPSTREAM_AUTH_FAILED: { status: 401, message: 'Upstream sign-in failed; sign in again or update the credentials', retry: { retryable: false } },
  // The delay is not in the table: a caller obeys the upstream `Retry-After` and nothing else.
  UPSTREAM_RATE_LIMITED: { status: 429, message: 'Upstream rate limit reached; retry after the stated delay', retry: { retryable: true } },
  // Not transient: nothing fixes a deleted or unauthorized model until the ticket is rebound.
  MODEL_ROUTE_INVALID: { status: 422, message: 'The model bound to this ticket is no longer available; rebind the ticket', retry: { retryable: false } },
} as const satisfies Record<ErrorCode, ErrorDescriptor>

/** The error envelope `§8.0` requires for every failed request. */
export interface ErrorEnvelope {
  readonly error: {
    readonly code: ErrorCode
    readonly message: string
    readonly traceId: string
    readonly details?: Readonly<Record<string, unknown>>
  }
}

/**
 * A failure the management API can answer with. `details` carries the field-level
 * hint the specification asks for; `traceId` is filled in by the handler that owns
 * the request, so the error itself stays transport-agnostic.
 *
 * For `UPSTREAM_RATE_LIMITED` — whose table entry deliberately states no delay —
 * `details.retryAfterMs` is the upstream's own `Retry-After`, forwarded to the
 * response header and kept in the JSON body for clients that only read the body.
 */
export class ApiError extends TzsError {
  /** Narrowed so a handler can switch on the code without re-reading the message. */
  declare readonly code: ErrorCode
  /** Field-level hints such as `{field: 'limit'}`. */
  readonly details: Readonly<Record<string, unknown>> | undefined
  /**
   * @param code - one of {@link ERROR_CODES}.
   * @param message - operator-facing sentence; defaults to the table's message.
   * @param details - optional field-level hints.
   * @param options - standard error options, used to keep the cause chain.
   */
  constructor(
    code: ErrorCode,
    message: string = ERROR_TABLE[code].message,
    details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(message, code, options)
    this.details = details
  }

  /** HTTP status the API answers with. */
  get status(): number {
    return ERROR_TABLE[this.code].status
  }

  /** Whether a client may retry this failure. */
  get retry(): RetryAdvice {
    return ERROR_TABLE[this.code].retry
  }

  /**
   * Render the `§8.0` envelope.
   * @param traceId - trace of the request that failed.
   * @returns the JSON body to send.
   */
  envelope(traceId: string): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        traceId,
        ...this.details === undefined ? {} : { details: this.details },
      },
    }
  }
}

/**
 * Reject an argument by name, with the field hint the API contract promises.
 * @param field - request field that failed validation.
 * @param message - operator-facing sentence.
 * @returns never; always throws.
 */
export function invalidParams(field: string, message: string): never {
  throw new ApiError('invalid-params', message, { field })
}
