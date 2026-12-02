// 复用形态: F5 | 来源: prompt-engineering/ai-main/packages/openai/src/responses/openai-responses-language-model.ts:2939-2949
import type { LlmFinishReason, LlmStreamChunk, LlmToolCallPart, RawTokenUsage } from '@tzs/llm'
import { ProviderError, objects, record } from './errors.ts'

export type StreamProtocol = 'openai-chat' | 'openai-responses' | 'messages-v1' | 'ollama'

export function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function reason(value: unknown): LlmFinishReason {
  switch (value) {
    case 'tool_calls': case 'tool_use': case 'function_call': return 'tool-calls'
    case 'length': case 'max_tokens': case 'max_output_tokens': return 'length'
    case 'content_filter': case 'refusal': return 'content-filter'
    case 'stop': case 'stop_sequence': case 'end_turn': return 'stop'
    default: return 'unknown'
  }
}

function streamError(value: unknown): never {
  const error = record(value)
  const type = error.type ?? error.code
  const status = error.status ?? (
    type === 'overloaded_error' ? 529
      : type === 'rate_limit_error' || type === 'rate_limit_exceeded' ? 429
        : type === 'authentication_error' ? 401 : undefined
  )
  throw ProviderError.normalize({
    ...error, status, message: typeof value === 'string' ? value : error.message, body: error,
  }, typeof value === 'string' ? 'SERVER' : undefined)
}

interface PendingTool {
  id: string
  name: string
  args: string
}

export class StreamOutput {
  usage: RawTokenUsage | undefined
  finish: LlmFinishReason | undefined
  private readonly calls = new Map<unknown, PendingTool>()
  private readonly completed = new Set<unknown>()
  private toolOutput = false
  private messagesFinish: LlmFinishReason | undefined
  private readonly finishedTools = new Set<string>()

  constructor(private readonly protocol: StreamProtocol) {}

  private addTool(index: unknown, id: unknown, name: unknown, args: unknown): void {
    if (this.completed.has(index)) return
    const call = this.calls.get(index) ?? { id: '', name: '', args: '' }
    if (text(id)) call.id = text(id)
    if (text(name)) call.name = text(name)
    call.args += text(args)
    this.calls.set(index, call)
  }

  private takeTool(index: unknown, finalArgs?: unknown): LlmToolCallPart | undefined {
    const call = this.calls.get(index)
    if (call === undefined) return undefined
    this.calls.delete(index)
    this.completed.add(index)
    if (!call.id || !call.name) throw ProviderError.normalize(undefined, 'MALFORMED_RESPONSE')
    if (this.finishedTools.has(call.id)) return undefined
    this.finishedTools.add(call.id)
    this.toolOutput = true
    return { type: 'tool-call', id: call.id, name: call.name, arguments: text(finalArgs) || call.args || '{}' }
  }

  *finishTools(): Generator<LlmStreamChunk> {
    for (const index of this.calls.keys()) {
      const call = this.takeTool(index)
      if (call !== undefined) yield call
    }
    if (this.finish === 'stop' && this.toolOutput) this.finish = 'tool-calls'
  }

  *read(frame: Record<string, unknown>): Generator<LlmStreamChunk> {
    if (frame.error !== undefined && frame.error !== null) streamError(frame.error)
    switch (this.protocol) {
      case 'openai-chat': yield* this.chat(frame); break
      case 'openai-responses': yield* this.responses(frame); break
      case 'messages-v1': yield* this.messages(frame); break
      case 'ollama': yield* this.ollama(frame); break
    }
  }

  private *chat(frame: Record<string, unknown>): Generator<LlmStreamChunk> {
    if (frame.type === 'sse-done') {
      this.finish ??= 'stop'
      return
    }
    if (frame.usage && typeof frame.usage === 'object') this.usage = record(frame.usage) as RawTokenUsage
    const choice = objects(frame.choices)[0]
    if (choice === undefined) return
    const delta = record(choice.delta)
    const content = text(delta.content) || text(delta.refusal)
    const thinking = text(delta.reasoning_content) || text(delta.reasoning)
    if (thinking) yield { type: 'reasoning-delta', text: thinking }
    if (content) yield { type: 'text-delta', text: content }
    for (const call of objects(delta.tool_calls)) {
      const fn = record(call.function)
      this.addTool(call.index ?? 0, call.id, fn.name, fn.arguments)
    }
    if (typeof choice.finish_reason === 'string') {
      this.finish = reason(choice.finish_reason)
      yield* this.finishTools()
    }
  }

