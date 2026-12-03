/**
 * 复用形态: F6 | 四问全否: Q1: `Orchestration-Engineering/adk-js-main/core/src/cli/utils/evals.ts` 的 `convertSessionToEvalInvocations` 产出 `EvalCase{conversation: EvalInvocation[], sessionInput?}` 且 `ToolUseItem.tool_input` 保留原始参数对象; 这里必须产出冻结契约 `EvalCaseV1`(参数只留规范哈希、输出必须脱敏), 签名与边界行为都不同。
 * Q2: 依赖方向合法——只 import `@tzs/contracts` 的顶层类型与 `@tzs/outbound-guard` 的顶层脱敏函数, 不反向引用 session 包。
 * Q3: 不是唯一实例——纯函数, 无单例约束。
 * Q4: 不跟随上游演化——上游是已废弃的 deprecated 导出, 且它的会话模型与本仓 Session v4 事件流不同构。
 * sync-upstream: no
 *
 * Turn a recorded Session v4 event stream into committable eval cases.
 *
 * One case per turn that has both a real human prompt and at least one tool call:
 * the prompt, the `(tool, argsHash) -> output` fixtures, the assistant steps as
 * mock LLM responses, the tools that must appear, and assertions derived from the
 * final answer. Everything that leaves here has been through `redact.ts`, so the
 * result is safe to commit.
 * @module @tzs/eval-harness/extract
 */

import type { EvalCaseV1, EvalJsonValue } from '@tzs/contracts'
import { canonicalArgsHash } from './canonical.ts'
import { asRecord, readArray, readNumber, readString } from './json.ts'
import { estimateTokens } from './tokens.ts'
import {
  generalizeText,
  redactEvalValue,
  resolveRedactionTargets,
  type EvalRedactionTargets,
  type ResolvedRedactionTargets,
} from './redact.ts'

/** Knobs for extraction; every one has a safe default. */
export interface ExtractEvalCaseOptions {
  /** Identity to generalise; defaults to this machine's home directory and user name. */
  readonly redaction?: EvalRedactionTargets
  /** Case id prefix; defaults to the session id from the header line. */
  readonly idPrefix?: string
  /** Longest prompt/assertion string kept, in characters. Defaults to 2000. */
  readonly maxTextLength?: number
}

/** One fixture as recorded: the call, its canonical hash and what it returned. */
interface RecordedCall {
  readonly name: string
  readonly argsHash: string
  output?: EvalJsonValue
}

/** Everything gathered for a single turn. */
interface TurnRecord {
  readonly turn: number
  prompt?: string
  readonly calls: RecordedCall[]
  readonly byCallId: Map<string, RecordedCall>
  readonly steps: { text: string; toolCalls: { name: string; argsHash: string }[] }[]
  firstTime?: number
  lastTime?: number
  /** Real token usage summed from `assistant/message.data.usage`, when recorded. */
  usageTokens?: number
}

const DEFAULT_MAX_TEXT = 2000

/**
 * Extract every qualifying turn from a session event stream.
 *
 * `input` is the JSONL text of a Session v4 log (or already-parsed event records).
 * Turns that carry no real prompt or no tool call are skipped — synthetic context
 * messages and pure-chat turns are not replayable traces.
 */
export function extractEvalCaseFromSession(
  input: string | readonly unknown[],
  options: ExtractEvalCaseOptions = {},
): readonly EvalCaseV1[] {
  const events = typeof input === 'string' ? parseJsonl(input) : input
  const targets = resolveExtractionTargets(events, options.redaction)
  const maxText = options.maxTextLength ?? DEFAULT_MAX_TEXT
  const turns = new Map<number, TurnRecord>()
  let sessionId = 'session'
  // `user/message` carries no turn field; it belongs to the turn opened last.
  let activeTurn = 0

  for (const event of events) {
    const record = asRecord(event)
    if (record === undefined) continue
    const type = readString(record['type'])
    if (type === undefined) continue
    if (type === 'session') {
      sessionId = readString(record['id']) ?? sessionId
      continue
    }
    const data = asRecord(record['data'])
    if (data === undefined) continue
    const declared = readNumber(data['turn'])
    if (declared !== undefined) activeTurn = declared
    if (type !== 'turn/start' && activeTurn === 0) continue
    const turn = declared ?? activeTurn
    const bucket = turns.get(turn) ?? newTurn(turn)
    turns.set(turn, bucket)
    const time = readNumber(record['time'])
    if (time !== undefined) {
      bucket.firstTime ??= time
      bucket.lastTime = time
    }
    if (type === 'user/message') absorbUserMessage(bucket, data, targets)
    else if (type === 'assistant/message') absorbAssistantMessage(bucket, data, targets, maxText)
    else if (type === 'tool/call') absorbToolCall(bucket, data)
    else if (type === 'tool/result') absorbToolResult(bucket, data, targets, maxText)
  }

  const prefix = options.idPrefix ?? sessionId
  const cases: EvalCaseV1[] = []
  for (const bucket of turns.values()) {
    const built = buildCase(bucket, prefix, targets, maxText)
    if (built !== undefined) cases.push(built)
  }
  return cases.sort((left, right) => left.id.localeCompare(right.id))
}

