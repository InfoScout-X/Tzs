// 复用形态: F5 | 来源: Execution-Engineering/cline-main/apps/examples/desktop-app/sidecar/local-runtimes/lmstudio.ts:79-97
import {
  baseUrl, bearer, createLocalChatProvider, HttpProviderAdapter, positiveInteger,
  type ByokProviderAdapter, type OllamaProviderOptions, type OpenAIProviderOptions, type ProviderModelConfig,
} from './adapter.ts'
import { objects, record } from './errors.ts'
import { requestHttp } from './http.ts'
import { chatMessages } from './messages.ts'
import { text } from './streams.ts'

export function createOllamaProvider(options: OllamaProviderOptions = {}): ByokProviderAdapter {
  const url = baseUrl(options.baseUrl ?? 'http://127.0.0.1:11434')
  const contextLimit = positiveInteger(options.numCtx)
  const headers = { 'content-type': 'application/json', ...bearer(options.apiKey) }
  return new HttpProviderAdapter({
    id: 'ollama', displayName: 'Ollama', protocol: 'ollama', local: true,
    baseUrl: url, endpoint: '/api/chat', options, headers,
    ...(contextLimit === undefined ? {} : { contextLimit }),
    body: (request, model) => {
      const numCtx = positiveInteger(request.metadata?.numCtx) ?? contextLimit ?? positiveInteger(model.contextWindow)
      const effort = request.reasoningEffort
      const think = options.think ?? (effort === undefined ? undefined : effort !== 'off')
      const tools = request.toolChoice === 'none' ? undefined : request.tools?.map(tool => ({
        type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
      return {
        model: request.model, messages: chatMessages(request, true), stream: true, think, tools,
        options: {
          num_ctx: numCtx, num_predict: request.maxOutputTokens,
          temperature: request.temperature, top_p: request.topP, stop: request.stopSequences,
        },
      }
    },
  }, async () => {
    const response = await requestHttp(url + '/api/tags', headers, undefined, undefined, options.responseHeaderTimeoutMs ?? 120_000)
    const tags = objects(record(await response.json()).models)
    return Promise.all(tags.flatMap(tag => {
      const id = text(tag.model) || text(tag.name)
      if (!id) return []
      return [(async (): Promise<ProviderModelConfig> => {
        const detail = await requestHttp(url + '/api/show', headers, { model: id }, undefined, options.responseHeaderTimeoutMs ?? 120_000)
        const show = record(await detail.json())
        const capabilities = Array.isArray(show.capabilities) ? show.capabilities as unknown[] : []
        const info = record(show.model_info)
        const contextWindow = positiveInteger(show.num_ctx)
          ?? Object.entries(info).find(([key, value]) => key.endsWith('.context_length') && positiveInteger(value) !== undefined)?.[1]
        const context = positiveInteger(contextWindow)
        return {
          id, tools: capabilities.includes('tools'), vision: capabilities.includes('vision'),
          reasoning: capabilities.includes('thinking') || capabilities.includes('reasoning'),
          ...(context === undefined ? {} : { contextWindow: context }),
        }
      })()]
    }))
  })
}

export function createLmStudioProvider(options: OpenAIProviderOptions = {}): ByokProviderAdapter {
  const url = baseUrl(options.baseUrl ?? 'http://127.0.0.1:1234/v1').replace(/\/v1$/, '')
  const headers = bearer(options.apiKey)
  return createLocalChatProvider({ ...options, baseUrl: url + '/v1' }, async () => {
    const response = await requestHttp(url + '/api/v1/models', headers, undefined, undefined, options.responseHeaderTimeoutMs)
    return objects(record(await response.json()).models).flatMap(model => {
      const instances = objects(model.loaded_instances)
      const id = text(model.key) || text(model.id)
      if (!id || instances.length === 0 || model.type === 'embedding') return []
      const capabilities = record(model.capabilities)
      const maxContext = positiveInteger(model.max_context_length)
      const activeContext = positiveInteger(record(instances[0]?.config).context_length)
      const contextWindow = maxContext ?? activeContext
      return [{
        id, displayName: text(model.display_name) || id,
        tools: capabilities.trained_for_tool_use === true || capabilities.tools === true,
        vision: capabilities.vision === true, reasoning: capabilities.reasoning === true,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(activeContext === undefined ? {} : { realServingCeiling: activeContext }),
      }]
    })
  })
}
