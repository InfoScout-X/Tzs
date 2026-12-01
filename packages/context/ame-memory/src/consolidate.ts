/**
 * AME S7 background memory consolidation via `@tzs/core` `EffectQueue` (`kind: 'memory-consolidate'`).
 *
 * Reuses the orchestration `EffectQueue` for lease, backoff retry, and crash-recovery semantics
 * instead of introducing a separate queue (`09-context-and-memory.md` §3 S7). Every unit of work
 * is keyed in `memory_consolidation` inside the same SQLite transaction as the resulting
 * `memory_operation`, guaranteeing idempotency across retries and crash reclaims.
 * @module @tzs/ame-memory/consolidate
 */

import { ApiError, utcNow } from '@tzs/contracts'
import type { EffectHandler, EffectTask } from '@tzs/core'
import { z } from 'zod'
import {
  MemoryCandidateSchema,
  type Episode,
  type EpisodeOutcome,
  type MemoryCandidate,
  type MemoryType,
} from './operations.ts'
import type { AmeMemoryStore } from './store.ts'

/** Optional candidate extractor invoked on unconsolidated episodes (S2 extraction boundary). */
export type EpisodeCandidateExtractor = (
  episode: Episode,
) => readonly MemoryCandidate[] | Promise<readonly MemoryCandidate[]>

/** Options accepted by {@link createConsolidateEffectHandler}. */
export interface ConsolidateHandlerOptions {
  /** Optional S2 extractor producing structured candidates from an episode. */
  readonly extractor?: EpisodeCandidateExtractor
  /** Default actor recorded on consolidated operations when omitted in the task payload. */
  readonly defaultActor?: string
  /** Maximum pending episodes consolidated per effect run (defaults to 50). */
  readonly batchSize?: number
}

/** Validated payload shape accepted by `memory-consolidate` effect tasks. */
export const ConsolidatePayloadSchema = z.strictObject({
  actor: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(1_000).optional(),
  episodeId: z.string().min(1).max(200).optional(),
  scope: z.string().min(1).max(200).optional(),
  candidates: z.array(MemoryCandidateSchema).optional(),
})

/** Parsed `memory-consolidate` task payload. */
export type ConsolidatePayload = z.infer<typeof ConsolidatePayloadSchema>

/** Summary returned by {@link runConsolidationTask}. */
export interface ConsolidateResult {
  readonly createdMemoryIds: readonly string[]
  readonly processedEpisodeIds: readonly string[]
  readonly skippedCount: number
}

const FAILURE_OUTCOMES: ReadonlySet<EpisodeOutcome> = new Set(['failed', 'stopped', 'blocked', 'dropped'])

function defaultCandidateForEpisode(episode: Episode): MemoryCandidate {
  const type: MemoryType = FAILURE_OUTCOMES.has(episode.sourceOutcome) ? 'lesson' : 'fact'
  return {
    type,
    scope: episode.scope,
    excerpt: episode.excerpt,
    evidenceRefs: [{ sessionId: episode.sessionId, seqRange: [episode.seqRange[0], episode.seqRange[1]] }],
    sourceEpisodeId: episode.id,
  }
}

function isAlreadyConsolidated(store: AmeMemoryStore, idempotencyKey: string): boolean {
  const row = store.one<{ idempotency_key: string }>(
    'SELECT idempotency_key FROM memory_consolidation WHERE idempotency_key = ?',
    idempotencyKey,
  )
  return row !== undefined
}

function recordConsolidation(
  store: AmeMemoryStore,
  idempotencyKey: string,
  episodeId: string | null,
  memoryId: string | null,
): void {
  store.run(
    `INSERT INTO memory_consolidation (idempotency_key, episode_id, memory_id, processed_at)
     VALUES (?, ?, ?, ?)`,
    idempotencyKey,
    episodeId,
    memoryId,
    utcNow(() => store.now()),
  )
}

/**
 * Execute one `memory-consolidate` effect task idempotently against `store`.
 * @param store - AME memory store.
 * @param task - claimed `EffectTask` with `kind === 'memory-consolidate'`.
 * @param options - optional extractor, default actor, and batch size.
 * @returns counts and identifiers of memories created and episodes processed.
 */
