/**
 * Bridge connecting `ReactLoopAgent` to `@tzs/ame-memory` (non-mutating runtime
 * context recall) and `@tzs/context-forge` (M7 `TokenCalibrator`, M2/M3 budget
 * planning, and M1 `SelectionLedger` telemetry).
 *
 * @module @tzs/agent-loop/context-ame-bridge
 */

import type { Context } from '@tzs/cordis'
import { extractTextContent } from '@tzs/llm/message'
import type { GenerateOptions, ModelDescriptor, TokenUsage } from '@tzs/llm'
import type { Session } from '@tzs/session'
import type {} from '@tzs/agent'
import type {} from '@tzs/system-prompt'
import {
  selectForContext,
  type MemorySearchable,
} from '@tzs/ame-memory'
import {
  TokenCalibrator,
  detectContentProfile,
  estimateRawTokens,
  planModelContextBudget,
  recordModelUsage,
  type SelectionLedger,
} from '@tzs/context-forge'

/** Optional ContextForge bridge state attached to Cordis `Context.contextForge`. */
export interface ContextForgeBridgeState {
  readonly calibrator: TokenCalibrator
  readonly ledger?: SelectionLedger
}

declare module '@tzs/cordis' {
  interface Context {
    /** Optional AME long-term memory search engine mounted for runtime recall. */
    ameMemory?: MemorySearchable
    /** Optional ContextForge calibration and selection ledger state. */
    contextForge?: ContextForgeBridgeState
  }
}

const DEFAULT_AME_RECALL_BUDGET_TOKENS = 1024

const AME_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'via', 'are', 'was',
  'were', 'will', 'would', 'could', 'should', 'have', 'has', 'had', 'not', 'but',
  'can', 'all', 'any', 'our', 'your', 'about', 'check', 'please', 'what', 'how',
  'when', 'where', 'which', 'who', 'why',
])

function extractLatestUserQuery(session: Session): string {
  // Scan durable session events backwards so step 1 (before `user/message` is
  // committed to the surface) still sees the claimed `agent/inbox/spliced` prompt.
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (ev.type === 'user/message' && ev.data.source.kind === 'user') {
      const text = extractTextContent(ev.data.content).trim()
      if (text.length > 0) return text
    } else if (ev.type === 'agent/inbox/spliced') {
      const inserted = ev.data.inserted
      for (let j = inserted.length - 1; j >= 0; j -= 1) {
        const msg = inserted[j]!
        if (msg.source.kind === 'user') {
          const text = extractTextContent(msg.content).trim()
          if (text.length > 0) return text
        }
      }
    }
  }
  return ''
}

function extractSearchTerms(query: string): string[] {
  const matches = query.match(/[\p{L}\p{N}_-]{3,}/gu) ?? []
  const seen = new Set<string>()
  const terms: string[] = []
  for (const raw of matches) {
    const normalized = raw.toLowerCase()
    if (AME_STOP_WORDS.has(normalized) || seen.has(normalized)) continue
    seen.add(normalized)
    terms.push(raw)
  }
  terms.sort((a, b) => b.length - a.length)
  return terms.slice(0, 8)
}

function selectAmeSnippets(
  store: MemorySearchable,
  query: string,
  calibrator: TokenCalibrator | undefined,
): ReturnType<typeof selectForContext> {
  const tokenEstimator = calibrator !== undefined
    ? (t: string) => calibrator.calibrateEstimate(estimateRawTokens(t), detectContentProfile(t))
    : undefined
  const direct = selectForContext(store, {
    q: query,
    maxTokens: DEFAULT_AME_RECALL_BUDGET_TOKENS,
    enabled: true,
    ...(tokenEstimator !== undefined ? { tokenEstimator } : {}),
  })
  if (direct.length > 0) return direct

  const terms = extractSearchTerms(query)
  if (terms.length === 0) return []
  const seenIds = new Set<string>()
  const combined: ReturnType<typeof selectForContext> = []
  let remainingBudget = DEFAULT_AME_RECALL_BUDGET_TOKENS
  for (const term of terms) {
    if (remainingBudget <= 0) break
    const hits = selectForContext(store, {
      q: term,
      maxTokens: remainingBudget,
      enabled: true,
      ...(tokenEstimator !== undefined ? { tokenEstimator } : {}),
    })
    for (const hit of hits) {
      if (seenIds.has(hit.memoryId)) continue
      if (hit.estimatedTokens > remainingBudget) continue
      seenIds.add(hit.memoryId)
      combined.push(hit)
      remainingBudget -= hit.estimatedTokens
    }
  }
  return combined
}

