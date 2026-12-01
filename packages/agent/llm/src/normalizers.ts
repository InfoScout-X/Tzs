/**
 * Universal context, reasoning, tool-choice, and token-usage normalizers shared
 * across all `@tzs/llm` provider adapters.
 * @module @tzs/llm/normalizers
 */

import { estimateCost, roundCostStorage } from '@tzs/contracts'
import {
  CANONICAL_EFFORTS,
  type CanonicalEffort,
  type LlmContentPart,
  type LlmImagePart,
  type LlmMessage,
  type LlmReasoningPart,
  type LlmRequestPurpose,
  type LlmToolCallPart,
  type LlmToolChoice,
  type LlmToolDefinition,
  type LlmToolResultPart,
  type ModelDescriptor,
  type NormalizedTokenUsage,
} from './types.ts'

const NEUTRAL_SYSTEM_HEAD = 'You are a helpful assistant.'
const SYNTHETIC_TOOL_ERROR_TEXT = 'Tool call did not receive a result (synthetic recovery).'
const LIFTED_IMAGE_PLACEHOLDER = '[Image attached in follow-up user message]'
const LIFTED_IMAGE_LEAD_IN = 'Attached image(s) from tool output:'

const EFFORT_RANK: Readonly<Record<CanonicalEffort, number>> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

const TOKEN_LADDER_BUDGETS: Readonly<Record<Exclude<CanonicalEffort, 'off'>, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
}

/** Result of {@link normalizeReasoningEffort}. */
export interface NormalizedReasoningResult {
  /** Resolved canonical effort after clamping and `canDisable` enforcement. */
  readonly effort: CanonicalEffort
  /** Dialect-specific wire fields to merge into the upstream request body. */
  readonly wirePayload: Readonly<Record<string, unknown>>
}

/** Result of {@link normalizeToolChoiceForModel}. */
export interface NormalizedToolConfig {
  /** Tools array to send on the wire, or `undefined` when stripped/absent. */
  readonly tools: readonly LlmToolDefinition[] | undefined
  /** Normalized wire tool choice, or `undefined` when omitted. */
  readonly toolChoice: LlmToolChoice | undefined
}

/** Raw upstream usage payload accepted by {@link normalizeUsage}. */
export interface RawTokenUsage {
  readonly prompt_tokens?: number
  readonly completion_tokens?: number
  readonly total_tokens?: number
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
  readonly cached_tokens?: number
  readonly cache_read_tokens?: number
  readonly cache_write_tokens?: number
  readonly reasoning_tokens?: number
  readonly prompt_tokens_details?: {
    readonly cached_tokens?: number
  }
  readonly completion_tokens_details?: {
    readonly reasoning_tokens?: number
  }
  readonly credit?: number
}

/**
 * Determine the lowest enabled (non-`'off'`) effort supported by `model`.
 * Guarantees always-thinking models (`canDisable: false`) never receive `'off'`.
 *
 * @param model - Target model descriptor.
 * @returns The lowest non-`'off'` canonical effort for the model.
 */
export function resolveLowestEnabledEffort(model: ModelDescriptor): CanonicalEffort {
  const nonOff = model.reasoning.efforts
    .filter((effort): effort is Exclude<CanonicalEffort, 'off'> => effort !== 'off')
    .sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])
  const lowest = nonOff[0]
  if (lowest !== undefined) {
    return lowest
  }
  return model.reasoning.defaultEffort !== 'off' ? model.reasoning.defaultEffort : 'low'
}

function isForeignUnsignedReasoning(part: LlmReasoningPart, model: ModelDescriptor): boolean {
  if (part.signed === true) {
    return false
  }
  const hasOriginProvider = part.originProvider !== undefined && part.originProvider !== ''
  const hasOriginModel = part.originModel !== undefined && part.originModel !== ''
  if (!hasOriginProvider && !hasOriginModel) {
    return false
  }

  const targetIdentity = model.modelIdentity ?? model.provider
  if (
    hasOriginProvider
    && part.originProvider !== targetIdentity
    && part.originProvider !== model.provider
  ) {
    return true
  }
  if (
    hasOriginModel
    && part.originModel !== model.id
    && (model.modelIdentity === undefined || part.originModel !== model.modelIdentity)
  ) {
    return true
  }
  return false
}

