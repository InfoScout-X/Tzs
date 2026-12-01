// 复用形态: F5 | 来源: packages/platform/outbound-guard/src/redact.ts:1
/**
 * Diagnostic projection for bundle-management failures (§4.4.1, S17.5).
 *
 * Everything that leaves the manager — HTTP error envelopes, the structured pnpm log,
 * the `/health` aggregate — goes through this projection first. The rule is subtractive:
 * a field is kept only when it is on the whitelist, free text is passed through
 * `redactSecrets`, and anything else is replaced by `[omitted]`. String content that no
 * rule recognises is therefore never forwarded verbatim, which is the property the
 * synthetic-marker test asserts.
 */
import { redactSecrets } from '@tzs/outbound-guard'

/** Replacement for content the projection cannot prove safe. */
export const OMITTED = '[omitted]'

/** Fields carried through as-is: they are enumerated diagnostics, not free text. */
const SAFE_FIELDS = ['name', 'code', 'errno', 'syscall', 'exitCode', 'failedAt', 'reason'] as const

/** Fields carrying operator-visible prose: kept, but through the secret redactor. */
const TEXT_FIELDS = ['message', 'stack', 'stdout', 'stderr', 'detail'] as const

/** Deepest nesting the projection walks before it stops trusting the shape. */
export const MAX_DIAGNOSTIC_DEPTH = 6

/** Longest single text field kept, so one runaway child cannot fill the log. */
const MAX_TEXT_LENGTH = 4_096

/** Marker substituted where a cycle was cut. */
const CYCLE = '[cycle]'

/**
 * Assignment-shaped payloads `@tzs/outbound-guard` does not cover: raw prompt, tool body and
 * configuration text. §4.4.1 forbids persisting those at all, so they are matched by label
 * rather than by looking like a credential — a prompt is sensitive because of what it is.
 */
const PROSE_ASSIGNMENT =
  /\b(prompt|prompts|messages?|tool_?(?:input|output|body)|config(?:uration)?|body)\s*[=:]\s*[^\s,;)}\]]+/giu

/**
 * Project one error-shaped value into fields that are safe to persist or serve.
 * @param raw - error, plain object, or primitive caught from a package operation.
 * @param depth - current recursion depth, bounded by {@link MAX_DIAGNOSTIC_DEPTH}.
 * @param seen - values already visited on this path, for cycle detection.
 * @returns a plain object holding only projected fields.
 */
export function projectSafeDiagnostics(raw: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): Record<string, unknown> {
  if (typeof raw === 'string') return { message: text(raw) }
  if (typeof raw !== 'object' || raw === null) return { message: text(String(raw)) }
  if (depth >= MAX_DIAGNOSTIC_DEPTH) return { message: OMITTED }
  if (seen.has(raw)) return { message: CYCLE }
  seen.add(raw)
  const source = raw as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const field of SAFE_FIELDS) {
    const value = source[field]
    if (typeof value === 'string') projected[field] = text(value)
    else if (typeof value === 'number' || typeof value === 'boolean') projected[field] = value
  }
  for (const field of TEXT_FIELDS) {
    const value = source[field]
    if (typeof value === 'string') projected[field] = text(value)
  }
  const cause = source['cause']
  if (cause !== undefined) projected['cause'] = projectSafeDiagnostics(cause, depth + 1, seen)
  // errno-style nested detail some Node errors carry as an object of primitives.
  const errors = source['errors']
  if (Array.isArray(errors)) {
    projected['errors'] = errors.slice(0, 8).map(entry => projectSafeDiagnostics(entry, depth + 1, seen))
  }
  seen.delete(raw)
  if (Object.keys(projected).length === 0) projected['message'] = OMITTED
  return projected
}

/**
 * Redact and bound one free-text field.
 * @param value - raw text from an error or a child stream.
 * @returns the redacted text, truncated to {@link MAX_TEXT_LENGTH}.
 */
export function text(value: string): string {
  const redacted = redactSecrets(value).replace(PROSE_ASSIGNMENT, '$1=[REDACTED]')
  return redacted.length <= MAX_TEXT_LENGTH ? redacted : `${redacted.slice(0, MAX_TEXT_LENGTH)}…`
}

/**
 * Flatten a projected diagnostic into one log-safe line.
 * @param projected - value returned by {@link projectSafeDiagnostics}.
 * @returns compact JSON whose every string has already been redacted.
 */
export function diagnosticLine(projected: Record<string, unknown>): string {
  return JSON.stringify(projected)
}
