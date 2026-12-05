/**
 * External DSH-compatible Host+Client dynamic loader & WebServer route service (`@tzs/compat`).
 *
 * Implements the full lifecycle state machine (`00-specification-v3.md` §8):
 *   discovered -> preflight_checking -> pending_approval -> host_loading
 *   -> client_mounting -> active -> unloading -> disabled | failed
 *
 * Guarantees bidirectional rollback:
 * - A Host load failure throws `422 plugin-host-load-failed` and disposes any partial routes/effects.
 * - A Client mount failure reported via `reportClientMount(id, false)` unloads the Host fiber immediately.
 *
 * @module @tzs/compat/host-loader
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState, Service, type Fiber, type Plugin } from '@tzs/cordis'
import { ApiError } from '@tzs/contracts'
import { readPackageTzsManifest, type TzsPackageManifest } from '@tzs/package-manifest'
import { describePluginIntegrityFailure, verifyPluginPackageIntegrity, type PluginIntegrityReport } from './integrity.ts'
import { installDshModuleAliasHook } from './module-aliases.ts'
import { parsePluginPermissions, requiresInstallApproval } from './permissions.ts'
import { assertCompatible } from './preflight.ts'

/** Lifecycle state machine enum for dynamically loaded external DSH plugins (`§5.2`, `§8`). */
export const EXTERNAL_PLUGIN_STATES = [
  'discovered',
  'preflight_checking',
  'pending_approval',
  'host_loading',
  'client_mounting',
  'active',
  'unloading',
  'disabled',
  'failed',
] as const

/** One state of {@link EXTERNAL_PLUGIN_STATES}. */
export type ExternalPluginState = (typeof EXTERNAL_PLUGIN_STATES)[number]

/** HTTP route descriptor registered by Host plugins via `ctx.webServer.register(...)`. */
export interface PluginWebRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  /**
   * Node handler this shim answers with. A Fetch `resource` route (the shape
   * `@tzs/client-modules` registers for `/plugins`) leaves this undefined: this shim
   * cannot serve a `Request`/`Response` pair, so {@link PluginWebServerService.handleHttp}
   * declines it and the Desktop Web frontend fallback — the composition that rendered the
   * page's boot graph — answers instead.
   */
  readonly handler?: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  readonly auth?:
    | 'anonymous'
    | 'required'
    | 'deny'
    | ((req: unknown) => 'anonymous' | 'required' | 'deny')
}

/**
 * Lightweight Cordis `'webServer'` service for mounting external plugin HTTP routes
 * onto the Desktop Host's loopback HTTP listener using `@tzs/host-webserver` matching semantics.
 */
export class PluginWebServerService extends Service {
  private readonly exact = new Map<string, PluginWebRoute>()
  private readonly prefixes = new Map<string, PluginWebRoute>()

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  /** Register an exact or prefix HTTP route; returns an idempotent disposer. */
  register(route: PluginWebRoute): () => void {
    const table = route.kind === 'exact' ? this.exact : this.prefixes
    if (table.has(route.path)) {
      throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
    }
    table.set(route.path, route)
    return () => {
      if (table.get(route.path) === route) {
        table.delete(route.path)
      }
    }
  }

  /** Snapshot all currently registered route keys `(kind, path)`. */
  listRoutes(): readonly { readonly kind: 'exact' | 'prefix'; readonly path: string }[] {
    const items: Array<{ readonly kind: 'exact' | 'prefix'; readonly path: string }> = []
    for (const path of this.exact.keys()) {
      items.push({ kind: 'exact', path })
    }
    for (const path of this.prefixes.keys()) {
      items.push({ kind: 'prefix', path })
    }
    return items
  }

  /** Match exact pathname first, then longest matching prefix. */
  match(pathname: string): PluginWebRoute | undefined {
    const exactMatch = this.exact.get(pathname)
    if (exactMatch !== undefined) return exactMatch
    let best: PluginWebRoute | undefined
    for (const [prefix, route] of this.prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (best === undefined || prefix.length > best.path.length) {
        best = route
      }
    }
    return best
  }

