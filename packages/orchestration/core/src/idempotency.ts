import { createHash } from 'node:crypto'
import { addDays, ApiError } from '@tzs/contracts'
import type { Store } from '@tzs/orchestration-store'

/**
 * The HTTP idempotency ledger of `§7.7`.
 *
 * A sender that times out cannot tell whether its write landed, so it sends it again. The
 * ledger answers the second request with the first response and performs no second side
 * effect. It is keyed by the caller's `Idempotency-Key` and lives in the `kv` table, in the
 * same transaction as the command it records, so a crash between the two is not a state the
 * store can be left in.
 *
 * Same key with a *different* body is not a replay: `§9.5` makes that a `conflict`, because
 * answering with the first result would report success for a request nobody made.
 */

/** How long a key keeps answering, in days. `§7.7` states the window as 24 h. */
export const IDEMPOTENCY_WINDOW_DAYS = 1

/** Prefix that keeps these rows out of the namespaces the store owns (`KV`). */
const PREFIX = 'idempotency:'

/** One remembered answer. */
interface LedgerEntry {
  /** `sha256` of the canonical request body, so a changed body is detectable. */
  readonly requestHash: string
  /** Instant the request was first answered. */
  readonly at: string
  /** Instant after which the key stops answering and a resend counts as new. */
  readonly expiresAt: string
  /** The response body, verbatim. */
  readonly response: unknown
}

/**
 * Serialize a value so equal requests hash equally.
 *
 * `JSON.stringify` preserves insertion order, so two callers building the same body with
 * their keys in a different order would look like different requests and be answered with
 * `conflict`. Sorting the keys removes that; arrays keep their order, because order is part
 * of what was asked for.
 * @param value - body to serialize.
 * @returns a deterministic JSON string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

/** Recursive half of {@link canonicalJson}; returns the JSON-shaped value with sorted keys. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalize(item))
  if (value === null || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(source).sort()) {
    // Dropped rather than kept as null: `undefined` means the field was not sent, and a
    // request that adds a field it does not mean to change is still the same request.
    if (source[key] === undefined) continue
    sorted[key] = canonicalize(source[key])
  }
  return sorted
}

/**
 * Identify a request body.
 * @param body - the request, with `at` and command identity already removed.
 * @returns a hex `sha256`.
 */
export function requestHash(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

/** Slot name for one key. */
function slot(key: string): string {
  return `${PREFIX}${key}`
}

/** What the ledger says about a request that has not run yet. */
export type Recall<T> =
  | { readonly replayed: false }
  | { readonly replayed: true; readonly response: T }

/**
 * Look for an earlier answer to this request.
 *
 * Returns `{ replayed: false }` when the key is unused or its window has closed, and the stored
 * response when the same request is being replayed. Throws `conflict` when the key is live but
 * the body differs.
 *
 * The result is a tagged union rather than `T | undefined` so a command that legitimately
 * answered `undefined` is still distinguishable from a key nobody has used.
 * @param store - open store; must be inside the command's transaction.
 * @param key - the caller's `Idempotency-Key`.
 * @param body - request body to compare against.
 * @param at - current instant, ISO 8601 UTC.
 * @returns whether to replay, and what to replay.
 */
export function recall<T>(store: Store, key: string, body: unknown, at: string): Recall<T> {
  const entry = store.get<LedgerEntry>(slot(key))
  if (entry === undefined) return { replayed: false }
  // Compared through the clock rather than by string order: a window that closed is closed
  // whatever spelling the two instants happen to carry.
  if (Date.parse(at) >= Date.parse(entry.expiresAt)) return { replayed: false }
  if (entry.requestHash !== requestHash(body)) {
    throw new ApiError(
      'conflict',
      `idempotency key ${key} was already used for a different request`,
      { field: 'Idempotency-Key' },
    )
  }
  return { replayed: true, response: entry.response as T }
}

/**
 * Remember the answer to a request.
 *
 * Called in the same transaction as the work, so the ledger cannot record a response for a
 * command that rolled back.
 * @param store - open store; must be inside the command's transaction.
 * @param key - the caller's `Idempotency-Key`.
 * @param body - request body the answer belongs to.
 * @param response - what the command returned, to be replayed verbatim.
 * @param at - instant the request was answered, ISO 8601 UTC.
 */
export function remember(store: Store, key: string, body: unknown, response: unknown, at: string): void {
  const entry: LedgerEntry = {
    requestHash: requestHash(body),
    at,
    expiresAt: addDays(at, IDEMPOTENCY_WINDOW_DAYS),
    response,
  }
  store.set(slot(key), entry)
}

/**
 * Drop every entry whose window has closed (`§7.7`).
 *
 * The Host runs this at startup: without it the `kv` table keeps one row per write forever,
 * and a key from last year would still be answering.
 * @param store - open store.
 * @param at - current instant, ISO 8601 UTC.
 * @returns how many entries were removed.
 */
export function pruneIdempotency(store: Store, at: string): number {
  let removed = 0
  for (const name of store.keys(PREFIX)) {
    const entry = store.get<LedgerEntry>(name)
    if (entry === undefined || Date.parse(at) < Date.parse(entry.expiresAt)) continue
    store.delete(name)
    removed += 1
  }
  return removed
}
