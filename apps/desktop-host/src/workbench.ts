/**
 * Desktop Host Workbench Management (`@tzs/desktop-host/workbench`).
 *
 * Manages built-in Tzs plugins, locally installed/registered DSH-compatible plugins
 * (resolving both Host entrypoints for `DesktopPluginHost` and Client bundles for
 * `/modules/<id>/client.js`), built-in skills, and MCP presets. All user preferences
 * persist in `agent-runs.sqlite` (`runtime_setting`), leaving `orchestrator.sqlite`
 * Schema v11 untouched.
 * @module @tzs/desktop-host/workbench
 */

import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  McpConnectRequest,
  McpConnectResultView,
  McpDisconnectRequest,
  McpDisconnectResultView,
  McpServerConfigView,
  McpServerDiagnosticsView,
  McpToolCallRequest,
  McpToolCallResultView,
  McpToolListView,
  PluginSummaryView,
  UpdateUserPreferencesRequest,
  UpsertMcpServerRequest,
  UserPreferencesView,
  WorkbenchManagementPort,
} from '@tzs/api'
import { resolvePluginEntrypoints, type ResolvedPluginEntrypoints } from '@tzs/compat'
import { ApiError, type ErrorCode } from '@tzs/contracts'
import {
  McpLifecycle,
  McpLifecycleError,
  mcpConfigHash,
  type McpConnectorConfig,
  type McpLifecycleErrorCode,
} from '@tzs/mcp-presets'
import { DEFAULT_MCP_CATALOG_PATH, loadMcpPresetCatalog } from '@tzs/mcp-presets'
import {
  buildSkillCatalog,
  presentSkillCatalog,
  type SkillCatalogEntry,
  type SkillCatalogPage,
  type SkillCatalogQuery,
} from './skill-catalog.ts'
import { skillCatalogRoots } from './skill-resources.ts'
import { installExternalPluginProcessGuard, recordPluginFailure } from './plugin-failure-log.ts'
import type { AgentRunStore } from '@tzs/worker-runtime'
import type { DesktopPluginHost } from './plugin-host.ts'
import type { ClientModuleRegistration } from './web-frontend.ts'

const SETTING_PLUGIN_ENABLED = 'plugin_enabled_map'
const EXTERNAL_WORKBUDDY_ID = 'dsh-connect-workbuddy'
const SETTING_LOCAL_PLUGINS = 'registered_local_plugins'
const SETTING_USER_PREFERENCES = 'tzs_user_preferences'
const SETTING_MCP_SERVERS = 'tzs_mcp_servers'

/** Persisted MCP entry: superset of the legacy view, additive only (no migration is required). */
interface StoredMcpServer {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
  readonly env?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly envRefs?: Readonly<Record<string, string>>
  readonly headerRefs?: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly presetId?: string
  readonly createdAt: string
  readonly revision: number
}

/** Resolves a credential reference for an MCP connection; the Host supplies the real provider. */
export interface McpCredentialLookupPort {
  resolve(key: string): string | undefined | Promise<string | undefined>
}

/**
 * Lifecycle refusals mapped onto the closed `§8.0` code table. The MCP-native
 * code travels in `details.code`, so an operator sees both the stable HTTP code
 * and the connector's own reason.
 */
const MCP_ERROR_TO_API: Readonly<Record<McpLifecycleErrorCode, ErrorCode>> = {
  MCP_CONFIG_INVALID: 'invalid-params',
  MCP_CONFIG_CONFLICT: 'stale-revision',
  MCP_NOT_CONFIGURED: 'not-found',
  MCP_DISABLED: 'not-terminal',
  MCP_UNAVAILABLE: 'provider-unavailable',
  MCP_NOT_CONNECTED: 'not-terminal',
  MCP_DEGRADED: 'not-terminal',
  MCP_STALE_HANDLE: 'stale-revision',
  MCP_TOOL_NOT_FOUND: 'not-found',
  MCP_TOOL_CONFLICT: 'conflict',
  MCP_APPROVAL_REQUIRED: 'sandbox-denied',
  MCP_CALL_TIMEOUT: 'internal',
  MCP_IDEMPOTENCY_CONFLICT: 'conflict',
  MCP_CREDENTIAL_MISSING: 'invalid-params',
}