function stripForeignReasoning(message: LlmMessage, model: ModelDescriptor): LlmMessage {
  if (typeof message.content === 'string') {
    return message
  }
  let changed = false
  const kept: LlmContentPart[] = []
  for (const part of message.content) {
    if (part.type === 'reasoning' && isForeignUnsignedReasoning(part, model)) {
      changed = true
      continue
    }
    kept.push(part)
  }
  if (!changed) {
    return message
  }
  return {
    ...message,
    content: kept.length === 0 ? '' : kept,
  }
}

function extractToolCalls(message: LlmMessage): readonly LlmToolCallPart[] {
  if (message.role !== 'assistant' || typeof message.content === 'string') {
    return []
  }
  return message.content.filter((part): part is LlmToolCallPart => part.type === 'tool-call')
}

function makeSyntheticToolResult(call: LlmToolCallPart): LlmMessage {
  return {
    role: 'tool',
    toolCallId: call.id,
    name: call.name,
    content: [
      {
        type: 'tool-result',
        toolCallId: call.id,
        name: call.name,
        content: SYNTHETIC_TOOL_ERROR_TEXT,
        isError: true,
      },
    ],
  }
}

function repairToolPairs(messages: readonly LlmMessage[]): LlmMessage[] {
  const repaired: LlmMessage[] = []
  let pendingCalls = new Map<string, LlmToolCallPart>()

  const flushPendingCalls = (): void => {
    if (pendingCalls.size === 0) {
      return
    }
    for (const call of pendingCalls.values()) {
      repaired.push(makeSyntheticToolResult(call))
    }
    pendingCalls = new Map()
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (typeof msg.content === 'string') {
        if (msg.toolCallId === undefined || !pendingCalls.has(msg.toolCallId)) {
          // Drop orphan tool message with no matching preceding tool-call.
          continue
        }
        pendingCalls.delete(msg.toolCallId)
        repaired.push(msg)
        continue
      }

      const hasResultParts = msg.content.some(part => part.type === 'tool-result')
      if (!hasResultParts) {
        if (msg.toolCallId === undefined || !pendingCalls.has(msg.toolCallId)) {
          continue
        }
        pendingCalls.delete(msg.toolCallId)
        repaired.push(msg)
        continue
      }

      const keptParts: LlmContentPart[] = []
      let matchedAny = false
      for (const part of msg.content) {
        if (part.type === 'tool-result') {
          if (pendingCalls.has(part.toolCallId)) {
            pendingCalls.delete(part.toolCallId)
            keptParts.push(part)
            matchedAny = true
          }
        } else {
          keptParts.push(part)
        }
      }
      if (!matchedAny) {
        continue
      }
      repaired.push({
        ...msg,
        content: keptParts,
      })
      continue
    }

    // Check for inline tool-result parts embedded inside a non-tool message (e.g. user turn in messages-v1).
    if (Array.isArray(msg.content) && msg.content.some(part => part.type === 'tool-result')) {
      const keptParts: LlmContentPart[] = []
      for (const part of msg.content) {
        if (part.type === 'tool-result') {
          if (pendingCalls.has(part.toolCallId)) {
            pendingCalls.delete(part.toolCallId)
            keptParts.push(part)
          }
        } else {
          keptParts.push(part)
        }
      }
      flushPendingCalls()
      if (keptParts.length > 0) {
        repaired.push({ ...msg, content: keptParts })
      }
      continue
    }

    flushPendingCalls()
    repaired.push(msg)

    if (msg.role === 'assistant') {
      const calls = extractToolCalls(msg)
      for (const call of calls) {
        pendingCalls.set(call.id, call)
      }
    }
  }

  flushPendingCalls()
  return repaired
}

function extractImagesFromParts(
  parts: readonly LlmContentPart[],
  lifted: LlmImagePart[],
): LlmContentPart[] {
  const cleaned: LlmContentPart[] = []
  for (const part of parts) {
    if (part.type === 'image') {
      lifted.push(part)
      cleaned.push({ type: 'text', text: LIFTED_IMAGE_PLACEHOLDER })
      continue
    }
    if (part.type === 'tool-result' && typeof part.content !== 'string') {
      const nestedImages: LlmImagePart[] = []
      const nestedClean = extractImagesFromParts(part.content, nestedImages)
      if (nestedImages.length > 0) {
        lifted.push(...nestedImages)
        const nextPart: LlmToolResultPart = {
          ...part,
          content: nestedClean,
        }
        cleaned.push(nextPart)
      } else {
        cleaned.push(part)
      }
      continue
    }
    cleaned.push(part)
  }
  return cleaned
}

