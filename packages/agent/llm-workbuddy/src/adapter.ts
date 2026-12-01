/**
 * WorkBuddy LLM provider adapter (`WorkBuddyProviderAdapter`), 3-rung `11128`
 * channel-gate rescue ladder, chunked `ContextRescue`, pre-stream account-pool
 * failover, 4-gate DSML streaming recovery with single empty-DSML retry,
 * `@tzs/core` `HealthBoard` reporting, and Cordis plugin registration.
 *
 * Ported from `dsh-connect-workbuddy` (v5.18.2, MIT, Copyright (c) 2026 LaoDing).
 * @module @tzs/llm-workbuddy/adapter
 */

import type { Context, Plugin } from '@tzs/cordis'
import { TzsError } from '@tzs/error'
import {
  DsmlStreamBuffer,
  classifyLlmError,
  extractSessionId as extractMetadataSessionId,
  normalizeMessagesForModel,
  normalizeReasoningEffort,
  normalizeToolChoiceForModel,
  normalizeUsage,
  type HealthReporter,
  type LlmCompletionResult,
  type LlmContentPart,
  type LlmFinishReason,
  type LlmMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type LlmToolCallPart,
  type ModelDescriptor,
  type NormalizedTokenUsage,
  type RawTokenUsage,
} from '@tzs/llm'
import {
  WORKBUDDY_PROVIDER_CN,
  WORKBUDDY_PROVIDER_GLOBAL,
  WorkBuddyCatalog,
  providerIdForRegion,
  type WorkBuddyContextBudget,
  type WorkBuddyRegion,
} from './catalog.ts'
import {
  WorkBuddyAccountPool,
  billingBaseFor,
  chatBaseFor,
  classifyWorkBuddyFailure,
  redactUpstreamText,
  type WorkBuddyCredential,
  type WorkBuddyPoolStatus,
  type WorkBuddyUpstreamFailureKind,
} from './pool.ts'
import { TokenRefresher } from './auth.ts'

/** Canonical English overflow marker emitted when upstream answers code `11115`. */
export const CONTEXT_OVERFLOW_MARKER = 'prompt is too long (upstream code 11115)'

/** Default pause (2 seconds) between pre-stream failover attempts across accounts. */
export const DEFAULT_FAILOVER_GAP_MS = 2_000

/** Neutral system head prepended by Rung 1 of the `11128` channel-gate rescue ladder. */
export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'

/** Share of the context window folded per chunk during {@link ContextRescue}. */
export const CONTEXT_RESCUE_CHUNK_FRACTION = 0.35

/** Post-fold target share of the context window during {@link ContextRescue}. */
export const CONTEXT_RESCUE_TARGET_FRACTION = 0.6

/** Maximum fold rounds executed by a single {@link ContextRescue.rescue} invocation. */
export const CONTEXT_RESCUE_MAX_ROUNDS = 8

/** Maximum inward tail adjustments when the host refuses a compaction boundary. */
export const CONTEXT_RESCUE_MAX_SHRINK = 24

/** Timeout in milliseconds for a single compaction fold call. */
export const CONTEXT_RESCUE_FOLD_TIMEOUT_MS = 180_000

/** Ordered 3-rung same-account rescue ladder for WorkBuddy `11128` channel-gate refusals. */
export const CHANNEL_RESCUE_RUNGS = [
  'neutral-head',
  'sparse-neutralize',
  'dense-neutralize',
] as const

/** One rung in the `11128` channel-gate rescue ladder. */
export type ChannelRescueRung = (typeof CHANNEL_RESCUE_RUNGS)[number]

const ZERO_WIDTH_SPACE = '\u200b'
const WORD_INTERNAL_BREAK = /([A-Z][A-Za-z0-9]*)(\s+)(?=[A-Z][A-Za-z0-9])/gu
const DENSE_WORD_RUNE = /[A-Za-z0-9\u3040-\u30ff\u3400-\u9fff]/u

/** Domain error raised by {@link WorkBuddyProviderAdapter} on upstream or pool failure. */
export class WorkBuddyAdapterError extends TzsError {
  readonly kind: WorkBuddyUpstreamFailureKind | 'pool_exhausted' | 'model_not_found' | 'stream_error'
  readonly status: number | undefined
  readonly providerCode: number | undefined
  readonly accountId: string | undefined

