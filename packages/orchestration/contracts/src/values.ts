/**
 * Value rules from `§7.2`–`§7.6`: identifiers, timestamps, pagination, token and
 * cost arithmetic. These are pure functions so both the API layer and the domain
 * apply one implementation instead of each re-deriving the rule.
 * @module @tzs/contracts/values
 */

import { randomUUID } from 'node:crypto'
import { invalidParams } from './errors.ts'

/** Page size used when a caller omits `limit` (`§7.4`). */
export const DEFAULT_PAGE_LIMIT = 50

/** Largest page a caller may request (`§7.4`); anything above is a `400`. */
export const MAX_PAGE_LIMIT = 200

/** Digits of a stored USD cost (`§7.3`). */
export const COST_STORED_DIGITS = 6

/** Digits of a displayed USD cost (`§7.3`). */
export const COST_DISPLAY_DIGITS = 4

/**
 * ISO 8601 instant with an explicit zone designator. A date-only value or an unzoned
 * local time is refused rather than reinterpreted: `Date` reads `'2026-11-26'` as UTC
 * midnight and `'2026-11-26T08:30:00'` as local time, and both spellings would land in
 * storage as an instant the caller never named.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u

/**
 * Normalize an ISO 8601 instant to UTC for storage.
 * @param value - candidate timestamp; must carry `Z` or a `±HH:MM` offset.
 * @returns the same instant as an ISO UTC string with millisecond precision.
 * @throws when the value is not an ISO 8601 instant with a zone.
 */
export function toUtcInstant(value: string): string {
  if (!ISO_INSTANT.test(value)) {
    throw new TypeError(`Not an ISO 8601 instant with a zone designator: ${JSON.stringify(value)}`)
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new TypeError(`Not an ISO 8601 instant: ${JSON.stringify(value)}`)
  // `Date#toISOString` always renders UTC with milliseconds, which is exactly `§7.2`'s shape.
  return parsed.toISOString()
}

/**
 * Current instant in the storage format.
 * @param now - clock to read, injected so tests can pin time.
 * @returns ISO 8601 UTC with milliseconds.
 */
export function utcNow(now: () => number = Date.now): string {
  return new Date(now()).toISOString()
}

/**
 * Add whole days through the platform calendar rather than by adding 86_400_000 ms,
 * which `§7.2` forbids because it drifts across DST boundaries.
 * @param instant - starting ISO 8601 UTC instant.
 * @param days - whole days to add; may be negative.
 * @returns the resulting ISO 8601 UTC instant.
 */
export function addDays(instant: string, days: number): string {
  const date = new Date(instant)
  if (Number.isNaN(date.getTime())) throw new TypeError(`Not an ISO 8601 instant: ${JSON.stringify(instant)}`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString()
}

/**
 * Resolve a `limit` query parameter.
 * @param value - raw value from the request; `undefined` when absent.
 * @returns the page size to use.
 * @throws ApiError-shaped error via the caller when out of range; this function
 * reports the reason and lets the caller attach the transport envelope.
 */
export function resolvePageLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_LIMIT
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`limit must be a positive integer; got ${String(value)}`)
  if (value > MAX_PAGE_LIMIT) throw new RangeError(`limit must not exceed ${String(MAX_PAGE_LIMIT)}`)
  return value
}

/**
 * A cursor is the last row's ordering key, so a page never depends on `OFFSET`.
 * `createdAt DESC, id ASC` is the default list order from `§7.4`, which makes the
 * pair `(createdAt, id)` the natural position.
 */
export interface PageCursor {
  /** Sort key of the last row on the previous page. */
  readonly at: string
  /** Tie-breaker, so two rows sharing `at` cannot be lost or repeated. */
  readonly id: string
}

/**
 * Encode a cursor for transport.
 * @param cursor - position of the last delivered row.
 * @returns opaque string a client sends back unchanged.
 */
export function encodeCursor(cursor: PageCursor): string {
  return `${cursor.at}|${encodeURIComponent(cursor.id)}`
}

/**
 * Decode a cursor produced by {@link encodeCursor}.
 * @param value - value from the `cursor` query parameter.
 * @returns the position, or `undefined` when the value is not a cursor we issued.
 * @throws ApiError `invalid-params` for field `cursor` when percent-encoding is malformed.
 */
export function decodeCursor(value: string): PageCursor | undefined {
  const separator = value.indexOf('|')
  if (separator <= 0) {
    try {
      decodeURIComponent(value)
    } catch (error) {
      if (error instanceof URIError) invalidParams('cursor', 'Malformed cursor encoding')
      throw error
    }
    return undefined
  }
  const at = value.slice(0, separator)
  let id: string
  try {
    id = decodeURIComponent(value.slice(separator + 1))
  } catch (error) {
    if (error instanceof URIError) invalidParams('cursor', 'Malformed cursor encoding')
    throw error
  }
  if (id === '' || Number.isNaN(new Date(at).getTime())) return undefined
  return { at, id }
}

/**
 * Reject a token count that cannot be stored safely (`§7.3`): counts are non-negative
 * integers, and a value past `Number.MAX_SAFE_INTEGER` must be refused rather than
 * stored as a rounded double.
 * @param tokens - candidate count.
 * @param field - field name for the failure message.
 * @returns the count, unchanged.
 */
