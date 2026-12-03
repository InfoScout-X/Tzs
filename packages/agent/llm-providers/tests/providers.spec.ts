// reuse-exempt: 自编回环 HTTP 协议样例，交叉验证请求字段和真实流的清理行为。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmRequest, LlmStreamChunk } from '@tzs/llm'
import {
  createLmStudioProvider, createMessagesProvider, createOllamaProvider, createOpenAICompatibleProvider,
} from '../src/index.ts'

const servers: Server[] = []
const apiKey = 'private-fixture-4c46db38'
const request: LlmRequest = {
  model: 'mock-openai-1', messages: [{ role: 'user', content: 'Hello' }],
  reasoningEffort: 'medium', tools: [{ name: 'lookup', parameters: { type: 'object' } }],
}

async function server(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<string> {
  const instance = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })
  servers.push(instance)
  await new Promise<void>(resolve => instance.listen(0, '127.0.0.1', resolve))
  const address = instance.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback port')
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(instance => new Promise<void>((resolve, reject) => {
    instance.close(error => error === undefined ? resolve() : reject(error))
    instance.closeAllConnections()
  })))
})

async function body(req: IncomingMessage): Promise<unknown> {
  let input = ''
  for await (const chunk of req.setEncoding('utf8')) input += chunk
  return JSON.parse(input) as unknown
}