  /**
   * Dispatch an incoming loopback HTTP request to a plugin-registered route if matched.
   * Returns `false` when no plugin route matches `request.url`.
   */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/'
    const rawPathname = rawUrl.split('?', 1)[0] ?? '/'
    let pathname: string
    try {
      pathname = decodeURIComponent(rawPathname)
    } catch {
      return false
    }

    const route = this.match(pathname)
    if (route === undefined) return false

    const handler = route.handler
    if (handler === undefined) return false

    const authMode =
      typeof route.auth === 'function'
        ? route.auth({
            headers: req.headers,
            method: req.method,
            url: new URL(rawUrl, 'http://127.0.0.1'),
            transport: 'http',
          })
        : route.auth
    if (authMode === 'deny') {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Forbidden')
      }
      return true
    }

    try {
      await handler(req, res)
    } catch (error: unknown) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            error: {
              code: 'internal',
              message: error instanceof Error ? error.message : 'Plugin route handler error',
            },
          }),
        )
      } else if (!res.writableEnded) {
        res.end()
      }
    }
    return true
  }
}

/** Resolved package entrypoints and metadata for one external plugin directory. */
export interface ResolvedPluginEntrypoints {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly rootDir: string
  readonly hostEntryPath: string | undefined
  readonly clientEntryPath: string | undefined
  readonly manifest: Readonly<Record<string, unknown>>
}

const HOST_ENTRY_FALLBACKS: readonly string[] = [
  'index.js',
  'index.mjs',
  'lib/index.js',
  'dist/index.js',
]

const CLIENT_ENTRY_FALLBACKS: readonly string[] = [
  'client.js',
  'client.browser.js',
  'lib/client.js',
  'lib/client.browser.js',
  'dist/client.js',
]