export function assertTokenCount(tokens: number, field = 'tokens'): number {
  if (!Number.isInteger(tokens) || tokens < 0) {
    throw new RangeError(`${field} must be a non-negative integer; got ${String(tokens)}`)
  }
  if (tokens > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${field} exceeds Number.MAX_SAFE_INTEGER; refuse the write and record a Finding`)
  }
  return tokens
}

/**
 * Round to a fixed number of decimals with half-up on the magnitude, which is what
 * `§7.3` asks for. `toFixed` alone rounds halves away from zero only because of
 * binary representation, so the scaling is done explicitly.
 * @param value - finite number to round.
 * @param digits - decimals to keep.
 * @returns the rounded number.
 */
export function roundHalfUp(value: number, digits: number): number {
  if (!Number.isFinite(value)) throw new RangeError(`cannot round ${String(value)}`)
  const factor = 10 ** digits
  const scaled = Math.abs(value) * factor
  // Nudge by an epsilon relative to the scaled magnitude so 1.0000005 does not fall
  // just below the half because of binary representation.
  const rounded = Math.floor(scaled + 0.5 + Number.EPSILON * scaled)
  return Math.sign(value) * (rounded / factor)
}

/**
 * Round an aggregated USD cost half-up to the storage precision (`§7.3`, `§9.4`: 6 decimals).
 * @param value - unrounded USD cost.
 * @returns cost rounded half-up to {@link COST_STORED_DIGITS} decimal places.
 */
export function roundCostStorage(value: number): number {
  return roundHalfUp(value, COST_STORED_DIGITS)
}

/**
 * Round a USD cost half-up to the display precision (`§7.3`, `§9.4`: 4 decimals).
 * @param value - unrounded or stored USD cost.
 * @returns cost rounded half-up to {@link COST_DISPLAY_DIGITS} decimal places.
 */
export function roundCostDisplay(value: number): number {
  return roundHalfUp(value, COST_DISPLAY_DIGITS)
}

/**
 * Exact unrounded cost of a token count at a unit price (`§7.3`, `§9.4`).
 *
 * Single measurements keep their unrounded value so budget comparisons never jitter at
 * boundaries; round only when aggregating ({@link roundCostStorage}) or displaying
 * ({@link roundCostDisplay} / {@link formatCost}).
 * @param tokens - non-negative integer count of tokens.
 * @param unitPriceUsd - price per token, or `null` when the catalogue has no price.
 * @returns exact unrounded cost `tokens * unitPriceUsd`, or `null` when the price is unknown.
 * A missing price is `null` and never `0`, because `0` would claim the work was free.
 */
export function estimateCost(tokens: number, unitPriceUsd: number | null): number | null {
  assertTokenCount(tokens)
  if (unitPriceUsd === null) return null
  if (!Number.isFinite(unitPriceUsd) || unitPriceUsd < 0) {
    throw new RangeError(`unitPriceUsd must be a non-negative finite number; got ${String(unitPriceUsd)}`)
  }
  const cost = tokens * unitPriceUsd
  if (!Number.isFinite(cost) || !Number.isSafeInteger(Math.round(cost * 10 ** COST_STORED_DIGITS))) {
    throw new RangeError('cost overflows safe numeric precision; refuse the write and record a Finding')
  }
  return cost
}

/**
 * Format a cost for display.
 * @param cost - cost in USD, or `null` when unknown.
 * @returns text with the display precision, or `null` when the cost is unknown.
 */
export function formatCost(cost: number | null): string | null {
  return cost === null ? null : roundCostDisplay(cost).toFixed(COST_DISPLAY_DIGITS)
}

/** Non-printable C0 control characters (excluding `\t`, `\n`, `\r`) and DEL (`§7.4`, `§11.1`). */
const DISALLOWED_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu

/**
 * Normalize text for storage and comparison (`§7.4`, `§11.1`): strip leading BOM, strip NUL
 * and non-printable C0/DEL control characters while preserving `\t`, `\n`, and `\r`, and
 * normalize to NFC.
 * @param text - raw text.
 * @returns normalized text.
 */
export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(DISALLOWED_CONTROLS, '').normalize('NFC')
}

/**
 * Identity of a Trigger for deduplication (`§7.6`): `(source, thread, externalId)` is
 * unique forever, and the key is derived here so the store and the sources agree.
 * @param source - source kind, such as `local` or `github`.
 * @param thread - thread the request arrived on.
 * @param externalId - identifier the source assigned.
 * @returns the deduplication key.
 */
export function triggerDedupeKey(source: string, thread: string, externalId: string): string {
  return `${source}:${thread}:${externalId}`
}

/**
 * Generate a domain identifier (`§7.6`). Stored bare: the specification allows a
 * prefix in display, not in the database.
 * @returns a UUID v4.
 */
export function newId(): string {
  return randomUUID()
}

/**
 * Session identifier for a Ticket's worker (`§7.6`).
 * @param ticketId - owning ticket.
 * @returns the deterministic session id.
 */
export function workerSessionId(ticketId: string): string {
  return `worker-${ticketId}`
}

/**
 * Effect idempotency key for launching one Assignment (`§7.6`).
 * @param assignmentId - assignment being launched.
 * @returns the effect key.
 */
export function launchEffectKey(assignmentId: string): string {
  return `launch/${assignmentId}`
}