function toMcpApiError(error: unknown): never {
  if (error instanceof McpLifecycleError) {
    throw new ApiError(MCP_ERROR_TO_API[error.code], error.message, { code: error.code, retryable: error.retryable })
  }
  throw error
}

/** Accept legacy records (no revision, inline env) without rewriting the stored setting. */
function normalizeStoredMcpServer(raw: unknown): StoredMcpServer | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const name = typeof record['name'] === 'string' ? record['name'].trim() : ''
  if (name === '') return undefined
  const transport = record['transport'] === 'streamable-http' ? 'streamable-http' : 'stdio'
  const args = Array.isArray(record['args'])
    ? record['args'].filter((item): item is string => typeof item === 'string')
    : undefined
  const env = mapOfStrings(record['env'])
  const headers = mapOfStrings(record['headers'])
  const envRefs = mapOfStrings(record['envRefs'])
  const headerRefs = mapOfStrings(record['headerRefs'])
  return {
    name,
    transport,
    ...typeof record['command'] === 'string' ? { command: record['command'] } : {},
    ...args === undefined ? {} : { args },
    ...typeof record['url'] === 'string' ? { url: record['url'] } : {},
    ...env === undefined ? {} : { env },
    ...headers === undefined ? {} : { headers },
    ...envRefs === undefined ? {} : { envRefs },
    ...headerRefs === undefined ? {} : { headerRefs },
    enabled: record['enabled'] !== false,
    ...typeof record['presetId'] === 'string' && record['presetId'] !== '' ? { presetId: record['presetId'] } : {},
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : new Date(0).toISOString(),
    revision: typeof record['revision'] === 'number' && Number.isFinite(record['revision']) ? record['revision'] : 1,
  }
}