  constructor(
    message: string,
    options: {
      readonly kind: WorkBuddyUpstreamFailureKind | 'pool_exhausted' | 'model_not_found' | 'stream_error'
      readonly status?: number
      readonly providerCode?: number
      readonly accountId?: string
      readonly cause?: unknown
    },
  ) {
    super(
      message,
      `WORKBUDDY_${options.kind.toUpperCase()}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.kind = options.kind
    this.status = options.status
    this.providerCode = options.providerCode
    this.accountId = options.accountId
  }
}

// ---------------------------------------------------------------------------
// Chunked ContextRescue helper (upstream 11115 deadlock breaker)
// ---------------------------------------------------------------------------

/** One token-measured surface node reported by a host token meter. */
export interface RescueSurfaceNode {
  readonly seq: number
  readonly tokens: number
}

/** Measurement snapshot consumed by {@link ContextRescue}. */
export interface RescueMeasurement {
  readonly totalTokens: number
  readonly nodes: readonly RescueSurfaceNode[]
}

/** Minimal session slice required by {@link ContextRescue}. */
export interface RescueSession {
  readonly id?: unknown
}

/** Minimal agent slice required by {@link ContextRescue}. */
export interface RescueAgent {
  readonly session: RescueSession
}

/** Minimal token meter interface required by {@link ContextRescue}. */
export interface RescueTokenMeter {
  measure(session: RescueSession): RescueMeasurement
}

/** Minimal compaction service interface required by {@link ContextRescue}. */
export interface RescueCompaction {
  compactRegion(
    start: number,
    end: number,
    agent: RescueAgent,
    signal?: AbortSignal,
  ): Promise<unknown>
}

/** Minimal agent registry interface required by {@link ContextRescue}. */
export interface RescueAgents {
  get(id: string): RescueAgent | undefined
}

/** Host dependencies resolved lazily per rescue invocation. */
export interface ContextRescueDeps {
  readonly meter: RescueTokenMeter | undefined
  readonly compaction: RescueCompaction | undefined
  readonly agents: RescueAgents | undefined
  readonly log?: (message: string, error?: unknown) => void
}

/** Handle returned by {@link createContextRescue}. */
export interface ContextRescue {
  /**
   * Fold oldest history chunks (35% of window per round, up to 8 rounds) until
   * measured tokens drop below 60% of `window`.
   *
   * @param sessionId - Session identifier to rescue.
   * @param window - Context window of the model that overflowed.
   * @returns `true` if at least one chunk was compacted.
   */
  rescue(sessionId: string, window: number): Promise<boolean>
}

/**
 * Create a single-flight chunked context-overflow rescue helper for breaking
 * `11115` small-window compaction deadlocks.
 *
 * @param resolveDeps - Lazy host dependency resolver.
 * @returns {@link ContextRescue} handle.
 */
export function createContextRescue(resolveDeps: () => ContextRescueDeps): ContextRescue {
  const inflight = new Set<string>()

  return {
    async rescue(sessionId: string, window: number): Promise<boolean> {
      if (inflight.has(sessionId)) return false
      inflight.add(sessionId)
      try {
        return await foldUntilFits(resolveDeps(), sessionId, window)
      } catch (error: unknown) {
        resolveDeps().log?.('WorkBuddy context rescue failed', error)
        return false
      } finally {
        inflight.delete(sessionId)
      }
    },
  }
}

async function foldUntilFits(
  deps: ContextRescueDeps,
  sessionId: string,
  window: number,
): Promise<boolean> {
  const { meter, compaction, agents } = deps
  if (meter === undefined || compaction === undefined || agents === undefined) return false
  const agent = agents.get(sessionId)
  if (agent === undefined) return false

  const target = Math.max(1, Math.floor(window * CONTEXT_RESCUE_TARGET_FRACTION))
  let foldedAny = false
  let previous = Number.POSITIVE_INFINITY

  for (let round = 0; round < CONTEXT_RESCUE_MAX_ROUNDS; round += 1) {
    const measurement = meter.measure(agent.session)
    if (measurement.totalTokens <= target) return foldedAny
    if (measurement.totalTokens >= previous) return foldedAny
    previous = measurement.totalTokens
    if (!await foldOnce(deps, agent, measurement, window, target)) return foldedAny
    foldedAny = true
  }
  return foldedAny
}

async function foldOnce(
  deps: ContextRescueDeps,
  agent: RescueAgent,
  measurement: RescueMeasurement,
  window: number,
  target: number,
): Promise<boolean> {
  const nodes = measurement.nodes
  if (nodes.length < 2) return false

  const budget = Math.max(1, Math.floor(window * CONTEXT_RESCUE_CHUNK_FRACTION))
  const excess = measurement.totalTokens - target
  const chunk = Math.max(1, Math.min(budget, excess))

  const head = nodes[0]
  const compaction = deps.compaction
  if (head === undefined || compaction === undefined) return false

  let end = -1
  let accumulated = 0
  for (let index = 0; index < nodes.length - 1; index += 1) {
    const node = nodes[index]
    if (node === undefined) break
    accumulated += node.tokens
    end = index
    if (accumulated >= chunk) break
  }
  if (end < 0) return false

  const signal = AbortSignal.timeout(CONTEXT_RESCUE_FOLD_TIMEOUT_MS)
  const floor = Math.max(0, end - CONTEXT_RESCUE_MAX_SHRINK)
  for (; end >= floor; end -= 1) {
    const tail = nodes[end]
    if (tail === undefined) break
    try {
      await compaction.compactRegion(head.seq, tail.seq, agent, signal)
      return true
    } catch (error: unknown) {
      if (signal.aborted) {
        deps.log?.('WorkBuddy context rescue fold timed out', error)
        return false
      }
      // Refused boundary (e.g. split tool call/result): shrink tail inward and retry.
    }
  }
  deps.log?.('WorkBuddy context rescue found no compactable range')
  return false
}

// ---------------------------------------------------------------------------
// 3-rung 11128 channel-gate rescue ladder (same-account only)
// ---------------------------------------------------------------------------

function scansOpening(role: unknown): boolean {
  if (typeof role !== 'string') return false
  const lowered = role.trim().toLowerCase()
  return lowered === 'system' || lowered === 'assistant'
}

function startsWithNeutralHead(text: string): boolean {
  return text.replace(/^\s+/u, '').toLowerCase().startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase())
}

function spaceDenseBreaks(text: string): string {
  const runes = Array.from(text)
  let out = ''
  let runStart: string | undefined

  for (let index = 0; index < runes.length; index += 1) {
    const rune = runes[index]
    if (rune === undefined) continue
    if (/^\s$/u.test(rune)) {
      runStart = undefined
      out += rune
      continue
    }
    runStart ??= rune
    const prev = index > 0 ? runes[index - 1] : undefined
    const inRun = prev !== undefined && !/^\s$/u.test(prev)
    if (
      inRun
      && runStart !== ZERO_WIDTH_SPACE
      && DENSE_WORD_RUNE.test(runStart)
      && rune !== ZERO_WIDTH_SPACE
      && prev !== ZERO_WIDTH_SPACE
    ) {
      out += ZERO_WIDTH_SPACE
    }
    out += rune
  }
  return out
}

/**
 * Rung 1 (`neutral-head`): prepend {@link WORKBUDDY_FALLBACK_SYSTEM_PROMPT}
 * before every non-empty `system` and `assistant` message that does not already
 * open with it. Returns `undefined` when no message would change.
 *
 * @param bodyJson - Serialized OpenAI Chat Completions request body.
 * @returns Rewritten JSON body, or `undefined` if unchanged.
 */
export function forceNeutralHead(bodyJson: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const messages = obj['messages']
  if (!Array.isArray(messages)) return undefined

  let changed = false
  for (const item of messages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const msg = item as Record<string, unknown>
    if (!scansOpening(msg['role'])) continue
    const content = msg['content']
    if (typeof content === 'string') {
      if (content.trim() === '' || startsWithNeutralHead(content)) continue
      msg['content'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${content}`
      changed = true
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const rec = part as Record<string, unknown>
      if (typeof rec['type'] !== 'string' || rec['type'].trim().toLowerCase() !== 'text') continue
      const text = rec['text']
      if (typeof text !== 'string' || text.trim() === '' || startsWithNeutralHead(text)) continue
      rec['text'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`
      changed = true
    }
  }

  return changed ? JSON.stringify(obj) : undefined
}

/**
 * Rung 2 (`sparse-neutralize`, `dense = false`) and Rung 3 (`dense-neutralize`, `dense = true`):
 * insert zero-width spaces into scanned `system` and `assistant` messages to break
 * exact substring fingerprints without altering semantics.
 *
 * @param bodyJson - Serialized OpenAI Chat Completions request body.
 * @param dense - When `true`, inserts word-boundary breaks in a single O(n) pass.
 * @returns Rewritten JSON body, or `undefined` if unchanged.
 */
export function perturbChannelFingerprints(bodyJson: string, dense = false): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const messages = obj['messages']
  if (!Array.isArray(messages)) return undefined

  const perturb = (text: string): string | undefined => {
    const sparse = text
      .replace(/([.!?])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      .replace(/([。！？])(?!\u200b)/gu, `$1${ZERO_WIDTH_SPACE}`)
      .replace(/([,;])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      .replace(WORD_INTERNAL_BREAK, (_whole: string, head: string, tail: string) =>
        `${head}${ZERO_WIDTH_SPACE}${tail}`)
    if (!dense) {
      return sparse === text ? undefined : sparse
    }
    const denseText = spaceDenseBreaks(sparse)
    return denseText === text ? undefined : denseText
  }

  let changed = false
  for (const item of messages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const msg = item as Record<string, unknown>
    if (!scansOpening(msg['role'])) continue
    const content = msg['content']
    if (typeof content === 'string') {
      const next = perturb(content)
      if (next !== undefined) {
        msg['content'] = next
        changed = true
      }
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const rec = part as Record<string, unknown>
      if (typeof rec['type'] !== 'string' || rec['type'].trim().toLowerCase() !== 'text') continue
      const text = rec['text']
      if (typeof text !== 'string') continue
      const next = perturb(text)
      if (next !== undefined) {
        rec['text'] = next
        changed = true
      }
    }
  }

  return changed ? JSON.stringify(obj) : undefined
}

/**
 * Apply one named rung of the 3-rung `11128` channel-gate rescue ladder.
 *
 * @param rung - Rescue rung (`'neutral-head'`, `'sparse-neutralize'`, or `'dense-neutralize'`).
 * @param bodyJson - Serialized request body.
 * @returns Rescued JSON body, or `undefined` if the rung made no change.
 */
export function applyChannelRescueRung(
  rung: ChannelRescueRung,
  bodyJson: string,
): string | undefined {
  switch (rung) {
    case 'neutral-head':
      return forceNeutralHead(bodyJson)
    case 'sparse-neutralize':
      return perturbChannelFingerprints(bodyJson, false)
    case 'dense-neutralize':
      return perturbChannelFingerprints(bodyJson, true)
  }
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions wire payload builder & SSE parser
// ---------------------------------------------------------------------------

function imagePartToUrl(part: { readonly mimeType: string; readonly data?: string; readonly url?: string }): string | undefined {
  if (part.url !== undefined && part.url.trim() !== '') return part.url
  if (part.data !== undefined && part.data !== '') {
    return `data:${part.mimeType};base64,${part.data}`
  }
  return undefined
}

function encodeWireMessage(message: LlmMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    if (typeof message.content === 'string') {
      return {
        role: 'tool',
        ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
        ...(message.name === undefined ? {} : { name: message.name }),
        content: message.content,
      }
    }
    let toolCallId = message.toolCallId
    let name = message.name
    const textSegments: string[] = []
    for (const part of message.content) {
      if (part.type === 'tool-result') {
        toolCallId ??= part.toolCallId
        name ??= part.name
        if (typeof part.content === 'string') {
          textSegments.push(part.content)
        } else {
          for (const nested of part.content) {
            if (nested.type === 'text') textSegments.push(nested.text)
          }
        }
      } else if (part.type === 'text') {
        textSegments.push(part.text)
      }
    }
    return {
      role: 'tool',
      ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
      ...(name === undefined ? {} : { name }),
      content: textSegments.join('\n'),
    }
  }

  if (message.role === 'assistant') {
    if (typeof message.content === 'string') {
      return { role: 'assistant', content: message.content }
    }
    const textParts: string[] = []
    const reasoningParts: string[] = []
    const toolCalls: Record<string, unknown>[] = []

    for (const part of message.content) {
      if (part.type === 'text') {
        textParts.push(part.text)
      } else if (part.type === 'reasoning') {
        reasoningParts.push(part.text)
      } else if (part.type === 'tool-call') {
        toolCalls.push({
          id: part.id,
          type: 'function',
          function: {
            name: part.name,
            arguments: part.arguments,
          },
        })
      }
    }

    const encoded: Record<string, unknown> = {
      role: 'assistant',
      content: textParts.length > 0 ? textParts.join('') : (toolCalls.length > 0 ? null : ''),
    }
    if (reasoningParts.length > 0) {
      encoded['reasoning_content'] = reasoningParts.join('')
    }
    if (toolCalls.length > 0) {
      encoded['tool_calls'] = toolCalls
    }
    return encoded
  }

  // system / user
  if (typeof message.content === 'string') {
    return { role: message.role, content: message.content }
  }

  const hasImages = message.content.some(part => part.type === 'image')
  if (!hasImages) {
    const joined = message.content
      .filter((part): part is Extract<LlmContentPart, { readonly type: 'text' }> => part.type === 'text')
      .map(part => part.text)
      .join('\n')
    return { role: message.role, content: joined }
  }

  const wireParts: Record<string, unknown>[] = []
  for (const part of message.content) {
    if (part.type === 'text') {
      wireParts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image') {
      const url = imagePartToUrl(part)
      if (url !== undefined) {
        wireParts.push({ type: 'image_url', image_url: { url } })
      }
    }
  }
  return { role: message.role, content: wireParts }
}

/**
 * Build the normalized OpenAI Chat Completions wire payload for a WorkBuddy request.
 *
 * Enforces `stream: true`, `stream_options: { include_usage: true }`, message normalization
 * (developer -> system, leading system head, tool-pair repair, image lifting), reasoning
 * effort clamping (`REFUSES_OFF_MODEL_IDS` never receive `'off'`/`'none'`), and tool choice.
 *
 * @param request - Canonical `@tzs/llm` request.
 * @param model - Resolved WorkBuddy model descriptor.
 * @returns Wire request object and declared tool names for DSML recovery.
 */
export function buildWorkBuddyChatPayload(
  request: LlmRequest,
  model: ModelDescriptor,
): {
  readonly payload: Readonly<Record<string, unknown>>
  readonly declaredTools: readonly string[]
} {
  const normalizedMessages = normalizeMessagesForModel(request.messages, model)
  const reasoning = normalizeReasoningEffort(request.reasoningEffort, model, request.purpose)
  const toolConfig = normalizeToolChoiceForModel(request.toolChoice, request.tools, model)

  const wireMessages = normalizedMessages.map(encodeWireMessage)
  const payload: Record<string, unknown> = {
    model: model.id,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    ...reasoning.wirePayload,
  }

  if (request.maxOutputTokens !== undefined && Number.isFinite(request.maxOutputTokens) && request.maxOutputTokens > 0) {
    payload['max_tokens'] = Math.min(Math.floor(request.maxOutputTokens), model.maxOutputTokens)
  }
  if (request.temperature !== undefined) {
    payload['temperature'] = request.temperature
  }
  if (request.topP !== undefined) {
    payload['top_p'] = request.topP
  }
  if (request.stopSequences !== undefined && request.stopSequences.length > 0) {
    payload['stop'] = [...request.stopSequences]
  }
  if (toolConfig.tools !== undefined && toolConfig.tools.length > 0) {
    payload['tools'] = toolConfig.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.parameters,
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      },
    }))
  }
  if (toolConfig.toolChoice !== undefined) {
    payload['tool_choice'] = toolConfig.toolChoice
  }

  const declaredTools = (toolConfig.tools ?? []).map(tool => tool.name)
  return { payload, declaredTools }
}

function mapFinishReason(raw: unknown): LlmFinishReason {
  if (typeof raw !== 'string') return 'unknown'
  switch (raw) {
    case 'stop':
      return 'stop'
    case 'length':
    case 'max_tokens':
      return 'length'
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls'
    case 'content_filter':
      return 'content-filter'
    default:
      return 'unknown'
  }
}

function isFailoverWorthy(kind: WorkBuddyUpstreamFailureKind): boolean {
  switch (kind) {
    case 'hard_credit':
    case 'soft_rate':
    case 'session_dead':
    case 'account_restricted':
    case 'server':
    case 'transport':
      return true
    case 'channel_reject':
    case 'context_overflow':
    case 'policy_reject':
    case 'model_busy':
    case 'not_found':
    case 'client':
      return false
  }
}

function extractNumericCode(body: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (typeof rec['code'] === 'number' && Number.isFinite(rec['code'])) return rec['code']
      if (typeof rec['code'] === 'string' && /^\d+$/u.test(rec['code'])) return Number(rec['code'])
      const errObj = rec['error']
      if (typeof errObj === 'object' && errObj !== null && !Array.isArray(errObj)) {
        const nested = (errObj as Record<string, unknown>)['code']
        if (typeof nested === 'number' && Number.isFinite(nested)) return nested
        if (typeof nested === 'string' && /^\d+$/u.test(nested)) return Number(nested)
      }
    }
  } catch {
    // Non-JSON body.
  }
  return undefined
}

function describeFailureEnglish(
  kind: WorkBuddyUpstreamFailureKind,
  status: number,
  body: string,
): string {
  const redacted = redactUpstreamText(body)
  if (kind === 'context_overflow') {
    return redacted === ''
      ? CONTEXT_OVERFLOW_MARKER
      : `${CONTEXT_OVERFLOW_MARKER}: ${redacted}`
  }
  const detail = classifyLlmError({
    status,
    ...(extractNumericCode(body) === undefined ? {} : { providerCode: extractNumericCode(body) }),
    message: redacted,
  }).detail
  switch (kind) {
    case 'channel_reject':
      return `WorkBuddy channel gate rejected request after 3-rung rescue ladder (code 11128, HTTP ${String(status)})`
    case 'hard_credit':
      return `WorkBuddy account credits exhausted (HTTP ${String(status)}): ${redacted || detail}`
    case 'soft_rate':
      return `WorkBuddy account rate limited (HTTP ${String(status)}): ${redacted || detail}`
    case 'model_busy':
      return `WorkBuddy model temporarily busy (code 14003, HTTP ${String(status)})`
    case 'session_dead':
      return `WorkBuddy credential rejected or expired (HTTP ${String(status)})`
    case 'account_restricted':
      return `WorkBuddy account restricted by upstream risk control (HTTP ${String(status)})`
    case 'policy_reject':
      return `WorkBuddy content policy refused request (HTTP ${String(status)})`
    case 'not_found':
      return `WorkBuddy model or route not found (HTTP ${String(status)})`
    case 'transport':
      return `WorkBuddy transport failure: ${redacted || 'connection failed'}`
    case 'server':
      return `WorkBuddy upstream server unavailable (HTTP ${String(status)})`
    case 'client':
      return `WorkBuddy rejected client request (HTTP ${String(status)}): ${redacted || detail}`
  }
}

async function waitWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  waitFn: (durationMs: number) => Promise<void>,
): Promise<void> {
  if (ms <= 0) return
  if (signal?.aborted === true) {
    throw new WorkBuddyAdapterError('WorkBuddy request aborted during failover backoff', {
      kind: 'transport',
    })
  }
  if (signal === undefined) {
    await waitFn(ms)
    return
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(new WorkBuddyAdapterError('WorkBuddy request aborted during failover backoff', {
        kind: 'transport',
      }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    waitFn(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise()
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function extractSessionId(request: LlmRequest): string | undefined {
  return extractMetadataSessionId(request.metadata)
}

interface HttpDispatchResult {
  readonly ok: boolean
  readonly status: number
  readonly retryAfter: string | null
  readonly body: string
  readonly kind: WorkBuddyUpstreamFailureKind | undefined
  readonly response?: Response
}

interface NativeToolCallAccumulator {
  id: string
  name: string
  arguments: string
}

/** Options for constructing a {@link WorkBuddyProviderAdapter}. */
export interface WorkBuddyProviderAdapterOptions {
  readonly region: WorkBuddyRegion
  readonly pool: WorkBuddyAccountPool
  readonly catalog?: WorkBuddyCatalog
  readonly tokenRefresher?: TokenRefresher
  readonly contextRescue?: ContextRescue
  readonly healthBoard?: HealthReporter
  readonly fetchImpl?: typeof fetch
  /** Delay between pre-stream failover attempts in ms (default `2000`; set `0` in tests). */
  readonly failoverGapMs?: number
  readonly wait?: (ms: number) => Promise<void>
  /** Optional hook notified whenever a channel-gate rescue rung executes. */
  readonly onChannelRescue?: (rung: ChannelRescueRung, accountId: string) => void
  /** Optional hook notified whenever pre-stream account failover switches accounts. */
  readonly onFailover?: (fromAccountId: string, toAccountId: string, kind: WorkBuddyUpstreamFailureKind) => void
}

/**
 * WorkBuddy LLM provider adapter implementing `@tzs/llm` {@link LlmProviderAdapter}
 * for either `'workbuddy'` (CN) or `'workbuddy-global'` (Global).
 */
export class WorkBuddyProviderAdapter implements LlmProviderAdapter {
  readonly id: string
  readonly displayName: string
  readonly routes: readonly string[]
  readonly region: WorkBuddyRegion
  readonly pool: WorkBuddyAccountPool
  readonly catalog: WorkBuddyCatalog

  private readonly tokenRefresher: TokenRefresher | undefined
  private readonly contextRescue: ContextRescue | undefined
  private readonly healthBoard: HealthReporter | undefined
  private readonly fetchImpl: typeof fetch
  private readonly failoverGapMs: number
  private readonly waitFn: (ms: number) => Promise<void>
  private readonly onChannelRescue: ((rung: ChannelRescueRung, accountId: string) => void) | undefined
  private readonly onFailover:
    | ((fromAccountId: string, toAccountId: string, kind: WorkBuddyUpstreamFailureKind) => void)
    | undefined

  constructor(options: WorkBuddyProviderAdapterOptions) {
    this.region = options.region
    this.id = providerIdForRegion(options.region)
    this.displayName = options.region === 'global' ? 'WorkBuddy Global' : 'WorkBuddy CN'
    this.routes = [this.id]
    this.pool = options.pool
    this.catalog = options.catalog ?? new WorkBuddyCatalog(options.region)
    this.tokenRefresher = options.tokenRefresher
    this.contextRescue = options.contextRescue
    this.healthBoard = options.healthBoard
    this.fetchImpl = options.fetchImpl ?? fetch
    this.failoverGapMs = options.failoverGapMs ?? DEFAULT_FAILOVER_GAP_MS
    this.waitFn = options.wait ?? defaultWait
    this.onChannelRescue = options.onChannelRescue
    this.onFailover = options.onFailover
  }

  /** Return all currently advertised chat models for this region. */
  listModels(): readonly ModelDescriptor[] {
    return this.catalog.current()
  }

  /** Resolve one model descriptor by ID. */
  resolveModel(modelId: string): ModelDescriptor | undefined {
    return this.catalog.resolve(modelId)
  }

  /**
   * Fetch live `/v3/config` from the region gateway using a healthy account
   * and update the region catalog.
   *
   * @returns Updated model descriptors.
   */
  async refreshModels(): Promise<readonly ModelDescriptor[]> {
    const selected = await this.pool.selectAccount()
    if (selected === undefined) {
      this.reportHealth('degraded', `No usable account available to refresh ${this.id} model catalog`)
      return this.catalog.current()
    }

    const credential = this.tokenRefresher !== undefined
      ? await this.tokenRefresher.ensureFresh(selected.account.id, selected.credential, { pool: this.pool })
      : selected.credential

    const base = billingBaseFor(credential)
    const response = await this.fetchImpl(`${base}/v3/config`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
        ...(credential.domain !== '' ? { 'X-Domain': credential.domain } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    })

    if (!response.ok) {
      this.reportHealth('degraded', `Failed to refresh ${this.id} catalog (HTTP ${String(response.status)})`)
      return this.catalog.current()
    }

    const payload: unknown = await response.json()
    const updated = this.catalog.applyUpstreamConfig(payload)
    this.reportHealth('ok', `Refreshed ${this.id} catalog (${String(updated.length)} models)`)
    return updated
  }

  /** Return a redacted diagnostic snapshot of the underlying account pool. */
  poolStatus(): Promise<WorkBuddyPoolStatus> {
    return this.pool.status()
  }

  /**
   * Execute a streaming completion request with pre-stream account-pool failover,
   * 3-rung `11128` channel-gate rescue, `11115` context-overflow detection,
   * 4-gate DSML recovery, and single retry on empty-DSML-only turns.
   *
   * Never retries or fails over once streaming has begun.
   *
   * @param request - Canonical completion request.
   * @param signal - Optional cancellation signal.
   * @returns Async iterable of normalized {@link LlmStreamChunk}s.
   */
  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk> {
    const model = this.resolveModel(request.model)
    if (model === undefined) {
      throw new WorkBuddyAdapterError(
        `Model "${request.model}" is not registered on provider "${this.id}"`,
        { kind: 'model_not_found' },
      )
    }

    const { payload, declaredTools } = buildWorkBuddyChatPayload(request, model)
    const bodyJson = JSON.stringify(payload)
    const sessionId = extractSessionId(request)

    // Pre-stream connection & failover phase.
    let connection = await this.openStreamWithFailover(request, model, bodyJson, sessionId, signal)

    // Stream consumption phase (mid-stream errors NEVER failover to another account).
    // Supports at most 1 same-account retry if the turn produces ONLY empty/unrecoverable DSML.
    for (let dsmlAttempt = 0; dsmlAttempt < 2; dsmlAttempt += 1) {
      const dsml = new DsmlStreamBuffer({
        declaredTools: model.quirks.dsmlRecovery ? declaredTools : [],
      })

      let emittedMeaningfulOutput = false
      let nativeToolCallSeen = false
      let finishReason: LlmFinishReason = 'stop'
      let normalizedUsage: NormalizedTokenUsage | undefined
      const heldRollbackText: string[] = []
      const nativeCalls = new Map<number, NativeToolCallAccumulator>()

      const flushHeldRollback = function* (): Generator<LlmStreamChunk> {
        while (heldRollbackText.length > 0) {
          const text = heldRollbackText.shift()
          if (text !== undefined && text.length > 0) {
            emittedMeaningfulOutput = true
            yield { type: 'text-delta', text }
          }
        }
      }

      for await (const frame of parseSseJsonFrames(connection.response)) {
        const rawUsage = frame['usage']
        if (typeof rawUsage === 'object' && rawUsage !== null && !Array.isArray(rawUsage)) {
          normalizedUsage = normalizeUsage(rawUsage as RawTokenUsage, model)
        }

        const choices = frame['choices']
        if (!Array.isArray(choices) || choices.length === 0) continue
        const firstChoice = choices[0]
        if (typeof firstChoice !== 'object' || firstChoice === null || Array.isArray(firstChoice)) continue
        const choiceRec = firstChoice as Record<string, unknown>

        if (choiceRec['finish_reason'] !== undefined && choiceRec['finish_reason'] !== null) {
          finishReason = mapFinishReason(choiceRec['finish_reason'])
        }

        const delta = choiceRec['delta']
        if (typeof delta !== 'object' || delta === null || Array.isArray(delta)) continue
        const deltaRec = delta as Record<string, unknown>

        const reasoningDelta = typeof deltaRec['reasoning_content'] === 'string'
          ? deltaRec['reasoning_content']
          : typeof deltaRec['reasoning'] === 'string'
            ? deltaRec['reasoning']
            : undefined
        if (reasoningDelta !== undefined && reasoningDelta.length > 0) {
          emittedMeaningfulOutput = true
          yield* flushHeldRollback()
          yield { type: 'reasoning-delta', text: reasoningDelta }
        }

        const contentDelta = deltaRec['content']
        if (typeof contentDelta === 'string' && contentDelta.length > 0) {
          const events = dsml.push(contentDelta)
          for (const event of events) {
            if (event.type === 'tool-call') {
              emittedMeaningfulOutput = true
              yield* flushHeldRollback()
              yield {
                type: 'tool-call',
                id: event.id,
                name: event.name,
                arguments: event.arguments,
              }
            } else if (dsml.residueSeen && !emittedMeaningfulOutput && !dsml.delivered) {
              // Hold rolled-back DSML text until we know whether this is an empty-DSML-only turn.
              heldRollbackText.push(event.text)
            } else {
              emittedMeaningfulOutput = true
              yield* flushHeldRollback()
              yield { type: 'text-delta', text: event.text }
            }
          }
        }

        const deltaToolCalls = deltaRec['tool_calls']
        if (Array.isArray(deltaToolCalls)) {
          for (const rawCall of deltaToolCalls) {
            if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) continue
            const callRec = rawCall as Record<string, unknown>
            const idx = typeof callRec['index'] === 'number' ? callRec['index'] : 0
            const existing = nativeCalls.get(idx) ?? {
              id: typeof callRec['id'] === 'string' && callRec['id'] !== '' ? callRec['id'] : `call_${String(idx)}`,
              name: '',
              arguments: '',
            }
            if (typeof callRec['id'] === 'string' && callRec['id'] !== '') {
              existing.id = callRec['id']
            }
            const fn = callRec['function']
            if (typeof fn === 'object' && fn !== null && !Array.isArray(fn)) {
              const fnRec = fn as Record<string, unknown>
              if (typeof fnRec['name'] === 'string' && fnRec['name'] !== '') {
                existing.name += fnRec['name']
              }
              if (typeof fnRec['arguments'] === 'string' && fnRec['arguments'] !== '') {
                existing.arguments += fnRec['arguments']
              }
            }
            nativeCalls.set(idx, existing)
            nativeToolCallSeen = true
          }
        }
      }

      // Flush remaining buffered DSML content at end of stream.
      const tailEvents = dsml.flush()
      for (const event of tailEvents) {
        if (event.type === 'tool-call') {
          emittedMeaningfulOutput = true
          yield* flushHeldRollback()
          yield {
            type: 'tool-call',
            id: event.id,
            name: event.name,
            arguments: event.arguments,
          }
        } else if (dsml.residueSeen && !emittedMeaningfulOutput && !dsml.delivered) {
          heldRollbackText.push(event.text)
        } else {
          emittedMeaningfulOutput = true
          yield* flushHeldRollback()
          yield { type: 'text-delta', text: event.text }
        }
      }

      // Single retry on empty-DSML-only turn (!delivered && residueSeen) when nothing was emitted yet.
      const isEmptyDsmlOnlyTurn =
        !emittedMeaningfulOutput
        && !nativeToolCallSeen
        && !dsml.delivered
        && dsml.residueSeen

      if (isEmptyDsmlOnlyTurn && dsmlAttempt === 0 && signal?.aborted !== true) {
        const retryDispatch = await this.dispatchOnce(connection.credential, connection.effectiveBodyJson, signal)
        if (retryDispatch.ok && retryDispatch.response !== undefined) {
          connection = {
            accountId: connection.accountId,
            credential: connection.credential,
            effectiveBodyJson: connection.effectiveBodyJson,
            response: retryDispatch.response,
          }
          continue
        }
        // Surface failed empty-DSML retry in health & probe diagnostics instead of swallowing silently.
        this.reportHealth(
          'degraded',
          `Empty-DSML retry failed on ${this.id} account ${connection.accountId} (HTTP ${String(retryDispatch.status)})`,
        )
        if (retryDispatch.status !== 0 && retryDispatch.kind !== 'context_overflow') {
          await this.pool.recordLiveFailure(connection.accountId, {
            status: retryDispatch.status,
            body: retryDispatch.body,
            retryAfter: retryDispatch.retryAfter,
            modelId: model.id,
          })
        }
      }

      // Emit any held rollback text verbatim (Gate 1/2/4 zero-data-loss guarantee).
      yield* flushHeldRollback()

      // Emit accumulated native tool calls in index order.
      const sortedNativeIndices = [...nativeCalls.keys()].sort((a, b) => a - b)
      for (const idx of sortedNativeIndices) {
        const call = nativeCalls.get(idx)
        if (call === undefined || call.name === '') continue
        yield {
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        }
      }

      const finalUsage = normalizedUsage ?? normalizeUsage(undefined, model)
      yield { type: 'usage', usage: finalUsage }

      const finalReason: LlmFinishReason =
        (dsml.delivered || nativeToolCallSeen) && finishReason === 'stop'
          ? 'tool-calls'
          : finishReason
      yield { type: 'finish', finishReason: finalReason, usage: finalUsage }

      this.reportHealth('ok', `Completed request on ${this.id} via account ${connection.accountId}`)
      return
    }
  }

  /**
   * Execute a non-streaming completion by aggregating {@link stream}.
   *
   * @param request - Canonical completion request.
   * @param signal - Optional cancellation signal.
   * @returns Completed {@link LlmCompletionResult}.
   */
  async complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmCompletionResult> {
    let text = ''
    let reasoningText = ''
    const toolCalls: LlmToolCallPart[] = []
    let finishReason: LlmFinishReason = 'unknown'
    let usage: NormalizedTokenUsage | undefined

    for await (const chunk of this.stream(request, signal)) {
      switch (chunk.type) {
        case 'text-delta':
          text += chunk.text
          break
        case 'reasoning-delta':
          reasoningText += chunk.text
          break
        case 'tool-call':
          toolCalls.push({
            type: 'tool-call',
            id: chunk.id,
            name: chunk.name,
            arguments: chunk.arguments,
          })
          break
        case 'usage':
          usage = chunk.usage
          break
        case 'finish':
          finishReason = chunk.finishReason
          if (chunk.usage !== undefined) {
            usage = chunk.usage
          }
          break
        case 'error':
          throw chunk.error instanceof Error ? chunk.error : new Error(String(chunk.error))
        case 'tool-call-delta':
          break
      }
    }

    const content: LlmContentPart[] = []
    if (reasoningText.length > 0) {
      content.push({ type: 'reasoning', text: reasoningText })
    }
    if (text.length > 0) {
      content.push({ type: 'text', text })
    }
    for (const call of toolCalls) {
      content.push(call)
    }

    const model = this.resolveModel(request.model)
    const finalUsage = usage ?? (model !== undefined
      ? normalizeUsage(undefined, model)
      : {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalPromptTokens: 0,
          totalTokens: 0,
          noUsage: true,
        })

    return {
      model: request.model,
      provider: this.id,
      content,
      text,
      ...(reasoningText.length > 0 ? { reasoningText } : {}),
      toolCalls,
      finishReason,
      usage: finalUsage,
    }
  }

  private async openStreamWithFailover(
    request: LlmRequest,
    model: ModelDescriptor,
    bodyJson: string,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{
    readonly accountId: string
    readonly credential: WorkBuddyCredential
    readonly effectiveBodyJson: string
    readonly response: Response
  }> {
    const explicitAccountId = request.accountId
    let current = explicitAccountId !== undefined
      ? await this.loadExplicitAccount(explicitAccountId)
      : await this.pool.selectAccount(sessionId)

    if (current === undefined) {
      this.reportHealth('down', `No usable account available in ${this.id} account pool`)
      throw new WorkBuddyAdapterError(
        `No usable account available in ${this.id} account pool`,
        { kind: 'pool_exhausted' },
      )
    }

    const triedIds: string[] = []
    let failovers = 0

    while (current !== undefined) {
      const accountId = current.account.id
      triedIds.push(accountId)

      let credential = current.credential
      if (this.tokenRefresher !== undefined) {
        try {
          credential = await this.tokenRefresher.ensureFresh(accountId, credential, { pool: this.pool })
        } catch (refreshError: unknown) {
          await this.pool.recordLiveFailure(accountId, {
            status: 401,
            body: refreshError instanceof Error ? refreshError.message : String(refreshError),
            modelId: model.id,
          })
          if (explicitAccountId !== undefined) {
            this.reportHealth('down', `Explicit account ${accountId} failed token refresh on ${this.id}`)
            throw refreshError
          }
          const nextAfterRefresh = await this.pool.selectFailoverAccount(triedIds, sessionId)
          if (nextAfterRefresh === undefined) {
            this.reportHealth('down', `All accounts exhausted in ${this.id} pool after token refresh failure`)
            throw refreshError
          }
          failovers += 1
          this.onFailover?.(accountId, nextAfterRefresh.account.id, 'session_dead')
          await waitWithSignal(this.failoverGapMs, signal, this.waitFn)
          current = nextAfterRefresh
          continue
        }
      }

      let effectiveBodyJson = bodyJson
      let attempt = await this.dispatchOnce(credential, effectiveBodyJson, signal)

      // 3-rung 11128 channel-gate same-account rescue ladder (NO failover, NO benching).
      if (!attempt.ok && attempt.kind === 'channel_reject' && !isSignalAborted(signal)) {
        let baseForPerturb = effectiveBodyJson
        for (const rung of CHANNEL_RESCUE_RUNGS) {
          const source = rung === 'neutral-head' ? effectiveBodyJson : baseForPerturb
          const rescued = applyChannelRescueRung(rung, source)
          if (rescued === undefined) continue
          if (rung === 'neutral-head') {
            baseForPerturb = rescued
          }
          this.onChannelRescue?.(rung, accountId)
          attempt = await this.dispatchOnce(credential, rescued, signal)
          effectiveBodyJson = rescued
          if (attempt.ok || attempt.kind !== 'channel_reject' || isSignalAborted(signal)) {
            break
          }
        }
      }

      if (attempt.ok && attempt.response !== undefined) {
        if (failovers > 0) {
          this.reportHealth(
            'degraded',
            `${this.id} succeeded on account ${accountId} after ${String(failovers)} pre-stream failover(s)`,
          )
        }
        return {
          accountId,
          credential,
          effectiveBodyJson,
          response: attempt.response,
        }
      }

      const kind = attempt.kind ?? 'client'
      const providerCode = extractNumericCode(attempt.body)

      // 11115 context overflow: NEVER failover, NEVER bench account; optionally trigger ContextRescue.
      if (kind === 'context_overflow') {
        if (this.contextRescue !== undefined && sessionId !== undefined) {
          await this.contextRescue.rescue(sessionId, model.contextWindow)
        }
        throw new WorkBuddyAdapterError(
          describeFailureEnglish('context_overflow', attempt.status, attempt.body),
          {
            kind: 'context_overflow',
            status: attempt.status,
            providerCode: 11115,
            accountId,
          },
        )
      }

      // 11128 channel reject & content policy refusal: NEVER failover, NEVER bench account.
      if (kind === 'channel_reject' || kind === 'policy_reject') {
        throw new WorkBuddyAdapterError(
          describeFailureEnglish(kind, attempt.status, attempt.body),
          {
            kind,
            status: attempt.status,
            ...(providerCode === undefined ? {} : { providerCode }),
            accountId,
          },
        )
      }

      // Persist account-level live failure (pool.recordLiveFailure skips status: 0 automatically).
      await this.pool.recordLiveFailure(accountId, {
        status: attempt.status,
        body: attempt.body,
        retryAfter: attempt.retryAfter,
        modelId: model.id,
      })

      if (!isFailoverWorthy(kind) || explicitAccountId !== undefined) {
        this.reportHealth('degraded', `${this.id} request failed (${kind}) on account ${accountId}`)
        throw new WorkBuddyAdapterError(
          describeFailureEnglish(kind, attempt.status, attempt.body),
          {
            kind,
            status: attempt.status,
            ...(providerCode === undefined ? {} : { providerCode }),
            accountId,
          },
        )
      }

      // Pre-stream failover to next healthy account in pool.
      const next = await this.pool.selectFailoverAccount(triedIds, sessionId)
      if (next === undefined) {
        this.reportHealth('down', `All candidate accounts exhausted on ${this.id} (last failure: ${kind})`)
        throw new WorkBuddyAdapterError(
          describeFailureEnglish(kind, attempt.status, attempt.body),
          {
            kind,
            status: attempt.status,
            ...(providerCode === undefined ? {} : { providerCode }),
            accountId,
          },
        )
      }

      failovers += 1
      this.onFailover?.(accountId, next.account.id, kind)
      await waitWithSignal(this.failoverGapMs, signal, this.waitFn)
      current = next
    }

    this.reportHealth('down', `No usable account available in ${this.id} account pool`)
    throw new WorkBuddyAdapterError(
      `No usable account available in ${this.id} account pool`,
      { kind: 'pool_exhausted' },
    )
  }

  private async loadExplicitAccount(accountId: string) {
    const credential = await this.pool.getCredential(accountId)
    if (credential === undefined) return undefined
    const accountName = credential.nickname?.trim() ?? credential.uid.trim()
    return {
      account: {
        id: accountId,
        accountName,
        ...(credential.enterpriseId !== undefined && credential.enterpriseId.trim() !== ''
          ? { enterprise: true }
          : {}),
      },
      credential,
      pinned: false,
    }
  }

  private async dispatchOnce(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal: AbortSignal | undefined,
  ): Promise<HttpDispatchResult> {
    const url = `${chatBaseFor(credential)}/v2/chat/completions`
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${credential.accessToken}`,
          ...(credential.domain !== '' ? { 'X-Domain': credential.domain } : {}),
        },
        body: bodyJson,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error: unknown) {
      return {
        ok: false,
        status: 0,
        retryAfter: null,
        body: error instanceof Error ? error.message : String(error),
        kind: 'transport',
      }
    }

    if (response.ok) {
      return {
        ok: true,
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        body: '',
        kind: undefined,
        response,
      }
    }

    let errorBody = ''
    try {
      errorBody = await response.text()
    } catch {
      errorBody = ''
    }

    return {
      ok: false,
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: errorBody,
      kind: classifyWorkBuddyFailure(response.status, errorBody),
    }
  }