function newTurn(turn: number): TurnRecord {
  return { turn, calls: [], byCallId: new Map(), steps: [] }
}

/**
 * Resolve redaction targets, folding in the session's own `cwd` when it lies
 * outside the home directory — otherwise a checkout path would survive verbatim.
 *
 * Extra `paths` from the caller are kept and merged with the recorded ones: an
 * override adds targets, it never suppresses what the log itself exposes.
 */
function resolveExtractionTargets(
  events: readonly unknown[],
  override: EvalRedactionTargets | undefined,
): ResolvedRedactionTargets {
  const targets = resolveRedactionTargets(override)
  const declared: string[] = []
  for (const event of events) {
    const record = asRecord(event)
    if (record === undefined || readString(record['type']) !== 'session') continue
    const cwd = readString(record['cwd'])
    if (cwd !== undefined) declared.push(cwd)
  }
  const home = targets.homeDir.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
  const outside = declared.filter((path) => {
    const normalized = path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
    // An empty home must not match everything: `startsWith('')` is always true.
    if (home.length === 0) return true
    // Compare on a path boundary so `/home/alice2` is not treated as inside `/home/alice`.
    return normalized !== home && !normalized.startsWith(`${home}/`)
  })
  return resolveRedactionTargets({ ...override, paths: [...(override?.paths ?? []), ...outside] })
}

function parseJsonl(text: string): readonly unknown[] {
  const events: unknown[] = []
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      events.push(JSON.parse(trimmed) as unknown)
    } catch {
      // A truncated log line is not replayable; drop it rather than fail the export.
    }
  }
  return events
}