function sanitizePluginId(raw: string): string {
  return raw
    .trim()
    .replace(/^@/u, '')
    .replaceAll('/', '__')
    .replace(/[^a-zA-Z0-9._-]/gu, '-')
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const normRoot = resolve(rootDir)
  const normCandidate = resolve(candidatePath)
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${sep}`)
}

function extractExportTargets(target: unknown): string[] {
  if (typeof target === 'string') return [target]
  if (target !== null && typeof target === 'object' && !Array.isArray(target)) {
    const record = target as Record<string, unknown>
    const out: string[] = []
    for (const key of ['browser', 'import', 'default', 'node']) {
      const val = record[key]
      if (typeof val === 'string') out.push(val)
    }
    return out
  }
  return []
}

function resolveContainedFile(rootDir: string, relCandidate: string): string | undefined {
  if (relCandidate.trim() === '' || isAbsolute(relCandidate)) return undefined
  const abs = resolve(rootDir, relCandidate)
  if (!isContainedPath(rootDir, abs) || !existsSync(abs)) return undefined
  try {
    return statSync(abs).isFile() ? abs : undefined
  } catch {
    return undefined
  }
}

/**
 * Inspect a local external plugin directory and resolve both its Host entrypoint
 * (`exports['./dsh']` / `exports['.']` / `main` / fallbacks) and Client entrypoint
 * (`exports['./client']` / fallbacks) safely inside `dirPath`.
 */
function resolveSingleNestedPluginDir(absDir: string): string | undefined {
  if (existsSync(join(absDir, 'package.json'))) return undefined
  if (HOST_ENTRY_FALLBACKS.some((f) => existsSync(join(absDir, f)))) return undefined
  if (CLIENT_ENTRY_FALLBACKS.some((f) => existsSync(join(absDir, f)))) return undefined
  try {
    const subDirs = readdirSync(absDir, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules',
    )
    if (subDirs.length !== 1) return undefined
    const innerDir = join(absDir, subDirs[0]!.name)
    if (
      existsSync(join(innerDir, 'package.json')) ||
      HOST_ENTRY_FALLBACKS.some((f) => existsSync(join(innerDir, f))) ||
      CLIENT_ENTRY_FALLBACKS.some((f) => existsSync(join(innerDir, f)))
    ) {
      return innerDir
    }
  } catch {
    return undefined
  }
  return undefined
}

export function resolvePluginEntrypoints(dirPath: string): ResolvedPluginEntrypoints | undefined {
  let absDir = resolve(dirPath)
  if (!existsSync(absDir)) return undefined
  try {
    if (!statSync(absDir).isDirectory()) return undefined
  } catch {
    return undefined
  }

  const nested = resolveSingleNestedPluginDir(absDir)
  if (nested !== undefined) {
    absDir = nested
  }

  const pkgPath = join(absDir, 'package.json')
  let pkg: Record<string, unknown> = {}
  const hasPkgJson = existsSync(pkgPath)
  if (hasPkgJson) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        pkg = parsed as Record<string, unknown>
      }
    } catch {
      // Fall back to directory name metadata if package.json is unreadable
    }
  }

  const exportsField =
    pkg['exports'] !== null && typeof pkg['exports'] === 'object' && !Array.isArray(pkg['exports'])
      ? (pkg['exports'] as Record<string, unknown>)
      : undefined

  const hostCandidates: string[] = []
  if (exportsField !== undefined) {
    hostCandidates.push(...extractExportTargets(exportsField['./dsh']))
    hostCandidates.push(...extractExportTargets(exportsField['.']))
  }
  if (typeof pkg['main'] === 'string') {
    hostCandidates.push(pkg['main'])
  }
  hostCandidates.push(...HOST_ENTRY_FALLBACKS)

  let hostEntryPath: string | undefined
  for (const rel of hostCandidates) {
    const resolved = resolveContainedFile(absDir, rel)
    if (resolved !== undefined) {
      hostEntryPath = resolved
      break
    }
  }

  const clientCandidates: string[] = []
  if (exportsField !== undefined) {
    clientCandidates.push(...extractExportTargets(exportsField['./client']))
  }
  clientCandidates.push(...CLIENT_ENTRY_FALLBACKS)

  let clientEntryPath: string | undefined
  for (const rel of clientCandidates) {
    const resolved = resolveContainedFile(absDir, rel)
    if (resolved !== undefined) {
      clientEntryPath = resolved
      break
    }
  }

  if (!hasPkgJson && hostEntryPath === undefined && clientEntryPath === undefined) {
    return undefined
  }

  const rawName =
    typeof pkg['name'] === 'string' && pkg['name'].trim().length > 0
      ? pkg['name'].trim()
      : basename(absDir)
  const version =
    typeof pkg['version'] === 'string' && pkg['version'].trim().length > 0
      ? pkg['version'].trim()
      : '0.0.0'
  const description =
    typeof pkg['description'] === 'string'
      ? pkg['description'].trim()
      : 'External DSH-compatible plugin'

  return {
    id: sanitizePluginId(rawName),
    name: rawName,
    version,
    description,
    rootDir: absDir,
    hostEntryPath,
    clientEntryPath,
    manifest: pkg,
  }
}

/** Live runtime state record tracked by {@link ExternalPluginHostLoader}. */
export interface LoadedExternalPluginRecord {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly rootDir: string
  readonly hostEntryPath: string | undefined
  readonly clientEntryPath: string | undefined
  readonly state: ExternalPluginState
  readonly hostLoaded: boolean
  readonly routes: readonly string[]
  readonly generation?: string
  readonly lastError?: string
  /** Present only when the package declared an integrity manifest and the check failed. */
  readonly integrity?: PluginIntegrityReport
}

/** Optional Schemastery-compatible schema & live config accessor exposed for Host settings forms. */
export interface LoadedExternalPluginRuntimeInfo {
  readonly id: string
  readonly name: string
  readonly fiber: Fiber | undefined
  readonly configSchema: unknown
  readonly currentConfig: Record<string, unknown>
}

/** Options configuring {@link ExternalPluginHostLoader}. */
export interface ExternalPluginHostLoaderOptions {
  /** Shared Cordis Host `Context` where loaded external plugins run. */
  readonly hostContext: Context
  /** Optional `webServer` service attached to `hostContext` for route diff tracking. */
  readonly webServer?: PluginWebServerService
  /** Extra Cordis service names considered available during compatibility preflight. */
  readonly availableServices?: readonly string[]
  /** Extra anchor module URLs for `@deepseek-ai/*` -> `@tzs/*` singleton resolution. */
  readonly anchorURLs?: readonly string[]
  /** Optional initial config resolver by `(pluginId, packageName)` before defaults are applied. */
  readonly resolveInitialConfig?: (id: string, packageName: string) =>
    Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>
  /** Publish a loaded plugin fiber as an addressable settings row: external plugins are mounted
   * outside the profile Loader tree and own no entry the settings service could address. */
  readonly registerConfigEntry?: (entry: {
    id: string
    name: string
    config: Record<string, unknown>
    fiber: Fiber
  }) => void
}

