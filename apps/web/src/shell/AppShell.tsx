/**
 * Tzs Main Desktop & Web Workbench Shell (`AppShell`).
 *
 * Implements DSH's three-column `AppFrame` + `SidebarRoot` layout geometry using
 * `@tzs/client-ui-theme` (`--dsw-*` tokens), `@tzs/client-ui-primitives`,
 * `@tzs/client-ui-dockkit`, and `@tzs/panel` telemetry labels, featuring an
 * independent **Direct Chat ⇄ SuperAgent** dual-mode switcher with isolated
 * Domain A/B state and non-interrupting background preservation (`§1.1`, `§7 #1`, `§11`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@tzs/cordis'
import {
  Button,
  ConnectionIndicator,
  IconClockOutlineRegular,
  IconCordisPluginOutlineRegular,
  IconDarkOutlineRegular,
  IconDatabaseOutlineRegular,
  IconFilesDiffOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLightOutlineRegular,
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconProjectAddOutlineRegular,
  IconSearchOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconSkillOutlineRegular,
  IconSlidersTwoOutlineRegular,
  SegmentedControl,
  StateDot,
  Tag,
  relativeTime,
  type StateDotState,
} from '@tzs/client-ui-primitives'
import { label as panelLabel } from '@tzs/panel'
import { TzsBrandWordmark, TzsLogoMark } from '../brand/TzsBrand.tsx'
import { ConversationView } from '../views/ConversationView.tsx'
import { DirectChatView, turnStateToDot } from '../views/DirectChatView.tsx'
import { RightWorkbench, type WorkbenchTabKind } from '../views/RightWorkbench.tsx'
import { SettingsModal } from '../views/SettingsModal.tsx'
import { PluginsView } from '../views/PluginsView.tsx'
import { SkillsMcpView } from '../views/SkillsMcpView.tsx'
import { MemoryView } from '../views/MemoryView.tsx'
import { AutomationsView } from '../views/AutomationsView.tsx'
import { ExternalClientPluginManager, type ClientPluginLoadState } from '../plugins/plugin-loader.ts'
import type {
  AgentMode,
  DirectSessionDetail,
  DirectSessionSummary,
  PluginSummary,
  UserPreferences,
} from '../api/host-client.ts'
import {
  TzsHostClient,
  resolveInitialHostConnection,
  type LlmCatalogModel,
  type LlmDefaultSelection,
  type TicketExecutionBinding,
  type TicketRunLog,
  type TicketStageView,
  type TicketSummary,
  type WorkspaceRecord,
} from '../api/host-client.ts'

export type { AgentMode }
export type Locale = 'zh-Hans' | 'en'
export type ActiveView =
  | { readonly kind: 'home' }
  | { readonly kind: 'chat'; readonly sessionId: string }
  | { readonly kind: 'ticket'; readonly ticketId: string }
  | { readonly kind: 'plugins' }
  | { readonly kind: 'skills' }
  | { readonly kind: 'memory' }
  | { readonly kind: 'automations' }

export interface DualModeViewState {
  readonly mode: AgentMode
  readonly activeView: ActiveView
  readonly lastDirectView: ActiveView
  readonly lastSuperAgentView: ActiveView
}

export function createInitialModeViews(mode: AgentMode = 'direct-chat'): DualModeViewState {
  return {
    mode,
    activeView: { kind: 'home' },
    lastDirectView: { kind: 'home' },
    lastSuperAgentView: { kind: 'home' },
  }
}

function isSharedOverlayView(view: ActiveView): boolean {
  return view.kind === 'plugins' || view.kind === 'skills' || view.kind === 'memory'
}

/**
 * Independently switch between `direct-chat` and `superagent` while preserving each
 * mode's last active conversation/ticket view and leaving running turns untouched.
 */
export function switchAgentModePreservingViews(
  current: DualModeViewState,
  nextMode: AgentMode,
): DualModeViewState {
  if (current.mode === nextMode) return current
  const savedDirect =
    current.mode === 'direct-chat' && !isSharedOverlayView(current.activeView)
      ? current.activeView
      : current.lastDirectView
  const savedSuper =
    current.mode === 'superagent' && !isSharedOverlayView(current.activeView)
      ? current.activeView
      : current.lastSuperAgentView

  const restoredView =
    nextMode === 'direct-chat'
      ? savedDirect.kind === 'ticket' || savedDirect.kind === 'automations'
        ? { kind: 'home' as const }
        : savedDirect
      : savedSuper.kind === 'chat'
        ? { kind: 'home' as const }
        : savedSuper

  return {
    mode: nextMode,
    activeView: restoredView,
    lastDirectView: savedDirect,
    lastSuperAgentView: savedSuper,
  }
}

export interface SuperAgentTelemetrySnapshot {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly watchdogStatus: string
  readonly activeFindings: number
  readonly attentionTickets: number
}

