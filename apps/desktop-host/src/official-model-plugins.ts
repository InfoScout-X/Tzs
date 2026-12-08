// reuse-exempt: Composes the shipped provider plugins and their enable/disable lifecycle.
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { PluginSummaryView } from '@tzs/api'
import { ApiError, type OsSealBackend, type OsSealPolicyMode } from '@tzs/contracts'
import type { Context } from '@tzs/cordis'
import type { ByokProviderAdapter } from '@tzs/llm-providers'
import { createProviderAdapters as createByok, parseProviderSettings as parseByok, providerPlugin as byok } from '@tzs/llm-provider-byok'
import { createProviderAdapters as createLmStudio, parseProviderSettings as parseLmStudio, providerPlugin as lmStudio } from '@tzs/llm-provider-lm-studio'
import { createProviderAdapters as createOllama, parseProviderSettings as parseOllama, providerPlugin as ollama } from '@tzs/llm-provider-ollama'
import { providerPlugin as workbuddy, WORKBUDDY_PROVIDER_CN, WORKBUDDY_PROVIDER_GLOBAL } from '@tzs/llm-workbuddy'
import { ALL_OUR_FREE_MODEL_ROUTES, providerPlugin as freeModel } from '@tzs/llm-our-free-model'
import type { AgentRunStore } from '@tzs/worker-runtime'
import type { ByokRuntime } from './byok-runtime.ts'

const STORE_KEY = 'llm.official-model-plugins'
type PluginPreference = boolean | 'uninstalled'

export const officialModelSettings = [
  { settingsNs: ollama.settingsNs, parseProviderSettings: parseOllama },
  { settingsNs: lmStudio.settingsNs, parseProviderSettings: parseLmStudio },
  { settingsNs: byok.settingsNs, parseProviderSettings: parseByok },
] as const

interface OfficialPlugin {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly hasClientUi?: boolean
  readonly activate: () => Promise<() => void | Promise<void>>
  readonly prepare?: (settings?: unknown) => Promise<readonly ByokProviderAdapter[]>
  readonly defaultBaseUrl?: string
  readonly providers?: readonly string[]
}

interface LivePlugin {
  readonly dispose: () => void | Promise<void>
  readonly adapters?: readonly ByokProviderAdapter[]
}

interface ManifestInfo { readonly version: string; readonly description: string }

function readManifest(id: string): ManifestInfo | undefined {
  // Never search mutable Profile state or an environment override for executable plugins.
  // Packaged launches require the colocated distribution manifest; checkout launches use
  // the package's source manifest (including when the ordinary Host lib/ runs).
  const packaged = basename(import.meta.dirname) === 'primary-runtime'
  const directory = packaged
    ? join(import.meta.dirname, 'model-plugins', id)
    : resolve(import.meta.dirname, '../../../packages/agent', id)
  const file = join(directory, '.tzs-plugin', 'plugin.json')
  if (!existsSync(file) || (packaged && !existsSync(join(directory, 'lib', 'index.js')))) return undefined
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  if ((manifest['name'] !== id && manifest['name'] !== '@tzs/' + id)
    || typeof manifest['version'] !== 'string' || typeof manifest['description'] !== 'string') {
    return undefined
  }
  return { version: manifest['version'], description: manifest['description'] }
}