function mapOfStrings(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

/** One accepted write: keeps the original creation time and bumps the revision. */
function mergeMcpEntry(input: UpsertMcpServerRequest, prev: StoredMcpServer | undefined): StoredMcpServer {
  return {
    name: input.name,
    transport: input.transport,
    ...input.command === undefined ? {} : { command: input.command },
    ...input.args === undefined ? {} : { args: [...input.args] },
    ...input.url === undefined ? {} : { url: input.url },
    ...input.env === undefined ? {} : { env: { ...input.env } },
    ...input.headers === undefined ? {} : { headers: { ...input.headers } },
    ...input.envRefs === undefined ? {} : { envRefs: { ...input.envRefs } },
    ...input.headerRefs === undefined ? {} : { headerRefs: { ...input.headerRefs } },
    enabled: input.enabled ?? true,
    ...input.presetId === undefined ? {} : { presetId: input.presetId },
    createdAt: prev?.createdAt ?? new Date().toISOString(),
    revision: (prev?.revision ?? 0) + 1,
  }
}

const DEFAULT_PREFERENCES: UserPreferencesView = {
  defaultMode: 'direct-chat',
  lastActiveMode: 'direct-chat',
  defaultPermissionPreset: 'workspace-write',
  theme: 'light',
  locale: 'zh-Hans',
}

interface BuiltinPluginDef {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly defaultEnabled: boolean
}

const BUILTIN_PLUGINS: readonly BuiltinPluginDef[] = [
  {
    id: 'tzs-subagents',
    name: 'Subagents & Worker Pool',
    version: '0.1.0',
    description: 'Autonomous coding worker slots, bounded tool surface, and process-tree stall watchdog.',
    defaultEnabled: true,
  },
  {
    id: 'tzs-context-forge',
    name: 'ContextForge Budget Engine',
    version: '0.1.0',
    description: 'Dynamic model-aware context budgeting, token calibration, and overflow compaction.',
    defaultEnabled: true,
  },
  {
    id: 'tzs-ame-memory',
    name: 'AME Persistent Memory',
    version: '0.1.0',
    description: 'Cross-session SQLite FTS5 + trigram episode capture, consolidation, and recall.',
    defaultEnabled: true,
  },
  {
    id: 'tzs-workspace-sandbox',
    name: 'Workspace Sandbox & Git Diff',
    version: '0.1.0',
    description: 'Strict workspace path containment, toolchain-aware command runner, and live Git diff.',
    defaultEnabled: true,
  },
]

/** Installation-owned provider catalog; these rows never execute a user-selected path. */
export interface DesktopModelPluginsPort {
  list(): readonly PluginSummaryView[]
  setEnabled(id: string, enabled: boolean): Promise<PluginSummaryView>
  remove?(id: string): Promise<PluginSummaryView>
  setExternalWorkBuddyActive?(active: boolean): Promise<void>
}

export interface DesktopWorkbench extends WorkbenchManagementPort {
  /** Stop reconciling the external WorkBuddy client-mount deadline on Host shutdown. */
  closePluginLifecycle(): void
  listPlugins(): readonly PluginSummaryView[]
  listSkillCatalog(query?: SkillCatalogQuery): SkillCatalogPage
  registerLocalPlugin(dirPath: string): Promise<PluginSummaryView>
  reportClientPluginStatus(id: string, ok: boolean, error?: string, generation?: string): Promise<PluginSummaryView>
  getClientModules(): readonly ClientModuleRegistration[]
  bootstrapEnabledExternalPlugins(): Promise<void>
  /** Close every live MCP connection; called on Host shutdown. */
  closeMcpLifecycle(): Promise<void>
}

export function createDesktopWorkbench(options: {
  readonly stateDir: string
  readonly runStore: AgentRunStore
  /**
   * Middle precedence tier (`<project>/presets/skills`). A string pins it; a
   * function is asked on every catalog read so a workspace bound after launch is
   * picked up without restarting the Host.
   */
  readonly repoRoot?: string | (() => string | undefined)
  /** Overrides how the packaged resource root is found; tests pin `TZS_RESOURCE_ROOT`. */
  readonly resourceRootEnv?: Readonly<Record<string, string | undefined>>
  /** Overrides the shared agents home (`~/.agents`); tests point it at a fixture. */
  readonly agentsHome?: string
  readonly pluginHost?: Pick<DesktopPluginHost, 'load' | 'unload' | 'getStatus' | 'reportClientMount'>
  readonly modelPlugins?: DesktopModelPluginsPort
  /** Credential provider used to resolve `envRefs`/`headerRefs` at connect time. */
  readonly credentials?: McpCredentialLookupPort
}): DesktopWorkbench {
  const pluginsRootDir = join(resolve(options.stateDir), 'plugins')
  let disposePluginGuard: (() => void) | undefined

  const getEnabledMap = (): Record<string, boolean> => {
    const saved = options.runStore.getSetting<Record<string, boolean>>(SETTING_PLUGIN_ENABLED)
    return saved !== undefined && typeof saved === 'object' ? { ...saved } : {}
  }

  const getLocalPluginPaths = (): string[] => {
    const saved = options.runStore.getSetting<string[]>(SETTING_LOCAL_PLUGINS)
    return Array.isArray(saved)
      ? saved.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : []
  }

  // WorkBuddy handoff and bundled provider toggles must not interleave. Plugin
  // mutations also share the persisted enabled map, so queue writes together.
  let changes: Promise<unknown> = Promise.resolve()
  const changePlugin = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = changes.then(operation, operation)
    changes = next
    return next
  }

  const reservedPluginId = (id: string): boolean => {
    const normalized = id.toLowerCase()
    return BUILTIN_PLUGINS.some(plugin => plugin.id.toLowerCase() === normalized)
      || options.modelPlugins?.list().some(plugin =>
        plugin.id.toLowerCase() === normalized
        || plugin.id.replace(/^@/u, '').replaceAll('/', '__').toLowerCase() === normalized
        || 'tzs__' + plugin.id.toLowerCase() === normalized) === true
  }

  let workBuddyDeadline: ReturnType<typeof setTimeout> | undefined
  let pluginLifecycleClosed = false
  const stopWorkBuddyDeadline = (): void => {
    clearTimeout(workBuddyDeadline)
    workBuddyDeadline = undefined
  }
  const setExternalWorkBuddyActive = async (active: boolean): Promise<void> => {
    await options.modelPlugins?.setExternalWorkBuddyActive?.(active)
  }

  const checkExternalWorkBuddy = (delay: number, remaining = 20): void => {
    if (pluginLifecycleClosed) return
    // Compat owns the 30 s mount deadline. Reconcile after its disposal if
    // the Renderer never calls the client-status rollback route.
    const deadline = setTimeout(() => {
      void changePlugin(async () => {
        if (pluginLifecycleClosed || workBuddyDeadline !== deadline) return
        const status = options.pluginHost?.getStatus(EXTERNAL_WORKBUDDY_ID)
        if (status?.state === 'client_mounting') {
          if (remaining > 0) checkExternalWorkBuddy(250, remaining - 1)
          else stopWorkBuddyDeadline()
        } else {
          stopWorkBuddyDeadline()
          if (status?.hostLoaded !== true) await setExternalWorkBuddyActive(false)
        }
      }).catch(() => {
        process.stderr.write('tzs-desktop-host: could not restore bundled WorkBuddy after external mount failure\n')
      })
    }, delay)
    workBuddyDeadline = deadline
    deadline.unref()
  }

  const loadExternalPlugin = async (entry: ResolvedPluginEntrypoints): Promise<void> => {
    const host = options.pluginHost
    if (host === undefined) return
    const takesWorkBuddyRoute = entry.id === EXTERNAL_WORKBUDDY_ID && entry.hostEntryPath !== undefined
      && options.modelPlugins?.setExternalWorkBuddyActive !== undefined
    if (!takesWorkBuddyRoute) {
      await host.load(entry.rootDir, { approved: true })
      return
    }
    stopWorkBuddyDeadline()
    await setExternalWorkBuddyActive(true)
    try {
      const result = await host.load(entry.rootDir, { approved: true })
      if (!result.hostLoaded) await setExternalWorkBuddyActive(false)
      else if (result.state === 'client_mounting') checkExternalWorkBuddy(30_100)
    } catch (error) {
      // A failure may occur before an already-mounted plugin was replaced.
      const current = host.getStatus(entry.id)
      if (current?.hostLoaded !== true) await setExternalWorkBuddyActive(false)
      else if (current.state === 'client_mounting') checkExternalWorkBuddy(30_100)
      throw error
    }
  }

  const unloadExternalPlugin = async (id: string): Promise<void> => {
    await options.pluginHost?.unload(id)
    if (id !== EXTERNAL_WORKBUDDY_ID) return
    stopWorkBuddyDeadline()
    await setExternalWorkBuddyActive(false)
  }

  const discoverExternalPlugins = (): ResolvedPluginEntrypoints[] => {
    const byId = new Map<string, ResolvedPluginEntrypoints>()
    const candidateDirs: string[] = []

    if (existsSync(pluginsRootDir)) {
      try {
        for (const entry of readdirSync(pluginsRootDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            candidateDirs.push(join(pluginsRootDir, entry.name))
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
    for (const localPath of getLocalPluginPaths()) {
      candidateDirs.push(localPath)
    }

    for (const dir of candidateDirs) {
      const inspected = resolvePluginEntrypoints(dir)
      if (inspected !== undefined && !reservedPluginId(inspected.id)) {
        byId.set(inspected.id, inspected)
      }
    }
    return [...byId.values()]
  }

  const toExternalSummary = (
    ext: ResolvedPluginEntrypoints,
    enabled: boolean,
  ): PluginSummaryView => {
    const status = options.pluginHost?.getStatus(ext.id)
    const fallbackState = enabled ? 'discovered' : 'disabled'
    return {
      id: ext.id,
      name: ext.name,
      version: ext.version,
      description: ext.description,
      kind: 'external',
      enabled,
      hasClientUi: ext.clientEntryPath !== undefined,
      ...(ext.clientEntryPath === undefined
        ? {}
        : { clientUrl: `/modules/${encodeURIComponent(ext.id)}/client.js` }),
      sourcePath: ext.rootDir,
      state: status?.state ?? fallbackState,
      hasHostEntry: ext.hostEntryPath !== undefined,
      hostLoaded: status?.hostLoaded ?? false,
      ...(status === undefined ? {} : { routes: status.routes }),
      ...(status?.generation === undefined ? {} : { generation: status.generation }),
      ...(status?.lastError === undefined ? {} : { lastError: status.lastError }),
    }
  }

  const buildPluginList = (): PluginSummaryView[] => {
    const enabledMap = getEnabledMap()
    const items: PluginSummaryView[] = BUILTIN_PLUGINS.map((b) => ({
      id: b.id,
      name: b.name,
      version: b.version,
      description: b.description,
      kind: 'builtin',
      enabled: enabledMap[b.id] ?? b.defaultEnabled,
      hasClientUi: false,
      state: (enabledMap[b.id] ?? b.defaultEnabled) ? 'active' : 'disabled',
    }))

    items.push(...(options.modelPlugins?.list() ?? []))
    for (const ext of discoverExternalPlugins()) {
      const enabled = enabledMap[ext.id] ?? true
      items.push(toExternalSummary(ext, enabled))
    }
    return items
  }

  const loadSkillCatalog = (query: SkillCatalogQuery = {}): SkillCatalogPage => {
    const projectRoot = typeof options.repoRoot === 'function' ? options.repoRoot() : options.repoRoot
    const roots = skillCatalogRoots({
      stateDir: options.stateDir,
      startDir: import.meta.dirname,
      ...(options.agentsHome === undefined ? {} : { agentsHome: options.agentsHome }),
      ...(projectRoot === undefined ? {} : { projectRoot }),
      ...(options.resourceRootEnv === undefined ? {} : { env: options.resourceRootEnv }),
    })
    return presentSkillCatalog(buildSkillCatalog(roots), query)
  }

  const loadSkillsList = (): readonly SkillCatalogEntry[] => loadSkillCatalog({ limit: 200 }).items

  const loadMcpList = (): readonly Readonly<Record<string, unknown>>[] => {
    const candidates = [
      resolve(import.meta.dirname, '../presets/mcp/catalog.json'),
      DEFAULT_MCP_CATALOG_PATH,
      resolve(import.meta.dirname, '../../presets/mcp/catalog.json'),
      resolve(import.meta.dirname, '../../../presets/mcp/catalog.json'),
    ]
    for (const catalogPath of candidates) {
      if (!existsSync(catalogPath)) continue
      try {
        const catalog = loadMcpPresetCatalog(catalogPath)
        return catalog.presets.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          description: p.description,
          category: p.category,
          tags: p.tags,
          availability: p.availability,
          hasMcpConfig: p.hasMcpConfig,
          requiredCredentials: p.requiredCredentials,
          spdx: p.license.spdx,
        }))
      } catch {
        // try next path
      }
    }
    return []
  }

  // ------------------------------------------------------------- MCP lifecycle

  const readMcpServers = (): StoredMcpServer[] => {
    const saved = options.runStore.getSetting<readonly unknown[]>(SETTING_MCP_SERVERS)
    if (!Array.isArray(saved)) return []
    return saved.flatMap((raw) => {
      const entry = normalizeStoredMcpServer(raw)
      return entry === undefined ? [] : [entry]
    })
  }

  const writeMcpServers = (entries: readonly StoredMcpServer[]): void => {
    options.runStore.setSetting(SETTING_MCP_SERVERS, entries)
  }

  const toConnectorConfig = (entry: StoredMcpServer): McpConnectorConfig => ({
    serverId: entry.name,
    transport: entry.transport,
    ...entry.command === undefined ? {} : { command: entry.command },
    ...entry.args === undefined ? {} : { args: entry.args },
    ...entry.url === undefined ? {} : { url: entry.url },
    ...entry.env === undefined ? {} : { env: entry.env },
    ...entry.headers === undefined ? {} : { headers: entry.headers },
    ...entry.envRefs === undefined ? {} : { envRefs: entry.envRefs },
    ...entry.headerRefs === undefined ? {} : { headerRefs: entry.headerRefs },
    enabled: entry.enabled,
    revision: entry.revision,
  })

  const mcpLifecycle = new McpLifecycle({
    listConfigs: () => readMcpServers().map(toConnectorConfig),
    // A configured reference resolves through the Host credential seam when one is
    // wired; otherwise the reference is read as a POSIX environment name.
    resolveSecret: async (key: string) => (options.credentials === undefined
      ? process.env[key]
      : await options.credentials.resolve(key)),
    log: (event) => {
      process.stderr.write(`tzs-desktop-host: ${JSON.stringify({ scope: 'mcp.lifecycle', at: new Date().toISOString(), ...event })}\n`)
    },
  })

  const toMcpView = (entry: StoredMcpServer): McpServerConfigView => {
    const live = mcpLifecycle.list().find((item) => item.serverId === entry.name)
    return {
      name: entry.name,
      transport: entry.transport,
      ...entry.command === undefined ? {} : { command: entry.command },
      ...entry.args === undefined ? {} : { args: entry.args },
      ...entry.url === undefined ? {} : { url: entry.url },
      ...entry.envRefs === undefined ? {} : { envRefs: entry.envRefs },
      ...entry.headerRefs === undefined ? {} : { headerRefs: entry.headerRefs },
      enabled: entry.enabled,
      ...entry.presetId === undefined ? {} : { presetId: entry.presetId },
      createdAt: entry.createdAt,
      revision: entry.revision,
      configHash: live?.configHash ?? mcpConfigHash(toConnectorConfig(entry)),
      state: live?.state ?? (entry.enabled ? 'disconnected' : 'disabled'),
      generation: live?.generation ?? 0,
      toolCount: live?.toolCount ?? 0,
      ...live?.lastError === undefined ? {} : { lastError: live.lastError },
      ...entry.env === undefined && entry.headers === undefined ? {} : { hasInlineSecrets: true },
    }
  }

  return {
    listPlugins(): readonly PluginSummaryView[] {
      return buildPluginList()
    },
    async bootstrapEnabledExternalPlugins(): Promise<void> {
      return changePlugin(async () => {
        if (options.pluginHost === undefined) return
        const enabledMap = getEnabledMap()
        const externals = discoverExternalPlugins()
        // Only arm the guard when a plugin can actually run: without one, a Host bug must
        // still fail loudly instead of being filed as a plugin problem.
        if (externals.some(ext => (enabledMap[ext.id] ?? true) && ext.hostEntryPath !== undefined)) {
          disposePluginGuard ??= installExternalPluginProcessGuard(options.stateDir)
        }
        for (const ext of externals) {
          const enabled = enabledMap[ext.id] ?? true
          if (!enabled || ext.hostEntryPath === undefined) continue
          try {
            await loadExternalPlugin(ext)
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error)
            recordPluginFailure(options.stateDir, ext.id, message)
            process.stderr.write(`tzs-desktop-host: plugin "${ext.id}" failed on startup: ${message}\n`)
          }
        }
      })
    },
    async togglePlugin(id: string, enabled: boolean): Promise<PluginSummaryView> {
      return changePlugin(async () => {
        const modelPlugins = options.modelPlugins
        if (modelPlugins?.list().some(item => item.id === id) === true) {
          return await modelPlugins.setEnabled(id, enabled)
        }
        const externals = discoverExternalPlugins()
        const ext = externals.find((item) => item.id === id)
        if (ext !== undefined) {
          if (options.pluginHost !== undefined) {
            if (enabled) {
              disposePluginGuard ??= installExternalPluginProcessGuard(options.stateDir)
              try {
                await loadExternalPlugin(ext)
              } catch (error: unknown) {
                recordPluginFailure(options.stateDir, ext.id, error instanceof Error ? error.message : String(error))
                throw error
              }
            } else if (!enabled) {
              await unloadExternalPlugin(id)
            }
          }
          const map = getEnabledMap()
          map[id] = enabled
          options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
          return toExternalSummary(ext, enabled)
        }

        const list = buildPluginList()
        const existing = list.find((item) => item.id === id)
        if (existing === undefined) {
          throw new ApiError('not-found', `Plugin "${id}" was not found`)
        }
        const map = getEnabledMap()
        map[id] = enabled
        options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
        return { ...existing, enabled, state: enabled ? 'active' : 'disabled' }
      })
    },
    async removeBundledPlugin(id: string): Promise<PluginSummaryView> {
      return changePlugin(async () => {
        const modelPlugins = options.modelPlugins
        const bundled = modelPlugins?.list().find(item => item.id === id && item.kind === 'bundled')
        if (bundled === undefined || modelPlugins?.remove === undefined) {
          throw new ApiError('not-found', 'Removable bundled plugin was not found')
        }
        return await modelPlugins.remove(id)
      })
    },
    async registerLocalPlugin(dirPath: string): Promise<PluginSummaryView> {
      return changePlugin(async () => {
        const inspected = resolvePluginEntrypoints(dirPath)
        if (inspected === undefined) {
          throw new ApiError(
            'invalid-params',
            `Directory does not contain a valid plugin package.json, host entry, or client.js bundle: ${dirPath}`,
            { field: 'path' },
          )
        }
        if (reservedPluginId(inspected.id)) {
          throw new ApiError('conflict', 'An external plugin cannot replace an installation-owned plugin ID')
        }
        if (options.pluginHost !== undefined) {
          disposePluginGuard ??= installExternalPluginProcessGuard(options.stateDir)
          try {
            await loadExternalPlugin(inspected)
          } catch (error: unknown) {
            recordPluginFailure(options.stateDir, inspected.id, error instanceof Error ? error.message : String(error))
            throw error
          }
        }
        const existingPaths = getLocalPluginPaths()
        if (!existingPaths.some((p) => resolve(p) === inspected.rootDir)) {
          options.runStore.setSetting(SETTING_LOCAL_PLUGINS, [...existingPaths, inspected.rootDir])
        }
        const map = getEnabledMap()
        map[inspected.id] = true
        options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
        return toExternalSummary(inspected, true)
      })
    },
    async reportClientPluginStatus(
      id: string,
      ok: boolean,
      error?: string,
      generation?: string,
    ): Promise<PluginSummaryView> {
      return changePlugin(async () => {
        const ext = discoverExternalPlugins().find((item) => item.id === id)
        if (ext === undefined) {
          throw new ApiError('not-found', `External plugin "${id}" was not found`)
        }
        if (options.pluginHost !== undefined) {
          const live = await options.pluginHost.reportClientMount(id, ok, error, generation)
          if (id === EXTERNAL_WORKBUDDY_ID) {
            stopWorkBuddyDeadline()
            if (!live.hostLoaded) await setExternalWorkBuddyActive(false)
          }
        }
        if (!ok) {
          const map = getEnabledMap()
          map[id] = false
          options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
        }
        return toExternalSummary(ext, ok)
      })
    },
    closePluginLifecycle(): void {
      pluginLifecycleClosed = true
      stopWorkBuddyDeadline()
      disposePluginGuard?.()
      disposePluginGuard = undefined
    },
    listSkills(): readonly Readonly<Record<string, unknown>>[] {
      return loadSkillsList().map((entry) => ({ ...entry }) as Readonly<Record<string, unknown>>)
    },
    listSkillCatalog(query: SkillCatalogQuery = {}): SkillCatalogPage {
      return loadSkillCatalog(query)
    },
    listMcpPresets(): readonly Readonly<Record<string, unknown>>[] {
      return loadMcpList()
    },
    getPreferences(): UserPreferencesView {
      const saved = options.runStore.getSetting<Partial<UserPreferencesView>>(SETTING_USER_PREFERENCES)
      return {
        defaultMode: saved?.defaultMode === 'superagent' ? 'superagent' : DEFAULT_PREFERENCES.defaultMode,
        lastActiveMode: saved?.lastActiveMode === 'superagent' ? 'superagent' : DEFAULT_PREFERENCES.lastActiveMode,
        defaultPermissionPreset: saved?.defaultPermissionPreset ?? DEFAULT_PREFERENCES.defaultPermissionPreset,
        theme: saved?.theme ?? DEFAULT_PREFERENCES.theme,
        locale: saved?.locale === 'en' ? 'en' : DEFAULT_PREFERENCES.locale,
      }
    },
    updatePreferences(patch: UpdateUserPreferencesRequest): UserPreferencesView {
      const current = this.getPreferences!()
      const next: UserPreferencesView = {
        defaultMode: patch.defaultMode ?? current.defaultMode,
        lastActiveMode: patch.lastActiveMode ?? current.lastActiveMode,
        defaultPermissionPreset: patch.defaultPermissionPreset ?? current.defaultPermissionPreset,
        theme: patch.theme ?? current.theme,
        locale: patch.locale ?? current.locale,
      }
      options.runStore.setSetting(SETTING_USER_PREFERENCES, next)
      return next
    },
    listMcpServers(): readonly McpServerConfigView[] {
      return readMcpServers().map((entry) => toMcpView(entry))
    },
    async upsertMcpServer(input: UpsertMcpServerRequest): Promise<McpServerConfigView> {
      const existing = readMcpServers()
      const prev = existing.find((s) => s.name === input.name)
      const entry = mergeMcpEntry(input, prev)
      writeMcpServers([entry, ...existing.filter((s) => s.name !== input.name)])
      // A changed entry retires its live generation; old tool handles must not survive the write.
      await mcpLifecycle.retire(entry.name, 'configuration written')
      return toMcpView(entry)
    },
    async putMcpServerConfig(serverId: string, input: UpsertMcpServerRequest): Promise<McpServerConfigView> {
      const existing = readMcpServers()
      const prev = existing.find((s) => s.name === serverId)
      const entry = mergeMcpEntry({ ...input, name: serverId }, prev)
      writeMcpServers([entry, ...existing.filter((s) => s.name !== serverId)])
      await mcpLifecycle.retire(entry.name, 'configuration written')
      return toMcpView(entry)
    },
    async removeMcpServer(name: string): Promise<{ readonly deleted: true; readonly name: string }> {
      const existing = readMcpServers()
      const next = existing.filter((s) => s.name !== name)
      if (next.length === existing.length) {
        throw new ApiError('not-found', `MCP server "${name}" not found`)
      }
      writeMcpServers(next)
      await mcpLifecycle.retire(name, 'configuration removed')
      return { deleted: true, name }
    },
    async connectMcpServer(serverId: string, input: McpConnectRequest): Promise<McpConnectResultView> {
      try {
        return await mcpLifecycle.connect(serverId, {
          clientRequestId: input.clientRequestId,
          ...input.configHash === undefined ? {} : { configHash: input.configHash },
        })
      } catch (error: unknown) {
        return toMcpApiError(error)
      }
    },
    async listMcpTools(serverId: string): Promise<McpToolListView> {
      try {
        return await mcpLifecycle.listTools(serverId)
      } catch (error: unknown) {
        return toMcpApiError(error)
      }
    },
    async callMcpTool(serverId: string, toolName: string, input: McpToolCallRequest): Promise<McpToolCallResultView> {
      try {
        return await mcpLifecycle.callTool(serverId, toolName, input.args ?? {}, {
          clientRequestId: input.clientRequestId,
          ...input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs },
          ...input.generation === undefined ? {} : { generation: input.generation },
          ...input.confirm === true ? { confirmed: true } : {},
        })
      } catch (error: unknown) {
        return toMcpApiError(error)
      }
    },
    async disconnectMcpServer(serverId: string, input: McpDisconnectRequest): Promise<McpDisconnectResultView> {
      try {
        return await mcpLifecycle.disconnect(serverId, input.reason === undefined ? {} : { reason: input.reason })
      } catch (error: unknown) {
        return toMcpApiError(error)
      }
    },
    mcpDiagnostics(serverId: string): McpServerDiagnosticsView {
      try {
        return mcpLifecycle.diagnostics(serverId)
      } catch (error: unknown) {
        return toMcpApiError(error)
      }
    },
    async closeMcpLifecycle(): Promise<void> {
      await mcpLifecycle.closeAll()
    },
    getClientModules(): readonly ClientModuleRegistration[] {
      const enabledMap = getEnabledMap()
      const modules: ClientModuleRegistration[] = []
      for (const ext of discoverExternalPlugins()) {
        if (ext.clientEntryPath === undefined) continue
        const state = options.pluginHost?.getStatus(ext.id)?.state
        modules.push({
          id: ext.id,
          name: ext.name,
          entryPath: ext.clientEntryPath,
          rootDir: ext.rootDir,
          enabled: (enabledMap[ext.id] ?? true) && (state === undefined || state === 'client_mounting' || state === 'active'),
        })
      }
      return modules
    },
  }
}