export function SuperAgentTelemetryBar({
  telemetry,
  locale,
  onOpenAutomations,
}: {
  readonly telemetry: SuperAgentTelemetrySnapshot
  readonly locale: Locale
  readonly onOpenAutomations: () => void
}): React.ReactElement {
  const zh = locale === 'zh-Hans'
  return (
    <div className="tzs-sa-telemetry-bar" role="region" aria-label={zh ? 'SuperAgent 运行遥测' : 'SuperAgent Telemetry'}>
      <div className="tzs-sa-metric">
        <StateDot state={telemetry.activeFindings > 0 ? 'warning' : telemetry.effects.running > 0 ? 'ongoing' : 'done'} />
        <span style={{ fontWeight: 500 }}>SuperAgent</span>
      </div>
      <Tag tone="neutral">{`${panelLabel('queueDepth', locale)}: ${String(telemetry.queueDepth)}`}</Tag>
      <Tag tone={telemetry.effects.failed > 0 ? 'danger' : 'info'}>
        {`${panelLabel('effects', locale)}: ${String(telemetry.effects.pending)}/${String(telemetry.effects.running)}/${String(telemetry.effects.failed)}`}
      </Tag>
      <Tag tone={telemetry.attentionTickets > 0 ? 'warning' : 'neutral'}>
        {zh
          ? `待人工确认工单: ${String(telemetry.attentionTickets)}`
          : `Attention tickets: ${String(telemetry.attentionTickets)}`}
      </Tag>
      <button
        type="button"
        className="tzs-chip-select"
        style={{ height: 24, fontSize: 12, marginLeft: 'auto' }}
        onClick={onOpenAutomations}
      >
        <IconClockOutlineRegular size={12} />
        <span>
          {telemetry.activeFindings > 0
            ? zh
              ? `Watchdog 告警 (${String(telemetry.activeFindings)})`
              : `Watchdog (${String(telemetry.activeFindings)})`
            : `${panelLabel('checkWatchdog', locale)}: ${telemetry.watchdogStatus}`}
        </span>
      </button>
    </div>
  )
}

export interface AppShellProps {
  readonly ctx: Context
}

const DEFAULT_SIDEBAR_WIDTH = 268
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 400
const DEFAULT_RIGHT_WIDTH = 420
const MIN_RIGHT_WIDTH = 300
const MAX_RIGHT_WIDTH = 680

function formatRelative(iso: string | undefined, locale: Locale): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return ''
  const rel = relativeTime(ts, Date.now())
  if (rel.unit === 'justNow') return locale === 'zh-Hans' ? '刚刚' : 'now'
  const n = rel.count ?? 1
  if (locale === 'zh-Hans') {
    const unitMap: Record<string, string> = {
      minute: '分钟',
      hour: '小时',
      day: '天',
      week: '周',
      month: '月',
      year: '年',
    }
    return `${String(n)}${unitMap[rel.unit] ?? ''}`
  }
  const shortMap: Record<string, string> = {
    minute: 'm',
    hour: 'h',
    day: 'd',
    week: 'w',
    month: 'mo',
    year: 'y',
  }
  return `${String(n)}${shortMap[rel.unit] ?? ''}`
}

function stageToDot(stage: TicketStageView, outcome?: string): StateDotState {
  switch (stage.stage) {
    case 'working':
      return 'ongoing'
    case 'person':
      return stage.action === 'failed' ? 'error' : 'warning'
    case 'ended':
      return outcome === 'dropped' || outcome === 'stopped' ? 'idle' : 'done'
    default:
      return 'idle'
  }
}

function folderLabel(path: string): string {
  const clean = path.replace(/[\\/]+$/u, '')
  const parts = clean.split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] ?? clean
}