  private reportHealth(status: 'ok' | 'degraded' | 'down', detail: string): void {
    this.healthBoard?.report(`llm:${this.id}`, status, detail)
  }
}

async function* parseSseJsonFrames(response: Response): AsyncIterable<Record<string, unknown>> {
  const body = response.body
  if (body === null) {
    const text = await response.text()
    for (const frame of extractFramesFromBuffer(text, true).frames) {
      yield frame
    }
    return
  }

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value !== undefined) {
        buffer += decoder.decode(value, { stream: true })
        const extracted = extractFramesFromBuffer(buffer, false)
        buffer = extracted.rest
        for (const frame of extracted.frames) {
          yield frame
        }
      }
    }
    buffer += decoder.decode()
    for (const frame of extractFramesFromBuffer(buffer, true).frames) {
      yield frame
    }
  } finally {
    reader.releaseLock()
  }
}

function extractFramesFromBuffer(
  input: string,
  flush: boolean,
): { readonly frames: readonly Record<string, unknown>[]; readonly rest: string } {
  const normalized = input.replace(/\r\n/gu, '\n')
  const lines = normalized.split('\n')
  const rest = flush ? '' : (lines.pop() ?? '')
  const frames: Record<string, unknown>[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.startsWith('data:')) continue
    const dataText = trimmed.slice('data:'.length).trim()
    if (dataText === '' || dataText === '[DONE]') continue
    try {
      const parsed: unknown = JSON.parse(dataText)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        frames.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore malformed SSE keepalive/comment frames.
    }
  }

  return { frames, rest }
}

