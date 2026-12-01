/**
 * Shared low-level utilities and minimal ports for `@tzs/llm` and provider plugins:
 * - {@link BoundedMap}: O(1) LRU-bounded map preventing long-lived daemon memory leaks.
 * - {@link HealthReporter}: minimal structural health-reporting port decoupling LLM
 *   plugins from `@tzs/core`.
 * - {@link isEnoent}, {@link sleepWithSignal}, {@link extractSessionId}, and
 *   {@link synthesizeStreamFromComplete}: shared runtime helpers avoiding cross-package duplication.
 * @module @tzs/llm/utils
 */

import type { LlmCompletionResult, LlmRequest, LlmStreamChunk } from './types.ts'

/** Minimal structural health-reporting port compatible with `@tzs/core` `HealthBoard`. */
export interface HealthReporter {
  report(component: string, status: 'ok' | 'degraded' | 'down', detail?: string): void
  clear(component: string): void
}

/** Normalized top-level summary fields common to every provider account pool status snapshot. */
export interface LlmPoolStatusSummary {
  readonly provider: string
  readonly totalAccounts: number
  readonly usableAccounts: number
  readonly excludedAccounts: number
}

/**
 * Bounded Map with O(1) LRU eviction using JavaScript `Map` insertion order.
 * Prevents unbounded memory growth in long-running desktop Host processes.
 */
export class BoundedMap<K, V> {
  private readonly store = new Map<K, V>()
  readonly maxSize: number

  constructor(maxSize: number) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError(`BoundedMap maxSize must be a positive integer; got ${String(maxSize)}`)
    }
    this.maxSize = maxSize
  }

  /** Number of entries currently stored. */
  get size(): number {
    return this.store.size
  }

  /** Read an entry and refresh its recency position. */
  get(key: K): V | undefined {
    const value = this.store.get(key)
    if (value === undefined && !this.store.has(key)) {
      return undefined
    }
    this.store.delete(key)
    this.store.set(key, value as V)
    return value
  }

  /** Check whether `key` exists without changing recency order. */
  has(key: K): boolean {
    return this.store.has(key)
  }

  /** Insert or update an entry, evicting the least-recently-used entry when over capacity. */
  set(key: K, value: V): this {
    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxSize) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey)
      }
    }
    this.store.set(key, value)
    return this
  }

  /** Remove one key. */
  delete(key: K): boolean {
    return this.store.delete(key)
  }

  /** Remove all entries. */
  clear(): void {
    this.store.clear()
  }

  /** Iterate over all `[key, value]` entries from least-recently-used to most-recently-used. */
  entries(): IterableIterator<[K, V]> {
    return this.store.entries()
  }

  /** Iterate over all keys. */
  keys(): IterableIterator<K> {
    return this.store.keys()
  }

  /** Iterate over all values. */
  values(): IterableIterator<V> {
    return this.store.values()
  }
}

/** Return `true` when `error` is a Node.js `ENOENT` filesystem error. */
export function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/** Extract a non-empty trimmed `sessionId` from request metadata, if present. */
export function extractSessionId(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const raw = metadata?.['sessionId']
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/**
 * Unref'd async sleep supporting optional {@link AbortSignal} cancellation.
 * @param ms - Duration in milliseconds (`<= 0` resolves immediately).
 * @param signal - Optional cancellation signal.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  signal?.throwIfAborted()
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectPromise(signal?.reason ?? new Error('Sleep aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Synthesize a canonical {@link LlmStreamChunk} async iterable from a non-streaming
 * completion function.
 */
export async function* synthesizeStreamFromComplete(
  completeFn: (request: LlmRequest, signal?: AbortSignal) => Promise<LlmCompletionResult>,
  request: LlmRequest,
  signal?: AbortSignal,
): AsyncIterable<LlmStreamChunk> {
  const result = await completeFn(request, signal)
  if (result.reasoningText !== undefined && result.reasoningText.length > 0) {
    yield { type: 'reasoning-delta', text: result.reasoningText }
  }
  if (result.text.length > 0) {
    yield { type: 'text-delta', text: result.text }
  }
  for (const call of result.toolCalls) {
    yield {
      type: 'tool-call',
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    }
  }
  yield { type: 'usage', usage: result.usage }
  yield {
    type: 'finish',
    finishReason: result.finishReason,
    usage: result.usage,
  }
}