export function AppShell({ ctx }: AppShellProps): React.ReactElement {
  const [locale, setLocale] = useState<Locale>(() => {
    if (typeof window === 'undefined') return 'zh-Hans'
    const saved = window.localStorage.getItem('tzs.locale')
    return saved === 'en' ? 'en' : 'zh-Hans'
  })
  const [dark, setDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    const saved = window.localStorage.getItem('tzs.theme')
    if (saved === 'dark') return true
    if (saved === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  })
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH)
  const [rightOpen, setRightOpen] = useState(false)
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH)
  const [dragging, setDragging] = useState<'left' | 'right' | null>(null)
  const [animating, setAnimating] = useState(false)

  const [modeViews, setModeViews] = useState<DualModeViewState>(() => createInitialModeViews('direct-chat'))
  const agentMode = modeViews.mode
  const activeView = modeViews.activeView
  const preferencesAppliedRef = useRef(false)

  const setActiveView = useCallback((view: ActiveView) => {
    setModeViews((prev) => ({
      ...prev,
      activeView: view,
      ...(prev.mode === 'direct-chat' && !isSharedOverlayView(view) ? { lastDirectView: view } : {}),
      ...(prev.mode === 'superagent' && !isSharedOverlayView(view) ? { lastSuperAgentView: view } : {}),
    }))
  }, [])

  const [preferences, setPreferences] = useState<UserPreferences | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'reconnecting' | 'offline'>('connecting')
  const clientRef = useRef<TzsHostClient | null>(null)

  const [tickets, setTickets] = useState<readonly TicketSummary[]>([])
  const [directSessions, setDirectSessions] = useState<readonly DirectSessionSummary[]>([])
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceRecord[]>([])
  const [collapsedDirs, setCollapsedDirs] = useState<Readonly<Record<string, boolean>>>({})
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [filterMode, setFilterMode] = useState<'all' | 'active' | 'done'>('all')

  const [superTelemetry, setSuperTelemetry] = useState<SuperAgentTelemetrySnapshot>({
    queueDepth: 0,
    effects: { pending: 0, running: 0, failed: 0 },
    watchdogStatus: 'healthy',
    activeFindings: 0,
    attentionTickets: 0,
  })

  const [models, setModels] = useState<readonly LlmCatalogModel[]>([])
  const [activeRunLog, setActiveRunLog] = useState<TicketRunLog | null>(null)
  const [activeArtifacts, setActiveArtifacts] = useState<readonly { readonly kind: string; readonly uri: string }[]>([])
  const [rightTabRequest, setRightTabRequest] = useState<{
    readonly tab: WorkbenchTabKind
    readonly nonce: number
  } | null>(null)
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('')
  const [selectedModelKey, setSelectedModelKey] = useState<string>('workbuddy::hy4-preview')
  const [promptText, setPromptText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const pluginManagerRef = useRef<ExternalClientPluginManager | null>(null)
  if (pluginManagerRef.current === null) {
    pluginManagerRef.current = new ExternalClientPluginManager()
  }
  const [pluginLoadState, setPluginLoadState] = useState<ClientPluginLoadState>(() =>
    pluginManagerRef.current!.getState(),
  )

  const zh = locale === 'zh-Hans'

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    if (dark) {
      document.body.setAttribute('data-ds-dark-theme', '')
      document.documentElement.setAttribute('data-theme', 'dark')
      window.localStorage.setItem('tzs.theme', 'dark')
    } else {
      document.body.removeAttribute('data-ds-dark-theme')
      document.documentElement.setAttribute('data-theme', 'light')
      window.localStorage.setItem('tzs.theme', 'light')
    }
    void window.tzsShell?.setTitleBarTheme(dark)
  }, [dark])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    document.documentElement.lang = locale
    window.localStorage.setItem('tzs.locale', locale)
    ctx.locale?.setLocale(locale === 'zh-Hans' ? 'zh' : locale)
  }, [locale, ctx])

  const updateHostPreferences = useCallback(async (patch: Partial<UserPreferences>): Promise<void> => {
    const client = clientRef.current
    if (client === null) return
    try {
      const res = await client.put<{ readonly preferences?: UserPreferences }>('/api/v1/preferences', patch)
      if (res.preferences !== undefined) {
        setPreferences(res.preferences)
      }
    } catch {
      // ignore transient persistence failure
    }
  }, [])

  const handleSwitchMode = useCallback(
    (nextMode: AgentMode): void => {
      setModeViews((prev) => switchAgentModePreservingViews(prev, nextMode))
      void updateHostPreferences({ lastActiveMode: nextMode })
    },
    [updateHostPreferences],
  )

  const syncExternalPlugins = useCallback(async () => {
    const client = clientRef.current
    const mgr = pluginManagerRef.current
    if (client === null || mgr === null) return
    try {
      const pluginsRes = await client.get<{ readonly items?: readonly PluginSummary[] }>('/api/v1/plugins')
      const items = pluginsRes.items ?? []
      const nextState = await mgr.sync(ctx, client.origin, items, (id, ok, err, generation) =>
        client.reportClientPluginStatus(id, ok, err, generation))
      setPluginLoadState(nextState)
    } catch {
      // ignore transient plugin sync errors
    }
  }, [ctx])

  const refreshData = useCallback(async () => {
    const client = clientRef.current
    if (client === null) return
    try {
      const [ticketsRes, bindingsRes, wsRes, modelsRes, defaultsRes, pluginsRes, sessionsRes, prefsRes, stateRes] =
        await Promise.all([
          client.get<{ readonly items?: readonly TicketSummary[] }>('/api/v1/tickets?limit=50'),
          client.get<{ readonly items?: readonly TicketExecutionBinding[] }>('/api/v1/tickets/bindings').catch(() => null),
          client.get<{ readonly items?: readonly WorkspaceRecord[] }>('/api/v1/workspaces').catch(() => null),
          client.get<{ readonly items?: readonly LlmCatalogModel[] }>('/api/v1/llm/models').catch(() => null),
          client.get<{ readonly defaults?: LlmDefaultSelection | null }>('/api/v1/llm/defaults').catch(() => null),
          client.get<{ readonly items?: readonly PluginSummary[] }>('/api/v1/plugins').catch(() => null),
          client.get<{ readonly items?: readonly DirectSessionSummary[] }>('/api/v1/sessions?limit=50').catch(() => null),
          client.get<{ readonly preferences?: UserPreferences }>('/api/v1/preferences').catch(() => null),
          client
            .get<{
              readonly queueDepth: number
              readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
              readonly watchdog?: { readonly status: string; readonly activeFindings: number } | undefined
            }>('/api/v1/state')
            .catch(() => null),
        ])

      const bindingMap = new Map<string, TicketExecutionBinding>()
      for (const b of bindingsRes?.items ?? []) {
        bindingMap.set(b.ticketId, b)
      }
      const mergedTickets = (ticketsRes.items ?? []).map((t) => {
        const b = bindingMap.get(t.ticketId)
        if (b === undefined) return t
        return {
          ...t,
          workspaceDir: b.workspaceDir,
          provider: b.provider,
          modelId: b.modelId,
        }
      })
      setTickets(mergedTickets)
      if (sessionsRes?.items !== undefined) {
        setDirectSessions(sessionsRes.items)
      }
      if (prefsRes?.preferences !== undefined) {
        setPreferences(prefsRes.preferences)
        if (!preferencesAppliedRef.current) {
          preferencesAppliedRef.current = true
          const initialMode = prefsRes.preferences.lastActiveMode ?? prefsRes.preferences.defaultMode
          setModeViews((prev) => switchAgentModePreservingViews(prev, initialMode))
          if (prefsRes.preferences.locale === 'en' || prefsRes.preferences.locale === 'zh-Hans') {
            setLocale(prefsRes.preferences.locale)
          }
          if (prefsRes.preferences.theme === 'dark') setDark(true)
          else if (prefsRes.preferences.theme === 'light') setDark(false)
        }
      }

      if (stateRes !== null) {
        setSuperTelemetry({
          queueDepth: stateRes.queueDepth,
          effects: stateRes.effects,
          watchdogStatus: stateRes.watchdog?.status ?? 'healthy',
          activeFindings: stateRes.watchdog?.activeFindings ?? 0,
          attentionTickets: mergedTickets.filter((t) => t.stage.stage === 'person').length,
        })
      }

      if (wsRes?.items !== undefined) {
        setWorkspaces(wsRes.items)
        setSelectedWorkspace((prev) => prev || wsRes.items?.[0]?.path || '')
      }
      if (modelsRes?.items !== undefined) {
        setModels(modelsRes.items)
      }
      if (defaultsRes?.defaults !== undefined && defaultsRes.defaults !== null) {
        const defKey = `${defaultsRes.defaults.provider}::${defaultsRes.defaults.modelId}`
        setSelectedModelKey((prev) => (prev === 'workbuddy::hy4-preview' ? defKey : prev))
      }
      if (pluginsRes?.items !== undefined && pluginManagerRef.current !== null) {
        const nextState = await pluginManagerRef.current.sync(
          ctx,
          client.origin,
          pluginsRes.items,
          (id, ok, err, generation) => client.reportClientPluginStatus(id, ok, err, generation),
        )
        setPluginLoadState(nextState)
      }
      setConnState('connected')
    } catch {
      setConnState('reconnecting')
    }
  }, [ctx])

  useEffect(() => {
    let active = true
    let unsubHost: (() => void) | undefined
    void (async () => {
      try {
        const conn = await resolveInitialHostConnection()
        if (!active) return
        const client = new TzsHostClient(conn)
        clientRef.current = client
        await refreshData()
        unsubHost = window.tzsShell?.onHostChanged?.((next) => {
          client.updateConnection(next)
          void refreshData()
        })
      } catch {
        if (active) setConnState('offline')
      }
    })()
    const timer = setInterval(() => {
      void refreshData()
    }, 5000)
    return () => {
      active = false
      clearInterval(timer)
      unsubHost?.()
      pluginManagerRef.current?.disposeAll()
    }
  }, [refreshData])

  useEffect(() => {
    if (dragging === null || typeof window === 'undefined') return
    const onMove = (e: PointerEvent): void => {
      if (dragging === 'left') {
        setSidebarWidth(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, e.clientX)))
      } else {
        setRightWidth(Math.min(MAX_RIGHT_WIDTH, Math.max(MIN_RIGHT_WIDTH, window.innerWidth - e.clientX)))
      }
    }
    const onUp = (): void => setDragging(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [dragging])

  const toggleSidebar = (): void => {
    setAnimating(true)
    setSidebarOpen((v) => !v)
    setTimeout(() => setAnimating(false), 320)
  }

  const handlePickWorkspace = async (): Promise<string | null> => {
    const picked = await window.tzsShell?.pickDirectory()
    if (!picked) return null
    setSelectedWorkspace(picked)
    if (clientRef.current !== null) {
      try {
        const added = await clientRef.current.post<WorkspaceRecord>('/api/v1/workspaces', { path: picked })
        setWorkspaces((prev) => {
          const rest = prev.filter((w) => w.path !== added.path)
          return [added, ...rest]
        })
        setSelectedWorkspace(added.path)
        return added.path
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error))
      }
    }
    return picked
  }

  const handleCreateDirectChat = async (initialPrompt?: string): Promise<void> => {
    if (submitting || clientRef.current === null) return
    let targetWorkspace = selectedWorkspace.trim()
    if (targetWorkspace.length === 0) {
      const picked = await handlePickWorkspace()
      if (!picked) {
        setErrorBanner(zh ? '请先选择一个本地项目工作区目录' : 'Please select a workspace directory first.')
        return
      }
      targetWorkspace = picked
    }
    setSubmitting(true)
    setErrorBanner(null)
    try {
      const [provider, modelId] = selectedModelKey.split('::')
      const created = await clientRef.current.post<DirectSessionDetail>('/api/v1/sessions', {
        workspaceDir: targetWorkspace,
        permissionPreset: preferences?.defaultPermissionPreset ?? 'workspace-write',
        ...(provider ? { provider } : {}),
        ...(modelId ? { modelId } : {}),
      })
      const trimmedPrompt = initialPrompt?.trim() ?? ''
      if (trimmedPrompt.length > 0) {
        await clientRef.current.post(`/api/v1/sessions/${encodeURIComponent(created.sessionId)}/messages`, {
          text: trimmedPrompt,
          delivery: 'prompt',
        })
        setPromptText('')
      }
      await refreshData()
      setModeViews((prev) => ({
        ...switchAgentModePreservingViews(prev, 'direct-chat'),
        activeView: { kind: 'chat', sessionId: created.sessionId },
        lastDirectView: { kind: 'chat', sessionId: created.sessionId },
      }))
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCreateTask = async (): Promise<void> => {
    const text = promptText.trim()
    if (text.length === 0 || submitting || clientRef.current === null) return
    if (agentMode === 'direct-chat') {
      await handleCreateDirectChat(text)
      return
    }
    let targetWorkspace = selectedWorkspace.trim()
    if (targetWorkspace.length === 0) {
      const picked = await handlePickWorkspace()
      if (!picked) {
        setErrorBanner(zh ? '请先选择一个本地项目工作区目录' : 'Please select a workspace directory first.')
        return
      }
      targetWorkspace = picked
    }
    setSubmitting(true)
    setErrorBanner(null)
    try {
      // SuperAgent tickets bind the SuperAgent default (or an explicit per-ticket override),
      // never the Direct Chat selector: the two modes keep independent model settings.
      const res = await clientRef.current.post<{ readonly ticketId?: string }>(
        '/api/v1/tasks',
        {
          text,
          workspaceDir: targetWorkspace,
        },
      )
      setPromptText('')
      await refreshData()
      if (res.ticketId) {
        setActiveView({ kind: 'ticket', ticketId: res.ticketId })
      }
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const groupedWorkspaces = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const filtered = tickets.filter((t) => {
      if (filterMode === 'active' && t.stage.stage === 'ended') return false
      if (filterMode === 'done' && t.stage.stage !== 'ended') return false
      if (q.length > 0) {
        const hay = `${t.title} ${t.workspaceDir ?? ''} ${t.ticketId}`.toLowerCase()
        return hay.includes(q)
      }
      return true
    })

    const map = new Map<string, { path: string; name: string; items: TicketSummary[] }>()
    for (const ws of workspaces) {
      map.set(ws.path, { path: ws.path, name: ws.name || folderLabel(ws.path), items: [] })
    }
    const defaultKey = '__default__'
    for (const ticket of filtered) {
      const key = ticket.workspaceDir && ticket.workspaceDir.trim().length > 0 ? ticket.workspaceDir : defaultKey
      let bucket = map.get(key)
      if (bucket === undefined) {
        bucket = {
          path: key,
          name: key === defaultKey ? (zh ? '默认工作区' : 'Default Workspace') : folderLabel(key),
          items: [],
        }
        map.set(key, bucket)
      }
      bucket.items.push(ticket)
    }
    if (map.size === 0) {
      map.set(defaultKey, {
        path: defaultKey,
        name: zh ? '默认工作区' : 'Default Workspace',
        items: [],
      })
    }
    return [...map.values()]
  }, [tickets, workspaces, searchQuery, filterMode, zh])

  const filteredDirectSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return directSessions.filter((s) => {
      const busy = s.turnState !== 'idle' && s.turnState !== 'cancelled' && s.turnState !== 'error'
      if (filterMode === 'active' && !busy && s.pendingApprovalCount + s.pendingQuestionCount === 0) return false
      if (filterMode === 'done' && busy) return false
      if (q.length > 0) {
        return `${s.title} ${s.workspaceDir} ${s.sessionId}`.toLowerCase().includes(q)
      }
      return true
    })
  }, [directSessions, searchQuery, filterMode])

  const modelOptions: readonly LlmCatalogModel[] = useMemo(() => {
    if (models.length > 0) return models
    return [
      { id: 'hy4-preview', provider: 'workbuddy', displayName: 'hy4-preview' },
      { id: 'hy4-flash', provider: 'workbuddy', displayName: 'hy4-flash' },
    ]
  }, [models])

  const gridTemplateColumns = [
    sidebarOpen ? `${String(sidebarWidth)}px` : '0px',
    'minmax(0, 1fr)',
    rightOpen ? `${String(rightWidth)}px` : '0px',
  ].join(' ')

  const slotPluginCount = ctx.slots?.listEntries('settings.section').length ?? 0

  return (
    <div
      className="tzs-frame"
      style={{ gridTemplateColumns }}
      data-animating={animating ? 'true' : undefined}
      data-dragging={dragging !== null ? 'true' : undefined}
      data-sidebar-collapsed={sidebarOpen ? 'false' : 'true'}
      data-agent-mode={agentMode}
    >
      <div className="tzs-caption-controls">
        <button
          type="button"
          className="tzs-caption-btn"
          onClick={toggleSidebar}
          title={zh ? '切换侧边栏' : 'Toggle Sidebar'}
          aria-label={zh ? '切换侧边栏' : 'Toggle Sidebar'}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>
        {!sidebarOpen && (
          <button
            type="button"
            className="tzs-caption-btn"
            onClick={() => (agentMode === 'direct-chat' ? void handleCreateDirectChat() : setActiveView({ kind: 'home' }))}
            title={agentMode === 'direct-chat' ? (zh ? '新建对话' : 'New Direct Chat') : zh ? '新建任务' : 'New Task'}
            aria-label={zh ? '新建' : 'New'}
          >
            <IconNewChatOutlineRegular size={16} />
          </button>
        )}
      </div>

      {/* Left Sidebar Column */}
      <aside className="tzs-sidebar-col" aria-label={zh ? '侧边导航' : 'Sidebar'}>
        <div className="tzs-sidebar-inner">
          <div className="tzs-sidebar-brand-row">
            <div className="tzs-sidebar-brand-identity">
              <TzsLogoMark size={24} />
              <TzsBrandWordmark size={17} />
            </div>
            <ConnectionIndicator state={connState} />
          </div>

          {/* Independent Dual-Mode Switcher */}
          <div style={{ padding: '2px 4px 4px' }}>
            <SegmentedControl
              options={[
                { value: 'direct-chat', label: 'Direct Chat' },
                { value: 'superagent', label: 'SuperAgent' },
              ]}
              value={agentMode}
              onChange={(val) => handleSwitchMode(val === 'superagent' ? 'superagent' : 'direct-chat')}
            />
          </div>

          <button
            type="button"
            className="tzs-new-session-btn"
            onClick={() => (agentMode === 'direct-chat' ? void handleCreateDirectChat() : setActiveView({ kind: 'home' }))}
          >
            <IconNewChatOutlineRegular size={16} />
            <span>
              {agentMode === 'direct-chat'
                ? zh
                  ? '新建 Direct Chat'
                  : 'New Direct Chat'
                : zh
                  ? '新建 SuperAgent 工单'
                  : 'New SuperAgent Task'}
            </span>
          </button>

          <nav className="tzs-nav-list">
            <button
              type="button"
              className="tzs-nav-row"
              data-active={activeView.kind === 'plugins'}
              onClick={() => setActiveView({ kind: 'plugins' })}
            >
              <IconCordisPluginOutlineRegular size={16} />
              <span>{zh ? '插件' : 'Plugins'}</span>
            </button>
            <button
              type="button"
              className="tzs-nav-row"
              data-active={activeView.kind === 'skills'}
              onClick={() => setActiveView({ kind: 'skills' })}
            >
              <IconSkillOutlineRegular size={16} />
              <span>{zh ? '技能与 MCP' : 'Skills & MCP'}</span>
            </button>
            <button
              type="button"
              className="tzs-nav-row"
              data-active={activeView.kind === 'memory'}
              onClick={() => setActiveView({ kind: 'memory' })}
            >
              <IconDatabaseOutlineRegular size={16} />
              <span>{zh ? '记忆库' : 'Memory'}</span>
            </button>
            {agentMode === 'superagent' && (
              <button
                type="button"
                className="tzs-nav-row"
                data-active={activeView.kind === 'automations'}
                onClick={() => setActiveView({ kind: 'automations' })}
              >
                <IconClockOutlineRegular size={16} />
                <span style={{ flex: 1 }}>{zh ? '自动化与看门狗' : 'Automations'}</span>
                {superTelemetry.activeFindings > 0 && (
                  <Tag tone="warning">{superTelemetry.activeFindings}</Tag>
                )}
              </button>
            )}
          </nav>

          {/* Isolated Mode Session / Workspace List */}
          <div className="tzs-workspace-region">
            <div className="tzs-workspace-header">
              <span>
                {agentMode === 'direct-chat'
                  ? zh
                    ? 'Direct Chat 会话'
                    : 'Direct Chat Sessions'
                  : zh
                    ? 'SuperAgent 工作区与工单'
                    : 'SuperAgent Workspaces'}
              </span>
              <div className="tzs-workspace-actions">
                <button
                  type="button"
                  className="tzs-icon-mini"
                  title={zh ? '搜索会话' : 'Search sessions'}
                  onClick={() => setSearchOpen((v) => !v)}
                >
                  <IconSearchOutlineRegular size={14} />
                </button>
                <button
                  type="button"
                  className="tzs-icon-mini"
                  title={zh ? '筛选状态' : 'Filter'}
                  onClick={() =>
                    setFilterMode((m) => (m === 'all' ? 'active' : m === 'active' ? 'done' : 'all'))
                  }
                >
                  <IconSlidersTwoOutlineRegular size={14} />
                </button>
                <button
                  type="button"
                  className="tzs-icon-mini"
                  title={zh ? '添加工作区' : 'Add workspace'}
                  onClick={() => void handlePickWorkspace()}
                >
                  <IconProjectAddOutlineRegular size={14} />
                </button>
              </div>
            </div>

            {searchOpen && (
              <div style={{ padding: '0 8px 6px' }}>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={zh ? '搜索对话、工作区或工单...' : 'Search sessions, workspaces...'}
                  style={{
                    width: '100%',
                    height: 28,
                    padding: '0 8px',
                    boxSizing: 'border-box',
                    borderRadius: 6,
                    border: '0.5px solid var(--dsw-alias-border-l3)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontSize: 12.5,
                  }}
                />
              </div>
            )}

            <div className="tzs-workspace-scroll">
              {agentMode === 'direct-chat' ? (
                <div className="tzs-ws-group">
                  {filteredDirectSessions.length === 0 ? (
                    <div style={{ padding: '12px 10px', fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {zh ? '暂无 Direct Chat 对话，点击上方新建或直接在右侧提问。' : 'No Direct Chat sessions yet.'}
                    </div>
                  ) : (
                    filteredDirectSessions.map((session) => {
                      const isActive =
                        activeView.kind === 'chat' && activeView.sessionId === session.sessionId
                      const attentionCount = session.pendingApprovalCount + session.pendingQuestionCount
                      return (
                        <button
                          key={session.sessionId}
                          type="button"
                          className="tzs-session-row"
                          style={{ paddingLeft: 12 }}
                          data-active={isActive}
                          onClick={() => {
                            setActiveView({ kind: 'chat', sessionId: session.sessionId })
                            if (session.workspaceDir) setSelectedWorkspace(session.workspaceDir)
                          }}
                          title={session.title}
                        >
                          <StateDot state={turnStateToDot(session.turnState)} />
                          <span className="tzs-session-title">{session.title || session.sessionId}</span>
                          {attentionCount > 0 && <Tag tone="warning">{attentionCount}</Tag>}
                          <span className="tzs-session-time">
                            {formatRelative(session.updatedAt, locale)}
                          </span>
                        </button>
                      )
                    })
                  )}
                </div>
              ) : (
                groupedWorkspaces.map((group) => {
                  const isCollapsed = collapsedDirs[group.path] === true
                  return (
                    <div key={group.path} className="tzs-ws-group">
                      <button
                        type="button"
                        className="tzs-ws-folder-row"
                        onClick={() =>
                          setCollapsedDirs((prev) => ({ ...prev, [group.path]: !isCollapsed }))
                        }
                        title={group.path === '__default__' ? group.name : group.path}
                      >
                        {isCollapsed ? (
                          <IconFolderCloseRegular size={15} />
                        ) : (
                          <IconFolderOpenRegular size={15} />
                        )}
                        <span className="tzs-ws-folder-name">{group.name}</span>
                        {group.items.length > 0 && (
                          <span className="tzs-session-time">{group.items.length}</span>
                        )}
                      </button>
                      {!isCollapsed &&
                        group.items.map((ticket) => {
                          const isActive =
                            activeView.kind === 'ticket' && activeView.ticketId === ticket.ticketId
                          return (
                            <button
                              key={ticket.ticketId}
                              type="button"
                              className="tzs-session-row"
                              data-active={isActive}
                              onClick={() => {
                                setActiveView({ kind: 'ticket', ticketId: ticket.ticketId })
                                if (ticket.workspaceDir) setSelectedWorkspace(ticket.workspaceDir)
                              }}
                              title={ticket.title}
                            >
                              <StateDot state={stageToDot(ticket.stage, ticket.outcome)} />
                              <span className="tzs-session-title">{ticket.title || ticket.ticketId}</span>
                              <span className="tzs-session-time">
                                {formatRelative(ticket.latestReport?.at, locale)}
                              </span>
                            </button>
                          )
                        })}
                    </div>
                  )
                })
              )}
            </div>
          </div>

          <div className="tzs-sidebar-footer">
            <button
              type="button"
              className="tzs-nav-row"
              style={{ flex: 1, height: 32 }}
              onClick={() => setSettingsOpen(true)}
            >
              <IconSettingsOutlineRegular size={15} />
              <span>{zh ? '设置' : 'Settings'}</span>
              {slotPluginCount > 0 && <Tag tone="info">{slotPluginCount}</Tag>}
            </button>
            <button
              type="button"
              className="tzs-icon-mini"
              style={{ width: 30, height: 30 }}
              title={dark ? (zh ? '切换浅色' : 'Light theme') : zh ? '切换深色' : 'Dark theme'}
              onClick={() => {
                const next = !dark
                setDark(next)
                void updateHostPreferences({ theme: next ? 'dark' : 'light' })
              }}
            >
              {dark ? <IconLightOutlineRegular size={15} /> : <IconDarkOutlineRegular size={15} />}
            </button>
            <button
              type="button"
              className="tzs-icon-mini"
              style={{ width: 32, height: 30, fontSize: 11.5, fontWeight: 500 }}
              title={zh ? '切换语言' : 'Switch language'}
              onClick={() => {
                const nextLoc: Locale = locale === 'zh-Hans' ? 'en' : 'zh-Hans'
                setLocale(nextLoc)
                void updateHostPreferences({ locale: nextLoc })
              }}
            >
              {zh ? 'EN' : '中'}
            </button>
          </div>
        </div>
      </aside>

      {sidebarOpen && (
        <div
          className="tzs-drag-handle"
          style={{ left: sidebarWidth }}
          data-active={dragging === 'left' ? 'true' : undefined}
          onPointerDown={() => setDragging('left')}
        />
      )}

      {/* Center Canvas Column */}
      <main className="tzs-center-col">
        <div className="tzs-center-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Tag tone={agentMode === 'direct-chat' ? 'info' : 'warning'}>
              {agentMode === 'direct-chat' ? 'Direct Chat' : 'SuperAgent'}
            </Tag>
            <span style={{ fontSize: 13.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeView.kind === 'home'
                ? agentMode === 'direct-chat'
                  ? zh
                    ? 'Direct Chat 即时对话'
                    : 'Direct Chat'
                  : zh
                    ? 'SuperAgent 异步编排台'
                    : 'SuperAgent Workbench'
                : activeView.kind === 'chat'
                  ? directSessions.find((s) => s.sessionId === activeView.sessionId)?.title ?? activeView.sessionId
                  : activeView.kind === 'plugins'
                    ? zh
                      ? '插件管理'
                      : 'Plugins'
                    : activeView.kind === 'skills'
                      ? zh
                        ? '技能与 MCP 预设'
                        : 'Skills & MCP'
                      : activeView.kind === 'memory'
                        ? zh
                          ? 'AME 记忆库'
                          : 'AME Memory'
                        : activeView.kind === 'automations'
                          ? zh
                            ? '自动化与看门狗'
                            : 'Automations & Watchdog'
                          : tickets.find((t) => t.ticketId === activeView.ticketId)?.title ?? activeView.ticketId}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => handleSwitchMode(agentMode === 'direct-chat' ? 'superagent' : 'direct-chat')}
              title={zh ? '切换 Direct Chat ⇄ SuperAgent 模式（不中断后台任务）' : 'Switch Direct Chat ⇄ SuperAgent without interrupting running work'}
            >
              <span>{agentMode === 'direct-chat' ? (zh ? '切至 SuperAgent' : 'Switch to SuperAgent') : zh ? '切至 Direct Chat' : 'Switch to Direct Chat'}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setRightOpen((v) => !v)}
              title={zh ? '展开右侧工作台（文件 / Diff / 终端 / 浏览器）' : 'Toggle Right Workbench'}
            >
              <IconFilesDiffOutlineRegular size={15} />
              <span style={{ marginLeft: 4 }}>{zh ? '工作台' : 'Workbench'}</span>
            </Button>
          </div>
        </div>

        {/* SuperAgent Operational Telemetry Strip */}
        {agentMode === 'superagent' && (activeView.kind === 'home' || activeView.kind === 'ticket') && (
          <SuperAgentTelemetryBar
            telemetry={superTelemetry}
            locale={locale}
            onOpenAutomations={() => setActiveView({ kind: 'automations' })}
          />
        )}

        <div className="tzs-center-body">
          {activeView.kind === 'home' && (
            <div className="tzs-hero-shell">
              <div className="tzs-hero-brand">
                <TzsLogoMark size={56} />
                <h1 className="tzs-hero-title">
                  {agentMode === 'direct-chat'
                    ? zh
                      ? 'Direct Chat：即时多轮编程与工程辅助'
                      : 'Direct Chat: Interactive Coding & Reasoning'
                    : zh
                      ? 'SuperAgent：多工单异步自主交付'
                      : 'SuperAgent: Autonomous Ticket Orchestration'}
                </h1>
                <p className="tzs-hero-sub">
                  {agentMode === 'direct-chat'
                    ? zh
                      ? 'Domain A 独立会话：支持 @文件/@会话 引用、/斜杠命令、图片附件、命令审批与交互 PTY'
                      : 'Isolated Domain A session with @mentions, /commands, attachments, approvals, and PTY'
                    : zh
                      ? 'Domain B Schema v11 单写者编排：后台异步调度、Git 变更、看门狗巡检与人工裁决闭环'
                      : 'Isolated Domain B Schema v11 orchestration with async tickets, Git diffs, and Watchdog'}
                </p>
              </div>

              <div className="tzs-composer-card">
                <textarea
                  className="tzs-composer-textarea"
                  value={promptText}
                  onChange={(e) => setPromptText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault()
                      void handleCreateTask()
                    }
                  }}
                  placeholder={
                    agentMode === 'direct-chat'
                      ? zh
                        ? '输入问题、@引用文件或命令，立即开启 Direct Chat 对话... (Ctrl+Enter)'
                        : 'Start a Direct Chat session with @file mentions or commands... (Ctrl+Enter)'
                      : zh
                        ? '描述你的工程需求或粘贴需求文档，下发给 SuperAgent 后台工单自主完成并验收... (Ctrl+Enter)'
                        : 'Describe an asynchronous engineering ticket for SuperAgent to deliver... (Ctrl+Enter)'
                  }
                />
                {errorBanner !== null && (
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-error-primary)' }}>
                    {errorBanner}
                  </div>
                )}
                <div className="tzs-composer-bar">
                  <div className="tzs-composer-controls">
                    <button
                      type="button"
                      className="tzs-chip-select"
                      onClick={() => void handlePickWorkspace()}
                    >
                      <IconFolderOpenRegular size={14} />
                      <span>
                        {selectedWorkspace
                          ? folderLabel(selectedWorkspace)
                          : zh
                            ? '选择项目目录'
                            : 'Select workspace'}
                      </span>
                    </button>
                    <select
                      aria-label={zh ? '选择模型' : 'Select model'}
                      className="tzs-chip-select"
                      value={selectedModelKey}
                      onChange={(e) => setSelectedModelKey(e.target.value)}
                    >
                      {modelOptions.map((m) => {
                        const key = `${m.provider}::${m.id}`
                        return (
                          <option key={key} value={key}>
                            {`${m.provider} · ${m.displayName ?? m.id}`}
                          </option>
                        )
                      })}
                    </select>
                  </div>
                  <button
                    type="button"
                    className="tzs-send-btn"
                    disabled={submitting || promptText.trim().length === 0}
                    onClick={() => void handleCreateTask()}
                    title={agentMode === 'direct-chat' ? (zh ? '发起对话' : 'Start chat') : zh ? '下发工单' : 'Submit ticket'}
                  >
                    <IconSendOutlineRegular size={15} />
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeView.kind === 'chat' && clientRef.current !== null && (
            <DirectChatView
              key={activeView.sessionId}
              client={clientRef.current}
              sessionId={activeView.sessionId}
              locale={locale}
              models={modelOptions}
              sessions={directSessions}
              onSessionMutated={() => void refreshData()}
              onSessionDeleted={() => {
                setActiveView({ kind: 'home' })
                void refreshData()
              }}
              onOpenWorkbenchTab={(tab) => {
                setRightOpen(true)
                setRightTabRequest({ tab, nonce: Date.now() })
              }}
            />
          )}

          {activeView.kind === 'ticket' && clientRef.current !== null && (
            <ConversationView
              key={activeView.ticketId}
              client={clientRef.current}
              ticketId={activeView.ticketId}
              locale={locale}
              onRunLogLoaded={setActiveRunLog}
              onArtifactsLoaded={setActiveArtifacts}
              onTicketMutated={() => void refreshData()}
              onOpenDiffTab={() => {
                setRightOpen(true)
                setRightTabRequest({ tab: 'diff', nonce: Date.now() })
              }}
            />
          )}

          {activeView.kind === 'plugins' && clientRef.current !== null && (
            <PluginsView
              client={clientRef.current}
              locale={locale}
              loadState={pluginLoadState}
              onSyncPlugins={syncExternalPlugins}
            />
          )}

          {activeView.kind === 'skills' && clientRef.current !== null && (
            <SkillsMcpView client={clientRef.current} locale={locale} />
          )}

          {activeView.kind === 'memory' && clientRef.current !== null && (
            <MemoryView client={clientRef.current} locale={locale} />
          )}

          {activeView.kind === 'automations' && clientRef.current !== null && (
            <AutomationsView client={clientRef.current} locale={locale} />
          )}
        </div>
      </main>

      {rightOpen && (
        <div
          className="tzs-drag-handle"
          style={{ left: `calc(100% - ${String(rightWidth)}px)` }}
          data-active={dragging === 'right' ? 'true' : undefined}
          onPointerDown={() => setDragging('right')}
        />
      )}

      <aside className="tzs-right-col" aria-label={zh ? '右侧工作台' : 'Right Workbench'}>
        {rightOpen && (
          <RightWorkbench
            client={clientRef.current}
            workspaceDir={
              activeView.kind === 'ticket'
                ? activeRunLog?.config?.workspaceDir ?? selectedWorkspace
                : activeView.kind === 'chat'
                  ? directSessions.find((s) => s.sessionId === activeView.sessionId)?.workspaceDir ?? selectedWorkspace
                  : selectedWorkspace
            }
            runLog={activeView.kind === 'ticket' ? activeRunLog : null}
            ticketArtifacts={activeView.kind === 'ticket' ? activeArtifacts : []}
            locale={locale}
            sessionId={activeView.kind === 'chat' ? activeView.sessionId : undefined}
            onSessionContinued={(sessionId) => {
              setActiveView({ kind: 'chat', sessionId })
              void refreshData()
            }}
            requestedTab={rightTabRequest?.tab}
            requestedTabNonce={rightTabRequest?.nonce}
            onClose={() => setRightOpen(false)}
          />
        )}
      </aside>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        client={clientRef.current}
        ctx={ctx}
        locale={locale}
        onLocaleChange={setLocale}
        dark={dark}
        onDarkChange={setDark}
        models={modelOptions}
        selectedModelKey={selectedModelKey}
        onSelectedModelKeyChange={setSelectedModelKey}
        onRefreshCatalog={() => void refreshData()}
        preferences={preferences}
        onUpdatePreferences={updateHostPreferences}
        defaultWorkspaceDir={selectedWorkspace}
      />
    </div>
  )
}
