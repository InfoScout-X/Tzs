/**
 * D5 fixture: an external Host plugin that registers LLM routes through `ctx.llm`.
 *
 * It deliberately uses a provider id no built-in package owns, so the management API
 * can only observe it if it reads the same LlmService the plugin host hands to plugins.
 */
export const name = 'd5-catalog-probe'
export const inject = ['llm']

const PROVIDER = 'd5-probe'
const MODELS = [
  { provider: PROVIDER, id: 'd5-probe-alpha', name: 'D5 Probe Alpha', inputModalities: ['text'] },
  { provider: PROVIDER, id: 'd5-probe-beta', name: 'D5 Probe Beta', inputModalities: ['text', 'image'] },
]

const adapter = {
  providerInfo(provider) {
    return { id: provider, name: 'D5 Probe' }
  },
  // `prepareRoutes` reads the retry policy off the adapter while it commits the route.
  providerRetryPolicy() {
    return undefined
  },
  async listModels(provider) {
    return MODELS.filter(entry => entry.provider === provider)
  },
  async resolveModel(provider, model) {
    const found = MODELS.find(entry => entry.id === model)
    if (found === undefined) throw new Error(`unknown model "${model}"`)
    return {
      provider,
      id: model,
      name: found.name,
      inputModalities: found.inputModalities,
      context: { contextWindow: 32_000 },
      defaultMaxTokens: 2_048,
    }
  },
  async *stream() {
    // Never dispatched: the probe only asserts catalog projection.
  },
  async complete() {
    throw new Error('d5 fixture cannot complete')
  },
}

export function apply(ctx) {
  const release = ctx.llm.registerAdapter([PROVIDER], adapter)
  ctx.effect(() => release)
}
