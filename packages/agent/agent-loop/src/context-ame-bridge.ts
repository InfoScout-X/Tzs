/**
 * Bridge connecting `ReactLoopAgent` to `@tzs/ame-memory` (non-mutating runtime
 * context recall) and `@tzs/context-forge` (M7 `TokenCalibrator`, M2/M3 budget
 * planning, and M1 `SelectionLedger` telemetry).
 *
 * @module @tzs/agent-loop/context-ame-bridge
 */

import type { Context } from '@tzs/cordis'
import { extractTextContent } from '@tzs/llm/message'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  projectCanonicalMessage,
  type GenerateOptions,
  type ModelDescriptor,
  type TokenUsage,
} from '@tzs/llm'
import type { Session } from '@tzs/session'
import type {} from '@tzs/agent'
import type {} from '@tzs/system-prompt'
import {
  EvidenceRefSchema,
  selectForContext,
  type MemorySearchable,
} from '@tzs/ame-memory'
import {
  TokenCalibrator,
  buildContextForModel,
  detectContentProfile,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateRawTokens,
  planModelContextBudget,
  recordModelUsage,
  type SelectionLedger,
  type BudgetCategory,
  type ContextCandidate,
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
    /** Resolve the workspace and private scopes authorized by the session owner. */
    ameScopes?: (session: Session) => readonly string[] | undefined
    /** Optional ContextForge calibration and selection ledger state. */
    contextForge?: ContextForgeBridgeState
  }
}