export async function createOfficialModelPlugins(options: {
  readonly ctx: Context
  readonly byok: ByokRuntime
  readonly stateDir: string
  readonly llmRootDir: string
  readonly sealer: OsSealBackend
  readonly sealPolicyMode: OsSealPolicyMode
  readonly store?: AgentRunStore
  readonly readSettings?: (ns: string) => Promise<unknown>
  readonly skipProtocolPlugins?: boolean
}) {
  const { ctx } = options
  const wb = workbuddy.activate(options)
  const ofm = await freeModel.activate(options)
  const active = new Map<string, LivePlugin>()
  const failures = new Set<string>()
  const saved = options.store?.getSetting<Record<string, PluginPreference>>(STORE_KEY)
  const enabled = new Map(Object.entries(saved !== null && typeof saved === 'object' ? saved : {}))
  let externalProviders = new Set<string>()
  const knownProviders = new Map<string, readonly string[]>()
  let closed = false
  let queue: Promise<void> = Promise.resolve()

  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run)
    queue = next.then(() => {}, () => {})
    return next
  }

  const cordis = (plugin: typeof wb.plugin | typeof ofm.plugin) => async () => {
    const fiber = ctx.plugin(plugin)
    try { await fiber } catch (error) {
      await fiber.dispose()
      throw error
    }
    return () => fiber.dispose()
  }

  const mountAdapters = (plugin: OfficialPlugin, adapters: readonly ByokProviderAdapter[]): LivePlugin => {
    const cleanups: Array<() => void> = []
    try {
      for (const adapter of adapters) {
        if (ctx.llm.listProviders().some(row => row.id === adapter.id)) {
          throw new ApiError('conflict', 'Model provider identifier is already in use')
        }
        cleanups.push(options.byok.register(adapter))
      }
      cleanups.push(ctx.llm.registerConfigurableProviders([{
        provider: plugin.id, displayName: plugin.name, settingsNs: plugin.id, settingsPath: [],
      }]))
      if (plugin.defaultBaseUrl !== undefined && plugin.prepare !== undefined) {
        const prepare = plugin.prepare
        const defaultBaseUrl = plugin.defaultBaseUrl
        cleanups.push(ctx.llm.registerModelDiscovery(plugin.id, async (request, signal) => {
          signal?.throwIfAborted()
          const saved = await options.readSettings?.(plugin.id)
          const savedUrl = typeof saved === 'object' && saved !== null && 'baseUrl' in saved && typeof saved.baseUrl === 'string'
            ? saved.baseUrl : defaultBaseUrl
          const normalize = (url: string) => url.trim().replace(/\/+$/u, '')
          const isSaved = request.baseURL === undefined || normalize(request.baseURL) === normalize(savedUrl)
          // Probing the saved endpoint refreshes the live model picker. A draft
          // endpoint can be tested without mutating the active adapter or its catalog.
          const running = active.get(plugin.id)
          const info = isSaved && running?.adapters === adapters
            ? await Promise.all(adapters.map(adapter => ctx.llm.refreshModels(adapter.id)))
            : await Promise.all((await prepare({ baseUrl: request.baseURL ?? savedUrl })).map(adapter => adapter.refreshModels()))
          signal?.throwIfAborted()
          return info.flatMap(rows => rows.map(row => ({
            id: row.id, name: row.displayName, contextWindow: row.contextWindow,
          })))
        }))
      }
    } catch (error) {
      for (const remove of cleanups.reverse()) remove()
      throw error
    }
    return { adapters, dispose: () => { for (const remove of cleanups.reverse()) remove() } }
  }

  function protocol(
    metadata: { readonly settingsNs: string; readonly displayName: string; readonly defaultBaseUrl?: string },
    factory: typeof createOllama,
  ): OfficialPlugin {
    const prepare = async (settings?: unknown) => await factory({
      credentials: ctx.credentials,
      stateDir: options.stateDir,
      settings: settings ?? await options.readSettings?.(metadata.settingsNs),
    })
    return {
      id: metadata.settingsNs, name: metadata.displayName, version: '', description: '', hasClientUi: true,
      prepare, ...(metadata.defaultBaseUrl === undefined ? {} : { defaultBaseUrl: metadata.defaultBaseUrl }),
      activate: async () => () => {},
    }
  }

  const definitions = [
    ...(options.skipProtocolPlugins ? [] : [
      protocol(ollama, createOllama), protocol(lmStudio, createLmStudio), protocol(byok, createByok),
    ]),
    {
      id: workbuddy.settingsNs, name: 'WorkBuddy', version: '', description: '',
      activate: cordis(wb.plugin), providers: [WORKBUDDY_PROVIDER_CN, WORKBUDDY_PROVIDER_GLOBAL],
    },
    {
      id: freeModel.settingsNs, name: 'Our Free Model', version: '', description: '',
      activate: cordis(ofm.plugin), providers: ALL_OUR_FREE_MODEL_ROUTES,
    },
  ].flatMap<OfficialPlugin>(plugin => {
    let manifest: ManifestInfo | undefined
    try { manifest = readManifest(plugin.id) } catch { /* invalid distribution manifest */ }
    return manifest === undefined ? [] : [{ ...plugin, ...manifest }]
  })

  const shadowed = (id: string) => knownProviders.get(id)?.some(provider => externalProviders.has(provider)) === true
  for (const plugin of definitions) knownProviders.set(plugin.id, plugin.providers ?? [plugin.id])
  const wanted = (id: string) => enabled.get(id) !== false && enabled.get(id) !== 'uninstalled' && !shadowed(id)
  const summary = (plugin: OfficialPlugin): PluginSummaryView => ({
    id: plugin.id, name: plugin.name, version: plugin.version, description: plugin.description,
    kind: 'bundled', enabled: wanted(plugin.id), hasClientUi: plugin.hasClientUi === true,
    installed: enabled.get(plugin.id) !== 'uninstalled',
    ...(plugin.prepare === undefined ? {} : { settingsNamespace: plugin.id }),
    hasHostEntry: true, hostLoaded: active.has(plugin.id),
    state: active.has(plugin.id) ? 'active' : shadowed(plugin.id) && enabled.get(plugin.id) !== 'uninstalled'
      ? 'external-active' : failures.has(plugin.id) ? 'failed' : 'disabled',
  })

  async function disable(plugin: OfficialPlugin): Promise<void> {
    const running = active.get(plugin.id)
    if (running === undefined) return
    await running.dispose()
    active.delete(plugin.id)
  }

  async function enable(plugin: OfficialPlugin): Promise<void> {
    if (active.has(plugin.id) || shadowed(plugin.id)) return
    try {
      const adapters = await plugin.prepare?.()
      if (adapters !== undefined) {
        knownProviders.set(plugin.id, adapters.map(adapter => adapter.id))
        if (shadowed(plugin.id)) return
      }
      const running = adapters === undefined
        ? { dispose: await plugin.activate() }
        : mountAdapters(plugin, adapters)
      active.set(plugin.id, running)
      failures.delete(plugin.id)
    } catch {
      failures.add(plugin.id)
      throw new ApiError('provider-unavailable', 'Model plugin could not be enabled', { plugin: plugin.id })
    }
  }

  for (const plugin of definitions) {
    if (wanted(plugin.id)) {
      // A single broken plugin must not take down the model registry or the desktop.
      try { await enable(plugin) } catch { /* the catalog carries its failed state */ }
    }
  }

  return {
    workbuddy: wb,
    freeModel: ofm,
    list: (): readonly PluginSummaryView[] => definitions.map(summary),
    isActive: (id: string) => active.has(id),
    setEnabled: (id: string, next: boolean) => serialized(async () => {
      if (closed) throw new ApiError('provider-unavailable', 'Model plugins are shut down')
      const plugin = definitions.find(item => item.id === id)
      if (plugin === undefined) throw new ApiError('not-found', 'Model plugin not found')
      if (next) await enable(plugin)
      else {
        await disable(plugin)
        failures.delete(id)
      }
      enabled.set(id, next)
      options.store?.setSetting(STORE_KEY, Object.fromEntries(enabled))
      return summary(plugin)
    }),
    remove: (id: string) => serialized(async () => {
      if (closed) throw new ApiError('provider-unavailable', 'Model plugins are shut down')
      const plugin = definitions.find(item => item.id === id)
      if (plugin === undefined) throw new ApiError('not-found', 'Model plugin not found')
      await disable(plugin)
      failures.delete(id)
      enabled.set(id, 'uninstalled')
      options.store?.setSetting(STORE_KEY, Object.fromEntries(enabled))
      return summary(plugin)
    }),
    onCatalogChanged: (callback: () => void) => ctx.llm.onCatalogChanged(callback),
    reconcileExternalProviders: () => serialized(async () => {
      if (closed) return
      const previous = externalProviders
      externalProviders = new Set(ctx.llm.listExternalAdapterProviders())
      for (const plugin of definitions) {
        const wasShadowed = knownProviders.get(plugin.id)?.some(provider => previous.has(provider)) === true
        if (shadowed(plugin.id)) await disable(plugin)
        else if (wasShadowed && wanted(plugin.id)) {
          // A reinstall can fail independently; don't roll back the user's successful external action.
          try { await enable(plugin) } catch { /* reflected in the bundled row */ }
        }
      }
    }),
    reconfigure: (ns: string, settings?: unknown) => serialized(async () => {
      if (closed) return
      const plugin = definitions.find(item => item.id === ns)
      if (plugin?.prepare === undefined || enabled.get(ns) === false || enabled.get(ns) === 'uninstalled') return
      let prepared: readonly ByokProviderAdapter[]
      try { prepared = await plugin.prepare(settings) } catch {
        throw new ApiError('invalid-params', 'Model plugin settings are invalid', { plugin: ns })
      }
      const previous = active.get(ns)
      const previousProviders = knownProviders.get(ns) ?? []
      knownProviders.set(ns, prepared.map(adapter => adapter.id))
      if (shadowed(ns)) { await disable(plugin); return }
      // Protocol mounts dispose synchronously; there is no async gap or extra request
      // between the removal of the old catalog and the registration of the new one.
      try {
        if (previous !== undefined) void previous.dispose()
        active.set(ns, mountAdapters(plugin, prepared))
        failures.delete(ns)
      } catch {
        knownProviders.set(ns, previousProviders)
        if (previous?.adapters !== undefined) active.set(ns, mountAdapters(plugin, previous.adapters))
        else active.delete(ns)
        throw new ApiError('conflict', 'Model provider identifier is already in use', { plugin: ns })
      }
    }),
    dispose: () => serialized(async () => {
      closed = true
      for (const plugin of definitions.toReversed()) await disable(plugin)
    }),
  }
}