function liftToolResultImages(messages: readonly LlmMessage[], model: ModelDescriptor): LlmMessage[] {
  if (model.wire !== 'openai-chat' && model.wire !== 'openai-responses') {
    return [...messages]
  }
  const output: LlmMessage[] = []
  let pendingImages: LlmImagePart[] = []

  const flushLiftedImages = (): void => {
    if (pendingImages.length === 0) {
      return
    }
    output.push({
      role: 'user',
      content: [
        { type: 'text', text: LIFTED_IMAGE_LEAD_IN },
        ...pendingImages,
      ],
    })
    pendingImages = []
  }

  for (const msg of messages) {
    if (msg.role !== 'tool') {
      flushLiftedImages()
      output.push(msg)
      continue
    }
    if (typeof msg.content === 'string') {
      output.push(msg)
      continue
    }
    const found: LlmImagePart[] = []
    const cleanedParts = extractImagesFromParts(msg.content, found)
    if (found.length > 0) {
      pendingImages.push(...found)
      output.push({
        ...msg,
        content: cleanedParts,
      })
    } else {
      output.push(msg)
    }
  }

  flushLiftedImages()
  return output
}

function messageContentToText(content: string | readonly LlmContentPart[]): string {
  if (typeof content === 'string') {
    return content
  }
  const segments: string[] = []
  for (const part of content) {
    if (part.type === 'text') {
      segments.push(part.text)
    } else if (part.type === 'reasoning') {
      segments.push(part.text)
    }
  }
  return segments.join('\n')
}

function mergeSystemMessages(messages: readonly LlmMessage[]): LlmMessage {
  const first = messages[0]
  const allStrings = messages.every(msg => typeof msg.content === 'string')
  if (allStrings) {
    const joined = messages
      .map(msg => (typeof msg.content === 'string' ? msg.content : ''))
      .filter(text => text.length > 0)
      .join('\n\n')
    return {
      ...(first ?? { role: 'system' as const }),
      role: 'system',
      content: joined,
    }
  }

  const mergedText = messages
    .map(msg => messageContentToText(msg.content))
    .filter(text => text.length > 0)
    .join('\n\n')

  const nonTextParts: LlmContentPart[] = []
  for (const msg of messages) {
    if (typeof msg.content !== 'string') {
      for (const part of msg.content) {
        if (part.type !== 'text') {
          nonTextParts.push(part)
        }
      }
    }
  }

  if (nonTextParts.length === 0) {
    return {
      ...(first ?? { role: 'system' as const }),
      role: 'system',
      content: mergedText,
    }
  }

  const combinedParts: LlmContentPart[] = mergedText.length > 0
    ? [{ type: 'text', text: mergedText }, ...nonTextParts]
    : nonTextParts

  return {
    ...(first ?? { role: 'system' as const }),
    role: 'system',
    content: combinedParts,
  }
}

function enforceMaxSystemBlocks(messages: readonly LlmMessage[], maxSystemBlocks: number): LlmMessage[] {
  const systemIndices: number[] = []
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'system') {
      systemIndices.push(i)
    }
  }
  if (systemIndices.length <= maxSystemBlocks) {
    return [...messages]
  }

  const mergeSlotIndex = systemIndices[maxSystemBlocks - 1]
  if (mergeSlotIndex === undefined) {
    return [...messages]
  }

  const toMergeIndices = systemIndices.slice(maxSystemBlocks - 1)
  const dropIndices = new Set(systemIndices.slice(maxSystemBlocks))
  const merged = mergeSystemMessages(
    toMergeIndices
      .map(idx => messages[idx])
      .filter((msg): msg is LlmMessage => msg !== undefined),
  )

  const result: LlmMessage[] = []
  for (let i = 0; i < messages.length; i += 1) {
    if (dropIndices.has(i)) {
      continue
    }
    if (i === mergeSlotIndex) {
      result.push(merged)
    } else {
      const msg = messages[i]
      if (msg !== undefined) {
        result.push(msg)
      }
    }
  }
  return result
}

/**
 * Normalize a message list for the target model's wire protocol, caching
 * constraints, and compatibility quirks:
 * 1. Converts `role: 'developer'` to `'system'` when `quirks.disallowDeveloperRole`.
 * 2. Drops unsigned `reasoning` parts originating from a different provider/model.
 * 3. Repairs dangling `tool-call`s with synthetic error results and drops orphan tool results.
 * 4. Lifts inline `image` blocks inside `role: 'tool'` into follow-up `role: 'user'` turns on OpenAI wires.
 * 5. Prepends a neutral English `'system'` message when `quirks.requireSystemHead` is set.
 * 6. Enforces `caching.maxSystemBlocks` by preserving leading slots and merging excess system blocks into the final slot.
 *
 * @param messages - Raw conversation messages.
 * @param model - Target model descriptor.
 * @returns Normalized immutable message array ready for wire encoding.
 */