function sse(res: ServerResponse, frames: readonly unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\r\n\r\n`)
  res.end('data: [DONE]\r\n\r\n')
}

const chatFrames = [
  { choices: [{ delta: { reasoning_content: 'plan' } }] },
  { choices: [{ delta: { content: '你好' } }] },
  { choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"x":' } },
    { index: 1, id: 'call_2', function: { name: 'lookup', arguments: '{"y":' } },
  ] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }, { index: 0, function: { arguments: '1}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  { choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } },
]

describe('HTTP provider adapters', () => {
  it('streams Chat completions and assembles interleaved calls and cache usage', async () => {
    let captured: unknown
    let authorization: string | undefined
    let path: string | undefined
    const baseUrl = await server(async (req, res) => {
      captured = await body(req)
      authorization = req.headers.authorization
      path = req.url
      sse(res, chatFrames)
    })
    const provider = createOpenAICompatibleProvider({ baseUrl: baseUrl + '/custom/v1/', apiKey })
    const result = await provider.complete(request)
    expect(path).toBe('/custom/v1/chat/completions')
    expect(authorization).toBe(`Bearer ${apiKey}`)
    expect(captured).toMatchObject({ stream: true, reasoning_effort: 'medium', stream_options: { include_usage: true } })
    expect(result).toMatchObject({
      text: '你好', reasoningText: 'plan', finishReason: 'tool-calls',
      usage: { inputTokens: 8, outputTokens: 4, cacheReadTokens: 3, totalPromptTokens: 11 },
      toolCalls: [
        { id: 'call_1', name: 'lookup', arguments: '{"x":1}' },
        { id: 'call_2', name: 'lookup', arguments: '{"y":2}' },
      ],
    })
  })

  it('maps Responses reasoning, function items and cache usage', async () => {
    let captured: unknown
    let path: string | undefined
    const baseUrl = await server(async (req, res) => {
      path = req.url
      captured = await body(req)
      sse(res, [
        { type: 'response.reasoning_summary_text.delta', delta: 'plan' },
        { type: 'response.output_text.delta', delta: 'answer' },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'lookup', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'item-1', delta: '{"x":' },
        { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'item-1', delta: '1}' },
        { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'lookup' } },
        { type: 'response.completed', response: { usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens: 4, output_tokens_details: { reasoning_tokens: 1 } } } },
      ])
    })
    const provider = createOpenAICompatibleProvider({ baseUrl, protocol: 'openai-responses' })
    const result = await provider.complete(request)
    expect(path).toBe('/responses')
    expect(captured).toMatchObject({
      reasoning: { effort: 'medium' },
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      tools: [{ type: 'function', name: 'lookup' }],
    })
    expect(result).toMatchObject({
      text: 'answer', reasoningText: 'plan', finishReason: 'tool-calls',
      usage: { inputTokens: 8, cacheReadTokens: 2, reasoningTokens: 1 },
      toolCalls: [{ id: 'call-1', name: 'lookup', arguments: '{"x":1}' }],
    })
  })

  it('streams Anthropic Messages with signed thinking, input JSON and disjoint cache usage', async () => {
    let captured: unknown
    let headers: IncomingMessage['headers'] = {}
    let path: string | undefined
    const baseUrl = await server(async (req, res) => {
      path = req.url
      headers = req.headers
      captured = await body(req)
      sse(res, [
        { type: 'message_start', message: { usage: { input_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 0 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } },
        { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call_1', name: 'lookup', input: {} } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '1}' } },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ])
    })
    const provider = createMessagesProvider({ baseUrl: baseUrl + '/v1', apiKey, adaptiveThinking: true })
    const result = await provider.complete({ ...request, model: 'mock-messages-1' })
    expect(path).toBe('/v1/messages')
    expect(headers).toMatchObject({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })
    expect(captured).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } })
    expect(result).toMatchObject({
      text: 'answer', reasoningText: 'plan',
      content: [{ type: 'reasoning', signature: 'opaque' }, { type: 'text' }, { type: 'tool-call' }],
      usage: { inputTokens: 8, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 2, totalPromptTokens: 14 },
      toolCalls: [{ id: 'call_1', name: 'lookup', arguments: '{"x":1}' }],
    })
  })

  it('discovers and streams Ollama over native endpoints with an explicit context size and default thinking', async () => {
    const calls: string[] = []
    let captured: unknown
    const baseUrl = await server(async (req, res) => {
      calls.push(`${req.method} ${req.url}`)
      if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'local-coder-7b' }] }))
      else if (req.url === '/api/show') {
        expect(await body(req)).toEqual({ model: 'local-coder-7b' })
        res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'mock.context_length': 8192 } }))
      } else {
        captured = await body(req)
        for (const frame of [
          { message: { thinking: 'plan', content: 'answer' } },
          { message: { tool_calls: [{ function: { name: 'lookup', arguments: { x: 1 } } }] } },
          { done: true, prompt_eval_count: 9, eval_count: 3 },
        ]) res.write(JSON.stringify(frame) + '\n')
        res.end()
      }
    })
    const provider = createOllamaProvider({ baseUrl, numCtx: 4096 })
    expect(await provider.refreshModels()).toMatchObject([
      { id: 'local-coder-7b', tools: true, contextWindow: 8192, realServingCeiling: 4096, reasoning: { supported: true } },
    ])
    const result = await provider.complete({ ...request, model: 'local-coder-7b', reasoningEffort: 'off' })
    expect(captured).toMatchObject({ stream: true, think: false, options: { num_ctx: 4096 } })
    const { reasoningEffort: _effort, ...defaultThinking } = request
    await provider.complete({ ...defaultThinking, model: 'local-coder-7b', metadata: { numCtx: 2048 } })
    expect(captured).toMatchObject({ options: { num_ctx: 2048 } })
    expect(captured).not.toHaveProperty('think')
    await provider.complete({
      ...defaultThinking, model: 'local-coder-7b', messages: [
        ...request.messages,
        { role: 'assistant', content: result.toolCalls },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_0', content: 'found' }] },
      ],
    })
    expect(captured).toMatchObject({
      messages: [
        { role: 'user' },
        { role: 'assistant', tool_calls: [{ function: { name: 'lookup', arguments: { x: 1 } } }] },
        { role: 'tool', tool_name: 'lookup', content: 'found' },
      ],
    })
    expect(calls).toEqual(['GET /api/tags', 'POST /api/show', 'POST /api/chat', 'POST /api/chat', 'POST /api/chat'])
    expect(result).toMatchObject({
      text: 'answer', reasoningText: 'plan', usage: { inputTokens: 9, outputTokens: 3 },
      toolCalls: [{ name: 'lookup', arguments: '{"x":1}' }],
    })
  })

  it('discovers loaded LM Studio capabilities and reuses Chat streaming', async () => {
    const calls: string[] = []
    const baseUrl = await server((req, res) => {
      calls.push(`${req.method} ${req.url}`)
      if (req.url === '/api/v1/models') {
        res.end(JSON.stringify({ models: [
          { key: 'local-coder-7b', loaded_instances: [{ id: 'local-coder-7b', config: { context_length: 4096 } }], max_context_length: 32768, capabilities: { trained_for_tool_use: true, vision: true, reasoning: true } },
          { key: 'local-unloaded', loaded_instances: [] },
        ] }))
      } else sse(res, chatFrames)
    })
    const provider = createLmStudioProvider({ baseUrl: baseUrl + '/v1' })
    const models = await provider.refreshModels()
    expect(models).toMatchObject([{
      id: 'local-coder-7b', tools: true, vision: true, reasoning: { supported: true },
      contextWindow: 32768, realServingCeiling: 4096,
    }])
    const result = await provider.complete({ ...request, model: 'local-coder-7b' })
    expect(result).toMatchObject({ text: '你好', reasoningText: 'plan', usage: { cacheReadTokens: 3 }, toolCalls: [{ name: 'lookup' }, { name: 'lookup' }] })
    expect(calls).toEqual(['GET /api/v1/models', 'POST /v1/chat/completions'])
  })

  it('reconstructs SSE across UTF-8, CRLF, and multiline event boundaries', async () => {
    const baseUrl = await server((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const frame = Buffer.from('data: {"choices":[\r\ndata: {"delta":{"content":"你"},"finish_reason":"stop"}]}\r\n\r\n')
      const split = frame.indexOf(Buffer.from('你')) + 1
      res.write(frame.subarray(0, split))
      setTimeout(() => {
        res.write(frame.subarray(split, frame.length - 1))
        setTimeout(() => res.end(frame.subarray(frame.length - 1)), 5)
      }, 5)
    })
    expect((await createOpenAICompatibleProvider({ baseUrl }).complete(request)).text).toBe('你')
  })

  it('fails when only usage and finish were received', async () => {
    const baseUrl = await server((_req, res) => sse(res, [
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10 } },
    ]))
    const chunks: LlmStreamChunk[] = []
    const consume = async () => {
      for await (const chunk of createOpenAICompatibleProvider({ baseUrl }).stream(request)) chunks.push(chunk)
    }
    await expect(consume()).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
    expect(chunks).toEqual([])
  })

  it('times out delayed Ollama headers and leaves an already-open body running', async () => {
    const baseUrl = await server(async (req, res) => {
      const incoming = await body(req) as { readonly model?: string }
      if (incoming.model === 'slow-headers') return
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.flushHeaders()
      setTimeout(() => res.end('{"message":{"content":"after deadline"},"done":true}\n'), 170)
    })
    const provider = createOllamaProvider({ baseUrl, responseHeaderTimeoutMs: 100 })
    await expect(provider.complete({ ...request, model: 'slow-headers' })).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect((await provider.complete(request)).text).toBe('after deadline')
  })

  it('redacts HTTP and mid-stream errors, including arbitrary echoed credentials', async () => {
    const baseUrl = await server((_req, res) => {
      res.writeHead(401).end(JSON.stringify({ error: { message: `Rejected ${apiKey}`, code: apiKey } }))
    })
    const auth = await createOpenAICompatibleProvider({ baseUrl, apiKey }).complete(request).catch((error: unknown) => error)
    expect(auth).toMatchObject({ code: 'AUTH', failure: { status: 401 } })
    expect(inspect(auth, { showHidden: true, depth: null })).not.toContain(apiKey)
    const localUrl = await server((_req, res) => {
      res.end(`{"message":{"content":"partial"}}\n${JSON.stringify({ error: apiKey })}\n`)
    })
    const stream = createOllamaProvider({ baseUrl: localUrl, apiKey }).stream(request)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ type: 'text-delta', text: 'partial' })
    const failure = await stream.next().catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'SERVER' })
    expect(inspect(failure, { showHidden: true, depth: null })).not.toContain(apiKey)
  })
})
