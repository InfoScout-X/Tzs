/**
 * Tzs Web Client Boot Kernel & DSH-compatible Platform Module Seeder.
 *
 * Exposes the exact frozen platform module table (`PLATFORM_MODULES`) expected by
 * both built-in UI packages and third-party DSH client plugin bundles
 * (`client.js` / `client.browser.js`), ensuring a single shared React 18 instance,
 * a single Cordis runtime, and live `ui-slots` / `ui-primitives` / `ui-dockkit`
 * namespaces inside `window.__ModuleLoader__`.
 * @module @tzs/client-web
 */

import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@tzs/cordis'
import { FiberState, Service, type Context, type Fiber } from '@tzs/cordis'
import * as Zod from 'zod'
import * as ReactVirtual from '@tanstack/react-virtual'
import * as ClientStore from '@tzs/client-store'
import * as UiSlots from '@tzs/client-ui-slots'
import { SlotCore } from '@tzs/client-ui-slots'
import type { StoredEntry } from '@tzs/client-ui-slots'
import * as UiPrimitives from '@tzs/client-ui-primitives'
import * as UiDockkit from '@tzs/client-ui-dockkit'
import * as ClientLocale from '@tzs/client-locale/client'
import * as ClientUiTheme from '@tzs/client-ui-theme/client'
import * as ClientModules from '@tzs/client-modules/client'
import * as ClientConnection from '@tzs/client-connection/client'
import * as TypertProtocol from '@tzs/typert-protocol'
import { installClientCompatAliases, resolveClientDshAlias } from './compat-aliases.ts'
import { PLATFORM_MODULES, type PlatformModule } from './platform.ts'

export { DSH_CLIENT_MODULE_ALIASES, installClientCompatAliases, resolveClientDshAlias } from './compat-aliases.ts'
export { PLATFORM_MODULES, type PlatformModule } from './platform.ts'

declare module '@tzs/cordis' {
  interface Context {
    slots: TzsSlotService
  }
}

/**
 * Lightweight Cordis `slots` service over DSH's pure {@link SlotCore}.
 * Supports both built-in Tzs UI slices and external DSH plugin bundles that
 * call `ctx.slots.register(...)` (`settings.section`, `sidebar.*`, `main`, etc.).
 */
export class TzsSlotService extends Service {
  readonly core = new SlotCore()
  private readonly openEntries = new Map<string, Array<{
    readonly id: string
    readonly label: string | (() => string) | undefined
    readonly order: number
    readonly component: unknown
    readonly options: Record<string, unknown>
  }>>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private version = 0

  constructor(ctx: Context) {
    super(ctx, 'slots')
  }

  /** Register a slot entry; accepts both declared SlotCore slots and open plugin slots. */
  register(
    options: Record<string, unknown> & { readonly name: string },
    component: unknown,
  ): () => void {
    const slotName = options.name
    const id = typeof options['id'] === 'string' ? options['id'] : `${slotName}:${String(++this.version)}`
    const order = typeof options['order'] === 'number' ? options['order'] : 0
    const rawLabel = options['label']
    const label = typeof rawLabel === 'string' || typeof rawLabel === 'function'
      ? (rawLabel as string | (() => string))
      : undefined
    const list = this.openEntries.get(slotName) ?? []
    const record = { id, label, order, component, options }
    list.push(record)
    list.sort((a, b) => a.order - b.order)
    this.openEntries.set(slotName, list)
    this.notify(slotName)

    const dispose = (): void => {
      const current = this.openEntries.get(slotName)
      if (current === undefined) return
      const idx = current.indexOf(record)
      if (idx !== -1) {
        current.splice(idx, 1)
        this.notify(slotName)
      }
    }
    this.ctx.effect(() => dispose)
    return dispose
  }

  /** Return all entries registered under a slot key, ordered by ascending `order`. */
  listEntries(slotName: string): readonly {
    readonly id: string
    readonly label: string | (() => string) | undefined
    readonly order: number
    readonly component: unknown
    readonly options: Record<string, unknown>
  }[] {
    return this.openEntries.get(slotName) ?? []
  }

  /** Expose SlotCore declared entries for low-level introspection. */
  coreEntries(slotName: string): readonly StoredEntry[] {
    return this.core.entries(slotName)
  }