/** Options controlling one {@link ExternalPluginHostLoader.load} invocation. */
export interface LoadExternalPluginOptions {
  /** Whether sensitive permissions have already been approved by the operator. */
  readonly approved?: boolean
  /** Skip preflight validation (intended only for low-level test harnesses). */
  readonly skipPreflight?: boolean
  /** Optional plugin configuration passed as `config` to `ctx.plugin(...)`. */
  readonly config?: Record<string, unknown>
}

interface InternalPluginEntry {
  record: LoadedExternalPluginRecord
  fiber: Fiber | undefined
  mountDeadline?: ReturnType<typeof setTimeout>
  clientReport?: { readonly ok: boolean; readonly error: string | undefined }
  pluginExport?: Plugin | undefined
  configSchema?: unknown
  /** Explicit `undefined` stays legal: `setRecord` forwards the caller's `extra?.currentConfig`. */
  currentConfig?: Record<string, unknown> | undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return out.length > 0 ? out : undefined
}

function extractPluginConfigSchema(mod: Record<string, unknown>, pluginExport: Plugin): unknown {
  if (typeof mod['Config'] === 'function' || (typeof mod['Config'] === 'object' && mod['Config'] !== null)) {
    return mod['Config']
  }
  const rec = pluginExport as unknown as Record<string, unknown>
  if (rec['Config'] !== undefined) return rec['Config']
  return undefined
}

/**
 * A Schemastery schema materialises volatile fields as live `Volatile` references, so its own
 * output is a *resolved* config, not a raw one. Cordis validates the config it is handed once
 * more (`vendor/cordis/src/fiber.ts` `resolveConfig`), and a reference fails that pass with
 * `$.field expected string but got [object Object]`. Handing back only the results that survive
 * the same validator keeps the single resolution pass inside the fiber.
 */
function survivesSchemaValidation(schema: unknown, resolved: Record<string, unknown>): boolean {
  const standard = (schema as Record<string, unknown>)['~standard']
  if (standard === null || typeof standard !== 'object') return true
  const validate = (standard as Record<string, unknown>)['validate']
  if (typeof validate !== 'function') return true
  try {
    const result = (validate as (value: unknown) => unknown).call(standard, resolved)
    if (result === null || typeof result !== 'object') return true
    return (result as Record<string, unknown>)['issues'] === undefined
  } catch {
    return false
  }
}