function messageText(content: unknown): string {
  const parts: string[] = []
  for (const block of readArray(content)) {
    const item = asRecord(block)
    if (item === undefined) continue
    if (readString(item['type']) === 'text') {
      const text = readString(item['text'])
      if (text !== undefined) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

function absorbUserMessage(
  bucket: TurnRecord,
  data: Record<string, unknown>,
  targets: ResolvedRedactionTargets,
): void {
  if (bucket.prompt !== undefined) return
  const source = asRecord(data['source'])
  if (readString(source?.['kind']) !== 'user') return
  const text = messageText(data['content'])
  if (text.length === 0) return
  bucket.prompt = generalizeText(text, targets)
}

function absorbAssistantMessage(
  bucket: TurnRecord,
  data: Record<string, unknown>,
  targets: ResolvedRedactionTargets,
  maxText: number,
): void {
  const message = asRecord(data['message'])
  if (message === undefined) return
  const text = truncate(generalizeText(messageText(message['content']), targets), maxText)
  const toolCalls: { name: string; argsHash: string }[] = []
  for (const block of readArray(message['content'])) {
    const item = asRecord(block)
    if (item === undefined) continue
    if (readString(item['type']) !== 'tool-call') continue
    const name = readString(item['name'])
    if (name === undefined) continue
    toolCalls.push({ name, argsHash: canonicalArgsHash(item['arguments']) })
  }
  bucket.steps.push({ text, toolCalls })
  const usage = readUsageTokens(data['usage'])
  if (usage !== undefined) bucket.usageTokens = (bucket.usageTokens ?? 0) + usage
}

/**
 * Read real token usage off a Session v4 `assistant/message`.
 *
 * `totalTokens` is the authoritative count when the adapter supplied it;
 * otherwise input and output are summed. Both are disjoint in the frozen
 * `TokenUsage` shape, so summing them never double counts.
 */
function readUsageTokens(value: unknown): number | undefined {
  const usage = asRecord(value)
  if (usage === undefined) return undefined
  const total = readNumber(usage['totalTokens'])
  if (total !== undefined && Number.isFinite(total) && total >= 0) return total
  const input = readNumber(usage['inputTokens'])
  const output = readNumber(usage['outputTokens'])
  if (input === undefined && output === undefined) return undefined
  const sum = (input ?? 0) + (output ?? 0)
  return Number.isFinite(sum) && sum >= 0 ? sum : undefined
}

function absorbToolCall(bucket: TurnRecord, data: Record<string, unknown>): void {
  const name = readString(data['name'])
  const callId = readString(data['callId'])
  if (name === undefined || callId === undefined) return
  if (bucket.byCallId.has(callId)) return
  const call: RecordedCall = { name, argsHash: canonicalArgsHash(data['arguments']) }
  bucket.byCallId.set(callId, call)
  bucket.calls.push(call)
}

function absorbToolResult(
  bucket: TurnRecord,
  data: Record<string, unknown>,
  targets: ResolvedRedactionTargets,
  maxText: number,
): void {
  const message = asRecord(data['message'])
  if (message === undefined) return
  const callId = readString(message['toolCallId'])
  const call = callId === undefined ? undefined : bucket.byCallId.get(callId)
  if (call === undefined) return
  const text = truncate(generalizeText(messageText(message['content']), targets), maxText)
  const isError = message['isError'] === true || data['error'] !== undefined
  call.output = { text, isError }
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function buildCase(
  bucket: TurnRecord,
  prefix: string,
  targets: ResolvedRedactionTargets,
  maxText: number,
): EvalCaseV1 | undefined {
  const prompt = bucket.prompt
  if (prompt === undefined) return undefined
  const fixtures = bucket.calls.filter((call) => call.output !== undefined)
  if (fixtures.length === 0) return undefined

  const expectedTools: string[] = []
  for (const call of bucket.calls) expectedTools.push(call.name)

  const finalText = [...bucket.steps].reverse().find((step) => step.text.length > 0)?.text
  const finalAssertions: { contains: string }[] = []
  if (finalText !== undefined) {
    const line = finalText
      .split(/\r?\n/u)
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length >= 8)
    if (line !== undefined) finalAssertions.push({ contains: truncate(line, 160) })
  }

  const llmResponses: EvalJsonValue[] = bucket.steps.map((step) => ({
    text: step.text,
    toolCalls: step.toolCalls.map((call) => ({ name: call.name, argsHash: call.argsHash })),
  }))

  const caseId = generalizeText(`${prefix}#turn-${bucket.turn}`, targets)
  const built: {
    version: 1
    id: string
    prompt: string
    toolFixtures: { toolName: string; argsHash: string; output: EvalJsonValue }[]
    llmResponses: EvalJsonValue[]
    expectedTools: string[]
    finalAssertions: { contains: string }[]
    maxSteps: number
    maxTokens?: number
    maxLatencyMs?: number
  } = {
    version: 1,
    id: caseId,
    prompt: truncate(prompt, maxText),
    toolFixtures: fixtures.map((call) => ({
      toolName: call.name,
      argsHash: call.argsHash,
      output: redactEvalValue(call.output ?? null, targets),
    })),
    llmResponses,
    expectedTools,
    finalAssertions,
    maxSteps: Math.max(1, bucket.steps.length) + 1,
  }

  const spent = recordedTokens(bucket)
  if (spent !== undefined) built.maxTokens = spent
  const elapsed = recordedLatency(bucket)
  if (elapsed !== undefined) built.maxLatencyMs = elapsed
  return built
}

/**
 * Token cost of a turn: the recorded `usage` when the log carries it, otherwise the
 * same character estimate the runner charges against the budget.
 */
function recordedTokens(bucket: TurnRecord): number | undefined {
  if (bucket.usageTokens !== undefined && bucket.usageTokens > 0) return bucket.usageTokens
  const spent = estimateTokens([bucket.prompt ?? '', ...bucket.steps.map((step) => step.text)].join(''))
  return spent === 0 ? undefined : spent
}

/** Wall-clock span of the recorded turn, used as a generous latency budget. */
function recordedLatency(bucket: TurnRecord): number | undefined {
  if (bucket.firstTime === undefined || bucket.lastTime === undefined) return undefined
  const span = bucket.lastTime - bucket.firstTime
  return span > 0 ? span : undefined
}

export type { EvalRedactionTargets }
