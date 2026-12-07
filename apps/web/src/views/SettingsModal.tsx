/**
 * DSH-grade 800×800 Dual-Pane Settings Modal (`SettingsModal`).
 *
 * Includes 6 built-in panes + external `settings.section` Cordis plugin slots:
 * - `general`: Appearance, Language, Startup Dual-Mode (`Direct Chat` / `SuperAgent`), Default Permission Preset, Build info
 * - `models`: Default WorkBuddy / Our-Free-Model switching, live ContextForge budget profile, pool probe
 * - `pools`: Account Pool status cards, Import Local DSH/Plugin Pools, WorkBuddy CN/Global QR OAuth (`uqr`), Channel-Pack form
 * - `mcp`: Configured MCP Servers (`GET/POST/DELETE /api/v1/mcp/servers`)
 * - `schedules`: Scheduled Direct Chat Automations (`GET/POST/DELETE /api/v1/schedules`)
 * - `diagnostics`: Localized `/health`, `/state`, `/watchdog/findings` + Interventions, LSP status & Browser-Use discovery
 */

import React, { Component, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Context } from '@tzs/cordis'
import { encode } from 'uqr'
import {
  Button,
  IconApiOutlineRegular,
  IconClockOutlineRegular,
  IconCordisPluginOutlineRegular,
  IconDarkOutlineRegular,
  IconLightOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconShieldOutlineRegular,
  IconTrashOutlineRegular,
  IconUserOutlineRegular,
  SegmentedControl,
  StateDot,
  Tag,
} from '@tzs/client-ui-primitives'
import { describeCheck, label as panelLabel } from '@tzs/panel'
import type {
  AgentMode,
  BrowserSession,
  LlmCatalogModel,
  LlmDefaultSelection,
  LspServerStatus,
  McpServerConfig,
  PermissionPreset,
  ScheduleItem,
  TzsHostClient,
  UserPreferences,
} from '../api/host-client.ts'
import { FailoverSettings } from './FailoverSettings.tsx'
import { FeishuAutoloopSettings } from './FeishuAutoloopSettings.tsx'
import { CuaSettings } from './CuaSettings.tsx'
import type { Locale } from '../shell/AppShell.tsx'
import { PERMISSION_PRESET_OPTIONS } from './DirectChatView.tsx'

export interface SettingsModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly client: TzsHostClient | null
  readonly ctx: Context
  readonly locale: Locale
  readonly onLocaleChange: (next: Locale) => void
  readonly dark: boolean
  readonly onDarkChange: (next: boolean) => void
  readonly models: readonly LlmCatalogModel[]
  readonly selectedModelKey: string
  readonly onSelectedModelKeyChange: (nextKey: string) => void
  readonly onRefreshCatalog: () => void
  readonly preferences?: UserPreferences | null | undefined
  readonly onUpdatePreferences?: ((patch: Partial<UserPreferences>) => Promise<void> | void) | undefined
  readonly defaultWorkspaceDir?: string | undefined
  readonly initialTab?: string | undefined
}

type BuiltinTabId = 'general' | 'models' | 'pools' | 'mcp' | 'schedules' | 'diagnostics' | 'feishu-autoloop' | 'cua'

interface HealthCheckRow {
  readonly name: string
  readonly status: 'ok' | 'degraded' | 'down'
  readonly detail?: string | undefined
}

interface HealthAnswer {
  readonly status: string
  readonly checks: readonly HealthCheckRow[]
}

interface StateAnswer {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly tickets: { readonly byStage: Readonly<Record<string, number>> }
  readonly watchdog?: { readonly status: string; readonly activeFindings: number } | undefined
}

interface FindingRow {
  readonly findingId: string
  readonly kind: string
  readonly severity: string
  readonly status: string
  readonly occurrenceCount: number
  readonly interventionRequestId?: string | undefined
}

class PluginSlotBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { readonly error: Error } {
    return { error }
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="tzs-settings-card" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>
          Plugin section crashed: {this.state.error.message}
        </div>
      )
    }
    return this.props.children
  }
}

function QrSvg({ value, size = 184 }: { readonly value: string; readonly size?: number }): React.ReactElement {
  const pathData = useMemo(() => {
    const res = encode(value, { ecc: 'M', border: 2 })
    const parts: string[] = []
    for (let y = 0; y < res.size; y += 1) {
      const row = res.data[y]
      if (row === undefined) continue
      for (let x = 0; x < res.size; x += 1) {
        if (row[x]) parts.push(`M${String(x)},${String(y)}h1v1h-1z`)
      }
    }
    return { viewBox: `0 0 ${String(res.size)} ${String(res.size)}`, d: parts.join('') }
  }, [value])

  return (
    <svg
      width={size}
      height={size}
      viewBox={pathData.viewBox}
      shapeRendering="crispEdges"
      style={{
        background: '#ffffff',
        borderRadius: 12,
        padding: 6,
        border: '0.5px solid var(--dsw-alias-border-l2)',
      }}
      role="img"
      aria-label="WorkBuddy Login QR Code"
    >
      <path d={pathData.d} fill="#111111" />
    </svg>
  )
}

function summarizePoolCounts(snapshot: unknown): { usable: number; total: number } {
  if (typeof snapshot !== 'object' || snapshot === null) return { usable: 0, total: 0 }
  const obj = snapshot as Record<string, unknown>
  const usable =
    typeof obj['usableCount'] === 'number'
      ? obj['usableCount']
      : typeof obj['availableCount'] === 'number'
        ? obj['availableCount']
        : typeof obj['available'] === 'number'
          ? obj['available']
          : 0
  const total =
    typeof obj['memberCount'] === 'number'
      ? obj['memberCount']
      : typeof obj['totalCount'] === 'number'
        ? obj['totalCount']
        : typeof obj['total'] === 'number'
          ? obj['total']
          : Array.isArray(obj['accounts'])
            ? obj['accounts'].length
            : 0
  return { usable, total }
}