function resolveInitialPluginConfig(
  schema: unknown,
  explicit: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof schema === 'function') {
    try {
      const resolved = (schema as (input?: unknown) => unknown)(explicit)
      if (resolved !== null && typeof resolved === 'object' && !Array.isArray(resolved)) {
        const config = resolved as Record<string, unknown>
        if (survivesSchemaValidation(schema, config)) return config
        // The schema resolved volatile fields; the raw config is the input the fiber expects.
        return explicit
      }
    } catch {
      try {
        const resolved = (schema as (input?: unknown) => unknown)({})
        if (resolved !== null && typeof resolved === 'object' && !Array.isArray(resolved)) {
          const config = { ...(resolved as Record<string, unknown>), ...explicit }
          if (survivesSchemaValidation(schema, config)) return config
          return explicit
        }
      } catch {
        // Fall back to explicit config
      }
    }
  }
  return explicit
}

function extractPluginExport(mod: Record<string, unknown>): Plugin | undefined {
  if (typeof mod['apply'] === 'function') {
    return mod as unknown as Plugin
  }
  const def = mod['default']
  if (typeof def === 'function') {
    return def as unknown as Plugin
  }
  if (def !== null && typeof def === 'object' && typeof (def as Record<string, unknown>)['apply'] === 'function') {
    return def as unknown as Plugin
  }
  return undefined
}

/**
 * Dynamic full-stack Host loader for external DSH-compatible plugins (`§8`, Golden L2).
 */
export class ExternalPluginHostLoader {
  private readonly entries = new Map<string, InternalPluginEntry>()
  private readonly mutations = new Map<string, Promise<unknown>>()
  private disposeAliasHook: (() => void) | undefined
  private importGen = 0
  private disposed = false

  constructor(private readonly options: ExternalPluginHostLoaderOptions) {}