export function normalizeMessagesForModel(
  messages: readonly LlmMessage[],
  model: ModelDescriptor,
): readonly LlmMessage[] {
  // Step 1 & 2: developer role folding + cross-model unsigned reasoning drop.
  let current: LlmMessage[] = messages.map((msg) => {
    const roleNormalized: LlmMessage =
      model.quirks.disallowDeveloperRole && msg.role === 'developer'
        ? { ...msg, role: 'system' }
        : msg
    return stripForeignReasoning(roleNormalized, model)
  })

  // Step 3: Repair orphan tool-call / tool-result pairs.
  current = repairToolPairs(current)

  // Step 4: Lift inline image blocks inside tool results for OpenAI-family wires.
  current = liftToolResultImages(current, model)

  // Step 5: Ensure leading system message when required by the upstream route.
  if (model.quirks.requireSystemHead && current[0]?.role !== 'system') {
    current = [{ role: 'system', content: NEUTRAL_SYSTEM_HEAD }, ...current]
  }

  // Step 6: Enforce maxSystemBlocks cap (e.g. ZCode 3-block ceiling).
  if (model.caching.maxSystemBlocks !== undefined && model.caching.maxSystemBlocks >= 1) {
    current = enforceMaxSystemBlocks(current, model.caching.maxSystemBlocks)
  }

  return current
}

function snapEffort(desired: CanonicalEffort, allowed: readonly CanonicalEffort[]): CanonicalEffort {
  if (allowed.includes(desired)) {
    return desired
  }
  const desiredRank = EFFORT_RANK[desired]
  let best = allowed[0] ?? desired
  let bestDist = Math.abs(EFFORT_RANK[best] - desiredRank)
  for (const candidate of allowed) {
    const dist = Math.abs(EFFORT_RANK[candidate] - desiredRank)
    if (dist < bestDist || (dist === bestDist && EFFORT_RANK[candidate] < EFFORT_RANK[best])) {
      best = candidate
      bestDist = dist
    }
  }
  return best
}

function buildReasoningWirePayload(
  effort: CanonicalEffort,
  model: ModelDescriptor,
): Readonly<Record<string, unknown>> {
  const { dialect } = model.reasoning
  switch (dialect) {
    case 'none':
      return {}

    case 'reasoning_effort': {
      if (effort === 'off') {
        return { reasoning_effort: 'none' }
      }
      const mapped = effort === 'max'
        ? (model.reasoning.efforts.includes('xhigh') ? 'xhigh' : 'high')
        : effort
      return { reasoning_effort: mapped }
    }

    case 'output_config': {
      if (effort === 'off') {
        return { thinking: { type: 'disabled' } }
      }
      const mapped = effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'max' : effort
      return {
        thinking: { type: 'adaptive' },
        output_config: { effort: mapped },
      }
    }

    case 'reasoning_object': {
      if (effort === 'off') {
        return { reasoning: { effort: 'none' } }
      }
      const mapped = effort === 'max'
        ? (model.reasoning.efforts.includes('xhigh') ? 'xhigh' : 'high')
        : effort
      return { reasoning: { effort: mapped } }
    }

    case 'token_ladder': {
      if (effort === 'off') {
        return { thinking: { type: 'disabled' } }
      }
      const targetBudget = TOKEN_LADDER_BUDGETS[effort]
      const ceiling = model.maxOutputTokens > 1024 ? model.maxOutputTokens - 1 : model.maxOutputTokens
      const budgetTokens = Math.max(
        Math.min(1024, ceiling),
        Math.min(targetBudget, ceiling),
      )
      return {
        thinking: {
          type: 'enabled',
          budget_tokens: budgetTokens,
        },
      }
    }

    case 'qoder_effort': {
      if (effort === 'off') {
        return { enable_thinking: false }
      }
      const mapped = effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'high' : effort
      return {
        enable_thinking: true,
        effort: mapped,
      }
    }

    case 'trae_effort': {
      if (effort === 'off') {
        return { thinking_mode: 'disabled' }
      }
      const mapped = effort === 'minimal'
        ? 'low'
        : effort === 'xhigh' || effort === 'max'
          ? 'high'
          : effort
      return {
        thinking_mode: 'enabled',
        thinking_effort: mapped,
      }
    }
  }
}