  /** Subscribe to changes on a slot key. */
  subscribe(slotName: string, listener: () => void): () => void {
    let set = this.listeners.get(slotName)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(slotName, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  }

  /** DSH compatibility alias: executes `factory()`, registers any returned disposer on this fiber, and returns it. */
  inject(_slotName: string, factory: () => (() => void) | void): () => void {
    const cleanup = factory()
    if (typeof cleanup === 'function') {
      this.ctx.effect(() => cleanup)
      return cleanup
    }
    return () => {}
  }

  private notify(slotName: string): void {
    this.version += 1
    const set = this.listeners.get(slotName)
    if (set === undefined) return
    for (const fn of [...set]) fn()
  }
}

/**
 * The `locale` service lives in `@tzs/client-locale` so that external DSH client
 * packages and the built-in shell share one dictionary registry and one
 * revision. Only the browser face is reachable here: the package root is the
 * Host registration, so `LOCALE_IDS` and the other settings constants stay behind.
 */
export { FALLBACK_LOCALE, LocaleRuntime } from '@tzs/client-locale/client'
export type { LocaleSnapshot } from '@tzs/client-locale/client'
export type { LocaleFace } from '@tzs/client-ui-slots'

/**
 * Plugin form of the locale runtime: `ctx.plugin(TzsLocaleService)` installs the
 * runtime and publishes it as the `locale` service.
 *
 * `LocaleRuntime` is a plain class, not a Cordis `Service`, so constructing it
 * alone provides nothing. Shells that install the full locale plugin get the
 * service from that plugin's `apply`; this entry exists so a bare loader
 * composition (external plugin bundles mounting into slots) can offer the same
 * service without the settings and remote faces the full plugin injects.
 */
export class TzsLocaleService {
  static readonly name = 'tzs-locale-runtime'