  private mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(id)
    const next = (previous === undefined ? Promise.resolve() : previous.catch(() => {})).then(operation)
    this.mutations.set(id, next)
    return next.finally(() => {
      if (this.mutations.get(id) === next) this.mutations.delete(id)
    })
  }

  /** Load, preflight-check, and mount an external plugin directory onto the Cordis Host context. */
  async load(
    dirPath: string,
    loadOptions: LoadExternalPluginOptions = {},
  ): Promise<LoadedExternalPluginRecord> {
    if (this.disposed) {
      throw new ApiError('internal', 'Plugin host loader has been disposed')
    }

    const entry = resolvePluginEntrypoints(dirPath)
    if (entry === undefined) {
      throw new ApiError(
        'invalid-params',
        `Directory does not contain a valid plugin package.json, host entry, or client.js bundle: ${dirPath}`,
        { field: 'path' },
      )
    }

    return this.mutate(entry.id, () => this.loadEntry(entry, loadOptions))
  }

  private async loadEntry(entry: ResolvedPluginEntrypoints, loadOptions: LoadExternalPluginOptions): Promise<LoadedExternalPluginRecord> {
    if (this.disposed) throw new ApiError('internal', 'Plugin host loader has been disposed')
    const existing = this.entries.get(entry.id)
    if (existing !== undefined) await this.unloadEntry(entry.id)

    const client = readPackageTzsManifest(entry.manifest as unknown as TzsPackageManifest)?.client
    const generation = entry.clientEntryPath !== undefined && client !== undefined ? randomUUID() : undefined

    const setRecord = (
      record: LoadedExternalPluginRecord,
      fiber?: Fiber,
      extra?: {
        readonly pluginExport?: Plugin
        readonly configSchema?: unknown
        readonly currentConfig?: Record<string, unknown>
      },
    ): LoadedExternalPluginRecord => {
      const mounted: InternalPluginEntry = {
        record,
        fiber,
        pluginExport: extra?.pluginExport,
        configSchema: extra?.configSchema,
        currentConfig: extra?.currentConfig,
      }
      this.entries.set(entry.id, mounted)
      if (record.state === 'client_mounting') {
        mounted.mountDeadline = setTimeout(() => {
          void this.mutate(entry.id, async () => {
            if (this.entries.get(entry.id) !== mounted || mounted.record.state !== 'client_mounting') return
            await this.failClientMount(mounted, 'Client dependencies did not activate within 30 seconds')
            this.options.hostContext.logger.warn('External plugin %s generation %s timed out during client_mounting', entry.id, generation ?? 'legacy')
          }).catch(error => { this.options.hostContext.logger.warn('External plugin %s timeout cleanup failed: %s', entry.id, String(error)) })
        }, 30_000)
        mounted.mountDeadline.unref?.()
      }
      return record
    }

    const baseInfo = {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      rootDir: entry.rootDir,
      hostEntryPath: entry.hostEntryPath,
      clientEntryPath: entry.clientEntryPath,
      ...(generation === undefined ? {} : { generation }),
    }

    setRecord({
      ...baseInfo,
      state: 'discovered',
      hostLoaded: false,
      routes: [],
    })

    // Stage 1: Preflight check (`§8.10`, `07 §3`)
    setRecord({
      ...baseInfo,
      state: 'preflight_checking',
      hostLoaded: false,
      routes: [],
    })

    const manifest = entry.manifest
    if (!loadOptions.skipPreflight) {
      const requiredServices = asStringArray(manifest['requiredServices'])
      const usesReservedApis = asStringArray(manifest['usesReservedApis'])
      const requiresClientUiPrimitives = manifest['requiresClientUiPrimitives'] === true
      const enginesRaw = manifest['engines']
      const engines =
        enginesRaw !== null && typeof enginesRaw === 'object' && !Array.isArray(enginesRaw)
          ? (enginesRaw as Record<string, string | undefined>)
          : undefined

      try {
        assertCompatible({
          name: entry.name,
          version: entry.version,
          ...(engines === undefined ? {} : { engines }),
          ...(requiredServices === undefined ? {} : { requiredServices }),
          ...(this.options.availableServices === undefined
            ? {}
            : { availableServices: this.options.availableServices }),
          ...(usesReservedApis === undefined ? {} : { usesReservedApis }),
          ...(requiresClientUiPrimitives ? { requiresClientUiPrimitives: true } : {}),
        })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        setRecord({
          ...baseInfo,
          state: 'failed',
          hostLoaded: false,
          routes: [],
          lastError: message,
        })
        throw error
      }
    }

    // Stage 1b: Package integrity (`§7.8 PLUGIN_INTEGRITY_MISMATCH`). A package that ships
    // `feed/manifest.json` is checked against it; otherwise a self-declared manifest. A missing
    // or mismatched listed file blocks enablement, so a package cannot skip its published pins.
    const integrity = verifyPluginPackageIntegrity(entry.rootDir, manifest)
    if (!integrity.ok) {
      const message = describePluginIntegrityFailure(integrity)
      setRecord({
        ...baseInfo,
        state: 'failed',
        hostLoaded: false,
        routes: [],
        lastError: message,
        integrity,
      })
      throw new ApiError('PLUGIN_INTEGRITY_MISMATCH', message, {
        pluginId: entry.id,
        manifestPath: integrity.manifestPath,
        issues: integrity.issues,
      })
    }

    // Stage 2: Permission gate (`10 §3`)
    if (manifest['permissions'] !== undefined) {
      const parsedPerms = parsePluginPermissions(manifest['permissions'])
      if (requiresInstallApproval(parsedPerms) && loadOptions.approved !== true) {
        return setRecord({
          ...baseInfo,
          state: 'pending_approval',
          hostLoaded: false,
          routes: [],
        })
      }
    }

    // Client-only plugins have no Host module to load.
    if (entry.hostEntryPath === undefined) {
      return setRecord({
        ...baseInfo,
        state: entry.clientEntryPath !== undefined ? 'client_mounting' : 'active',
        hostLoaded: false,
        routes: [],
      })
    }

    // Stage 3: Dynamic Host load with `@deepseek-ai/*` -> `@tzs/*` singleton alias hook
    setRecord({
      ...baseInfo,
      state: 'host_loading',
      hostLoaded: false,
      routes: [],
    })

    if (this.disposeAliasHook === undefined) {
      this.disposeAliasHook = installDshModuleAliasHook({
        anchorURLs: this.options.anchorURLs,
      })
    }

    const beforeRoutes = new Set(
      (this.options.webServer?.listRoutes() ?? []).map(r => `${r.kind}:${r.path}`),
    )

    let fiber: Fiber | undefined
    try {
      const importUrl = `${pathToFileURL(entry.hostEntryPath).href}?tzs_gen=${String(++this.importGen)}`
      const loadedMod = (await import(importUrl)) as Record<string, unknown>
      const pluginExport = extractPluginExport(loadedMod)
      if (pluginExport === undefined) {
        throw new Error(
          `Host module "${entry.hostEntryPath}" does not export a Cordis plugin (apply function or default export)`,
        )
      }

      const configSchema = extractPluginConfigSchema(loadedMod, pluginExport)
      const baseExplicit = loadOptions.config ?? await this.options.resolveInitialConfig?.(entry.id, entry.name) ?? {}
      const resolvedConfig = resolveInitialPluginConfig(configSchema, baseExplicit)

      fiber = this.options.hostContext.plugin(pluginExport, resolvedConfig)
      await fiber
      if (fiber.state === FiberState.FAILED) {
        throw new Error(`Cordis fiber for plugin "${entry.id}" entered FAILED state`)
      }

      // Allow nested ctx.inject callbacks queued synchronously/microtasked (e.g. webServer routes) to attach
      await new Promise<void>(resolveMicro => {
        setTimeout(resolveMicro, 15)
      })

      const addedRoutes = (this.options.webServer?.listRoutes() ?? [])
        .filter(r => !beforeRoutes.has(`${r.kind}:${r.path}`))
        .map(r => r.path)

      const loadedFiber = fiber as Fiber
      this.options.registerConfigEntry?.({
        id: entry.id,
        name: entry.name ?? entry.id,
        config: resolvedConfig,
        fiber: loadedFiber,
      })

      return setRecord(
        {
          ...baseInfo,
          state: entry.clientEntryPath !== undefined ? 'client_mounting' : 'active',
          hostLoaded: true,
          routes: addedRoutes,
        },
        fiber,
        {
          pluginExport,
          configSchema,
          currentConfig: resolvedConfig,
        },
      )
    } catch (error: unknown) {
      if (fiber !== undefined) {
        await fiber.dispose().catch(() => {})
      }
      const message = error instanceof Error ? error.message : String(error)
      setRecord({
        ...baseInfo,
        state: 'failed',
        hostLoaded: false,
        routes: [],
        lastError: message,
      })
      throw new ApiError(
        'plugin-host-load-failed',
        `External plugin "${entry.id}" failed to load on the host: ${message}`,
        { pluginId: entry.id, cause: message },
      )
    }
  }

  /**
   * Report the outcome of mounting the plugin's browser client bundle (`§8`).
   * On failure (`ok === false`), automatically rolls back the active Host fiber and routes.
   */
  async reportClientMount(
    id: string,
    ok: boolean,
    error?: string,
    generation?: string,
  ): Promise<LoadedExternalPluginRecord> {
    return this.mutate(id, () => this.acceptClientReport(id, ok, error, generation))
  }

  private async acceptClientReport(id: string, ok: boolean, error: string | undefined, generation: string | undefined): Promise<LoadedExternalPluginRecord> {
    const existing = this.entries.get(id)
    if (existing === undefined) {
      throw new ApiError('not-found', `External plugin "${id}" is not loaded`)
    }
    const { record, clientReport } = existing
    if (record.generation !== generation) {
      throw new ApiError('conflict', 'Client plugin mount report has a stale or missing generation', { pluginId: id })
    }
    if (clientReport?.ok === ok && clientReport.error === error) return record
    if (record.state !== 'client_mounting') {
      throw new ApiError('conflict', 'Client plugin mount already reached a terminal state', { pluginId: id })
    }
    clearTimeout(existing.mountDeadline)
    if (ok) {
      existing.record = { ...record, state: 'active' }
    } else {
      await this.failClientMount(existing, error ?? 'Client bundle mount failed')
    }
    existing.clientReport = { ok, error }
    return existing.record
  }

  private async failClientMount(existing: InternalPluginEntry, message: string): Promise<void> {
    if (existing.fiber !== undefined) {
      await existing.fiber.dispose().catch(() => {})
      existing.fiber = undefined
    }
    existing.record = {
      ...existing.record,
      state: 'failed',
      hostLoaded: false,
      routes: [],
      lastError: message,
    }
  }

  /** Unload one loaded external plugin's Cordis Host fiber and registered routes. */
  async unload(id: string): Promise<LoadedExternalPluginRecord | undefined> {
    return this.mutate(id, () => this.unloadEntry(id))
  }

  private async unloadEntry(id: string): Promise<LoadedExternalPluginRecord | undefined> {
    const existing = this.entries.get(id)
    if (existing === undefined) return undefined
    clearTimeout(existing.mountDeadline)
    delete existing.clientReport

    if (existing.fiber !== undefined) {
      existing.record = {
        ...existing.record,
        state: 'unloading',
      }
      const fiber = existing.fiber
      existing.fiber = undefined
      await fiber.dispose().catch(() => {})
    }

    const disabled: LoadedExternalPluginRecord = {
      ...existing.record,
      state: 'disabled',
      hostLoaded: false,
      routes: [],
    }
    existing.record = disabled
    return disabled
  }

  /** Inspect live state of one plugin by id. */
  getStatus(id: string): LoadedExternalPluginRecord | undefined {
    return this.entries.get(id)?.record
  }

  /** List live states for all tracked external plugins. */
  listStatuses(): readonly LoadedExternalPluginRecord[] {
    return [...this.entries.values()].map(entry => entry.record)
  }

  /** Return Schemastery schema & live resolved config metadata for all loaded plugins. */
  listRuntimeInfos(): readonly LoadedExternalPluginRuntimeInfo[] {
    const out: LoadedExternalPluginRuntimeInfo[] = []
    for (const item of this.entries.values()) {
      out.push({
        id: item.record.id,
        name: item.record.name,
        fiber: item.fiber,
        configSchema: item.configSchema,
        currentConfig: item.currentConfig ?? {},
      })
    }
    return out
  }

  /** Update a loaded plugin's live config object in-place after settings mutation. */
  updateLiveConfig(idOrNs: string, nextConfig: Record<string, unknown>): boolean {
    for (const item of this.entries.values()) {
      if (item.record.id !== idOrNs && item.record.name !== idOrNs && !item.record.id.includes(idOrNs)) continue
      const target = item.currentConfig
      if (target !== undefined) {
        for (const k of Object.keys(target)) delete target[k]
        Object.assign(target, nextConfig)
      } else {
        item.currentConfig = { ...nextConfig }
      }
      if (item.fiber !== undefined && typeof item.fiber.config === 'object' && item.fiber.config !== null) {
        const fiberCfg = item.fiber.config as Record<string, unknown>
        for (const k of Object.keys(fiberCfg)) delete fiberCfg[k]
        Object.assign(fiberCfg, nextConfig)
      }
      return true
    }
    return false
  }

  /** Unload all external plugin fibers and release the module alias hook. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const ids = new Set([...this.entries.keys(), ...this.mutations.keys()])
    for (const id of ids) {
      await this.unload(id).catch(() => {})
    }
    this.disposeAliasHook?.()
    this.disposeAliasHook = undefined
  }
}