/**
 * Resolve a canonical reasoning effort and serialize it into the model's wire
 * dialect. Always pins reasoning-less models to `'off'` and never emits `'off'`
 * or disabled payloads for models with `canDisable: false`.
 *
 * @param requested - Caller-requested canonical effort, or `undefined` for defaults.
 * @param model - Target model descriptor.
 * @param purpose - Request purpose (`'chat'`, `'compaction'`, or `'title'`).
 * @returns Resolved canonical effort and dialect wire payload.
 */
export function normalizeReasoningEffort(
  requested: CanonicalEffort | undefined,
  model: ModelDescriptor,
  purpose: LlmRequestPurpose = 'chat',
): NormalizedReasoningResult {
  if (!model.reasoning.supported || model.reasoning.dialect === 'none') {
    return { effort: 'off', wirePayload: {} }
  }

  let desired: CanonicalEffort
  if (requested !== undefined) {
    desired = requested
  } else if (purpose === 'compaction' || purpose === 'title') {
    desired = model.reasoning.canDisable ? 'off' : resolveLowestEnabledEffort(model)
  } else {
    desired = model.reasoning.defaultEffort
  }

  if (!model.reasoning.canDisable && desired === 'off') {
    desired = resolveLowestEnabledEffort(model)
  }

  const allowedBase = model.reasoning.efforts.length > 0 ? model.reasoning.efforts : CANONICAL_EFFORTS
  const allowed = model.reasoning.canDisable
    ? allowedBase
    : allowedBase.filter(effort => effort !== 'off')

  const resolved = allowed.length > 0
    ? snapEffort(desired, allowed)
    : (model.reasoning.canDisable ? 'off' : resolveLowestEnabledEffort(model))

  const finalEffort = !model.reasoning.canDisable && resolved === 'off'
    ? resolveLowestEnabledEffort(model)
    : resolved

  return {
    effort: finalEffort,
    wirePayload: buildReasoningWirePayload(finalEffort, model),
  }
}

/**
 * Normalize `tools` and `toolChoice` for the target model's wire protocol and
 * quirks: drops `tools` when `toolChoice === 'none'`, strips `toolChoice` when
 * `quirks.disallowToolChoiceNone` is set, and flattens nested function choices
 * for non-chat wire protocols.
 *
 * @param toolChoice - Caller tool choice directive.
 * @param tools - Declared tool definitions.
 * @param model - Target model descriptor.
 * @returns Normalized `{ tools, toolChoice }` pair.
 */
export function normalizeToolChoiceForModel(
  toolChoice: LlmToolChoice | undefined,
  tools: readonly LlmToolDefinition[] | undefined,
  model: ModelDescriptor,
): NormalizedToolConfig {
  if (tools === undefined || tools.length === 0) {
    return { tools: undefined, toolChoice: undefined }
  }

  if (toolChoice === 'none') {
    return {
      tools: undefined,
      toolChoice: model.quirks.disallowToolChoiceNone ? undefined : 'none',
    }
  }

  if (toolChoice === undefined || toolChoice === 'auto' || toolChoice === 'required') {
    return { tools, toolChoice }
  }

  const targetName =
    toolChoice.type === 'tool'
      ? toolChoice.name
      : 'function' in toolChoice
        ? toolChoice.function.name
        : toolChoice.name

  const declared = tools.some(tool => tool.name === targetName)
  if (!declared) {
    return { tools, toolChoice: 'auto' }
  }

  if (model.wire === 'openai-chat') {
    return {
      tools,
      toolChoice: { type: 'function', function: { name: targetName } },
    }
  }

  if (model.wire === 'openai-responses') {
    return {
      tools,
      toolChoice: { type: 'function', name: targetName },
    }
  }

  return {
    tools,
    toolChoice: { type: 'tool', name: targetName },
  }
}

function toSafeNonNegativeInt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
}

function hasAnyNumericUsage(raw: RawTokenUsage): boolean {
  return (
    typeof raw.prompt_tokens === 'number'
    || typeof raw.completion_tokens === 'number'
    || typeof raw.total_tokens === 'number'
    || typeof raw.input_tokens === 'number'
    || typeof raw.output_tokens === 'number'
    || typeof raw.cache_read_input_tokens === 'number'
    || typeof raw.cache_creation_input_tokens === 'number'
    || typeof raw.cached_tokens === 'number'
    || typeof raw.cache_read_tokens === 'number'
    || typeof raw.cache_write_tokens === 'number'
    || typeof raw.reasoning_tokens === 'number'
    || typeof raw.prompt_tokens_details?.cached_tokens === 'number'
    || typeof raw.completion_tokens_details?.reasoning_tokens === 'number'
  )
}

