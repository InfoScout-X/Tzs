// reuse-exempt: Desktop provider registration binds the Wave 1 router to Host settings and model streams.
import { ApiError } from '@tzs/contracts'

import { parseFailoverSettings, type FailoverSettings, type V03ManagementPort } from '@tzs/api'
import type { LlmContentPart, LlmProviderAdapter, LlmRequest, LlmService, LlmToolCallPart } from '@tzs/llm'
import { ByokFailoverRouter, ProviderRoutingError, type FailoverCandidate, type ProviderRoute } from '@tzs/llm-failover'
import { ProviderError, type ByokProviderAdapter } from '@tzs/llm-providers'
import type { AgentRunStore } from '@tzs/worker-runtime'

const SETTINGS_KEY = 'llm.byok.failover'

const DEFAULTS: FailoverSettings = { autoFailoverEnabled: false, failoverChain: [] }

export interface ByokRuntime extends NonNullable<V03ManagementPort['llm']> {
  takeFailure(sessionId: string): { readonly code: string; readonly manualCandidates: readonly ProviderRoute[] } | undefined
  register(adapter: ByokProviderAdapter): () => void
  dispose(): void
}

export function mountByokRuntime(
  llm: LlmService, providers: readonly ByokProviderAdapter[], store?: AgentRunStore,
): ByokRuntime {
  const adapters = new Map<string, ByokProviderAdapter>()
  const unregisterAdapters = new Map<string, () => void>()
  const persisted = store?.getSetting<unknown>(SETTINGS_KEY)
  let active = persisted === undefined ? DEFAULTS : parseFailoverSettings(persisted)
  const healthRouters = new Map<string, ByokFailoverRouter>()
  const failures = new Map<string, { readonly code: string; readonly manualCandidates: readonly ProviderRoute[] }>()

  function candidates(settings: FailoverSettings): FailoverCandidate[] {
    return settings.failoverChain.flatMap(({ provider, modelId }) => {
      const adapter = adapters.get(provider)
      return adapter === undefined ? [] : [{ adapter, modelId }]
    })
  }

  let chain = candidates(active)
  const newRouter = (routes: readonly FailoverCandidate[]) =>
    new ByokFailoverRouter({
      chain: routes, autoFailoverEnabled: active.autoFailoverEnabled,
      isActive: adapter => adapters.get(adapter.id) === adapter,
    })
  let router = newRouter(chain)

  function matchingRouter(adapter: ByokProviderAdapter, modelId: string): ByokFailoverRouter {
    if (chain.some(route => route.adapter === adapter && route.modelId === modelId)) return router
    const key = JSON.stringify([adapter.id, modelId])
    let scoped = healthRouters.get(key)
    if (scoped === undefined) {
      scoped = newRouter([{ adapter, modelId }, ...chain])
      healthRouters.set(key, scoped)
    }
    return scoped
  }

  async function* stream(
    adapter: ByokProviderAdapter, request: LlmRequest, signal?: AbortSignal, onDecision?: (route: ProviderRoute) => void,
  ) {
    const sessionId = request.metadata?.['sessionId']
    if (typeof sessionId === 'string') failures.delete(sessionId)
    try {
      yield* matchingRouter(adapter, request.model).stream(request, {
        selected: { providerId: adapter.id, modelId: request.model },
        ...(signal === undefined ? {} : { signal }),
        ...(onDecision === undefined ? {} : { onDecision }),
      })
    } catch (error) {
      if (error instanceof ProviderRoutingError && typeof sessionId === 'string') {
        if (failures.size >= 256) failures.delete(failures.keys().next().value ?? '')
        failures.set(sessionId, { code: error.code, manualCandidates: error.manualCandidates })
      }
      throw error
    }
  }

  const rebuildRouter = () => {
    chain = candidates(active)
    router = newRouter(chain)
    healthRouters.clear()
  }

  function register(adapter: ByokProviderAdapter): () => void {
    if (adapters.has(adapter.id)) throw new Error('LLM provider is already registered')
    const routed: LlmProviderAdapter = {
      id: adapter.id,
      displayName: adapter.displayName,
      routes: adapter.routes,
      listModels: () => adapter.listModels(),
      resolveModel: model => adapter.resolveModel(model),
      refreshModels: () => adapter.refreshModels(),
      stream: (request, signal) => stream(adapter, request, signal),
      async complete(request, signal) {
        const content: LlmContentPart[] = []
        const toolCalls: LlmToolCallPart[] = []
        let text = ''
        let reasoningText = ''
        let selected: ProviderRoute = { providerId: adapter.id, modelId: request.model }
        for await (const chunk of stream(adapter, request, signal, route => { selected = route })) {
          const previous = content.at(-1)
          if (chunk.type === 'text-delta') {
            text += chunk.text
            if (previous?.type === 'text') content[content.length - 1] = { type: 'text', text: previous.text + chunk.text }
            else content.push({ type: 'text', text: chunk.text })
          } else if (chunk.type === 'reasoning-delta') {
            reasoningText += chunk.text
            const signature = chunk.signature ?? (previous?.type === 'reasoning' ? previous.signature : undefined)
            const part: LlmContentPart = {
              type: 'reasoning', text: (previous?.type === 'reasoning' ? previous.text : '') + chunk.text,
              originProvider: selected.providerId, originModel: selected.modelId,
              ...(signature === undefined ? {} : { signature, signed: true }),
            }
            if (previous?.type === 'reasoning') content[content.length - 1] = part
            else content.push(part)
          } else if (chunk.type === 'tool-call') {
            content.push(chunk)
            toolCalls.push(chunk)
          } else if (chunk.type === 'finish' && chunk.usage !== undefined) {
            return {
              text, content, toolCalls, provider: selected.providerId, model: selected.modelId,
              ...(reasoningText === '' ? {} : { reasoningText }), finishReason: chunk.finishReason, usage: chunk.usage,
            }
          }
        }
        throw ProviderError.normalize(undefined, 'STREAM_CLOSED')
      },
    }
    const unregister = llm.registerProvider(routed)
    const dispose = () => {
      if (unregisterAdapters.get(adapter.id) !== dispose) return
      unregister()
      unregisterAdapters.delete(adapter.id)
      adapters.delete(adapter.id)
      rebuildRouter()
    }
    adapters.set(adapter.id, adapter)
    unregisterAdapters.set(adapter.id, dispose)
    rebuildRouter()
    return dispose
  }
  try {
    for (const adapter of providers) register(adapter)
  } catch (error) {
    for (const unregister of unregisterAdapters.values()) unregister()
    throw error
  }

  function snapshot() {
    const results = new Map(router.getHealthSnapshot().map(entry => [JSON.stringify([entry.providerId, entry.modelId]), entry]))
    for (const scoped of healthRouters.values()) {
      for (const entry of scoped.getHealthSnapshot()) {
        const key = JSON.stringify([entry.providerId, entry.modelId])
        const previous = results.get(key)
        if (previous === undefined || entry.status === 'disabled'
          || (previous.status !== 'disabled' && (entry.cooldownUntil ?? '') > (previous.cooldownUntil ?? ''))) results.set(key, entry)
      }
    }
    return [...results.values()]
  }

  return {
    settings: () => structuredClone(active),
    async configure(settings) {
      const next = parseFailoverSettings(settings)
      for (const route of next.failoverChain) {
        if (adapters.get(route.provider)?.resolveModel(route.modelId) === undefined) {
          throw new ApiError('invalid-params', 'Failover chain contains an unavailable provider or model', { field: 'failoverChain' })
        }
      }
      store?.setSetting(SETTINGS_KEY, next)
      const nextChain = candidates(next)
      const changed = JSON.stringify(active.failoverChain) !== JSON.stringify(next.failoverChain)
      active = next
      if (changed) {
        chain = nextChain
        router = newRouter(chain)
        healthRouters.clear()
      } else {
        router.autoFailoverEnabled = next.autoFailoverEnabled
        for (const scoped of healthRouters.values()) scoped.autoFailoverEnabled = next.autoFailoverEnabled
      }
      return structuredClone(active)
    },
    health: snapshot,
    async probe(provider) {
      if (!adapters.has(provider)) throw new ApiError('not-found', 'Local model provider is unavailable')
      try {
        const models = await llm.refreshModels(provider)
        return { provider, models }
      } catch {
        throw new ApiError('provider-unavailable', 'Local model server probe failed')
      }
    },
    takeFailure(sessionId) {
      const failure = failures.get(sessionId)
      failures.delete(sessionId)
      return failure
    },
    register,
    dispose() { for (const unregister of unregisterAdapters.values()) unregister() },
  }
}
