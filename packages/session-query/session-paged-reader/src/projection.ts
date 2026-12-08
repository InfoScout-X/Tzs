// 复用形态: F4 | 来源: dsh-synapse-main/session-bodies.js:42 (MIT)
// sync-upstream: no
import { PAGED_SESSION_BUDGET, type PagedSessionIndexEntry, type PagedSessionMessage } from '@tzs/contracts'
import { asRecord, boundedString, copyPreview, detachSlicedString, isSequence, jsonBytes } from './values.ts'

const maxProcessEntries = 12
const maxProcessBytes = 65_536
const { maxMessageBytes, maxTextBytes, maxToolFieldBytes } = PAGED_SESSION_BUDGET
const toolPartOverhead = jsonBytes({ kind: 'tool', toolName: '' }) - 2
const argsOverhead = 8 // ,"args":
const resultOverhead = 10 // ,"result":
const textPartOverhead = jsonBytes({ kind: 'text', text: '' }) - 2

type TextPart = Extract<PagedSessionMessage['parts'][number], { kind: 'text' }>
type ToolPart = Extract<PagedSessionMessage['parts'][number], { kind: 'tool' }>
type TextDraft = TextPart & { readonly bytes: number }

interface ToolDraft {
  readonly part: ToolPart
  readonly bytes: number
  readonly callId?: string
}

export interface MessageDraft {
  readonly entry: PagedSessionIndexEntry
  readonly parts: readonly (TextDraft | ToolDraft)[]
  truncated: boolean
}

type EventBody =
  | {
      readonly kind: 'user/message' | 'assistant/message'
      readonly content: readonly unknown[]
      readonly turn: unknown
      readonly step: unknown
    }
  | { readonly kind: 'tool/call'; readonly name: unknown; readonly args: unknown }
  | { readonly kind: 'tool/result'; readonly name: unknown; readonly result: unknown }

export interface SessionRow {
  readonly entry: PagedSessionIndexEntry
  readonly body: EventBody
}

function firstText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const candidate of value as readonly unknown[]) {
      const part = asRecord(candidate)
      if (part?.type === 'text' && typeof part.text === 'string' && part.text !== '') return part.text
    }
  }
  return ''
}

/** Project only conversation rows. Headers and operational journal records remain out of the index. */
export function projectSessionRow(event: unknown, includeInternal: boolean): SessionRow | undefined {
  const row = asRecord(event)
  if (row === undefined || !isSequence(row.seq)) return undefined
  const data = asRecord(row.data)
  const message = asRecord(data?.message)
  let body: EventBody
  let preview: string
  switch (row.type) {
    case 'user/message':
    case 'assistant/message': {
      const source = asRecord(data?.source)?.kind
      if (row.type === 'user/message' && !includeInternal && (source === 'skill-catalog' || source === 'runtime-context')) return undefined
      const input = row.type === 'user/message' ? data?.content : message?.content
      const content = typeof input === 'string' ? [{ type: 'text', text: input }] : Array.isArray(input) ? input : []
      body = { kind: row.type, content, turn: data?.turn, step: data?.step }
      preview = firstText(content)
      break
    }
    case 'tool/call':
      body = { kind: row.type, name: data?.name, args: data?.arguments }
      preview = typeof data?.name === 'string' ? data.name : ''
      break
    case 'tool/result':
      body = { kind: row.type, name: message?.toolName ?? data?.name, result: message?.content }
      preview = firstText(message?.content)
      break
    default: return undefined
  }
  const parent = row.parentSeq ?? data?.parentSeq
  const parentSeq = isSequence(parent) && parent < row.seq ? parent : undefined
  return {
    entry: { seq: row.seq, kind: detachSlicedString(body.kind), preview: copyPreview(preview),
      ...(parentSeq === undefined ? {} : { parentSeq }) },
    body,
  }
}

/** Only retained call IDs are copied into the page's temporary result lookup. */
function ownCallId(value: unknown, turn: unknown, step: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return undefined
  const prefix = isSequence(turn) && isSequence(step) ? `${turn}:${step}:` : '?:?:'
  return prefix + detachSlicedString(value)
}

function projectTool(name: unknown, args: unknown): {
  readonly tool: ToolDraft; readonly truncated: boolean
} {
  const label = boundedString(typeof name === 'string' ? name : 'tool', maxToolFieldBytes)
  const argument = typeof args === 'string' ? boundedString(args, maxToolFieldBytes) : undefined
  return {
    tool: {
      part: { kind: 'tool', toolName: label.value, ...(argument === undefined ? {} : { args: argument.value }) },
      bytes: toolPartOverhead + label.bytes + (argument === undefined ? 0 : argsOverhead + argument.bytes),
    },
    truncated: label.truncated || argument?.truncated === true,
  }
}

function resultText(value: unknown): ReturnType<typeof boundedString> {
  if (typeof value === 'string') return boundedString(value, maxToolFieldBytes)
  const parts: string[] = []
  let remaining: number = maxToolFieldBytes
  for (const block of Array.isArray(value) ? value as readonly unknown[] : []) {
    const part = asRecord(block)
    if (part?.type !== 'text' || typeof part.text !== 'string' || part.text === '') continue
    if (part.text.length > remaining) {
      parts.push(part.text.slice(0, remaining + 1))
      break
    }
    parts.push(part.text)
    remaining -= part.text.length + 1
    if (remaining < 0) remaining = 0
  }
  return boundedString(parts.join('\n'), maxToolFieldBytes)
}

