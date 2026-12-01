/**
 * Per-model FIFO serialization gate enforcing minimum inter-dispatch spacing
 * (e.g. ZCode `GLM-5.3`: 350ms, `GLM-5.3-Flash`: 0ms) with bounded timestamp
 * tracking to prevent memory leaks over arbitrary dynamic model IDs.
 *
 * @module @tzs/llm-our-free-model/serial-gate
 */

import { BoundedMap, sleepWithSignal } from '@tzs/llm'
import { ChannelPackPoolError } from './pool.ts'

/** ZCode per-model minimum dispatch spacing in milliseconds (lowercase model IDs). */
export const ZCODE_MODEL_GAP_MS: Readonly<Record<string, number>> = {
  'glm-5.3': 350,
  'glm-5.3-flash': 0,
}

const DEFAULT_MAX_TRACKED_MODELS = 256

/** Options for {@link ModelSerialGate}. */
export interface ModelSerialGateOptions {
  /** Per-model minimum spacing in milliseconds (lowercase model IDs). */
  readonly modelGapMs?: Readonly<Record<string, number>>
  /** Maximum distinct model timestamps retained in memory (default `256`). */
  readonly maxTrackedModels?: number
  readonly now?: () => number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function gateSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted === true) {
    return Promise.reject(
      new ChannelPackPoolError('QUEUE_ABORTED', 'Request aborted while waiting for serial gate'),
    )
  }
  return sleepWithSignal(ms, signal).catch(() => {
    throw new ChannelPackPoolError('QUEUE_ABORTED', 'Request aborted while waiting for serial gate')
  })
}

/**
 * Per-model FIFO serialization queue enforcing a minimum inter-dispatch gap
 * (e.g. ZCode `GLM-5.3`: 350ms, `GLM-5.3-Flash`: 0ms).
 * Unconditionally releases the next waiter in `finally` even on failure.
 */
export class ModelSerialGate {
  private readonly modelGapMs: Readonly<Record<string, number>>
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly tails = new Map<string, Promise<void>>()
  private readonly lastDispatchAt: BoundedMap<string, number>

  constructor(options: ModelSerialGateOptions = {}) {
    this.modelGapMs = options.modelGapMs ?? ZCODE_MODEL_GAP_MS
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? gateSleep
    this.lastDispatchAt = new BoundedMap<string, number>(
      options.maxTrackedModels ?? DEFAULT_MAX_TRACKED_MODELS,
    )
  }

  /** Return the configured inter-dispatch gap in milliseconds for `modelId`. */
  gapFor(modelId: string): number {
    const key = modelId.trim().toLowerCase()
    const raw = this.modelGapMs[key]
    return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : 0
  }

  /**
   * Execute `task` serially within `modelId`'s queue, waiting for any prior
   * task and enforcing the configured `gapMs` spacing.
   *
   * @param modelId - Model identifier whose queue to enter.
   * @param task - Async operation to run exclusively.
   * @param signal - Optional abort signal cancelling wait before execution.
   * @returns Result of `task`.
   */
  async run<T>(modelId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = modelId.trim().toLowerCase()
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const currentTail = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(key, currentTail)

    try {
      await this.awaitPrevious(previous, signal)
      const gap = this.gapFor(key)
      if (gap > 0) {
        const last = this.lastDispatchAt.get(key)
        if (last !== undefined) {
          const waitMs = gap - (this.now() - last)
          if (waitMs > 0) {
            await this.sleep(waitMs, signal)
          }
        }
      }
      this.lastDispatchAt.set(key, this.now())
      return await task()
    } finally {
      release()
      if (this.tails.get(key) === currentTail) {
        this.tails.delete(key)
      }
    }
  }

  private async awaitPrevious(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) {
      await previous
      return
    }
    if (signal.aborted) {
      throw new ChannelPackPoolError('QUEUE_ABORTED', 'Request aborted before entering serial gate')
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(new ChannelPackPoolError('QUEUE_ABORTED', 'Request aborted while waiting for serial gate'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void previous.then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }
}
