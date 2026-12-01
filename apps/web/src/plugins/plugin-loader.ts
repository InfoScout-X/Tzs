/**
 * Runtime loader & Cordis lifecycle manager for external DSH-compatible plugin
 * browser bundles (`/modules/<pluginId>/client.js`).
 */

import type { Context } from '@tzs/cordis'
import { waitForClientPluginActive, type ClientModuleLoaderFacade } from '@tzs/client-web'
import type { PluginSummary } from '../api/host-client.ts'

export interface ClientPluginRuntimeHandle {
  readonly pluginId: string
  readonly moduleId: string
  readonly generation: string | undefined
  readonly dispose: () => void
}

export interface ClientPluginLoadState {
  readonly activeIds: ReadonlySet<string>
  readonly errors: Readonly<Record<string, string>>
}

function getLoader(): ClientModuleLoaderFacade | undefined {
  const g = globalThis as {
    __TZS_MODULE_LOADER__?: ClientModuleLoaderFacade
    __ModuleLoader__?: ClientModuleLoaderFacade
  }
  return g.__TZS_MODULE_LOADER__ ?? g.__ModuleLoader__
}

type ReportClientStatus = (pluginId: string, ok: boolean, error?: string, generation?: string) => Promise<unknown> | void

function injectScriptTag(url: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.setAttribute('data-tzs-plugin-script', url)
    const abort = (): void => { cleanup(); reject(signal.reason) }
    const cleanup = (): void => {
      signal.removeEventListener('abort', abort)
      script.onload = null
      script.onerror = null
      script.remove()
    }
    script.onload = () => { cleanup(); resolve() }
    script.onerror = () => { cleanup(); reject(new Error(`Failed to load client plugin bundle: ${url}`)) }
    signal.addEventListener('abort', abort, { once: true })
    document.head.appendChild(script)
  })
}

export class ExternalClientPluginManager {
  private readonly handles = new Map<string, ClientPluginRuntimeHandle>()
  private readonly errors = new Map<string, string>()
  private readonly pending = new Map<string, { generation: string | undefined; abort: AbortController; done: Promise<void> }>()
  private scripts = Promise.resolve()

  getState(): ClientPluginLoadState {
    const errRecord: Record<string, string> = {}
    for (const [k, v] of this.errors.entries()) {
      errRecord[k] = v
    }
    return {
      activeIds: new Set(this.handles.keys()),
      errors: errRecord,
    }
  }

  /** Synchronize mounted Cordis client plugins with the currently enabled host plugins. */
  async sync(
    ctx: Context,
    origin: string,
    plugins: readonly PluginSummary[],
    onClientStatus?: ReportClientStatus,
  ): Promise<ClientPluginLoadState> {
    const loader = getLoader()
    if (loader === undefined) return this.getState()

    const desired = new Map<string, PluginSummary>()
    for (const plugin of plugins) {
      if (plugin.enabled && plugin.hasClientUi && plugin.clientUrl
        && (plugin.state === undefined || plugin.state === 'active' || plugin.state === 'client_mounting')) {
        desired.set(plugin.id, plugin)
      }
    }

    for (const [pluginId, attempt] of this.pending) {
      if (!desired.has(pluginId) || desired.get(pluginId)?.generation !== attempt.generation) {
        attempt.abort.abort()
        this.pending.delete(pluginId)
      }
    }
    for (const [pluginId, handle] of this.handles) {
      if (!desired.has(pluginId) || desired.get(pluginId)?.generation !== handle.generation) {
        handle.dispose()
        this.handles.delete(pluginId)
      }
    }

    const mounting: Promise<void>[] = []
    for (const [pluginId, plugin] of desired.entries()) {
      if (this.handles.has(pluginId)) continue
      const current = this.pending.get(pluginId)
      if (current !== undefined) {
        mounting.push(current.done)
        continue
      }
      const abort = new AbortController()
      const done = this.mount(ctx, origin, plugin, loader, abort.signal, onClientStatus).finally(() => {
        if (this.pending.get(pluginId)?.abort === abort) this.pending.delete(pluginId)
      })
      this.pending.set(pluginId, { generation: plugin.generation, abort, done })
      mounting.push(done)
    }
    await Promise.all(mounting)
    return this.getState()
  }

  private async mount(
    ctx: Context,
    origin: string,
    plugin: PluginSummary,
    loader: ClientModuleLoaderFacade,
    lifetime: AbortSignal,
    report: ReportClientStatus | undefined,
  ): Promise<void> {
    const { id: pluginId, generation } = plugin
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)])
    const script = this.scripts.then(async () => {
      const beforeIds = new Set(loader.loadedIds())
      const url = new URL(plugin.clientUrl!, origin).href
      await injectScriptTag(url, signal)
      const afterIds = loader.loadedIds()
      const newlyRegistered = afterIds.filter((id) => !beforeIds.has(id))
      return newlyRegistered.at(-1) ?? [plugin.name, pluginId, `dsh-${pluginId}`].find(id => afterIds.includes(id)) ?? pluginId
    })
    this.scripts = script.then(() => {}, () => {})
    let fork: ReturnType<Context['plugin']> | undefined
    try {
      const moduleId = await script
      signal.throwIfAborted()
      const exported = loader.require(moduleId)
      fork = ctx.plugin(exported as unknown as Parameters<Context['plugin']>[0])
      await waitForClientPluginActive(ctx, fork, signal)
      await report?.(pluginId, true, undefined, generation)
      signal.throwIfAborted()
      const mounted = fork
      this.handles.set(pluginId, { pluginId, moduleId, generation, dispose: () => { void Promise.resolve(mounted.dispose()).catch(() => {}) } })
      this.errors.delete(pluginId)
    } catch (error) {
      await Promise.resolve(fork?.dispose()).catch(() => {})
      if (!lifetime.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        this.errors.set(pluginId, message)
        await Promise.resolve(report?.(pluginId, false, message, generation)).catch(() => {})
      }
    }
  }

  disposeAll(): void {
    for (const { abort } of this.pending.values()) abort.abort()
    this.pending.clear()
    for (const handle of this.handles.values()) {
      try {
        handle.dispose()
      } catch {
        /* ignore */
      }
    }
    this.handles.clear()
    this.errors.clear()
  }
}