export function collectToolResult(
  event: unknown, wanted: ReadonlySet<string>, results: Map<string, ReturnType<typeof boundedString>>,
): void {
  const row = asRecord(event)
  if (row?.type !== 'tool/result') return
  const data = asRecord(row.data)
  const message = asRecord(data?.message)
  const callId = ownCallId(message?.toolCallId ?? asRecord(message?.source)?.callId, data?.turn, data?.step)
  if (callId !== undefined && wanted.has(callId) && !results.has(callId)) {
    results.set(callId, resultText(message?.content))
  }
}

/** Collect at most one message budget of text and one bounded list of tool calls. */
export function draftMessage(row: SessionRow, wanted: Set<string>): MessageDraft {
  const parts: (TextDraft | ToolDraft)[] = []
  const draft = { entry: row.entry, parts, truncated: false }
  const body = row.body
  if (body.kind === 'tool/call' || body.kind === 'tool/result') {
    const { tool, truncated } = projectTool(body.name, body.kind === 'tool/call' ? body.args : undefined)
    const result = body.kind === 'tool/result' ? resultText(body.result) : undefined
    parts.push(result === undefined ? tool : { part: { ...tool.part, result: result.value }, bytes: tool.bytes + resultOverhead + result.bytes })
    draft.truncated = truncated || result?.truncated === true
    return draft
  }

  let textBytes: number = maxMessageBytes
  let toolCount = 0
  for (const block of body.content) {
    const part = asRecord(block)
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (textBytes < 2) {
        draft.truncated = true
        continue
      }
      const bounded = boundedString(part.text, Math.min(textBytes, maxTextBytes))
      const piece = { kind: 'text' as const, text: bounded.value, bytes: bounded.bytes }
      textBytes -= textPartOverhead + piece.bytes + 1
      parts.push(piece)
      draft.truncated ||= bounded.truncated
    } else if (part?.type === 'tool-call') {
      if (toolCount === maxProcessEntries) {
        draft.truncated = true
        continue
      }
      const { tool, truncated } = projectTool(part.name, part.arguments)
      const callId = ownCallId(part.id, body.turn, body.step)
      toolCount += 1
      parts.push(callId === undefined ? tool : { ...tool, callId })
      if (callId !== undefined) wanted.add(callId)
      draft.truncated ||= truncated || (typeof part.id === 'string' && callId === undefined)
    }
  }
  return draft
}

/** Fast path: size a borrowed text prefix without retaining rejected lookahead. */
export function finishSingleTextIfFits(row: SessionRow, byteLimit: number,
  fits: (bytes: number) => boolean): { message: PagedSessionMessage; bytes: number } | false | undefined {
  const body = row.body
  if (body.kind !== 'user/message' && body.kind !== 'assistant/message') return undefined
  if (body.content.length !== 1) return undefined
  const part = asRecord(body.content[0])
  if (part?.type !== 'text' || typeof part.text !== 'string') return undefined
  const message = { ...row.entry, parts: [], truncated: false }
  const headerBytes = jsonBytes(message)
  const remaining = Math.min(maxMessageBytes, byteLimit) - headerBytes - textPartOverhead
  if (remaining < 2) {
    const bytes = headerBytes - 1
    return fits(bytes) ? { message: { ...message, truncated: true }, bytes } : false
  }
  const borrowed = boundedString(part.text, Math.min(remaining, maxTextBytes), true)
  const bytes = headerBytes + textPartOverhead + borrowed.bytes - Number(borrowed.truncated)
  if (!fits(bytes)) return false
  return { message: { ...message, parts: [{ kind: 'text', text: detachSlicedString(borrowed.value) }],
    truncated: borrowed.truncated }, bytes }
}
/** Bound the process list first, then leave the remaining message budget to text. */
export function finishMessage(
  draft: MessageDraft, results: ReadonlyMap<string, ReturnType<typeof boundedString>>,
  byteLimit: number = maxMessageBytes,
): { message: PagedSessionMessage; bytes: number } {
  let truncated = draft.truncated
  let processBytes = 2
  const tools = new Map<ToolDraft, ToolPart>()
  for (const tool of draft.parts) {
    if (!('part' in tool)) continue
    const result = tool.callId === undefined ? undefined : results.get(tool.callId)
    const part = result === undefined ? tool.part : { ...tool.part, result: result.value }
    const bytes = tool.bytes + (result === undefined ? 0 : resultOverhead + result.bytes) + Number(tools.size !== 0)
    if (processBytes + bytes > maxProcessBytes) {
      truncated = true
      break
    }
    tools.set(tool, part)
    processBytes += bytes
    truncated ||= result?.truncated === true
  }
  const message = { ...draft.entry, parts: [], truncated: false }
  // The empty array framing already appears in the header; only wire parts
  // and their separators are added. The true flag is one byte shorter.
  let bytes = jsonBytes(message) + processBytes - 2
  let remaining = Math.min(maxMessageBytes, byteLimit) - bytes
  const parts: PagedSessionMessage['parts'][number][] = []
  let textCount = 0
  for (const part of draft.parts) {
    if ('part' in part) {
      const tool = tools.get(part)
      if (tool !== undefined) parts.push(tool)
      continue
    }
    const overhead = textPartOverhead + Number(tools.size + textCount !== 0)
    if (remaining < overhead + 2) {
      truncated = true
      continue
    }
    const limit = Math.min(remaining - overhead, maxTextBytes)
    const bounded = part.bytes <= limit ? { value: part.text, bytes: part.bytes, truncated: false }
      : boundedString(part.text, limit, true)
    parts.push({ kind: 'text', text: bounded.value })
    textCount += 1
    const partBytes = overhead + bounded.bytes
    remaining -= partBytes
    bytes += partBytes
    truncated ||= bounded.truncated
  }
  return { message: { ...message, parts, truncated }, bytes: bytes - Number(truncated) }
}