  constructor(ctx: Context) {
    ctx.provide('locale', new ClientLocale.LocaleRuntime(ctx))
  }
}

/** Synchronously callable module resolver passed into dynamic client plugin factories. */
export interface ClientModuleRequire {
  (specifier: string): Record<string, unknown>
  asset?: (ref: string) => string
  async?: (specifier: string) => Promise<Record<string, unknown>>
}

/** Descriptor emitted by compiled DSH-compatible client plugin bundles (`__ModuleLoader__.load(...)`). */
export interface DynamicClientModuleDescriptor {
  readonly id: string
  readonly factory: (require: ClientModuleRequire) => Record<string, unknown>
  readonly meta?: () => {
    readonly stylesheets?: Readonly<Record<string, { readonly text: (ctx?: unknown) => string }>>
  }
}

/** One static module entry seeded into the client module table. */
export interface StaticModuleSeed {
  readonly id: PlatformModule
  readonly exports: Readonly<Record<string, unknown>>
}

/** Runtime client module loader installed on `globalThis.__ModuleLoader__`. */
export interface ClientModuleLoaderFacade {
  readonly loadedIds: () => readonly string[]
  register(id: string, exports: Readonly<Record<string, unknown>>): void
  load(descriptor: DynamicClientModuleDescriptor): Record<string, unknown>
  require(specifier: string): Record<string, unknown>
  injectStyles(id: string, descriptor: DynamicClientModuleDescriptor): void
  disposeStyles(): void
}

/**
 * Return the frozen platform module table sharing a single React 18, Cordis,
 * `ui-slots`, `ui-primitives`, `ui-dockkit`, and `client-store` identity.
 */
export function getStaticModules(): readonly StaticModuleSeed[] {
  const table: Record<PlatformModule, Readonly<Record<string, unknown>>> = {
    react: React as unknown as Record<string, unknown>,
    'react/jsx-runtime': ReactJsxRuntime as unknown as Record<string, unknown>,
    'react-dom': ReactDom as unknown as Record<string, unknown>,
    'react-dom/client': ReactDomClient as unknown as Record<string, unknown>,
    '@tzs/cordis': Cordis as unknown as Record<string, unknown>,
    zod: Zod as unknown as Record<string, unknown>,
    '@tanstack/react-virtual': ReactVirtual as unknown as Record<string, unknown>,
    '@tzs/client-store': ClientStore as unknown as Record<string, unknown>,
    '@tzs/client-ui-slots': UiSlots as unknown as Record<string, unknown>,
    '@tzs/client-ui-primitives': UiPrimitives as unknown as Record<string, unknown>,
    '@tzs/client-ui-dockkit': UiDockkit as unknown as Record<string, unknown>,
    '@tzs/client-locale': ClientLocale as unknown as Record<string, unknown>,
    '@tzs/client-ui-theme': ClientUiTheme as unknown as Record<string, unknown>,
    '@tzs/client-modules': ClientModules as unknown as Record<string, unknown>,
    '@tzs/client-connection': ClientConnection as unknown as Record<string, unknown>,
    '@tzs/typert-protocol': TypertProtocol as unknown as Record<string, unknown>,
  }
  return Object.freeze(
    PLATFORM_MODULES.map((id) =>
      Object.freeze({
        id,
        exports: table[id],
      }),
    ),
  )
}

/**
 * Create a self-contained browser module loader seeded with all {@link PLATFORM_MODULES}.
 * Compatible with external DSH plugin bundles calling `window.__ModuleLoader__.load({ id, factory, meta })`.
 */
export function createClientModuleLoader(options?: {
  readonly resolveAsset?: (ref: string) => string
}): ClientModuleLoaderFacade {
  const modules = new Map<string, Readonly<Record<string, unknown>>>()
  const styleElements = new Map<string, HTMLStyleElement>()

  for (const seed of getStaticModules()) {
    modules.set(seed.id, seed.exports)
  }

  const resolveModule = (specifier: string): Record<string, unknown> => {
    const direct = modules.get(specifier)
    if (direct !== undefined) return direct as Record<string, unknown>
    // Support trailing `/client` compatibility alias when a plugin imports a registered module face.
    if (specifier.endsWith('/client')) {
      const base = modules.get(specifier.slice(0, -'/client'.length))
      if (base !== undefined) return base as Record<string, unknown>
    }
    // A legacy DSH specifier resolves through the alias table at request time, so a
    // bundle can ask for a name nobody pre-registered — and a subpath rides along.
    const aliased = resolveClientDshAlias(specifier)
    if (aliased !== undefined) {
      const target = modules.get(aliased)
      if (target !== undefined) return target as Record<string, unknown>
      if (aliased.endsWith('/client')) {
        const base = modules.get(aliased.slice(0, -'/client'.length))
        if (base !== undefined) return base as Record<string, unknown>
      }
    }
    throw new Error(
      aliased === undefined
        ? `tzs-client-web: module "${specifier}" is not registered in the client module table`
        : `tzs-client-web: module "${specifier}" aliases to "${aliased}", which is not registered in the client module table`,
    )
  }

  const requireFn: ClientModuleRequire = Object.assign(
    (specifier: string): Record<string, unknown> => resolveModule(specifier),
    {
      asset: (ref: string) => (options?.resolveAsset === undefined ? ref : options.resolveAsset(ref)),
      async: async (specifier: string) => resolveModule(specifier),
    },
  )

  const injectStyles = (id: string, descriptor: DynamicClientModuleDescriptor): void => {
    if (typeof document === 'undefined' || descriptor.meta === undefined) return
    const meta = descriptor.meta()
    const stylesheets = meta.stylesheets
    if (stylesheets === undefined) return
    for (const [sheetPath, entry] of Object.entries(stylesheets)) {
      const styleKey = `${id}::${sheetPath}`
      if (styleElements.has(styleKey)) continue
      const styleEl = document.createElement('style')
      styleEl.setAttribute('data-tzs-plugin-style', styleKey)
      styleEl.textContent = entry.text()
      document.head.appendChild(styleEl)
      styleElements.set(styleKey, styleEl)
    }
  }

  const facade: ClientModuleLoaderFacade = {
    loadedIds: () => [...modules.keys()],
    register(id: string, exports: Readonly<Record<string, unknown>>): void {
      modules.set(id, exports)
    },
    load(descriptor: DynamicClientModuleDescriptor): Record<string, unknown> {
      injectStyles(descriptor.id, descriptor)
      const produced = descriptor.factory(requireFn)
      modules.set(descriptor.id, produced)
      return produced
    },
    require: resolveModule,
    injectStyles,
    disposeStyles(): void {
      for (const el of styleElements.values()) {
        el.remove()
      }
      styleElements.clear()
    },
  }

  installClientCompatAliases(facade)
  return facade
}

/**
 * Install the Tzs client module loader on `globalThis.__TZS_MODULE_LOADER__` (plus legacy
 * `window.__ModuleLoader__` compat alias) so dynamic plugin bundles execute seamlessly.
 */
export function installGlobalClientModuleLoader(options?: {
  readonly resolveAsset?: (ref: string) => string
}): ClientModuleLoaderFacade {
  const loader = createClientModuleLoader(options)
  ;(globalThis as Record<string, unknown>)['__TZS_MODULE_LOADER__'] = loader
  installClientCompatAliases(loader, { installGlobals: true })
  return loader
}

/**
 * What the Host's boot graph handed the page: the live module system plus the
 * manifest it was built from. `bootClient` needs both, so the caller cannot
 * recover them from globals afterwards.
 */
export interface PreparedDesktopClientModules {
  readonly modules: ClientModules.ClientModuleSystem
  readonly manifest: ClientModules.BootManifest
}

/**
 * Adopt the Host's revisioned graph before booting the desktop workbench.
 *
 * Returns the module system and manifest for {@link bootClient}; a page without
 * a Host graph (`__ModuleLoader__.mode !== 'queue'`) has no module system to
 * boot, so it keeps the self-contained shell and this returns `undefined`.
 */
export async function prepareDesktopClientModules(): Promise<PreparedDesktopClientModules | undefined> {
  const globals = globalThis as unknown as ClientModules.TzsWindow & {
    __TZS_MODULE_LOADER__?: ClientModuleLoaderFacade
    __DSH_BOOT__?: unknown
  }
  const facade = globals.__ModuleLoader__
  if (facade?.mode !== 'queue') {
    installGlobalClientModuleLoader({ resolveAsset: (ref) => `./assets/${ref}` })
    return undefined
  }
  const manifest = ClientModules.parseBootManifest(globals.__TZS_BOOT__)
  const entries = new Set(manifest.plugins.map((entry) => entry.id))
  const modules = facade.create({
    boot: globals.__TZS_BOOT__,
    staticModules: getStaticModules()
      .filter(({ id }) => !entries.has(id))
      .map(({ id, exports }) => ({ id, factory: () => ({ ...exports }) })),
  })
  const legacy = createClientModuleLoader({ resolveAsset: (ref) => `./assets/${ref}` })
  globals.__TZS_MODULE_LOADER__ = legacy
  globals.__DSH_BOOT__ ??= globals.__TZS_BOOT__
  const register = facade.load
  facade.load = (registration) => {
    const script = document.currentScript
    if (script instanceof HTMLScriptElement && new URL(script.src, document.baseURI).pathname.startsWith('/modules/')) {
      legacy.load(registration as unknown as DynamicClientModuleDescriptor)
    } else {
      register(registration)
    }
  }
  await modules.prefetch('@tzs/client-ui-renderer')
  return { modules, manifest }
}

/** Options for {@link mountExternalPluginClient}. */
export interface MountExternalPluginClientOptions {
  readonly id: string
  readonly scriptText: string
  readonly loader: ClientModuleLoaderFacade
  readonly ctx: Context
  readonly reportStatus?: (id: string, ok: boolean, error?: string) => Promise<void> | void
}

/** Live handle for a mounted external plugin client bundle. */
export interface MountedExternalPluginClient {
  readonly id: string
  readonly moduleId: string
  dispose(): Promise<void>
}

/** Wait until Cordis has actually applied the client plugin, including its required services. */
export async function waitForClientPluginActive(ctx: Context, fiber: Fiber, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  // ctx.plugin() returns a thenable wrapper; Cordis emits the original fiber.
  const activeFiber = fiber.ctx.fiber
  await new Promise<void>((resolve, reject) => {
    const abort = (): void => { cleanup(); reject(signal.reason) }
    const check = (): void => {
      if (signal.aborted) return abort()
      if (activeFiber.state === FiberState.ACTIVE) {
        cleanup()
        resolve()
      } else if (activeFiber.state === FiberState.FAILED || activeFiber.state === FiberState.DISPOSED) {
        cleanup()
        void activeFiber.await().then(() => reject(new Error('Client plugin was disposed before activation')), reject)
      }
    }
    const removeListener = ctx.on('internal/status', changed => { if (changed === activeFiber) check() })
    const cleanup = (): void => {
      removeListener()
      signal.removeEventListener('abort', abort)
    }
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}

/**
 * Evaluate and mount an external DSH plugin's client bundle onto Cordis slots (`ctx`).
 * Reports mount outcome back to the Host (`/api/v1/plugins/client-status`) so a broken
 * Client bundle automatically rolls back its paired Host fiber (`00-specification-v3.md §8`).
 */
export async function mountExternalPluginClient(
  options: MountExternalPluginClientOptions,
): Promise<MountedExternalPluginClient> {
  const before = new Set(options.loader.loadedIds())
  let fork: ReturnType<Context['plugin']> | undefined
  try {
    const evalBundle = new Function(options.scriptText) as () => void
    evalBundle()
    const added = options.loader.loadedIds().filter((loadedId) => !before.has(loadedId))
    if (added.length === 0) {
      throw new Error(`Client bundle for plugin "${options.id}" did not call __ModuleLoader__.load(...)`)
    }
    const moduleId = added[added.length - 1]!
    const mod = options.loader.require(moduleId)
    fork = options.ctx.plugin(mod as unknown as Parameters<Context['plugin']>[0])
    await waitForClientPluginActive(options.ctx, fork, AbortSignal.timeout(30_000))
    await options.reportStatus?.(options.id, true)
    return {
      id: options.id,
      moduleId,
      dispose: async () => {
        await fork?.dispose()
      },
    }
  } catch (error: unknown) {
    if (fork !== undefined) {
      await Promise.resolve(fork.dispose()).catch(() => {})
    }
    const message = error instanceof Error ? error.message : String(error)
    await options.reportStatus?.(options.id, false, message)
    throw error
  }
}