export function SettingsModal({
  open,
  onClose,
  client,
  ctx,
  locale,
  onLocaleChange,
  dark,
  onDarkChange,
  models,
  selectedModelKey,
  onSelectedModelKeyChange,
  onRefreshCatalog,
  preferences,
  onUpdatePreferences,
  defaultWorkspaceDir,
  initialTab,
}: SettingsModalProps): React.ReactElement | null {
  const zh = locale === 'zh-Hans'
  const [activeTab, setActiveTab] = useState<string>(initialTab ?? 'general')

  useEffect(() => {
    if (initialTab !== undefined) setActiveTab(initialTab)
  }, [initialTab])

  // Model & Context Profile state
  const [contextProfile, setContextProfile] = useState<Record<string, unknown> | null>(null)
  const [savingModel, setSavingModel] = useState(false)
  const [modelMessage, setModelMessage] = useState<string | null>(null)
  // SuperAgent keeps its own default; the Direct Chat selector above must not move it.
  const [superAgentModelKey, setSuperAgentModelKey] = useState('')
  const [superAgentModelSource, setSuperAgentModelSource] = useState<string | null>(null)
  const [savingSuperAgentModel, setSavingSuperAgentModel] = useState(false)
  const [superAgentModelMessage, setSuperAgentModelMessage] = useState<string | null>(null)

  // Pools & OAuth state
  const [poolsMap, setPoolsMap] = useState<Readonly<Record<string, unknown>>>({})
  const [probing, setProbing] = useState(false)
  const [importingPools, setImportingPools] = useState(false)
  const [poolNotice, setPoolNotice] = useState<string | null>(null)
  const [oauthRegion, setOauthRegion] = useState<'cn' | 'global'>('cn')
  const [oauthSession, setOauthSession] = useState<{ state: string; authUrl: string } | null>(null)
  const [oauthStatus, setOauthStatus] = useState<string | null>(null)

  // Channel-pack add form
  const [cpProvider, setCpProvider] = useState('qoder')
  const [cpAccountId, setCpAccountId] = useState('')
  const [cpNickname, setCpNickname] = useState('')
  const [cpToken, setCpToken] = useState('')
  const [addingAccount, setAddingAccount] = useState(false)

  // MCP Servers state
  const [mcpServers, setMcpServers] = useState<readonly McpServerConfig[]>([])
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'streamable-http'>('stdio')
  const [mcpCommand, setMcpCommand] = useState('')
  const [mcpArgsText, setMcpArgsText] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpNotice, setMcpNotice] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)

  // Schedules state
  const [schedules, setSchedules] = useState<readonly ScheduleItem[]>([])
  const [schedName, setSchedName] = useState('')
  const [schedCron, setSchedCron] = useState('0 9 * * *')
  const [schedPrompt, setSchedPrompt] = useState('')
  const [schedNotice, setSchedNotice] = useState<string | null>(null)
  const [schedBusy, setSchedBusy] = useState(false)

  // Diagnostics state (Health, State, Watchdog, LSP, Browser)
  const [health, setHealth] = useState<HealthAnswer | null>(null)
  const [stateSnapshot, setStateSnapshot] = useState<StateAnswer | null>(null)
  const [findings, setFindings] = useState<readonly FindingRow[]>([])
  const [lspServers, setLspServers] = useState<readonly LspServerStatus[]>([])
  const [browserDriver, setBrowserDriver] = useState<{
    readonly driverAvailable: boolean
    readonly driverPath?: string | undefined
    readonly items: readonly BrowserSession[]
  } | null>(null)
  const [diagBusyId, setDiagBusyId] = useState<string | null>(null)

  // Dynamic external plugin `settings.section` slots
  const [, setSlotVersion] = useState(0)
  useEffect(() => {
    return ctx.slots?.subscribe('settings.section', () => setSlotVersion((v) => v + 1))
  }, [ctx])
  const pluginSections = ctx.slots?.listEntries('settings.section') ?? []

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const loadDiagnosticsAndPools = useCallback(async () => {
    if (client === null) return
    const [poolsRes, healthRes, stateRes, findingsRes, mcpRes, schedRes, lspRes, browserRes] = await Promise.all([
      client.get<{ readonly pools?: Readonly<Record<string, unknown>> }>('/api/v1/llm/pools').catch(() => null),
      client.get<HealthAnswer>('/api/v1/health').catch(() => null),
      client.get<StateAnswer>('/api/v1/state').catch(() => null),
      client.get<{ readonly items?: readonly FindingRow[] }>('/api/v1/watchdog/findings?limit=20').catch(() => null),
      client.get<{ readonly items?: readonly McpServerConfig[] }>('/api/v1/mcp/servers').catch(() => null),
      client.get<{ readonly items?: readonly ScheduleItem[] }>('/api/v1/schedules').catch(() => null),
      client.get<{ readonly servers?: readonly LspServerStatus[] }>('/api/v1/lsp/status').catch(() => null),
      client
        .get<{
          readonly driverAvailable: boolean
          readonly driverPath?: string | undefined
          readonly items: readonly BrowserSession[]
        }>('/api/v1/browser/sessions')
        .catch(() => null),
    ])
    if (poolsRes?.pools !== undefined) setPoolsMap(poolsRes.pools)
    if (healthRes !== null) setHealth(healthRes)
    if (stateRes !== null) setStateSnapshot(stateRes)
    if (findingsRes?.items !== undefined) setFindings(findingsRes.items)
    if (mcpRes?.items !== undefined) setMcpServers(mcpRes.items)
    if (schedRes?.items !== undefined) setSchedules(schedRes.items)
    if (lspRes?.servers !== undefined) setLspServers(lspRes.servers)
    if (browserRes !== null) setBrowserDriver(browserRes)
  }, [client])

  useEffect(() => {
    if (open) void loadDiagnosticsAndPools()
  }, [open, loadDiagnosticsAndPools])

  useEffect(() => {
    if (!open || client === null || activeTab !== 'models') return
    const [provider, modelId] = selectedModelKey.split('::')
    if (!provider || !modelId) return
    void client
      .get<Record<string, unknown>>(
        `/api/v1/llm/models/${encodeURIComponent(provider)}/${encodeURIComponent(modelId)}/context-profile`,
      )
      .then((res) => setContextProfile(res))
      .catch(() => setContextProfile(null))
  }, [open, client, activeTab, selectedModelKey])

  useEffect(() => {
    if (!open || client === null || activeTab !== 'models') return
    void client
      .get<{
        readonly model?: { readonly provider: string; readonly modelId: string } | null
        readonly source?: string
      }>('/api/v1/settings/superagent-model')
      .then((res) => {
        setSuperAgentModelSource(res.source ?? null)
        if (res.model !== null && res.model !== undefined) {
          setSuperAgentModelKey(`${res.model.provider}::${res.model.modelId}`)
        }
      })
      .catch(() => {})
  }, [open, client, activeTab])

  useEffect(() => {
    if (!open || client === null || oauthSession === null) return
    const timer = setInterval(() => {
      void client
        .get<{ readonly done: boolean; readonly status: string; readonly label?: string; readonly error?: string }>(
          `/api/v1/llm/workbuddy/oauth/${encodeURIComponent(oauthSession.state)}`,
        )
        .then((res) => {
          if (!res.done) {
            setOauthStatus(zh ? '等待扫码确认登录...' : 'Waiting for scan confirmation...')
            return
          }
          setOauthSession(null)
          if (res.status === 'authenticated') {
            setOauthStatus(
              zh
                ? `登录成功（${res.label ?? '已加入账号池'}），目录已刷新`
                : `Signed in (${res.label ?? 'added to pool'}). Catalog refreshed.`,
            )
            onRefreshCatalog()
            void loadDiagnosticsAndPools()
          } else {
            setOauthStatus(res.error ?? res.status)
          }
        })
        .catch(() => {})
    }, 2000)
    return () => clearInterval(timer)
  }, [open, client, oauthSession, zh, onRefreshCatalog, loadDiagnosticsAndPools])

  if (!open) return null

  const superAgentSourceText =
    superAgentModelSource === 'superagent_default'
      ? (zh ? '来源：独立默认' : 'Source: SuperAgent default')
      : superAgentModelSource === 'legacy_default'
        ? (zh
            ? '来源：迁移前的共享默认（首次建单时复制，之后不再跟随 Direct Chat）'
            : 'Source: legacy shared default (copied once at first ticket, not followed afterwards)')
        : (zh ? '来源：未设置' : 'Source: unset')

  const handleSaveDefaultModel = async (): Promise<void> => {
    if (client === null) return
    const [provider, modelId] = selectedModelKey.split('::')
    if (!provider || !modelId) return
    setSavingModel(true)
    setModelMessage(null)
    try {
      await client.request<{ readonly defaults: LlmDefaultSelection }>('PUT', '/api/v1/llm/defaults', {
        provider,
        modelId,
      })
      onRefreshCatalog()
      setModelMessage(zh ? `已将默认模型保存为 ${provider} · ${modelId}` : `Saved default model: ${provider} · ${modelId}`)
    } catch (error) {
      setModelMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingModel(false)
    }
  }

  const handleSaveSuperAgentModel = async (): Promise<void> => {
    if (client === null) return
    const [provider, modelId] = superAgentModelKey.split('::')
    if (!provider || !modelId) return
    setSavingSuperAgentModel(true)
    setSuperAgentModelMessage(null)
    try {
      const res = await client.request<{
        readonly model: { readonly provider: string; readonly modelId: string }
        readonly source: string
      }>('PUT', '/api/v1/settings/superagent-model', { provider, modelId })
      setSuperAgentModelSource(res.source)
      onRefreshCatalog()
      setSuperAgentModelMessage(
        zh
          ? `SuperAgent 默认已保存为 ${res.model.provider} · ${res.model.modelId}（只影响新工单）`
          : `Saved SuperAgent default: ${res.model.provider} · ${res.model.modelId} (new tickets only)`,
      )
    } catch (error) {
      setSuperAgentModelMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingSuperAgentModel(false)
    }
  }

  const handleProbePools = async (): Promise<void> => {
    if (client === null) return
    setProbing(true)
    setPoolNotice(null)
    try {
      const res = await client.post<{ readonly pools?: Readonly<Record<string, unknown>> }>('/api/v1/llm/pools/probe', {})
      if (res.pools !== undefined) setPoolsMap(res.pools)
      onRefreshCatalog()
      setPoolNotice(zh ? '已完成账号池实时探测并刷新模型目录' : 'Probed pools and refreshed model catalog.')
    } catch (error) {
      setPoolNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setProbing(false)
    }
  }

  const handleImportExistingPools = async (): Promise<void> => {
    if (client === null) return
    setImportingPools(true)
    setPoolNotice(null)
    try {
      const res = await client.post<{
        readonly importedWorkBuddy?: number
        readonly importedChannelPack?: number
        readonly pools?: Readonly<Record<string, unknown>>
      }>('/api/v1/llm/pools/import', {})
      if (res.pools !== undefined) setPoolsMap(res.pools)
      onRefreshCatalog()
      setPoolNotice(
        zh
          ? `导入完成：WorkBuddy ${String(res.importedWorkBuddy ?? 0)} 个，Channel-Pack ${String(res.importedChannelPack ?? 0)} 个`
          : `Imported WorkBuddy: ${String(res.importedWorkBuddy ?? 0)}, Channel-Pack: ${String(res.importedChannelPack ?? 0)}`,
      )
    } catch (error) {
      setPoolNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setImportingPools(false)
    }
  }

  const handleStartWorkBuddyOAuth = async (): Promise<void> => {
    if (client === null) return
    setOauthStatus(zh ? '正在发起 WorkBuddy 登录会话...' : 'Starting WorkBuddy OAuth session...')
    try {
      const res = await client.post<{ readonly state: string; readonly authUrl: string }>(
        '/api/v1/llm/workbuddy/oauth/start',
        { region: oauthRegion },
      )
      setOauthSession({ state: res.state, authUrl: res.authUrl })
      setOauthStatus(zh ? '请使用微信或 WorkBuddy App 扫描下方二维码登录' : 'Scan QR code below to sign in')
    } catch (error) {
      setOauthStatus(error instanceof Error ? error.message : String(error))
    }
  }

  const handleAddChannelPackAccount = async (): Promise<void> => {
    if (client === null || !cpAccountId.trim() || !cpToken.trim()) return
    setAddingAccount(true)
    setPoolNotice(null)
    try {
      await client.post('/api/v1/llm/channel-pack/accounts', {
        id: cpAccountId.trim(),
        provider: cpProvider,
        ...(cpNickname.trim() ? { nickname: cpNickname.trim() } : {}),
        credential: { token: cpToken.trim(), apiKey: cpToken.trim() },
      })
      setCpAccountId('')
      setCpNickname('')
      setCpToken('')
      await loadDiagnosticsAndPools()
      setPoolNotice(zh ? `已将账号录入 ${cpProvider} 账号池` : `Added account to ${cpProvider} pool.`)
    } catch (error) {
      setPoolNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setAddingAccount(false)
    }
  }

  const handleAddMcpServer = async (): Promise<void> => {
    if (client === null || mcpBusy) return
    const name = mcpName.trim()
    if (!name) return
    setMcpBusy(true)
    setMcpNotice(null)
    try {
      const args = mcpArgsText
        .split(/\s+/u)
        .map((s) => s.trim())
        .filter(Boolean)
      await client.post('/api/v1/mcp/servers', {
        name,
        transport: mcpTransport,
        ...(mcpTransport === 'stdio'
          ? { command: mcpCommand.trim(), args }
          : { url: mcpUrl.trim() }),
        enabled: true,
      })
      setMcpName('')
      setMcpCommand('')
      setMcpArgsText('')
      setMcpUrl('')
      await loadDiagnosticsAndPools()
      setMcpNotice(zh ? `已保存 MCP Server "${name}"` : `Saved MCP server "${name}"`)
    } catch (error) {
      setMcpNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setMcpBusy(false)
    }
  }

  const handleRemoveMcpServer = async (name: string): Promise<void> => {
    if (client === null || mcpBusy) return
    setMcpBusy(true)
    setMcpNotice(null)
    try {
      await client.delete(`/api/v1/mcp/servers/${encodeURIComponent(name)}`)
      await loadDiagnosticsAndPools()
    } catch (error) {
      setMcpNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setMcpBusy(false)
    }
  }

  const handleCreateSchedule = async (): Promise<void> => {
    if (client === null || schedBusy) return
    const ws = defaultWorkspaceDir?.trim()
    if (!ws) {
      setSchedNotice(zh ? '请先在主界面选择一个工作区后再创建定时任务。' : 'Select a workspace before creating a schedule.')
      return
    }
    if (!schedName.trim() || !schedPrompt.trim()) return
    setSchedBusy(true)
    setSchedNotice(null)
    try {
      await client.post('/api/v1/schedules', {
        name: schedName.trim(),
        ...(schedCron.trim() ? { cron: schedCron.trim() } : {}),
        prompt: schedPrompt.trim(),
        workspaceDir: ws,
      })
      setSchedName('')
      setSchedPrompt('')
      await loadDiagnosticsAndPools()
      setSchedNotice(zh ? '已添加定时任务' : 'Schedule created')
    } catch (error) {
      setSchedNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setSchedBusy(false)
    }
  }

  const handleDeleteSchedule = async (scheduleId: string): Promise<void> => {
    if (client === null || schedBusy) return
    setSchedBusy(true)
    try {
      await client.delete(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`)
      await loadDiagnosticsAndPools()
    } catch (error) {
      setSchedNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setSchedBusy(false)
    }
  }

  const handleDecideIntervention = async (requestId: string, approve: boolean): Promise<void> => {
    if (client === null) return
    setDiagBusyId(requestId)
    try {
      await client.post(`/api/v1/watchdog/interventions/${encodeURIComponent(requestId)}/decide`, { approve })
      await loadDiagnosticsAndPools()
    } finally {
      setDiagBusyId(null)
    }
  }

  const builtinTabs: ReadonlyArray<{ readonly id: BuiltinTabId; readonly label: string; readonly icon: React.ReactElement }> = [
    { id: 'general', label: zh ? '通用与双模式' : 'General & Modes', icon: <IconSettingsOutlineRegular size={15} /> },
    { id: 'models', label: zh ? '模型与上下文' : 'Models & Context', icon: <IconPersonalizationOutlineRegular size={15} /> },
    { id: 'pools', label: zh ? '账号池与登录' : 'Pools & Sign-In', icon: <IconUserOutlineRegular size={15} /> },
    { id: 'mcp', label: zh ? 'MCP 服务配置' : 'MCP Servers', icon: <IconApiOutlineRegular size={15} /> },
    { id: 'feishu-autoloop', label: zh ? '飞书与自动循环' : 'Feishu & Autoloop', icon: <IconClockOutlineRegular size={15} /> },
    { id: 'cua', label: zh ? '桌面控制（CUA）' : 'Desktop control (CUA)', icon: <IconShieldOutlineRegular size={15} /> },
    { id: 'schedules', label: zh ? '定时任务' : 'Schedules', icon: <IconClockOutlineRegular size={15} /> },
    { id: 'diagnostics', label: zh ? '系统与诊断' : 'Diagnostics', icon: <IconShieldOutlineRegular size={15} /> },
  ]

  const resolveSlotLabel = (entry: (typeof pluginSections)[number]): string => {
    if (typeof entry.label === 'function') return entry.label()
    return entry.label ?? entry.id
  }

  const activePluginEntry = pluginSections.find((e) => `plugin:${e.id}` === activeTab)

  const headerTitle =
    builtinTabs.find((t) => t.id === activeTab)?.label ??
    (activePluginEntry !== undefined ? resolveSlotLabel(activePluginEntry) : zh ? '设置' : 'Settings')

  const bootManifest = typeof window !== 'undefined' ? window.__TZS_BOOT__ : undefined
  const buildInfo = bootManifest === undefined ? undefined
    : 'version' in bootManifest
      ? { version: bootManifest.version, build: bootManifest.build }
      : bootManifest.release === undefined
        ? undefined
        : { version: bootManifest.release.version, build: bootManifest.release.commit }
  const startupMode: AgentMode = preferences?.defaultMode ?? 'direct-chat'
  const defaultPreset: PermissionPreset = preferences?.defaultPermissionPreset ?? 'workspace-write'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={zh ? '设置' : 'Settings'}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100,
        background: 'var(--dsw-alias-bg-mask-1)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onClick={onClose}
    >
      <div className="tzs-settings-shell" onClick={(e) => e.stopPropagation()}>
        <nav className="tzs-settings-nav">
          <h2 className="tzs-settings-nav-title">{zh ? '设置中心' : 'Settings'}</h2>
          {builtinTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="tzs-nav-row"
              data-active={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
          {pluginSections.length > 0 && (
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l2)' }}>
              <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)', padding: '2px 10px 4px' }}>
                {zh ? '扩展插件设置' : 'Plugin Settings'}
              </div>
              {pluginSections.map((entry) => {
                const key = `plugin:${entry.id}`
                return (
                  <button
                    key={key}
                    type="button"
                    className="tzs-nav-row"
                    data-active={activeTab === key}
                    onClick={() => setActiveTab(key)}
                  >
                    <IconCordisPluginOutlineRegular size={15} />
                    <span>{resolveSlotLabel(entry)}</span>
                  </button>
                )
              })}
            </div>
          )}
        </nav>

        <div className="tzs-settings-content">
          <div className="tzs-settings-header">
            <span style={{ fontWeight: 600, fontSize: 15 }}>{headerTitle}</span>
            <Button variant="ghost" size="sm" onClick={onClose} aria-label={zh ? '关闭设置' : 'Close settings'}>
              ×
            </Button>
          </div>

          <div className="tzs-settings-scroll">
            {activeTab === 'general' && (
              <>
                <div className="tzs-settings-card">
                  <div className="tzs-settings-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>{zh ? '外观主题' : 'Appearance'}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {zh ? '切换浅色或深色界面主题（同步 Windows 标题栏）' : 'Switch Light or Dark interface theme'}
                      </div>
                    </div>
                    <SegmentedControl
                      options={[
                        { value: 'light', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><IconLightOutlineRegular size={14} />{zh ? '浅色' : 'Light'}</span> },
                        { value: 'dark', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><IconDarkOutlineRegular size={14} />{zh ? '深色' : 'Dark'}</span> },
                      ]}
                      value={dark ? 'dark' : 'light'}
                      onChange={(val) => {
                        onDarkChange(val === 'dark')
                        void onUpdatePreferences?.({ theme: val === 'dark' ? 'dark' : 'light' })
                      }}
                    />
                  </div>

                  <div className="tzs-settings-row" style={{ paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>{zh ? '界面语言' : 'Language'}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {zh ? '影响双模式对话、工单阶段、诊断与工作台文字' : 'Applies to dual modes, diagnostics, and UI chrome'}
                      </div>
                    </div>
                    <SegmentedControl
                      options={[
                        { value: 'zh-Hans', label: '简体中文' },
                        { value: 'en', label: 'English' },
                      ]}
                      value={locale}
                      onChange={(val) => {
                        const nextLoc = val === 'en' ? 'en' : 'zh-Hans'
                        onLocaleChange(nextLoc)
                        void onUpdatePreferences?.({ locale: nextLoc })
                      }}
                    />
                  </div>

                  <div className="tzs-settings-row" style={{ paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>{zh ? '默认启动模式（Domain C 持久化）' : 'Default Startup Mode'}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {zh ? '选择启动时默认进入 Direct Chat 对话或 SuperAgent 异步编排' : 'Choose whether startup opens Direct Chat or SuperAgent'}
                      </div>
                    </div>
                    <SegmentedControl
                      options={[
                        { value: 'direct-chat', label: 'Direct Chat' },
                        { value: 'superagent', label: 'SuperAgent' },
                      ]}
                      value={startupMode}
                      onChange={(val) => {
                        const mode = val === 'superagent' ? 'superagent' : 'direct-chat'
                        void onUpdatePreferences?.({ defaultMode: mode })
                      }}
                    />
                  </div>

                  <div className="tzs-settings-row" style={{ paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l1)' }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>{zh ? 'Direct Chat 默认权限预设' : 'Default Permission Preset'}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {zh ? '新建 Direct Chat 会话时默认应用的 L1–L7 安全策略' : 'Default L1–L7 safety preset applied to new Direct Chat sessions'}
                      </div>
                    </div>
                    <select
                      aria-label={zh ? '默认权限预设' : 'Default permission preset'}
                      className="tzs-chip-select"
                      value={defaultPreset}
                      onChange={(e) => void onUpdatePreferences?.({ defaultPermissionPreset: e.target.value as PermissionPreset })}
                    >
                      {PERMISSION_PRESET_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {zh ? opt.labelZh : opt.labelEn}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="tzs-settings-card">
                  <div className="tzs-settings-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>Tzs Desktop</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {buildInfo
                          ? `v${buildInfo.version}${buildInfo.build === undefined ? '' : ` (${buildInfo.build})`}`
                          : 'v0.1.0'}
                      </div>
                    </div>
                    <Tag tone="info">{zh ? '四域物理隔离' : '4-Domain Isolation'}</Tag>
                  </div>
                </div>
              </>
            )}

            {activeTab === 'models' && (
              <>
                {client !== null && <FailoverSettings api={client.wave2} models={models} zh={zh} onCatalogChanged={onRefreshCatalog} />}
                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>
                    {zh ? '默认执行模型（WorkBuddy / Our-Free-Model 自由切换）' : 'Default Execution Model'}
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                    {zh
                      ? '默认优先采用 WorkBuddy hy4-preview / hy4-flash，也可随时切换为 Our-Free-Model 线路。'
                      : 'Prioritizes WorkBuddy hy4-preview / hy4-flash by default; freely switchable across Our-Free-Model.'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      className="tzs-chip-select"
                      style={{ flex: 1, minWidth: 260, height: 36 }}
                      value={selectedModelKey}
                      onChange={(e) => onSelectedModelKeyChange(e.target.value)}
                    >
                      {models.map((m) => {
                        const key = `${m.provider}::${m.id}`
                        return (
                          <option key={key} value={key}>
                            {`${m.provider} · ${m.displayName ?? m.id}`}
                          </option>
                        )
                      })}
                    </select>
                    <Button variant="primary" size="sm" disabled={savingModel} onClick={() => void handleSaveDefaultModel()}>
                      {zh ? '设为默认模型' : 'Save Default'}
                    </Button>
                    <Button variant="outline" size="sm" disabled={probing} onClick={() => void handleProbePools()}>
                      <IconRefreshOutlineRegular size={14} />
                      <span style={{ marginLeft: 4 }}>{zh ? '刷新目录' : 'Refresh'}</span>
                    </Button>
                  </div>
                  {modelMessage !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{modelMessage}</div>
                  )}
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>
                    {zh ? 'SuperAgent 默认模型（与 Direct Chat 独立）' : 'SuperAgent Default Model (independent)'}
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                    {zh
                      ? '只影响新建工单；已有工单沿用创建时的模型快照，Direct Chat 切换模型不会改动这里。'
                      : 'Applies to new tickets only; existing tickets keep their creation snapshot. Direct Chat switching never moves it.'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      className="tzs-chip-select"
                      style={{ flex: 1, minWidth: 260, height: 36 }}
                      value={superAgentModelKey}
                      onChange={(e) => setSuperAgentModelKey(e.target.value)}
                    >
                      <option value="">{zh ? '（未设置，使用系统回退）' : '(unset, system fallback)'}</option>
                      {models.map((m) => {
                        const key = `${m.provider}::${m.id}`
                        return (
                          <option key={key} value={key}>
                            {`${m.provider} · ${m.displayName ?? m.id}`}
                          </option>
                        )
                      })}
                    </select>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={savingSuperAgentModel || superAgentModelKey.length === 0}
                      onClick={() => void handleSaveSuperAgentModel()}
                    >
                      {zh ? '设为 SuperAgent 默认' : 'Save SuperAgent Default'}
                    </Button>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                    {superAgentSourceText}
                  </div>
                  {superAgentModelMessage !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{superAgentModelMessage}</div>
                  )}
                </div>

                {contextProfile !== null && (
                  <div className="tzs-settings-card">
                    <div style={{ fontWeight: 500 }}>{zh ? 'ContextForge 上下文预算配置' : 'ContextForge Context Budget'}</div>
                    <pre
                      style={{
                        margin: 0,
                        padding: 12,
                        borderRadius: 10,
                        background: 'var(--dsw-alias-markdown-code-block)',
                        fontFamily: 'var(--ds-font-family-code)',
                        fontSize: 12,
                        overflowX: 'auto',
                      }}
                    >
                      {JSON.stringify(contextProfile, null, 2)}
                    </pre>
                  </div>
                )}
              </>
            )}

            {activeTab === 'pools' && (
              <>
                <div className="tzs-settings-card">
                  <div className="tzs-settings-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>{zh ? '账号池实时状态' : 'Account Pool Status'}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                        {zh
                          ? '可在此扫码登录、手动录入，或一键从本机已有外部配置导入账号。'
                          : 'Sign in via QR, add credentials manually, or import existing local plugin pools.'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <Button variant="outline" size="sm" disabled={importingPools} onClick={() => void handleImportExistingPools()}>
                        {importingPools ? (zh ? '导入中...' : 'Importing...') : zh ? '导入本机已有账号池' : 'Import Local Pools'}
                      </Button>
                      <Button variant="outline" size="sm" disabled={probing} onClick={() => void handleProbePools()}>
                        {zh ? '探测可用性' : 'Probe'}
                      </Button>
                    </div>
                  </div>
                  {poolNotice !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{poolNotice}</div>
                  )}
                  <div className="tzs-card-grid">
                    {['workbuddy', 'workbuddy-global', 'qoder', 'qodercn', 'trae', 'zcode'].map((route) => {
                      const stats = summarizePoolCounts(poolsMap[route])
                      return (
                        <div
                          key={route}
                          style={{
                            padding: '10px 12px',
                            borderRadius: 10,
                            border: '0.5px solid var(--dsw-alias-border-l2)',
                            background: 'var(--dsw-alias-bg-base)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <StateDot state={stats.usable > 0 ? 'done' : 'error'} />
                            <span style={{ fontWeight: 500, fontSize: 13 }}>{route}</span>
                          </div>
                          <span style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>
                            {`${String(stats.usable)} / ${String(stats.total)}`}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? 'WorkBuddy 扫码登录（CN / Global）' : 'WorkBuddy QR Sign-In'}</div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <SegmentedControl
                      options={[
                        { value: 'cn', label: zh ? '国内版 (workbuddy)' : 'CN (workbuddy)' },
                        { value: 'global', label: zh ? '国际版 (workbuddy-global)' : 'Global' },
                      ]}
                      value={oauthRegion}
                      onChange={(val) => setOauthRegion(val === 'global' ? 'global' : 'cn')}
                    />
                    <Button variant="primary" size="sm" onClick={() => void handleStartWorkBuddyOAuth()}>
                      {zh ? '生成登录二维码' : 'Generate QR'}
                    </Button>
                  </div>
                  {oauthStatus !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>{oauthStatus}</div>
                  )}
                  {oauthSession !== null && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 16, paddingTop: 4 }}>
                      <QrSvg value={oauthSession.authUrl} size={172} />
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)', maxWidth: 260 }}>
                          {zh ? '如无法手机扫码，也可以在默认浏览器中打开登录链接完成授权。' : 'You can also complete sign-in in your system browser.'}
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void window.tzsShell?.openExternal(oauthSession.authUrl)}
                        >
                          {zh ? '在浏览器打开登录链接' : 'Open Login URL'}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? 'Our-Free-Model / Channel-Pack 账号录入' : 'Add Channel-Pack Account'}</div>
                  <div className="tzs-settings-form-grid">
                    <select
                      className="tzs-chip-select"
                      style={{ height: 34, borderRadius: 8 }}
                      value={cpProvider}
                      onChange={(e) => setCpProvider(e.target.value)}
                    >
                      <option value="qoder">qoder</option>
                      <option value="qodercn">qodercn</option>
                      <option value="trae">trae</option>
                      <option value="zcode">zcode</option>
                    </select>
                    <input
                      type="text"
                      value={cpAccountId}
                      onChange={(e) => setCpAccountId(e.target.value)}
                      placeholder={zh ? '账号 ID' : 'Account ID'}
                      className="tzs-settings-input"
                    />
                    <input
                      type="text"
                      value={cpNickname}
                      onChange={(e) => setCpNickname(e.target.value)}
                      placeholder={zh ? '备注名称（可选）' : 'Nickname (optional)'}
                      className="tzs-settings-input"
                    />
                    <input
                      type="password"
                      value={cpToken}
                      onChange={(e) => setCpToken(e.target.value)}
                      placeholder={zh ? '凭据 Token / API Key' : 'Token / API Key'}
                      className="tzs-settings-input"
                    />
                  </div>
                  <div>
                    <Button variant="primary" size="sm" disabled={addingAccount || !cpAccountId.trim() || !cpToken.trim()} onClick={() => void handleAddChannelPackAccount()}>
                      {zh ? '保存账号到加密库' : 'Save Account'}
                    </Button>
                  </div>
                </div>
              </>
            )}

            {activeTab === 'mcp' && (
              <>
                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? '添加 MCP Server 连接（stdio / streamable-http）' : 'Add MCP Server'}</div>
                  <div className="tzs-settings-form-grid">
                    <input
                      type="text"
                      className="tzs-settings-input"
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      placeholder={zh ? '服务名称 (如 filesystem)' : 'Server name (e.g. filesystem)'}
                    />
                    <select
                      className="tzs-chip-select"
                      style={{ height: 34, borderRadius: 8 }}
                      value={mcpTransport}
                      onChange={(e) => setMcpTransport(e.target.value === 'streamable-http' ? 'streamable-http' : 'stdio')}
                    >
                      <option value="stdio">stdio</option>
                      <option value="streamable-http">streamable-http</option>
                    </select>
                    {mcpTransport === 'stdio' ? (
                      <>
                        <input
                          type="text"
                          className="tzs-settings-input"
                          value={mcpCommand}
                          onChange={(e) => setMcpCommand(e.target.value)}
                          placeholder={zh ? '命令 (如 npx / node / python)' : 'Command (e.g. npx / node)'}
                        />
                        <input
                          type="text"
                          className="tzs-settings-input"
                          value={mcpArgsText}
                          onChange={(e) => setMcpArgsText(e.target.value)}
                          placeholder={zh ? '参数 (空格分隔，如 -y @mcp/server)' : 'Args (space-separated)'}
                        />
                      </>
                    ) : (
                      <input
                        type="text"
                        className="tzs-settings-input"
                        style={{ gridColumn: '1 / -1' }}
                        value={mcpUrl}
                        onChange={(e) => setMcpUrl(e.target.value)}
                        placeholder="https://example.com/mcp"
                      />
                    )}
                  </div>
                  {mcpNotice !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{mcpNotice}</div>
                  )}
                  <div>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={
                        mcpBusy ||
                        !mcpName.trim() ||
                        (mcpTransport === 'stdio' ? !mcpCommand.trim() : !mcpUrl.trim())
                      }
                      onClick={() => void handleAddMcpServer()}
                    >
                      {zh ? '保存 MCP Server' : 'Save MCP Server'}
                    </Button>
                  </div>
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>
                    {zh ? `已配置的 MCP Servers (${String(mcpServers.length)})` : `Configured MCP Servers (${String(mcpServers.length)})`}
                  </div>
                  {mcpServers.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {zh ? '暂未配置自定义 MCP Server，可在上方添加或在“技能与 MCP”页从 142 套预设一键导入。' : 'No custom MCP servers configured yet.'}
                    </div>
                  ) : (
                    mcpServers.map((srv) => (
                      <div key={srv.name} className="tzs-settings-row" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-base)' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <strong style={{ fontSize: 13 }}>{srv.name}</strong>
                            <Tag tone="info">{srv.transport}</Tag>
                            <Tag tone={srv.enabled ? 'success' : 'neutral'}>{srv.enabled ? (zh ? '启用' : 'Enabled') : zh ? '停用' : 'Disabled'}</Tag>
                          </div>
                          <div style={{ fontSize: 11.5, fontFamily: 'var(--ds-font-family-code)', color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all', marginTop: 2 }}>
                            {srv.transport === 'stdio'
                              ? `${srv.command ?? ''} ${(srv.args ?? []).join(' ')}`.trim()
                              : srv.url ?? ''}
                          </div>
                        </div>
                        <Button variant="ghost" size="sm" disabled={mcpBusy} onClick={() => void handleRemoveMcpServer(srv.name)}>
                          <IconTrashOutlineRegular size={14} />
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {activeTab === 'schedules' && (
              <>
                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? '新建 Cron / 自动调度任务' : 'Create Scheduled Task'}</div>
                  <div className="tzs-settings-form-grid">
                    <input
                      type="text"
                      className="tzs-settings-input"
                      value={schedName}
                      onChange={(e) => setSchedName(e.target.value)}
                      placeholder={zh ? '任务名称 (如 每日回归巡检)' : 'Schedule name'}
                    />
                    <input
                      type="text"
                      className="tzs-settings-input"
                      value={schedCron}
                      onChange={(e) => setSchedCron(e.target.value)}
                      placeholder="Cron (e.g. 0 9 * * *)"
                    />
                    <input
                      type="text"
                      className="tzs-settings-input"
                      style={{ gridColumn: '1 / -1' }}
                      value={schedPrompt}
                      onChange={(e) => setSchedPrompt(e.target.value)}
                      placeholder={zh ? '自动执行提示词 (Prompt)' : 'Automation prompt'}
                    />
                  </div>
                  {schedNotice !== null && (
                    <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-business-primary)' }}>{schedNotice}</div>
                  )}
                  <div>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={schedBusy || !schedName.trim() || !schedPrompt.trim()}
                      onClick={() => void handleCreateSchedule()}
                    >
                      {zh ? '添加定时任务' : 'Add Schedule'}
                    </Button>
                  </div>
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>
                    {zh ? `已注册定时任务 (${String(schedules.length)})` : `Registered Schedules (${String(schedules.length)})`}
                  </div>
                  {schedules.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {zh ? '暂无定时调度任务。' : 'No schedules registered.'}
                    </div>
                  ) : (
                    schedules.map((item) => (
                      <div key={item.scheduleId} className="tzs-settings-row" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-base)' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 13 }}>{item.name}</strong>
                            {item.cron && <Tag tone="info">{item.cron}</Tag>}
                            <Tag tone={item.enabled ? 'success' : 'neutral'}>{item.enabled ? (zh ? '已启用' : 'Active') : zh ? '停用' : 'Paused'}</Tag>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginTop: 2 }}>
                            {item.prompt}
                          </div>
                        </div>
                        <Button variant="ghost" size="sm" disabled={schedBusy} onClick={() => void handleDeleteSchedule(item.scheduleId)}>
                          <IconTrashOutlineRegular size={14} />
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {activeTab === 'feishu-autoloop' && <FeishuAutoloopSettings client={client} zh={zh} />}
            {activeTab === 'cua' && <CuaSettings zh={zh} />}

            {activeTab === 'diagnostics' && (
              <>
                <div className="tzs-settings-card">
                  <div className="tzs-settings-row">
                    <span style={{ fontWeight: 500 }}>{zh ? '系统健康检查与 Windows 沙箱状态' : 'System Health & Sandbox Status'}</span>
                    <Button variant="ghost" size="sm" onClick={() => void loadDiagnosticsAndPools()}>
                      <IconRefreshOutlineRegular size={14} />
                    </Button>
                  </div>
                  {health !== null && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {health.checks.map((c) => {
                        const statusText =
                          c.status === 'ok'
                            ? panelLabel('healthOk', locale)
                            : c.status === 'degraded'
                              ? panelLabel('healthDegraded', locale)
                              : panelLabel('healthDown', locale)
                        return (
                          <div key={c.name} className="tzs-settings-row" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-base)' }}>
                            <span style={{ fontSize: 13 }}>{describeCheck(c.name, locale)}</span>
                            <Tag tone={c.status === 'ok' ? 'success' : 'warning'}>{statusText}</Tag>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {stateSnapshot !== null && (
                  <div className="tzs-settings-card">
                    <div style={{ fontWeight: 500 }}>{zh ? 'SuperAgent 队列与运行态' : 'SuperAgent Queue & Runtime'}</div>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 13 }}>
                      <Tag tone="neutral">{`${zh ? '排队' : 'Queue'}: ${String(stateSnapshot.queueDepth)}`}</Tag>
                      <Tag tone="neutral">{`${zh ? '后台任务' : 'Effects'}: ${String(stateSnapshot.effects.pending)}/${String(stateSnapshot.effects.running)}/${String(stateSnapshot.effects.failed)}`}</Tag>
                      <Tag tone="neutral">{`${zh ? '看门狗' : 'Watchdog'}: ${stateSnapshot.watchdog?.status ?? 'ok'}`}</Tag>
                    </div>
                  </div>
                )}

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? 'LSP 与浏览器驱动探测' : 'LSP & Browser-Use Discovery'}</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {browserDriver !== null && (
                      <Tag tone={browserDriver.driverAvailable ? 'success' : 'warning'}>
                        {browserDriver.driverAvailable
                          ? `Browser Ready (${browserDriver.driverPath ?? 'detected'})`
                          : zh ? '未检测到本机浏览器驱动' : 'Browser driver unavailable'}
                      </Tag>
                    )}
                    {lspServers.map((srv) => (
                      <Tag key={`${srv.language}-${srv.binary}`} tone={srv.state === 'ready' ? 'success' : 'neutral'}>
                        {`LSP ${srv.language}: ${srv.state}`}
                      </Tag>
                    ))}
                  </div>
                </div>

                <div className="tzs-settings-card">
                  <div style={{ fontWeight: 500 }}>{zh ? '看门狗巡检发现' : 'Watchdog Findings'}</div>
                  {findings.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {panelLabel('emptyFindings', locale)}
                    </div>
                  ) : (
                    findings.map((f) => (
                      <div key={f.findingId} className="tzs-settings-row" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-base)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <IconClockOutlineRegular size={14} />
                          <span style={{ fontSize: 13 }}>{`${f.kind} (${f.severity})`}</span>
                          <Tag tone="neutral">{`${String(f.occurrenceCount)}×`}</Tag>
                        </div>
                        {f.interventionRequestId !== undefined && (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={diagBusyId === f.interventionRequestId}
                              onClick={() => void handleDecideIntervention(f.interventionRequestId!, true)}
                            >
                              {zh ? '批准' : 'Approve'}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={diagBusyId === f.interventionRequestId}
                              onClick={() => void handleDecideIntervention(f.interventionRequestId!, false)}
                            >
                              {zh ? '拒绝' : 'Reject'}
                            </Button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {activePluginEntry !== undefined && (
              <PluginSlotBoundary>
                {typeof activePluginEntry.component === 'function'
                  ? React.createElement(activePluginEntry.component as React.ComponentType<Record<string, unknown>>, {
                      client,
                      locale,
                    })
                  : null}
              </PluginSlotBoundary>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