// ---------------------------------------------------------------------------
// Cordis Plugin registration (CN 'workbuddy' + Global 'workbuddy-global')
// ---------------------------------------------------------------------------

/** Configuration accepted by {@link createWorkBuddyPlugin} and default {@link workBuddyPlugin}. */
export interface WorkBuddyPluginConfig {
  /** Base state directory storing `workbuddy-vault/<region>` and `.workbuddy-pool.<region>.json`. */
  readonly stateDir?: string
  /** Optional pre-constructed CN account pool. */
  readonly cnPool?: WorkBuddyAccountPool
  /** Optional pre-constructed Global account pool. */
  readonly globalPool?: WorkBuddyAccountPool
  /** Optional per-region context window caps (`Math.min(native, budget)`). */
  readonly contextBudgets?: Readonly<Record<string, WorkBuddyContextBudget | undefined>>
  /** Enable session-affinity account pinning (default `true`). */
  readonly sessionPinning?: boolean
  /** Pre-stream failover gap in ms (default `2000`). */
  readonly failoverGapMs?: number
  /** Optional shared `TokenRefresher` instances. */
  readonly tokenRefresher?: TokenRefresher
  /** Optional chunked `ContextRescue` handle. */
  readonly contextRescue?: ContextRescue
  /** Optional `@tzs/core` `HealthBoard` for subsystem reporting. */
  readonly healthBoard?: HealthReporter
  /** Pluggable fetch implementation. */
  readonly fetchImpl?: typeof fetch
  /** Injectable wall clock. */
  readonly now?: () => number
  /** Injectable sleep helper. */
  readonly wait?: (ms: number) => Promise<void>
}

