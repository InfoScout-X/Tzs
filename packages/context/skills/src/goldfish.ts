/**
 * Hard Goldfish review isolation guard enforcing specification §3.4 and EGM §2.2.
 * @module @tzs/skills/goldfish
 */

import { TzsError } from '@tzs/error'

/** Stable machine-routable error code when Goldfish isolation invariants are violated. */
export const GOLDFISH_ISOLATION_VIOLATED = 'goldfish-isolation-violated' as const

/** Individual Goldfish isolation invariant failure kinds. */
export type GoldfishIsolationViolation =
  | 'not-isolated-subagent'
  | 'non-zero-prior-history'
  | 'not-read-only'

/** Execution context verified before running an isolated Goldfish review. */
export interface GoldfishReviewContext {
  /** Must be `true`: the review runs in a fresh isolated subagent rather than the authoring context. */
  readonly isolatedSubagent: boolean
  /** Must be `0`: the reviewer inherits zero prior conversation turns. */
  readonly priorConversationTurns: number
  /** Must be `true`: the reviewer has strictly read-only tool access. */
  readonly readOnly: boolean
  /** Optional reviewer persona name included in diagnostic messages. */
  readonly persona?: string
}

/**
 * Error thrown when a Goldfish review is invoked without hard isolation
 * (same-context execution, inherited conversation history, or write access).
 */
export class GoldfishIsolationError extends TzsError {
  /** Machine-readable list of every isolation invariant violated by the caller. */
  readonly violations: readonly GoldfishIsolationViolation[]

  constructor(
    message: string,
    violations: readonly GoldfishIsolationViolation[],
    options?: ErrorOptions,
  ) {
    super(message, GOLDFISH_ISOLATION_VIOLATED, options)
    this.violations = violations
  }
}

/**
 * Return `true` when the given review context satisfies all Goldfish isolation invariants.
 * @param context - Review execution context to inspect.
 */
export function isGoldfishIsolated(context: GoldfishReviewContext): boolean {
  return (
    context.isolatedSubagent === true
    && Number.isInteger(context.priorConversationTurns)
    && context.priorConversationTurns === 0
    && context.readOnly === true
  )
}

/**
 * Enforce hard Goldfish review isolation (spec §3.4, EGM §2.2):
 * requires `isolatedSubagent === true`, `priorConversationTurns === 0`, and `readOnly === true`.
 * @param context - Execution context for the review subagent.
 * @throws {GoldfishIsolationError} With code `'goldfish-isolation-violated'` if any invariant fails.
 */
export function assertGoldfishIsolation(context: GoldfishReviewContext): void {
  const violations: GoldfishIsolationViolation[] = []
  const reasons: string[] = []

  if (context.isolatedSubagent !== true) {
    violations.push('not-isolated-subagent')
    reasons.push('reviewer must run inside an isolated subagent')
  }

  if (!Number.isInteger(context.priorConversationTurns) || context.priorConversationTurns !== 0) {
    violations.push('non-zero-prior-history')
    reasons.push(
      `reviewer must start with zero prior conversation turns (received ${String(context.priorConversationTurns)})`,
    )
  }

  if (context.readOnly !== true) {
    violations.push('not-read-only')
    reasons.push('reviewer must be restricted to strictly read-only access')
  }

  if (violations.length > 0) {
    const personaSuffix = context.persona !== undefined && context.persona.trim().length > 0
      ? ` for persona "${context.persona.trim()}"`
      : ''
    throw new GoldfishIsolationError(
      `Same-context review is not an isolated Goldfish review${personaSuffix}: ${reasons.join('; ')}.`,
      violations,
    )
  }
}