/**
 * Normalize upstream usage counters into non-negative safe integers (§7.3),
 * handling both `'inclusive'` and `'disjoint'` cache accounting, missing usage
 * payloads (`noUsage: true`), optional credit consumption, and inflated
 * multimodal usage sanitization (`quirks.sanitizeInflatedUsage`).
 *
 * @param raw - Raw upstream usage object, or `null`/`undefined` if absent.
 * @param model - Target model descriptor.
 * @returns Canonical normalized token usage.
 */
export function normalizeUsage(
  raw: RawTokenUsage | null | undefined,
  model: ModelDescriptor,
): NormalizedTokenUsage {
  const creditField = raw?.credit !== undefined && Number.isFinite(raw.credit)
    ? { credit: raw.credit }
    : {}

  if (raw === null || raw === undefined || !hasAnyNumericUsage(raw)) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalPromptTokens: 0,
      totalTokens: 0,
      noUsage: true,
      ...creditField,
    }
  }

  let cacheReadTokens = toSafeNonNegativeInt(
    raw.cache_read_input_tokens
      ?? raw.cache_read_tokens
      ?? raw.cached_tokens
      ?? raw.prompt_tokens_details?.cached_tokens,
  )
  let cacheWriteTokens = toSafeNonNegativeInt(
    raw.cache_creation_input_tokens ?? raw.cache_write_tokens,
  )
  const reasoningTokens = toSafeNonNegativeInt(
    raw.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens,
  )
  const outputTokens = toSafeNonNegativeInt(raw.completion_tokens ?? raw.output_tokens)
  const rawPrompt = toSafeNonNegativeInt(raw.prompt_tokens ?? raw.input_tokens)

  let inputTokens: number
  let totalPromptTokens: number
  if (model.caching.accounting === 'inclusive') {
    totalPromptTokens = rawPrompt
    inputTokens = Math.max(0, rawPrompt - cacheReadTokens - cacheWriteTokens)
  } else {
    inputTokens = rawPrompt
    totalPromptTokens = Math.min(
      inputTokens + cacheReadTokens + cacheWriteTokens,
      Number.MAX_SAFE_INTEGER,
    )
  }

  const computedTotal = Math.min(totalPromptTokens + outputTokens, Number.MAX_SAFE_INTEGER)
  const rawTotal = raw.total_tokens !== undefined ? toSafeNonNegativeInt(raw.total_tokens) : undefined
  let totalTokens = rawTotal !== undefined && rawTotal >= computedTotal ? rawTotal : computedTotal
  let usageSanitized = false

  if (
    model.quirks.sanitizeInflatedUsage === true
    && (totalPromptTokens > model.contextWindow || totalTokens > model.contextWindow)
  ) {
    inputTokens = 0
    if (cacheReadTokens > model.contextWindow) {
      cacheReadTokens = 0
    }
    if (cacheWriteTokens > model.contextWindow) {
      cacheWriteTokens = 0
    }
    totalPromptTokens = cacheReadTokens + cacheWriteTokens
    totalTokens = totalPromptTokens + outputTokens
    usageSanitized = true
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalPromptTokens,
    totalTokens,
    ...creditField,
    ...(usageSanitized ? { usageSanitized: true } : {}),
  }
}

/**
 * Estimate USD cost for a {@link NormalizedTokenUsage} record using `§7.3` rules:
 * returns `null` when either unit price is missing (`null`/`undefined`), and
 * applies half-up 6-decimal rounding for storage.
 *
 * @param usage - Normalized token usage.
 * @param model - Model descriptor carrying optional USD unit prices.
 * @returns Rounded USD cost (6 decimals) or `null` when unit pricing is unavailable.
 */
export function estimateUsageCostUsd(
  usage: NormalizedTokenUsage,
  model: ModelDescriptor,
): number | null {
  const inputCost = estimateCost(usage.totalPromptTokens, model.pricing.inputPerTokenUsd ?? null)
  const outputCost = estimateCost(usage.outputTokens, model.pricing.outputPerTokenUsd ?? null)
  if (inputCost === null || outputCost === null) {
    return null
  }
  return roundCostStorage(inputCost + outputCost)
}