/**
 * Create a Cordis plugin (`name: 'tzs-llm-workbuddy'`, `inject: ['llm']`) that
 * registers both `'workbuddy'` (CN) and `'workbuddy-global'` (Global) adapters
 * on `ctx.llm` via `ctx.effect` so unloading disposes both with zero leaks.
 *
 * @param defaults - Optional default plugin configuration merged with runtime config.
 * @returns Cordis plugin object.
 */
export function createWorkBuddyPlugin(
  defaults: WorkBuddyPluginConfig = {},
): Plugin.Object<WorkBuddyPluginConfig> {
  return {
    name: 'tzs-llm-workbuddy',
    inject: ['llm'],
    apply(ctx: Context, runtimeConfig?: WorkBuddyPluginConfig): void {
      const cfg: WorkBuddyPluginConfig = { ...defaults, ...runtimeConfig }
      const stateDir = cfg.stateDir ?? process.cwd()

      const cnPool = cfg.cnPool ?? new WorkBuddyAccountPool({
        region: 'cn',
        stateDir,
        ...(cfg.sessionPinning === undefined ? {} : { sessionPinning: cfg.sessionPinning }),
        ...(cfg.now === undefined ? {} : { now: cfg.now }),
      })
      const globalPool = cfg.globalPool ?? new WorkBuddyAccountPool({
        region: 'global',
        stateDir,
        ...(cfg.sessionPinning === undefined ? {} : { sessionPinning: cfg.sessionPinning }),
        ...(cfg.now === undefined ? {} : { now: cfg.now }),
      })

      const cnCatalog = new WorkBuddyCatalog('cn', {
        ...(cfg.contextBudgets === undefined ? {} : { contextBudgets: cfg.contextBudgets }),
      })
      const globalCatalog = new WorkBuddyCatalog('global', {
        ...(cfg.contextBudgets === undefined ? {} : { contextBudgets: cfg.contextBudgets }),
      })

      const cnAdapter = new WorkBuddyProviderAdapter({
        region: 'cn',
        pool: cnPool,
        catalog: cnCatalog,
        ...(cfg.tokenRefresher === undefined ? {} : { tokenRefresher: cfg.tokenRefresher }),
        ...(cfg.contextRescue === undefined ? {} : { contextRescue: cfg.contextRescue }),
        ...(cfg.healthBoard === undefined ? {} : { healthBoard: cfg.healthBoard }),
        ...(cfg.fetchImpl === undefined ? {} : { fetchImpl: cfg.fetchImpl }),
        ...(cfg.failoverGapMs === undefined ? {} : { failoverGapMs: cfg.failoverGapMs }),
        ...(cfg.wait === undefined ? {} : { wait: cfg.wait }),
      })

      const globalAdapter = new WorkBuddyProviderAdapter({
        region: 'global',
        pool: globalPool,
        catalog: globalCatalog,
        ...(cfg.tokenRefresher === undefined ? {} : { tokenRefresher: cfg.tokenRefresher }),
        ...(cfg.contextRescue === undefined ? {} : { contextRescue: cfg.contextRescue }),
        ...(cfg.healthBoard === undefined ? {} : { healthBoard: cfg.healthBoard }),
        ...(cfg.fetchImpl === undefined ? {} : { fetchImpl: cfg.fetchImpl }),
        ...(cfg.failoverGapMs === undefined ? {} : { failoverGapMs: cfg.failoverGapMs }),
        ...(cfg.wait === undefined ? {} : { wait: cfg.wait }),
      })

      ctx.effect(() => {
        const disposeCn = ctx.llm.registerProvider(cnAdapter)
        const disposeGlobal = ctx.llm.registerProvider(globalAdapter)
        return () => {
          disposeCn()
          disposeGlobal()
          cfg.healthBoard?.clear(`llm:${WORKBUDDY_PROVIDER_CN}`)
          cfg.healthBoard?.clear(`llm:${WORKBUDDY_PROVIDER_GLOBAL}`)
        }
      }, 'tzs-llm-workbuddy: register CN and Global adapters')
    },
  }
}

/** Default Cordis plugin registering `'workbuddy'` and `'workbuddy-global'` on `ctx.llm`. */
export const workBuddyPlugin: Plugin.Object<WorkBuddyPluginConfig> = createWorkBuddyPlugin()

export default workBuddyPlugin
