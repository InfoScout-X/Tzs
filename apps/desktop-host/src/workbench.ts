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
  McpServerConfigView,
  PluginSummaryView,
  UpdateUserPreferencesRequest,
  UpsertMcpServerRequest,
  UserPreferencesView,
  WorkbenchManagementPort,
} from '@tzs/api'
import { resolvePluginEntrypoints, type ResolvedPluginEntrypoints } from '@tzs/compat'
import { ApiError } from '@tzs/contracts'
import { DEFAULT_MCP_CATALOG_PATH, loadMcpPresetCatalog } from '@tzs/mcp-presets'
import {
  buildSkillCatalog,
  presentSkillCatalog,
  type SkillCatalogEntry,
  type SkillCatalogPage,
  type SkillCatalogQuery,
} from './skill-catalog.ts'
import { skillCatalogRoots } from './skill-resources.ts'
import type { AgentRunStore } from '@tzs/worker-runtime'
import type { DesktopPluginHost } from './plugin-host.ts'
import type { ClientModuleRegistration } from './web-frontend.ts'

const SETTING_PLUGIN_ENABLED = 'plugin_enabled_map'
const SETTING_LOCAL_PLUGINS = 'registered_local_plugins'
const SETTING_USER_PREFERENCES = 'tzs_user_preferences'
const SETTING_MCP_SERVERS = 'tzs_mcp_servers'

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

export interface DesktopWorkbench extends WorkbenchManagementPort {
  listPlugins(): readonly PluginSummaryView[]
  listSkillCatalog(query?: SkillCatalogQuery): SkillCatalogPage
  registerLocalPlugin(dirPath: string): Promise<PluginSummaryView>
  reportClientPluginStatus(id: string, ok: boolean, error?: string, generation?: string): Promise<PluginSummaryView>
  getClientModules(): readonly ClientModuleRegistration[]
  bootstrapEnabledExternalPlugins(): Promise<void>
}

export function createDesktopWorkbench(options: {
  readonly stateDir: string
  readonly runStore: AgentRunStore
  /** Explicit project root whose `presets/skills` is the middle precedence tier. */
  readonly repoRoot?: string
  /** Overrides the shared agents home (`~/.agents`); tests point it at a fixture. */
  readonly agentsHome?: string
  readonly pluginHost?: DesktopPluginHost
}): DesktopWorkbench {
  const pluginsRootDir = join(resolve(options.stateDir), 'plugins')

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
      if (inspected !== undefined) {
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

    for (const ext of discoverExternalPlugins()) {
      const enabled = enabledMap[ext.id] ?? true
      items.push(toExternalSummary(ext, enabled))
    }
    return items
  }

  const loadSkillCatalog = (query: SkillCatalogQuery = {}): SkillCatalogPage => {
    const roots = skillCatalogRoots({
      stateDir: options.stateDir,
      startDir: import.meta.dirname,
      ...(options.agentsHome === undefined ? {} : { agentsHome: options.agentsHome }),
      ...(options.repoRoot === undefined ? {} : { projectRoot: options.repoRoot }),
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

  return {
    listPlugins(): readonly PluginSummaryView[] {
      return buildPluginList()
    },
    async bootstrapEnabledExternalPlugins(): Promise<void> {
      if (options.pluginHost === undefined) return
      const enabledMap = getEnabledMap()
      for (const ext of discoverExternalPlugins()) {
        const enabled = enabledMap[ext.id] ?? true
        if (!enabled || ext.hostEntryPath === undefined) continue
        try {
          await options.pluginHost.load(ext.rootDir, { approved: true })
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          process.stderr.write(`tzs-desktop-host: plugin "${ext.id}" failed on startup: ${message}\n`)
        }
      }
    },
    async togglePlugin(id: string, enabled: boolean): Promise<PluginSummaryView> {
      const externals = discoverExternalPlugins()
      const ext = externals.find((item) => item.id === id)
      if (ext !== undefined) {
        if (options.pluginHost !== undefined) {
          if (enabled) {
            await options.pluginHost.load(ext.rootDir, { approved: true })
          } else if (!enabled) {
            await options.pluginHost.unload(id)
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
    },
    async registerLocalPlugin(dirPath: string): Promise<PluginSummaryView> {
      const inspected = resolvePluginEntrypoints(dirPath)
      if (inspected === undefined) {
        throw new ApiError(
          'invalid-params',
          `Directory does not contain a valid plugin package.json, host entry, or client.js bundle: ${dirPath}`,
          { field: 'path' },
        )
      }
      if (options.pluginHost !== undefined) {
        await options.pluginHost.load(inspected.rootDir, { approved: true })
      }
      const existingPaths = getLocalPluginPaths()
      if (!existingPaths.some((p) => resolve(p) === inspected.rootDir)) {
        options.runStore.setSetting(SETTING_LOCAL_PLUGINS, [...existingPaths, inspected.rootDir])
      }
      const map = getEnabledMap()
      map[inspected.id] = true
      options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
      return toExternalSummary(inspected, true)
    },
    async reportClientPluginStatus(
      id: string,
      ok: boolean,
      error?: string,
      generation?: string,
    ): Promise<PluginSummaryView> {
      const ext = discoverExternalPlugins().find((item) => item.id === id)
      if (ext === undefined) {
        throw new ApiError('not-found', `External plugin "${id}" was not found`)
      }
      if (options.pluginHost !== undefined) {
        await options.pluginHost.reportClientMount(id, ok, error, generation)
      }
      if (!ok) {
        const map = getEnabledMap()
        map[id] = false
        options.runStore.setSetting(SETTING_PLUGIN_ENABLED, map)
      }
      return toExternalSummary(ext, ok)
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
      const saved = options.runStore.getSetting<readonly McpServerConfigView[]>(SETTING_MCP_SERVERS)
      return Array.isArray(saved) ? saved : []
    },
    upsertMcpServer(input: UpsertMcpServerRequest): McpServerConfigView {
      const existing = [...(this.listMcpServers!())]
      const now = new Date().toISOString()
      const prev = existing.find((s) => s.name === input.name)
      const entry: McpServerConfigView = {
        name: input.name,
        transport: input.transport,
        ...(input.command === undefined ? {} : { command: input.command }),
        ...(input.args === undefined ? {} : { args: [...input.args] }),
        ...(input.env === undefined ? {} : { env: { ...input.env } }),
        ...(input.url === undefined ? {} : { url: input.url }),
        ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
        enabled: input.enabled ?? true,
        ...(input.presetId === undefined ? {} : { presetId: input.presetId }),
        createdAt: prev?.createdAt ?? now,
      }
      const next = [entry, ...existing.filter((s) => s.name !== input.name)]
      options.runStore.setSetting(SETTING_MCP_SERVERS, next)
      return entry
    },
    removeMcpServer(name: string): { readonly deleted: true; readonly name: string } {
      const existing = this.listMcpServers!()
      const next = existing.filter((s) => s.name !== name)
      if (next.length === existing.length) {
        throw new ApiError('not-found', `MCP server "${name}" not found`)
      }
      options.runStore.setSetting(SETTING_MCP_SERVERS, next)
      return { deleted: true, name }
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
