/**
 * T12 — R13 regression: providers registered through `registerAdapter` must
 * appear in the synchronous `listModels(filter)` catalog projection.
 *
 * Spec 19 §13 S16 / R13: `listProviders()` already merged adapter routes with
 * the canonical registry, but `listModels(filter)` read only the canonical
 * registry. An external plugin therefore showed up in `GET /llm/providers` and
 * never in `GET /llm/models`.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import {
  LlmAdapter,
  LlmService,
  type GenerateOptions,
  type LlmCompletionResult,
  type LlmModelInfo,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmResolvedModelInfo,
  type ModelDescriptor,
  type StreamChunk,
} from '../src/index.ts'

const PLUGIN_PROVIDER = 'plugin-provider'
const CANONICAL_PROVIDER = 'aaa-canonical'

const DECLARED: readonly LlmModelInfo[] = [
  { provider: PLUGIN_PROVIDER, id: 'plugin-alpha', name: 'Plugin Alpha', inputModalities: ['text', 'image'] },
  { provider: PLUGIN_PROVIDER, id: 'plugin-beta', name: 'Plugin Beta' },
  { provider: PLUGIN_PROVIDER, id: 'plugin-hidden', name: 'Plugin Hidden' },
]

/** A DSH-shaped adapter: only `listModels`/`resolveModel`, exactly like `PiAiAdapter`. */
class PluginAdapter extends LlmAdapter {
  constructor(private readonly declared: readonly LlmModelInfo[] = DECLARED) {
    super()
  }

  override providerInfo(provider: string): { readonly id: string; readonly name: string } {
    return { id: provider, name: 'Plugin Provider' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.declared.filter(model => model.provider === provider))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (!this.declared.some(entry => entry.id === model)) {
      return Promise.reject(new Error(`unknown model "${model}"`))
    }
    return Promise.resolve({
      provider,
      id: model,
      name: model === 'plugin-alpha' ? 'Plugin Alpha' : model,
      context: { contextWindow: 64_000 },
      defaultMaxTokens: 4_096,
    })
  }

  // `LlmAdapter.stream` speaks the wire vocabulary (`StreamChunk`), not the
  // plugin-facing `LlmStreamChunk`: an adapter that declares the latter is not
  // assignable to the base class.
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Warm-up never dispatches; this spec asserts catalog projection only.
  }
}

function descriptor(provider: string, id: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id,
    provider,
    displayName: `Canonical ${id}`,
    wire: 'openai-chat',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    vision: false,
    wireOverheadTokens: 0,
    reasoning: {
      supported: false,
      canDisable: true,
      efforts: ['off'],
      defaultEffort: 'off',
      dialect: 'none',
      alwaysThinkingFactor: 1,
    },
    caching: { mode: 'none', accounting: 'inclusive', perAccountIsolated: false },
    pricing: { kind: 'free', inputPerTokenUsd: null, outputPerTokenUsd: null },
    quirks: {
      disallowDeveloperRole: false,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
    ...extra,
  }
}

function canonicalAdapter(id: string, models: readonly ModelDescriptor[]): LlmProviderAdapter {
  const completion: LlmCompletionResult = {
    id: 'cmp_s13',
    model: models[0]?.id ?? 'fallback',
    provider: id,
    content: [{ type: 'text', text: 'canonical' }],
    text: 'canonical',
    toolCalls: [],
    finishReason: 'stop',
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalPromptTokens: 1,
      totalTokens: 2,
    },
  }
  return {
    id,
    displayName: `Canonical ${id}`,
    routes: [`${id}-route`],
    listModels: () => models,
    resolveModel: modelId => models.find(model => model.id === modelId),
    complete: async (_request: LlmRequest) => completion,
  }
}

/** Registration warms the catalog off the critical path; wait for it deterministically. */
async function waitForCatalog(llm: LlmService, provider: string, expected: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (llm.listModels({ provider, includeHidden: true }).length === expected) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`catalog for "${provider}" never warmed up (expected ${String(expected)} models)`)
}

async function boot(): Promise<{ ctx: Context; llm: LlmService; dispose: () => Promise<void> }> {
  const ctx = new Context()
  const fiber = await ctx.plugin(LlmService)
  return { ctx, llm: ctx.llm, dispose: async () => { await fiber.dispose() } }
}