export async function runConsolidationTask(
  store: AmeMemoryStore,
  task: EffectTask,
  options: ConsolidateHandlerOptions = {},
): Promise<ConsolidateResult> {
  if (task.kind !== 'memory-consolidate') {
    throw new ApiError(
      'invalid-params',
      `Consolidate handler received unsupported effect kind: ${task.kind}`,
      { field: 'kind' },
    )
  }

  const parsed = ConsolidatePayloadSchema.safeParse(task.payload)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.map(String).join('.') ?? 'payload'
    throw new ApiError('invalid-params', issue?.message ?? 'Invalid memory-consolidate payload', { field })
  }

  const payload = parsed.data
  const actor = payload.actor ?? options.defaultActor ?? 'memory-consolidator'
  const reason = payload.reason ?? `Consolidated by effect ${task.key}`
  const batchSize = options.batchSize ?? 50

  const createdMemoryIds: string[] = []
  const processedEpisodeIds: string[] = []
  let skippedCount = 0

  if (payload.candidates !== undefined && payload.candidates.length > 0) {
    for (let index = 0; index < payload.candidates.length; index += 1) {
      const candidate = payload.candidates[index]
      if (candidate === undefined) continue
      const key = `${task.key}#candidate:${String(index)}`
      const createdId = store.atomic(() => {
        if (isAlreadyConsolidated(store, key)) {
          skippedCount += 1
          return undefined
        }
        const sourceEpisodeId = candidate.sourceEpisodeId ?? payload.episodeId
        const result = store.applyOperation({
          opType: 'create',
          candidate,
          actor,
          reason,
          ...(sourceEpisodeId === undefined ? {} : { sourceEpisodeId }),
        })
        recordConsolidation(store, key, sourceEpisodeId ?? null, result.entry.id)
        return result.entry.id
      })
      if (createdId !== undefined) createdMemoryIds.push(createdId)
    }
    return { createdMemoryIds, processedEpisodeIds, skippedCount }
  }

  let episodes: Episode[]
  if (payload.episodeId !== undefined) {
    const episode = store.getEpisode(payload.episodeId)
    if (episode === undefined) {
      throw new ApiError('not-found', `Episode ${payload.episodeId} not found for consolidation`, {
        episodeId: payload.episodeId,
      })
    }
    episodes = [episode]
  } else {
    episodes = store.listEpisodes({
      ...(payload.scope === undefined ? {} : { scope: payload.scope }),
      unconsolidatedOnly: true,
      limit: batchSize,
    })
  }

  for (const episode of episodes) {
    const episodeKey = `episode:${episode.id}`
    if (isAlreadyConsolidated(store, episodeKey)) {
      skippedCount += 1
      continue
    }

    const candidates: readonly MemoryCandidate[] =
      options.extractor === undefined
        ? [defaultCandidateForEpisode(episode)]
        : await options.extractor(episode)

    store.atomic(() => {
      if (isAlreadyConsolidated(store, episodeKey)) {
        skippedCount += 1
        return
      }
      let firstMemoryId: string | null = null
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]
        if (candidate === undefined) continue
        const candidateKey = `${episodeKey}#candidate:${String(index)}`
        if (isAlreadyConsolidated(store, candidateKey)) continue
        const result = store.applyOperation({
          opType: 'create',
          candidate,
          actor,
          reason,
          sourceEpisodeId: episode.id,
        })
        if (firstMemoryId === null) firstMemoryId = result.entry.id
        recordConsolidation(store, candidateKey, episode.id, result.entry.id)
        createdMemoryIds.push(result.entry.id)
      }
      recordConsolidation(store, episodeKey, episode.id, firstMemoryId)
      processedEpisodeIds.push(episode.id)
    })
  }

  return { createdMemoryIds, processedEpisodeIds, skippedCount }
}

/**
 * Create an `@tzs/core` `EffectHandler` for effect kind `'memory-consolidate'` (S7).
 * @param store - AME memory store.
 * @param options - optional S2 candidate extractor, default actor, and batch size.
 * @returns `EffectHandler` ready to register on `new EffectQueue(orchestrationStore, { 'memory-consolidate': ... })`.
 */
export function createConsolidateEffectHandler(
  store: AmeMemoryStore,
  options: ConsolidateHandlerOptions = {},
): EffectHandler {
  return async (task: EffectTask): Promise<void> => {
    await runConsolidationTask(store, task, options)
  }
}