function estimateGeneratePrompt(
  calibrator: TokenCalibrator,
  request: GenerateOptions,
): { readonly tokens: number; readonly dominantText: string } {
  let total = 0
  let longest = ''
  for (const msg of request.messages) {
    for (const block of msg.content) {
      if (block.type === 'text' || block.type === 'reasoning') {
        const profile = detectContentProfile(block.text)
        total += calibrator.calibrateEstimate(estimateRawTokens(block.text), profile)
        if (block.text.length > longest.length) longest = block.text
      }
    }
  }
  return { tokens: Math.max(1, total), dominantText: longest }
}

/**
 * Coordinates M7 `TokenCalibrator`, M2/M3 `planModelContextBudget`, and `recordModelUsage`
 * across live `ReactLoopAgent` turns without mutating canonical Session v4 logs.
 */
export class ContextForgeCalibratorBridge {
  readonly calibrator: TokenCalibrator

  constructor(private readonly ctx: Context) {
    this.calibrator = ctx.get('contextForge')?.calibrator ?? new TokenCalibrator()
  }

  /** Estimate text tokens using M7 empirical calibration when samples exist. */
  estimateTextTokens(text: string): number {
    if (text.length === 0) return 0
    const profile = detectContentProfile(text)
    return this.calibrator.calibrateEstimate(estimateRawTokens(text), profile)
  }

  /**
   * Plan context budget for a resolved `ModelDescriptor` (when exposed by `@tzs/llm`)
   * and feed empirical usage feedback into M7 {@link TokenCalibrator} on settlement.
   */
  observeAssistantUsage(
    request: GenerateOptions,
    usage: TokenUsage | undefined,
  ): void {
    if (!usage) return
    const { tokens: estimatedPromptTokens, dominantText } = estimateGeneratePrompt(this.calibrator, request)
    const profile = detectContentProfile(dominantText)
    const promptTokens = usage.inputTokens
      + (usage.cacheReadTokens ?? 0)
      + (usage.cacheWriteTokens ?? 0)
    if (promptTokens <= 0) return

    const descriptor: ModelDescriptor | undefined = (
      this.ctx.get('llm') as { resolveModel?(provider: string, modelId: string): ModelDescriptor | undefined } | undefined
    )?.resolveModel?.(request.provider, request.model)

    if (descriptor !== undefined) {
      planModelContextBudget(descriptor, {
        reservedExtraInputTokens: Math.min(estimatedPromptTokens, descriptor.contextWindow),
      })
      recordModelUsage({
        calibrator: this.calibrator,
        model: descriptor,
        rawUsage: {
          prompt_tokens: promptTokens,
          completion_tokens: usage.outputTokens,
          ...(usage.cacheReadTokens !== undefined ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
          ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
        },
        estimatedPromptTokens,
        profile,
      })
      return
    }

    const fallbackRawEstimate = Math.max(1, estimateRawTokens(dominantText) || estimatedPromptTokens)
    this.calibrator.record({
      profile,
      estimatedTokens: fallbackRawEstimate,
      actualTokens: promptTokens,
    })
  }
}

/**
 * Register a non-mutating `systemPrompt` runtime context section (`ame-memory:recall`)
 * that queries `ctx.get('ameMemory')` per step without modifying durable Session logs
 * or workspace instruction files.
 */
export function installAmeMemoryContext(ctx: Context): () => void {
  const dispose = ctx.systemPrompt.context({
    name: 'ame-memory:recall',
    order: 500,
    interpolate: false,
    text: (context) => {
      const store = ctx.get('ameMemory')
      if (store === undefined || context.agent === undefined) return ''
      try {
        const query = extractLatestUserQuery(context.agent.session)
        if (query.length === 0) return ''
        const calibrator = ctx.get('contextForge')?.calibrator
        const snippets = selectAmeSnippets(store, query, calibrator)
        if (snippets.length === 0) return ''
        return `Relevant long-term memory recall:\n${snippets.map(s => `- ${s.text}`).join('\n')}`
      } catch {
        return ''
      }
    },
  })
  return dispose
}