  private *responses(frame: Record<string, unknown>): Generator<LlmStreamChunk> {
    const item = record(frame.item)
    const index = frame.output_index ?? frame.item_id ?? item.id
    switch (frame.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (text(frame.delta)) yield { type: 'text-delta', text: text(frame.delta) }
        break
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        if (text(frame.delta)) yield { type: 'reasoning-delta', text: text(frame.delta) }
        break
      case 'response.output_item.added':
        if (item.type === 'function_call') this.addTool(index, item.call_id, item.name, item.arguments)
        break
      case 'response.function_call_arguments.delta':
        this.addTool(index, undefined, undefined, frame.delta)
        break
      case 'response.function_call_arguments.done': {
        const call = this.calls.get(index)
        if (call !== undefined && typeof frame.arguments === 'string') call.args = frame.arguments
        break
      }
      case 'response.output_item.done': {
        if (item.type !== 'function_call') break
        this.addTool(index, item.call_id, item.name, undefined)
        const call = this.takeTool(index, item.arguments)
        if (call !== undefined) yield call
        break
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = record(frame.response)
        const usage = record(response.usage)
        if (response.usage) {
          this.usage = {
            ...usage,
            prompt_tokens_details: record(usage.input_tokens_details),
            completion_tokens_details: record(usage.output_tokens_details),
          } as RawTokenUsage
        }
        this.finish = frame.type === 'response.completed' ? 'stop' : reason(record(response.incomplete_details).reason)
        break
      }
      case 'response.failed': streamError(record(frame.response).error)
      case 'error': streamError(frame)
    }
  }

  private *messages(frame: Record<string, unknown>): Generator<LlmStreamChunk> {
    const block = record(frame.content_block)
    const delta = record(frame.delta)
    const index = frame.index
    switch (frame.type) {
      case 'message_start':
        this.usage = record(record(frame.message).usage) as RawTokenUsage
        break
      case 'content_block_start':
        if (block.type === 'tool_use') {
          const initial = Object.keys(record(block.input)).length > 0 ? JSON.stringify(block.input) : ''
          this.addTool(index, block.id, block.name, initial)
        }
        if (block.type === 'text' && text(block.text)) yield { type: 'text-delta', text: text(block.text) }
        if (block.type === 'thinking' && text(block.thinking)) yield { type: 'reasoning-delta', text: text(block.thinking) }
        break
      case 'content_block_delta':
        if (delta.type === 'text_delta' && text(delta.text)) yield { type: 'text-delta', text: text(delta.text) }
        if (delta.type === 'thinking_delta' && text(delta.thinking)) yield { type: 'reasoning-delta', text: text(delta.thinking) }
        if (delta.type === 'signature_delta' && text(delta.signature)) {
          yield { type: 'reasoning-delta', text: '', signature: text(delta.signature) }
        }
        if (delta.type === 'input_json_delta') this.addTool(index, undefined, undefined, delta.partial_json)
        break
      case 'content_block_stop': {
        const call = this.takeTool(index)
        if (call !== undefined) yield call
        break
      }
      case 'message_delta':
        this.usage = { ...this.usage, ...record(frame.usage) }
        if (typeof delta.stop_reason === 'string') this.messagesFinish = reason(delta.stop_reason)
        break
      case 'message_stop':
        this.finish = this.messagesFinish ?? 'stop'
        break
      case 'error':
        streamError(frame)
    }
  }

  private *ollama(frame: Record<string, unknown>): Generator<LlmStreamChunk> {
    const message = record(frame.message)
    const thinking = text(message.thinking)
    const content = text(message.content)
    if (thinking) yield { type: 'reasoning-delta', text: thinking }
    if (content) yield { type: 'text-delta', text: content }
    let position = this.finishedTools.size
    for (const call of objects(message.tool_calls)) {
      const fn = record(call.function)
      const index = position++
      const id = text(call.id) || `call_${index}`
      const name = text(fn.name)
      if (!name) throw ProviderError.normalize(undefined, 'MALFORMED_RESPONSE')
      this.finishedTools.add(id)
      this.toolOutput = true
      yield { type: 'tool-call', id, name, arguments: JSON.stringify(fn.arguments ?? {}) }
    }
    if (frame.done === true) {
      this.finish = reason(frame.done_reason ?? 'stop')
      this.usage = { input_tokens: frame.prompt_eval_count as number, output_tokens: frame.eval_count as number }
    }
  }
}
