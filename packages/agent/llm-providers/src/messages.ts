// 复用形态: F5 | 来源: prompt-engineering/ai-main/packages/openai/src/chat/convert-to-openai-chat-messages.ts:16
import type { LlmContentPart, LlmImagePart, LlmRequest } from '@tzs/llm'
import { ProviderError, record } from './errors.ts'

export function parts(content: string | readonly LlmContentPart[]): readonly LlmContentPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

function imageUrl(part: LlmImagePart): string {
  if (part.data !== undefined) return `data:${part.mimeType};base64,${part.data}`
  if (part.url !== undefined) return part.url
  throw ProviderError.normalize(undefined, 'UNSUPPORTED_CONTENT')
}

function parseArguments(value: string): Record<string, unknown> {
  return record(JSON.parse(value || '{}') as unknown)
}

export function toolName(choice: LlmRequest['toolChoice']): string | undefined {
  if (choice === undefined || typeof choice === 'string') return undefined
  return 'name' in choice ? choice.name : choice.function.name
}

export function chatMessages(request: LlmRequest, local = false): unknown[] {
  const messages: unknown[] = []
  const toolNames = new Map<string, string>()
  for (const message of request.messages) {
    const content: unknown[] = []
    const images: string[] = []
    const calls: unknown[] = []
    let text = ''
    let thinking = ''
    let emittedResult = false
    for (const part of parts(message.content)) {
      switch (part.type) {
        case 'text':
          text += part.text
          content.push({ type: 'text', text: part.text })
          break
        case 'image':
          if (local) {
            if (part.data === undefined) throw ProviderError.normalize(undefined, 'UNSUPPORTED_CONTENT')
            images.push(part.data)
          } else content.push({ type: 'image_url', image_url: { url: imageUrl(part) } })
          break
        case 'reasoning':
          if (part.originProvider === undefined) thinking += part.text
          break
        case 'tool-call':
          if (local) toolNames.set(part.id, part.name)
          calls.push({
            ...(local ? {} : { id: part.id, type: 'function' }),
            function: { name: part.name, arguments: local ? parseArguments(part.arguments) : part.arguments },
          })
          break
        case 'tool-result':
          messages.push({
            role: 'tool',
            ...(local ? { tool_name: part.name ?? toolNames.get(part.toolCallId) } : { tool_call_id: part.toolCallId }),
            content: resultText(part.content),
          })
          emittedResult = true
          break
      }
    }
    if (emittedResult && content.length === 0 && images.length === 0 && calls.length === 0) continue
    messages.push({
      role: local && message.role === 'developer' ? 'system' : message.role,
      content: !local && content.some(item => record(item).type === 'image_url') ? content : text,
      ...(images.length ? { images } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
      ...(thinking && local ? { thinking } : {}),
      ...(message.role !== 'tool' ? {} : local ? { tool_name: message.name ?? toolNames.get(message.toolCallId ?? '') } : { tool_call_id: message.toolCallId }),
    })
  }
  return messages
}

function resultText(content: string | readonly LlmContentPart[]): string {
  return parts(content).flatMap(part => {
    if (part.type === 'image') throw ProviderError.normalize(undefined, 'UNSUPPORTED_CONTENT')
    return part.type === 'text' ? [part.text] : []
  }).join('')
}

export function responsesInput(request: LlmRequest): unknown[] {
  const input: unknown[] = []
  for (const message of request.messages) {
    const content: unknown[] = []
    const flush = () => {
      if (content.length === 0) return
      input.push({ role: message.role === 'tool' ? 'user' : message.role, content: content.splice(0) })
    }
    for (const part of parts(message.content)) {
      switch (part.type) {
        case 'text':
          if (message.role === 'tool' && message.toolCallId !== undefined) {
            input.push({ type: 'function_call_output', call_id: message.toolCallId, output: part.text })
          } else content.push({ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: part.text })
          break
        case 'image':
          content.push({ type: 'input_image', image_url: imageUrl(part), detail: 'auto' })
          break
        case 'tool-call':
          flush()
          input.push({ type: 'function_call', call_id: part.id, name: part.name, arguments: part.arguments })
          break
        case 'tool-result':
          flush()
          input.push({ type: 'function_call_output', call_id: part.toolCallId, output: resultText(part.content) })
          break
      }
    }
    flush()
  }
  return input
}

function messagesContent(content: string | readonly LlmContentPart[]): unknown[] {
  return parts(content).flatMap((part): unknown[] => {
    switch (part.type) {
      case 'text':
        return part.text === '' ? [] : [{
          type: 'text', text: part.text,
          ...(part.cacheControl === undefined ? {} : { cache_control: { type: part.cacheControl } }),
        }]
      case 'image':
        return [{
          type: 'image', source: part.data !== undefined
            ? { type: 'base64', media_type: part.mimeType, data: part.data }
            : { type: 'url', url: imageUrl(part) },
        }]
      case 'reasoning':
        return part.signature === undefined ? [] : [{ type: 'thinking', thinking: part.text, signature: part.signature }]
      case 'tool-call':
        return [{ type: 'tool_use', id: part.id, name: part.name, input: parseArguments(part.arguments) }]
      case 'tool-result':
        return [{
          type: 'tool_result', tool_use_id: part.toolCallId, content: messagesContent(part.content), is_error: part.isError,
        }]
    }
  })
}

export function messagesBody(request: LlmRequest, maxTokens: number, adaptiveThinking: boolean): unknown {
  const system: unknown[] = []
  const messages: { role: string; content: unknown[] }[] = []
  for (const message of request.messages) {
    const content = messagesContent(message.content)
    if (message.role === 'system' || message.role === 'developer') {
      system.push(...content)
      continue
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks = message.role === 'tool' && message.toolCallId !== undefined
      && !content.some(block => record(block).type === 'tool_result')
      ? [{ type: 'tool_result', tool_use_id: message.toolCallId, content }] : content
    const previous = messages.at(-1)
    if (previous?.role === role) previous.content.push(...blocks)
    else if (blocks.length) messages.push({ role, content: blocks })
  }
  const effort = request.reasoningEffort
  if (effort !== undefined && effort !== 'off' && !adaptiveThinking && maxTokens <= 1024) {
    throw ProviderError.normalize(undefined, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const thinking = effort === undefined ? undefined : effort === 'off' ? { type: 'disabled' }
    : adaptiveThinking ? { type: 'adaptive' }
    : { type: 'enabled', budget_tokens: Math.max(1024, Math.min(maxTokens - 1, effort === 'low' || effort === 'minimal' ? 1024 : effort === 'medium' ? 4096 : 8192)) }
  const name = toolName(request.toolChoice)
  const toolChoice = name !== undefined ? { type: 'tool', name }
    : request.toolChoice === 'required' ? { type: 'any' }
    : request.toolChoice === 'auto' ? { type: 'auto' } : undefined
  const tools = request.toolChoice === 'none' ? undefined : request.tools?.map(tool => ({
    name: tool.name, description: tool.description, input_schema: tool.parameters, strict: tool.strict,
  }))
  return {
    model: request.model, stream: true, max_tokens: maxTokens, messages, system,
    stop_sequences: request.stopSequences,
    temperature: thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? undefined : request.temperature,
    top_p: thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? undefined : request.topP, thinking,
    ...(thinking?.type === 'adaptive' && effort !== undefined ? {
      output_config: { effort: effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'max' : effort },
    } : {}),
    ...(tools?.length ? { tools, tool_choice: toolChoice } : {}),
  }
}