const DEFAULT_AME_RECALL_BUDGET_TOKENS = 1024
const AME_SECTION = 'ame-memory:recall'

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
  scopes: readonly string[],
  maxTokens: number,
  estimate?: NonNullable<Parameters<typeof selectForContext>[1]['tokenEstimator']>,
): ReturnType<typeof selectForContext> {
  if (scopes.length === 0 || maxTokens <= 0) return []
  const tokenEstimator = estimate ?? (calibrator !== undefined
    ? (t: string) => calibrator.calibrateEstimate(estimateRawTokens(t), detectContentProfile(t))
    : undefined)
  const direct = selectForContext(store, {
    q: query,
    scopes,
    maxTokens,
    enabled: true,
    ...(tokenEstimator !== undefined ? { tokenEstimator } : {}),
  })
  if (direct.length > 0) return direct

  const terms = extractSearchTerms(query)
  if (terms.length === 0) return []
  const seenIds = new Set<string>()
  const combined: ReturnType<typeof selectForContext> = []
  let remainingBudget = maxTokens
  for (const term of terms) {
    if (remainingBudget <= 0) break
    const hits = selectForContext(store, {
      q: term,
      scopes,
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

function formatOutboundMemory(snippet: string, evidence: unknown): string | undefined {
  const refs = EvidenceRefSchema.array().safeParse(evidence)
  if (!refs.success) return undefined
  return `Long-term memory: ${snippet}${refs.data.length === 0 ? '' : `\nEvidence: ${JSON.stringify(refs.data)}`}`
}

function dominantPromptText(messages: GenerateOptions['messages']): string {
  let longest = ''
  for (const msg of messages) {
    for (const block of msg.content) {
      if ((block.type === 'text' || block.type === 'reasoning') && block.text.length > longest.length) {
        longest = block.text
      }
    }
  }
  return longest
}

interface RequestGroup {
  readonly indexes: number[]
  readonly category: BudgetCategory
  readonly required: boolean
}

/** Keep each conversation turn intact so selecting it admits calls and results together. */
function groupRequestMessages(messages: GenerateOptions['messages']): RequestGroup[] {
  const groups: RequestGroup[] = []
  const currentUser = messages.findLastIndex(message => message.role === 'user' && message.source?.kind === 'user')
  let turn: RequestGroup | undefined
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system' || message.role === 'developer') {
      groups.push({ indexes: [index], category: 'system', required: true })
      continue
    }
    if (turn === undefined || (message.role === 'user' && message.source?.kind === 'user')) {
      turn = { indexes: [], category: 'history', required: currentUser === -1 || index >= currentUser }
      groups.push(turn)
    }
    turn.indexes.push(index)
  }
  return groups
}

function stripLegacyAme(messages: GenerateOptions['messages']): GenerateOptions['messages'] {
  return messages.flatMap(message => {
    const source = message.source
    if (message.role !== 'user' || source?.kind !== 'runtime-context' || source.form !== 'snapshot'
      || !source.sections.some(section => section.name === AME_SECTION)) return [message]
    const sections = source.sections.filter(section => section.name !== AME_SECTION)
    if (sections.length === 0) return []
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    return [{
      ...message,
      source: { ...source, sections },
      content: [{ type: 'text', text: `<system-reminder>\n${body}\n</system-reminder>` }],
    }]
  })
}

/** Rebuild missing ledger entries from the owner's durable compaction replacements. */
export function reconcileContextCheckpoints(ctx: Context, session: Session): void {
  const runtime = ctx.get('contextForge')
  if (runtime?.ledger === undefined) return
  const { ledger, calibrator } = runtime
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'user/message' || typeof event.surfaceOp !== 'object' || event.surfaceOp.op !== 'replace') continue
    // The optional compaction plugin extends the persisted source vocabulary.
    const source: { kind: string; compactionId?: unknown } = event.data.source
    if (source.kind !== 'compact-checkpoint' || typeof source.compactionId !== 'string') continue
    const buildId = `checkpoint:${source.compactionId}`
    if (ledger.getByBuildId(buildId) !== undefined) continue
    const message = projectCanonicalMessage(event.data)
    const rawTokens = estimateMessageTokens(message)
    const calibratedTokens = estimateMessageTokens(message, calibrator)
    ledger.record({
      buildId,
      sessionId: session.id,
      at: new Date(event.time).toISOString(),
      totalBudget: calibratedTokens,
      calibrationFactor: rawTokens > 0 && calibratedTokens > 0 ? calibratedTokens / rawTokens : 1,
      candidates: [{ id: buildId, source: 'message', category: 'history', rawTokens, calibratedTokens, score: 1, breakdown: null }],
      selectedIds: [buildId],
      dropped: [],
      grants: [],
      note: 'compaction-checkpoint',
    })
  }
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

  /** Select the exact protocol messages admitted to the provider, preserving their original order. */
  assembleOutboundContext(
    request: GenerateOptions,
    descriptor = this.ctx.get('llm')?.resolveModel(request.provider, request.model),
    session?: Session,
  ): GenerateOptions {
    const messages = stripLegacyAme(request.messages)
    if (descriptor === undefined || request.sessionId === undefined || this.ctx.get('contextForge') === undefined) {
      return messages.length === request.messages.length && messages.every((message, index) => message === request.messages[index])
        ? request : { ...request, messages }
    }
    const groups = groupRequestMessages(messages)
    const candidates = groups.map((group, index): ContextCandidate => {
      const groupMessages = group.indexes.map(position => messages[position]!)
      const id = String(index)
      const content = dominantPromptText(groupMessages)
      return {
        id,
        source: 'message',
        category: group.category,
        content: content.trim().length > 0 ? content : '[structured messages]',
        tokenCount: estimateMessagesTokens(groupMessages.map(message => projectCanonicalMessage(message))),
        contentProfile: detectContentProfile(content),
        recency: index / Math.max(1, groups.length - 1),
        required: group.required,
        // Repeated turns are separate protocol events, especially repeated tool invocations.
        dedupeKey: id,
      }
    })
    const budgetOptions = {
      ...(request.maxTokens === undefined ? {} : { requestedOutputTokens: request.maxTokens }),
      reservedExtraInputTokens: (
        (request.tools?.length ? estimateRawTokens(JSON.stringify(request.tools)) : 0)
        + (request.system === undefined ? 0 : estimateMessageTokens({ role: 'system', content: request.system }, this.calibrator))
      ),
    }
    const ceiling = planModelContextBudget(descriptor, budgetOptions).totalBudget
    const priced = candidates.map(candidate => ({
      candidate,
      tokens: this.calibrator.calibrateEstimate(candidate.tokenCount!, candidate.contentProfile!),
    }))
    const requiredTokens = priced.reduce((sum, { candidate, tokens }) => sum + (candidate.required ? tokens : 0), 0)
    if (requiredTokens > ceiling) {
      throw new LlmError('The active turn exceeds the model input budget.', CONTEXT_WINDOW_EXCEEDED_CODE)
    }
    const remaining = ceiling - requiredTokens
    const grants = new Map<BudgetCategory, { min: number; max: number }>()
    for (const { candidate, tokens } of priced) {
      // A complete optional group that cannot fit must not claim budget from other categories.
      if (!candidate.required && tokens > remaining) continue
      const category = candidate.category!
      const grant = grants.get(category) ?? { min: 0, max: 0 }
      if (candidate.required) grant.min += tokens
      grant.max += tokens
      grants.set(category, grant)
    }
    const memory = this.recallMemory(session, Math.min(DEFAULT_AME_RECALL_BUDGET_TOKENS, remaining))
    for (const entry of memory.values()) {
      candidates.push(entry.candidate)
      const grant = grants.get('memory') ?? { min: 0, max: 0 }
      grant.max += entry.tokens
      grants.set('memory', grant)
    }
    const ledger = this.ctx.get('contextForge')?.ledger
    const built = buildContextForModel({
      model: descriptor,
      sessionId: request.sessionId,
      candidates,
      calibrator: this.calibrator,
      budgetOptions: {
        ...budgetOptions,
        categories: [...grants].map(([category, grant]) => ({ category, ...grant })),
      },
      ...(ledger === undefined ? {} : { ledger }),
    })
    const selectedIndexes = new Set<number>()
    const memoryMessages: GenerateOptions['messages'] = []
    for (const { candidate } of built.context.selected) {
      const recalled = memory.get(candidate.id)
      if (recalled !== undefined) memoryMessages.push(recalled.message)
      else for (const index of groups[Number(candidate.id)]!.indexes) selectedIndexes.add(index)
    }
    return { ...request, messages: [...messages.filter((_message, index) => selectedIndexes.has(index)), ...memoryMessages] }
  }

  private recallMemory(session: Session | undefined, budget: number) {
    const memory = new Map<string, { candidate: ContextCandidate; message: GenerateOptions['messages'][number]; tokens: number }>()
    const store = this.ctx.get('ameMemory')
    if (budget <= 0 || store === undefined || session === undefined) return memory
    try {
      const scopes = this.ctx.get('ameScopes')?.(session)
      if (scopes === undefined || scopes.length === 0) return memory
      const price = (text: string) => {
        const tokenCount = estimateMessageTokens({ role: 'user', content: text })
        const contentProfile = detectContentProfile(text)
        const tokens = this.calibrator.calibrateEstimate(tokenCount, contentProfile)
        return { tokenCount, contentProfile, tokens }
      }
      const snippets = selectAmeSnippets(store, extractLatestUserQuery(session), this.calibrator, scopes, budget, (snippet, refs) => {
        const text = formatOutboundMemory(snippet, refs)
        return text === undefined ? budget + 1 : price(text).tokens
      })
      for (const snippet of snippets) {
        const text = formatOutboundMemory(snippet.text, snippet.evidenceRefs)
        if (text === undefined) continue
        const message = { role: 'user' as const, content: [{ type: 'text' as const, text }] }
        const { tokenCount, contentProfile, tokens } = price(text)
        const id = `memory:${snippet.memoryId}:v${snippet.version}`
        memory.set(id, { candidate: { id, source: 'memory', content: text, tokenCount, contentProfile }, message, tokens })
      }
    } catch {
      // A failed recall cannot interfere with the rest of the model request.
    }
    return memory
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
    const estimatedPromptTokens = estimateMessagesTokens(request.messages.map(message => projectCanonicalMessage(message)))
    const profile = detectContentProfile(dominantPromptText(request.messages))
    if (![usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0]
      .every(value => Number.isSafeInteger(value) && value >= 0)) return
    const promptTokens = usage.inputTokens
      + (usage.cacheReadTokens ?? 0)
      + (usage.cacheWriteTokens ?? 0)
    if (promptTokens <= 0 || !Number.isSafeInteger(promptTokens)) return

    const descriptor: ModelDescriptor | undefined = (
      this.ctx.get('llm') as { resolveModel?(provider: string, modelId: string): ModelDescriptor | undefined } | undefined
    )?.resolveModel?.(request.provider, request.model)

    if (descriptor !== undefined) {
      recordModelUsage({
        calibrator: this.calibrator,
        model: descriptor,
        rawUsage: {
          prompt_tokens: descriptor.caching.accounting === 'inclusive' ? promptTokens : usage.inputTokens,
          completion_tokens: usage.outputTokens,
          ...(usage.cacheReadTokens !== undefined ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
          ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
        },
        estimatedPromptTokens,
        profile,
      })
      return
    }

    if (estimatedPromptTokens <= 0) return
    this.calibrator.record({
      profile,
      estimatedTokens: estimatedPromptTokens,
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
    name: AME_SECTION,
    order: 500,
    interpolate: false,
    text: (context) => {
      const store = ctx.get('ameMemory')
      if (store === undefined || context.agent === undefined) return ''
      try {
        const query = extractLatestUserQuery(context.agent.session)
        if (query.length === 0) return ''
        const scopes = ctx.get('ameScopes')?.(context.agent.session)
        if (scopes === undefined || scopes.length === 0) return ''
        const calibrator = ctx.get('contextForge')?.calibrator
        const snippets = selectAmeSnippets(store, query, calibrator, scopes, DEFAULT_AME_RECALL_BUDGET_TOKENS)
        if (snippets.length === 0) return ''
        return `Relevant long-term memory recall:\n${snippets.map(s => `- ${s.text}`).join('\n')}`
      } catch {
        return ''
      }
    },
  })
  return dispose
}