describe('S16 R13 — listModels(filter) merges adapter-registered providers', () => {
  it('projects an adapter-registered provider into the synchronous catalog', async () => {
    const { llm, dispose } = await boot()
    try {
      llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)

      const listed = llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true })
      expect(listed.map(model => model.id)).toEqual(['plugin-alpha', 'plugin-beta', 'plugin-hidden'])

      // Descriptor fields the adapter declared live in the projection, not defaults.
      const alpha = listed.find(model => model.id === 'plugin-alpha')
      expect(alpha?.displayName).toBe('Plugin Alpha')
      expect(alpha?.contextWindow).toBe(64_000)
      expect(alpha?.maxOutputTokens).toBe(4_096)
      expect(alpha?.vision).toBe(true)
      expect(listed.find(model => model.id === 'plugin-beta')?.vision).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('filters hidden models unless includeHidden is requested while keeping external additions', async () => {
    const { llm, dispose } = await boot()
    try {
      llm.registerProvider(
        canonicalAdapter(CANONICAL_PROVIDER, [
          descriptor(CANONICAL_PROVIDER, 'canonical-visible'),
          descriptor(CANONICAL_PROVIDER, 'canonical-secret', { isHidden: true }),
        ]),
      )
      llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)

      const visible = llm.listModels()
      expect(visible.map(model => model.id)).not.toContain('canonical-secret')
      expect(visible.map(model => model.id)).toContain('canonical-visible')
      expect(visible.filter(model => model.provider === PLUGIN_PROVIDER)).toHaveLength(3)

      const all = llm.listModels({ includeHidden: true })
      expect(all.map(model => model.id)).toContain('canonical-secret')
      expect(all.find(model => model.id === 'canonical-secret')?.isHidden).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('keeps initial catalog empty when first warm-up fails without blocking canonical providers', async () => {
    const { llm, dispose } = await boot()
    try {
      llm.registerProvider(canonicalAdapter(CANONICAL_PROVIDER, [descriptor(CANONICAL_PROVIDER, 'canonical-alpha')]))
      class FailingAdapter extends PluginAdapter {
        override async listModels(): Promise<readonly LlmModelInfo[]> {
          throw new Error('simulated initial warm-up failure')
        }
      }
      expect(() => llm.registerAdapter([PLUGIN_PROVIDER], new FailingAdapter())).not.toThrow()
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true })).toEqual([])
      expect(llm.listModels({ provider: CANONICAL_PROVIDER }).map(model => model.id)).toEqual(['canonical-alpha'])
    } finally {
      await dispose()
    }
  })

  it('retains the last valid cached catalog when a subsequent refresh fails', async () => {
    const { llm, dispose } = await boot()
    try {
      let shouldFail = false
      class FlakyRefreshAdapter extends PluginAdapter {
        override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
          if (shouldFail) throw new Error('simulated refresh failure')
          return super.listModels(provider)
        }
      }
      llm.registerAdapter([PLUGIN_PROVIDER], new FlakyRefreshAdapter())
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)

      shouldFail = true
      const retained = await llm.refreshModels(PLUGIN_PROVIDER)
      expect(retained.map(model => model.id)).toEqual(['plugin-alpha', 'plugin-beta', 'plugin-hidden'])
      expect(llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true }).map(model => model.id)).toEqual([
        'plugin-alpha',
        'plugin-beta',
        'plugin-hidden',
      ])
    } finally {
      await dispose()
    }
  })

  it('rejects late warm-up writes after the adapter route has been released', async () => {
    const { llm, dispose } = await boot()
    try {
      let resolveList!: (models: readonly LlmModelInfo[]) => void
      class DeferredAdapter extends PluginAdapter {
        override listModels(): Promise<readonly LlmModelInfo[]> {
          return new Promise(resolve => {
            resolveList = resolve
          })
        }
      }
      const handle = llm.registerAdapter([PLUGIN_PROVIDER], new DeferredAdapter())
      await Promise.resolve()
      handle()

      resolveList(DECLARED)
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true })).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('refreshes an adapter-only catalog without a canonical registry entry', async () => {
    const { llm, dispose } = await boot()
    try {
      llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())

      // Canonical refresh would throw LLM_PROVIDER_NOT_FOUND for this provider.
      const refreshed = await llm.refreshModels(PLUGIN_PROVIDER)
      expect(refreshed.map(model => model.id)).toEqual(['plugin-alpha', 'plugin-beta', 'plugin-hidden'])
      expect(llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true })).toHaveLength(3)

      const all = await llm.refreshModels()
      expect(all.filter(model => model.provider === PLUGIN_PROVIDER)).toHaveLength(3)
    } finally {
      await dispose()
    }
  })

  it('orders the catalog by provider then model id and keeps both sides', async () => {
    const { llm, dispose } = await boot()
    try {
      llm.registerProvider(
        canonicalAdapter(CANONICAL_PROVIDER, [
          descriptor(CANONICAL_PROVIDER, 'canonical-zeta'),
          descriptor(CANONICAL_PROVIDER, 'canonical-alpha'),
        ]),
      )
      llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)

      const catalog = llm.listModels({ includeHidden: true })
      const providers = catalog.map(model => model.provider)
      expect(providers).toEqual([
        CANONICAL_PROVIDER,
        CANONICAL_PROVIDER,
        PLUGIN_PROVIDER,
        PLUGIN_PROVIDER,
        PLUGIN_PROVIDER,
      ])
      // R13 row 4: deterministic by provider, then model id.
      expect(catalog.filter(model => model.provider === CANONICAL_PROVIDER).map(model => model.id)).toEqual([
        'canonical-alpha',
        'canonical-zeta',
      ])
      expect(catalog.filter(model => model.provider === PLUGIN_PROVIDER).map(model => model.id)).toEqual([
        'plugin-alpha',
        'plugin-beta',
        'plugin-hidden',
      ])
      // `listProviders` sees both sides too.
      expect(llm.listProviders().map(provider => provider.id).sort()).toEqual([CANONICAL_PROVIDER, PLUGIN_PROVIDER])
    } finally {
      await dispose()
    }
  })

  it('lets an external source share a canonical provider id and fill only its own keys', async () => {
    const { llm, dispose } = await boot()
    try {
      const shared = 'shared-provider'
      llm.registerProvider(canonicalAdapter(shared, [
        descriptor(shared, 'zeta'),
        descriptor(shared, 'alpha'),
      ]))
      const external = new PluginAdapter([
        { provider: shared, id: 'delta', name: 'Delta' },
        { provider: shared, id: 'alpha', name: 'Alpha (external)' },
      ])
      llm.registerAdapter([shared], external)

      await waitForCatalog(llm, shared, 3)
      // Canonical wins the collision; the external-only key is filled in.
      const catalog = llm.listModels({ provider: shared, includeHidden: true })
      expect(catalog.map(model => model.id)).toEqual(['alpha', 'delta', 'zeta'])
      expect(catalog.find(model => model.id === 'alpha')?.displayName).toBe('Canonical alpha')

      // R13 row 2: the canonical provider's existence must not skip warm-up.
      const refreshed = await llm.refreshModels(shared)
      expect(refreshed.map(model => model.id)).toEqual(['alpha', 'delta', 'zeta'])

      // The canonical side still dispatches for the shared route.
      expect(llm.listProviders().filter(provider => provider.id === shared)).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  it('never emits llm/adapters-updated from the catalog warm-up', async () => {
    const { ctx, llm, dispose } = await boot()
    try {
      let adapterEvents = 0
      let modelEvents = 0
      ctx.on('llm/adapters-updated', () => { adapterEvents += 1 })
      ctx.on('llm/models-updated', () => { modelEvents += 1 })

      llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())
      expect(adapterEvents).toBe(1)
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)
      expect(adapterEvents).toBe(1)
      expect(modelEvents).toBeGreaterThanOrEqual(1)
    } finally {
      await dispose()
    }
  })

  it('drops a released adapter route from the catalog', async () => {
    const { llm, dispose } = await boot()
    try {
      const handle = llm.registerAdapter([PLUGIN_PROVIDER], new PluginAdapter())
      await waitForCatalog(llm, PLUGIN_PROVIDER, 3)
      handle()
      expect(llm.listModels({ provider: PLUGIN_PROVIDER, includeHidden: true })).toHaveLength(0)
      expect(llm.listModels()).toHaveLength(0)
    } finally {
      await dispose()
    }
  })

  it('marks which side of the merge published each descriptor', async () => {
    const { llm, dispose } = await boot()
    try {
      const shared = 'shared-provider'
      // Canonical descriptors built before the field existed carry no origin.
      llm.registerProvider(canonicalAdapter(shared, [
        descriptor(shared, 'alpha', { displayName: 'Canonical alpha' }),
        descriptor(shared, 'zeta'),
      ]))
      llm.registerAdapter([shared], new PluginAdapter([
        { provider: shared, id: 'alpha', name: 'Alpha (external)' },
        { provider: shared, id: 'delta', name: 'Delta' },
      ]))
      await waitForCatalog(llm, shared, 3)

      const catalog = llm.listModels({ provider: shared, includeHidden: true })
      expect(catalog.map(model => [model.id, model.origin, model.contested === true])).toEqual([
        ['alpha', 'canonical', true],
        ['delta', 'external', false],
        ['zeta', 'canonical', false],
      ])
      // Attribution must follow the winning side of the collision, not the id.
      expect(catalog.find(model => model.id === 'delta')?.displayName).toBe('Delta')
      expect(catalog.find(model => model.id === 'alpha')?.displayName).toBe('Canonical alpha')
    } finally {
      await dispose()
    }
  })
})
