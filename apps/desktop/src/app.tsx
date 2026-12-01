/**
 * Root React desktop application shell (`08 §3–§4`).
 *
 * Pure projection over the loopback management API via `@tzs/panel`: zero Cordis runtime in the
 * Renderer, zero Node/Host internals, and zero iframe Host HTML. All user-facing status/error
 * sentences are localized by code through `@tzs/panel` (`00-specification.md:8`).
 * @module @tzs/desktop/app
 */

import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { FindingView } from '@tzs/contracts'
import {
  ErrorNote,
  FindingList,
  HealthBoard,
  LOCALES,
  LlmSettingsPanel,
  PanelError,
  RunTimeline,
  Slot,
  StageBadge,
  StateBoard,
  TaskComposer,
  TicketDetailPanel,
  TicketList,
  label,
  usePanel,
  valueOf,
  type DecideAction,
  type FetchLike,
  type Locale,
  type Panel,
  type PanelLlmModelSummary,
  type PanelLlmProviderSummary,
  type PanelTicketRunEvent,
  type PanelTicketRunLogResponse,
  type PanelWorkBuddyOAuthPoll,
  type PanelWorkBuddyOAuthStart,
} from '@tzs/panel'

/** Top-level workspace sections navigable inside a desktop window. */
export type DesktopRoute = 'tickets' | 'new-task' | 'llm' | 'health' | 'state' | 'findings'

/** Props accepted by {@link DesktopApp}. */
export interface DesktopAppProps {
  /** Shared loopback origin announced by the desktop Host (`§8.13`). */
  readonly origin: string
  /** Shared bearer token handed by the Shell (`§8.0`, `§8.13`). */
  readonly token: string
  /** Initial interface locale (`'zh-Hans'` or `'en'`). */
  readonly initialLocale?: Locale
  /** Optional IANA timezone for formatting UTC instants locally (`§7.2`). */
  readonly timeZone?: string
  /** Initial active navigation route for this window. */
  readonly initialRoute?: DesktopRoute
  /** Optional watchdog findings snapshot projected in the findings view. */
  readonly initialFindings?: readonly FindingView[]
  /** Optional top-level connection or runtime error to render via {@link ErrorNote}. */
  readonly initialError?: PanelError
  /** Optional relative/data URL for the official circular Tzs logo image. */
  readonly logoSrc?: string
  /** Optional injected fetch implementation forwarded to {@link usePanel}. */
  readonly fetch?: FetchLike
  /** Optional pre-wired panel controller override for deterministic SSR/testing. */
  readonly panel?: Panel
  /** Optional native directory picker provided by the Electron preload bridge. */
  readonly pickDirectory?: () => Promise<string | null>
  /** Optional external browser opener (for WorkBuddy OAuth login). */
  readonly openExternal?: (url: string) => Promise<void>
  /** Optional Windows titlebar overlay theme sync callback. */
  readonly setTitleBarTheme?: (dark: boolean) => Promise<void>
}

const SYSTEM_ROUTES: readonly DesktopRoute[] = ['llm', 'health', 'state', 'findings']

function toPanelError(error: unknown): PanelError {
  if (error instanceof PanelError) return error
  return new PanelError('internal', error instanceof Error ? error.message : String(error), 0)
}

function SidebarIcon({
  name,
}: {
  readonly name: 'panel' | 'new' | 'models' | 'health' | 'state' | 'findings' | 'diff' | 'theme'
}): ReactElement {
  switch (name) {
    case 'panel':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
          <path d="M6 2.5V13.5" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      )
    case 'new':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 3.25V12.75M3.25 8H12.75"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'models':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.35" />
          <path
            d="M8 2.2V3.8M8 12.2V13.8M2.2 8H3.8M12.2 8H13.8M3.9 3.9L5 5M11 11L12.1 12.1M12.1 3.9L11 5M5 11L3.9 12.1"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'health':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M2.5 8.5H5L6.5 4.5L9.5 11.5L11 8.5H13.5"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'state':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2.5" y="3" width="11" height="3" rx="1" stroke="currentColor" strokeWidth="1.35" />
          <rect x="2.5" y="10" width="11" height="3" rx="1" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      )
    case 'findings':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 2.5L13.5 12.5H2.5L8 2.5Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path d="M8 6.5V9.2M8 10.8V11" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
        </svg>
      )
    case 'diff':
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
          <path d="M10 2.5V13.5" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      )
    case 'theme':
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M12.5 9.8A5.2 5.2 0 1 1 6.2 3.5a4.2 4.2 0 0 0 6.3 6.3Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      )
  }
}

/**
 * Root desktop Renderer component composing `@tzs/panel` views (`08 §3–§4`).
 * @param props - Host origin, bearer token, locale, route, and optional injected state.
 * @returns the rendered desktop shell React tree.
 */
export function DesktopApp({
  origin,
  token,
  initialLocale = 'zh-Hans',
  timeZone,
  initialRoute = 'tickets',
  initialFindings = [],
  initialError,
  logoSrc,
  fetch: fetchImpl,
  panel: injectedPanel,
  pickDirectory,
  openExternal,
  setTitleBarTheme,
}: DesktopAppProps): ReactElement {
  const [locale, setLocale] = useState<Locale>(initialLocale)
  const [route, setRoute] = useState<DesktopRoute>(initialRoute)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false)
  const [rightbarOpen, setRightbarOpen] = useState<boolean>(false)
  const [darkTheme, setDarkTheme] = useState<boolean>(false)
  const [writeError, setWriteError] = useState<PanelError | undefined>(initialError)
  const [findings, setFindings] = useState<readonly FindingView[]>(initialFindings)

  const [providers, setProviders] = useState<readonly PanelLlmProviderSummary[]>([])
  const [models, setModels] = useState<readonly PanelLlmModelSummary[]>([])
  const [pools, setPools] = useState<Readonly<Record<string, unknown>>>({})
  const [defaultProvider, setDefaultProvider] = useState<string>('workbuddy')
  const [defaultModelId, setDefaultModelId] = useState<string>('hy4-preview')
  const [llmBusy, setLlmBusy] = useState<boolean>(false)
  const [llmNotice, setLlmNotice] = useState<string | undefined>(undefined)
  const [oauthRegion, setOAuthRegion] = useState<'cn' | 'global'>('cn')
  const [oauthSession, setOAuthSession] = useState<PanelWorkBuddyOAuthStart | undefined>(undefined)
  const [oauthPoll, setOAuthPoll] = useState<PanelWorkBuddyOAuthPoll | undefined>(undefined)
  const [cpProvider, setCpProvider] = useState<string>('qoder')
  const [cpAccountId, setCpAccountId] = useState<string>('')
  const [cpNickname, setCpNickname] = useState<string>('')
  const [cpSecret, setCpSecret] = useState<string>('')

  const [workspaceDir, setWorkspaceDir] = useState<string>('')
  const [promptText, setPromptText] = useState<string>('')
  const [taskProvider, setTaskProvider] = useState<string>('workbuddy')
  const [taskModelId, setTaskModelId] = useState<string>('hy4-preview')
  const [maxSteps, setMaxSteps] = useState<number>(24)
  const [creatingTask, setCreatingTask] = useState<boolean>(false)

  const [activeTicketId, setActiveTicketId] = useState<string | undefined>(undefined)
  const [runLog, setRunLog] = useState<PanelTicketRunLogResponse | undefined>(undefined)
  const [liveEvents, setLiveEvents] = useState<readonly PanelTicketRunEvent[]>([])

  const hookPanel = usePanel({
    origin,
    token,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  })
  const panel = injectedPanel ?? hookPanel
  const tzProps = timeZone === undefined ? {} : { timeZone }
  const activeError = writeError ?? initialError
  const loadedDetail = valueOf(panel.state.detail)
  const currentTicketId = activeTicketId ?? loadedDetail?.ticketId
  const showingActiveTicket = route === 'tickets' && loadedDetail !== undefined

  useEffect(() => {
    if (typeof document === 'undefined') return
    if (darkTheme) {
      document.body.setAttribute('data-tzs-dark-theme', '')
    } else {
      document.body.removeAttribute('data-tzs-dark-theme')
    }
    if (setTitleBarTheme !== undefined) {
      void setTitleBarTheme(darkTheme)
    }
  }, [darkTheme, setTitleBarTheme])

  const loadLlmWorkspace = useCallback(async (): Promise<void> => {
    try {
      const [provRes, modRes, defRes, poolRes] = await Promise.all([
        panel.client.listLlmProviders(),
        panel.client.listLlmModels(),
        panel.client.getLlmDefaults(),
        panel.client.listLlmPools(),
      ])
      setProviders(provRes.items)
      setModels(modRes.items)
      setPools(poolRes.pools)
      if (defRes.defaults !== null) {
        setDefaultProvider(defRes.defaults.provider)
        setDefaultModelId(defRes.defaults.modelId)
        setTaskProvider(defRes.defaults.provider)
        setTaskModelId(defRes.defaults.modelId)
      } else if (modRes.items.length > 0) {
        const first = modRes.items[0]!
        setDefaultProvider(first.provider)
        setDefaultModelId(first.id)
        setTaskProvider(first.provider)
        setTaskModelId(first.id)
      }
    } catch {
      // LLM subsystem may be degraded; core ticket views stay usable.
    }
  }, [panel.client])

  const loadFindings = useCallback(async (): Promise<void> => {
    try {
      const page = await panel.client.listFindings()
      setFindings(page.items)
    } catch {
      // Retain existing snapshot on transient read failure.
    }
  }, [panel.client])

  const loadRunLog = useCallback(
    async (ticketId: string): Promise<void> => {
      try {
        const log = await panel.client.getTicketRunLog(ticketId)
        setRunLog(log)
        setLiveEvents(log.events)
      } catch {
        setRunLog(undefined)
        setLiveEvents([])
      }
    },
    [panel.client],
  )

  useEffect(() => {
    if (injectedPanel !== undefined) return
    void panel.refreshTickets()
    void loadLlmWorkspace()
    void loadFindings()
  }, [injectedPanel, panel.refreshTickets, loadLlmWorkspace, loadFindings])

  useEffect(() => {
    if (injectedPanel !== undefined || currentTicketId === undefined) return
    void loadRunLog(currentTicketId)
    const unsubscribe = panel.client.subscribeTicketEvents(currentTicketId, (event) => {
      setLiveEvents((prev) => (prev.some((e) => e.seq === event.seq) ? prev : [...prev, event]))
      if (
        event.kind === 'run-finished'
        || event.kind === 'run-failed'
        || event.kind === 'run-cancelled'
      ) {
        void panel.refreshDetail(currentTicketId)
        void panel.refreshTickets()
        void loadRunLog(currentTicketId)
      }
    })
    return unsubscribe
  }, [injectedPanel, currentTicketId, panel.client, panel.refreshDetail, panel.refreshTickets, loadRunLog])

  useEffect(() => {
    if (oauthSession === undefined || oauthPoll?.done === true) return
    const timer = setInterval(() => {
      void panel.client
        .pollWorkBuddyOAuth(oauthSession.state)
        .then((res) => {
          setOAuthPoll(res)
          if (res.done && res.status === 'authenticated') {
            void loadLlmWorkspace()
          }
        })
        .catch((err) => {
          setWriteError(toPanelError(err))
        })
    }, 2_000)
    return () => {
      clearInterval(timer)
    }
  }, [oauthSession, oauthPoll?.done, panel.client, loadLlmWorkspace])

  const recordWriteOutcome = (promise: Promise<{ readonly ok: boolean; readonly error?: PanelError }>): void => {
    void promise.then((outcome) => {
      setWriteError(outcome.ok ? undefined : outcome.error)
    })
  }

  const navigateTo = (next: DesktopRoute): void => {
    setRoute(next)
    if (next === 'tickets') void panel.refreshTickets()
    else if (next === 'llm' || next === 'new-task') void loadLlmWorkspace()
    else if (next === 'health') void panel.refreshHealth()
    else if (next === 'state') void panel.refreshState()
    else if (next === 'findings') void loadFindings()
  }

  const handleOpenTicket = (ticketId: string): void => {
    setActiveTicketId(ticketId)
    setRoute('tickets')
    void panel.refreshDetail(ticketId)
  }

  const handleDecide = (ticketId: string, action: DecideAction, text?: string): void => {
    recordWriteOutcome(panel.decide(ticketId, action, text))
  }

  const handleAnswer = (ticketId: string, text: string): void => {
    recordWriteOutcome(panel.answer(ticketId, text))
  }

  const handleStop = (ticketId: string): void => {
    recordWriteOutcome(panel.stop(ticketId))
  }

  const handleInput = (ticketId: string, text: string): void => {
    recordWriteOutcome(panel.say(ticketId, text))
  }

  const handlePickWorkspace = (): void => {
    if (pickDirectory === undefined) return
    void pickDirectory().then((chosen) => {
      if (chosen !== null && chosen.trim().length > 0) {
        setWorkspaceDir(chosen)
      }
    })
  }

  const handleCreateTask = (): void => {
    setCreatingTask(true)
    setWriteError(undefined)
    void panel.client
      .createTask({
        text: promptText.trim(),
        workspaceDir: workspaceDir.trim(),
        provider: taskProvider,
        modelId: taskModelId,
        maxSteps,
      })
      .then((res) => {
        setPromptText('')
        void panel.refreshTickets()
        if (res.ticketId !== undefined) {
          setActiveTicketId(res.ticketId)
          setRoute('tickets')
          void panel.refreshDetail(res.ticketId)
        }
      })
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setCreatingTask(false)
      })
  }

  const handleSaveDefaultModel = (): void => {
    setLlmBusy(true)
    setWriteError(undefined)
    setLlmNotice(undefined)
    void panel.client
      .setLlmDefaults({ provider: defaultProvider, modelId: defaultModelId })
      .then(() => {
        setTaskProvider(defaultProvider)
        setTaskModelId(defaultModelId)
        setLlmNotice(label('savedDefault', locale))
      })
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setLlmBusy(false)
      })
  }

  const handleProbePools = (): void => {
    setLlmBusy(true)
    setWriteError(undefined)
    void panel.client
      .probeLlmPools()
      .then((res) => {
        setPools(res.pools)
        return loadLlmWorkspace()
      })
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setLlmBusy(false)
      })
  }

  const handleStartOAuth = (): void => {
    setLlmBusy(true)
    setWriteError(undefined)
    setOAuthPoll(undefined)
    void panel.client
      .startWorkBuddyOAuth(oauthRegion)
      .then((res) => {
        setOAuthSession(res)
        if (openExternal !== undefined) {
          void openExternal(res.authUrl)
        }
      })
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setLlmBusy(false)
      })
  }

  const handleAddCpAccount = (): void => {
    setLlmBusy(true)
    setWriteError(undefined)
    const credential =
      cpProvider === 'zcode'
        ? { apiKey: cpSecret.trim() }
        : { token: cpSecret.trim() }
    void panel.client
      .addChannelPackAccount({
        id: cpAccountId.trim(),
        provider: cpProvider,
        ...(cpNickname.trim().length > 0 ? { nickname: cpNickname.trim() } : {}),
        credential,
      })
      .then(() => {
        setCpAccountId('')
        setCpNickname('')
        setCpSecret('')
        return loadLlmWorkspace()
      })
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setLlmBusy(false)
      })
  }

  const handleRemoveCpAccount = (provider: string, accountId: string): void => {
    setLlmBusy(true)
    setWriteError(undefined)
    void panel.client
      .removeChannelPackAccount(provider, accountId)
      .then(() => loadLlmWorkspace())
      .catch((err) => {
        setWriteError(toPanelError(err))
      })
      .finally(() => {
        setLlmBusy(false)
      })
  }

  const renderHeroComposer = (): ReactElement => (
    <section className="tzs-hero-stage">
      <TaskComposer
        locale={locale}
        {...(logoSrc === undefined ? {} : { logoSrc })}
        workspaceDir={workspaceDir}
        promptText={promptText}
        providers={providers}
        models={models}
        selectedProvider={taskProvider}
        selectedModelId={taskModelId}
        maxSteps={maxSteps}
        busy={creatingTask}
        onWorkspaceChange={setWorkspaceDir}
        onPromptChange={setPromptText}
        onProviderChange={(nextProvider) => {
          setTaskProvider(nextProvider)
          const first = models.find((m) => m.provider === nextProvider)
          if (first !== undefined) setTaskModelId(first.id)
        }}
        onModelChange={setTaskModelId}
        onMaxStepsChange={setMaxSteps}
        {...(pickDirectory === undefined ? {} : { onPickDirectory: handlePickWorkspace })}
        onSubmit={handleCreateTask}
      />
    </section>
  )

  return (
    <div
      className="tzs-desktop-app"
      data-locale={locale}
      data-route={route}
      data-host-origin={origin}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : 'false'}
      data-rightbar-open={showingActiveTicket && rightbarOpen ? 'true' : 'false'}
    >
      {/* Windows integrated caption bar controls (visible when html[data-windows-titlebar]) */}
      <div className="tzs-win-caption-controls">
        <button
          type="button"
          className="tzs-icon-btn"
          title={sidebarCollapsed ? label('openSidebar', locale) : label('toggleSidebar', locale)}
          aria-label={sidebarCollapsed ? label('openSidebar', locale) : label('toggleSidebar', locale)}
          onClick={() => {
            setSidebarCollapsed((prev) => !prev)
          }}
        >
          <SidebarIcon name="panel" />
        </button>
        {sidebarCollapsed ? (
          <button
            type="button"
            className="tzs-icon-btn"
            title={label('navNewTask', locale)}
            aria-label={label('navNewTask', locale)}
            onClick={() => {
              navigateTo('new-task')
            }}
          >
            <SidebarIcon name="new" />
          </button>
        ) : null}
      </div>

      {/* Left Sidebar Column */}
      <aside className="tzs-sidebar-col" aria-label="Workspace">
        <div className="tzs-sidebar-inner">
          <div className="tzs-logo-row">
            <button
              type="button"
              className="tzs-brand-btn"
              onClick={() => {
                navigateTo('new-task')
              }}
            >
              {logoSrc === undefined ? null : (
                <img className="tzs-brand-avatar" src={logoSrc} alt="Tzs" width={24} height={24} />
              )}
              <span className="tzs-brand-wordmark">Tzs</span>
            </button>
            <button
              type="button"
              className="tzs-icon-btn"
              title={label('toggleSidebar', locale)}
              aria-label={label('toggleSidebar', locale)}
              onClick={() => {
                setSidebarCollapsed((prev) => !prev)
              }}
            >
              <SidebarIcon name="panel" />
            </button>
          </div>

          <div className="tzs-new-session-row">
            <button
              type="button"
              className="tzs-new-session-btn"
              data-route-tab="new-task"
              aria-current={route === 'new-task' ? 'page' : undefined}
              onClick={() => {
                navigateTo('new-task')
              }}
            >
              <SidebarIcon name="new" />
              <span>{label('navNewTask', locale)}</span>
            </button>
          </div>

          <div className="tzs-sidebar-scroll">
            <nav className="tzs-nav-list" aria-label={label('sidebarSystem', locale)}>
              {SYSTEM_ROUTES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="tzs-desktop-nav-item"
                  data-route-tab={item}
                  aria-current={route === item ? 'page' : undefined}
                  onClick={() => {
                    navigateTo(item)
                  }}
                >
                  <span className="tzs-nav-glyph">
                    <SidebarIcon name={routeIcon(item)} />
                  </span>
                  <span>{routeLabel(item, locale)}</span>
                </button>
              ))}
            </nav>

            <div className="tzs-sidebar-section-label">{label('sidebarSessions', locale)}</div>
            <Slot slot={panel.state.tickets} locale={locale}>
              {(page) => (
                <TicketList
                  tickets={page.items}
                  locale={locale}
                  {...tzProps}
                  {...(currentTicketId === undefined ? {} : { selectedTicketId: currentTicketId })}
                  onOpen={handleOpenTicket}
                />
              )}
            </Slot>
          </div>

          <div className="tzs-sidebar-foot">
            <button
              type="button"
              className="tzs-foot-btn"
              onClick={() => {
                setDarkTheme((prev) => !prev)
              }}
            >
              <SidebarIcon name="theme" />
              <span>{darkTheme ? label('themeLight', locale) : label('themeDark', locale)}</span>
            </button>

            <div className="tzs-locale-switcher" role="group" aria-label="Language">
              {LOCALES.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  className="tzs-locale-button"
                  data-locale-option={candidate}
                  aria-pressed={locale === candidate}
                  onClick={() => {
                    setLocale(candidate)
                  }}
                >
                  {candidate === 'zh-Hans' ? '中文' : 'EN'}
                </button>
              ))}
            </div>
          </div>
        </div>
      </aside>

      {/* Center Canvas Column */}
      <div className="tzs-center-col">
        {activeError === undefined ? null : (
          <section className="tzs-desktop-banner">
            <ErrorNote error={activeError} locale={locale} />
          </section>
        )}

        <main className="tzs-desktop-main">
          {route === 'tickets' ? (
            loadedDetail !== undefined ? (
              <div className="tzs-conv-shell">
                <header className="tzs-conv-header">
                  <div className="tzs-conv-title-cluster">
                    <h1 className="tzs-conv-title">{loadedDetail.title}</h1>
                    <StageBadge stage={loadedDetail.stage} locale={locale} />
                  </div>
                  <div className="tzs-conv-header-actions">
                    <button
                      type="button"
                      className="tzs-secondary-btn"
                      onClick={() => {
                        setRightbarOpen((prev) => !prev)
                      }}
                    >
                      <SidebarIcon name="diff" />
                      <span>{label('toggleDiffDrawer', locale)}</span>
                    </button>
                  </div>
                </header>
                <div className="tzs-conv-scroll">
                  <div className="tzs-conv-inner">
                    <TicketDetailPanel
                      detail={loadedDetail}
                      locale={locale}
                      {...tzProps}
                      busy={panel.state.busy}
                      onDecide={(action, text) => {
                        handleDecide(loadedDetail.ticketId, action, text)
                      }}
                      onAnswer={(text) => {
                        handleAnswer(loadedDetail.ticketId, text)
                      }}
                      onStop={() => {
                        handleStop(loadedDetail.ticketId)
                      }}
                      onInput={(text) => {
                        handleInput(loadedDetail.ticketId, text)
                      }}
                    />
                    <RunTimeline
                      events={liveEvents}
                      {...(runLog?.config?.workspaceDir === undefined
                        ? {}
                        : { workspaceDir: runLog.config.workspaceDir })}
                      {...(runLog?.config?.provider === undefined
                        ? {}
                        : { provider: runLog.config.provider })}
                      {...(runLog?.config?.modelId === undefined
                        ? {}
                        : { modelId: runLog.config.modelId })}
                      {...(runLog?.git?.status === undefined ? {} : { gitStatus: runLog.git.status })}
                      {...(runLog?.git?.diff === undefined ? {} : { gitDiff: runLog.git.diff })}
                      locale={locale}
                      {...tzProps}
                      onRefresh={() => {
                        void loadRunLog(loadedDetail.ticketId)
                      }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              renderHeroComposer()
            )
          ) : null}

          {route === 'new-task' ? renderHeroComposer() : null}

          {route === 'llm' ? (
            <section className="tzs-settings-stage">
              <div className="tzs-settings-inner">
                <LlmSettingsPanel
                  locale={locale}
                  providers={providers}
                  models={models}
                  defaultProvider={defaultProvider}
                  defaultModelId={defaultModelId}
                  pools={pools}
                  oauthRegion={oauthRegion}
                  {...(oauthSession === undefined ? {} : { oauthSession })}
                  {...(oauthPoll === undefined ? {} : { oauthPoll })}
                  cpProvider={cpProvider}
                  cpAccountId={cpAccountId}
                  cpNickname={cpNickname}
                  cpSecret={cpSecret}
                  busy={llmBusy}
                  {...(llmNotice === undefined ? {} : { notice: llmNotice })}
                  onDefaultProviderChange={(nextProvider) => {
                    setDefaultProvider(nextProvider)
                    const first = models.find((m) => m.provider === nextProvider)
                    if (first !== undefined) setDefaultModelId(first.id)
                  }}
                  onDefaultModelChange={setDefaultModelId}
                  onSaveDefault={handleSaveDefaultModel}
                  onProbePools={handleProbePools}
                  onOAuthRegionChange={setOAuthRegion}
                  onStartOAuth={handleStartOAuth}
                  {...(openExternal === undefined
                    ? {}
                    : {
                        onOpenExternal: (url: string) => {
                          void openExternal(url)
                        },
                      })}
                  onCpProviderChange={setCpProvider}
                  onCpAccountIdChange={setCpAccountId}
                  onCpNicknameChange={setCpNickname}
                  onCpSecretChange={setCpSecret}
                  onAddCpAccount={handleAddCpAccount}
                  onRemoveCpAccount={handleRemoveCpAccount}
                />
              </div>
            </section>
          ) : null}

          {route === 'health' ? (
            <section className="tzs-settings-stage">
              <div className="tzs-settings-inner">
                <header className="tzs-section-header">
                  <h2>{label('navHealth', locale)}</h2>
                </header>
                <Slot slot={panel.state.health} locale={locale}>
                  {(health) => <HealthBoard health={health} locale={locale} />}
                </Slot>
              </div>
            </section>
          ) : null}

          {route === 'state' ? (
            <section className="tzs-settings-stage">
              <div className="tzs-settings-inner">
                <header className="tzs-section-header">
                  <h2>{label('navState', locale)}</h2>
                </header>
                <Slot slot={panel.state.state} locale={locale}>
                  {(state) => <StateBoard state={state} locale={locale} />}
                </Slot>
              </div>
            </section>
          ) : null}

          {route === 'findings' ? (
            <section className="tzs-settings-stage">
              <div className="tzs-settings-inner">
                <header className="tzs-section-header">
                  <h2>{label('navFindings', locale)}</h2>
                </header>
                <FindingList findings={findings} locale={locale} />
              </div>
            </section>
          ) : null}
        </main>
      </div>

      {/* Collapsible Right Drawer (Workspace Git Diff Inspector) */}
      <aside className="tzs-rightbar-col" aria-label={label('gitDiff', locale)}>
        {showingActiveTicket && rightbarOpen ? (
          <div className="tzs-rightbar-inner">
            <header className="tzs-rightbar-header">
              <h3>{label('gitDiff', locale)}</h3>
              <button
                type="button"
                className="tzs-icon-btn"
                aria-label="Close"
                onClick={() => {
                  setRightbarOpen(false)
                }}
              >
                ×
              </button>
            </header>
            <div className="tzs-rightbar-body">
              {runLog?.git?.status !== undefined && runLog.git.status.trim().length > 0 ? (
                <pre className="tzs-event-pre">{runLog.git.status}</pre>
              ) : null}
              {runLog?.git?.diff !== undefined && runLog.git.diff.trim().length > 0 ? (
                <pre className="tzs-event-pre">{runLog.git.diff}</pre>
              ) : (
                <p className="tzs-empty">{label('noDiff', locale)}</p>
              )}
            </div>
          </div>
        ) : null}
      </aside>
    </div>
  )
}

function routeIcon(route: DesktopRoute): 'models' | 'health' | 'state' | 'findings' {
  switch (route) {
    case 'llm':
      return 'models'
    case 'health':
      return 'health'
    case 'state':
      return 'state'
    case 'findings':
    default:
      return 'findings'
  }
}

function routeLabel(route: DesktopRoute, locale: Locale): string {
  switch (route) {
    case 'tickets':
      return label('personFirst', locale)
    case 'new-task':
      return label('navNewTask', locale)
    case 'llm':
      return label('navLlm', locale)
    case 'health':
      return label('navHealth', locale)
    case 'state':
      return label('navState', locale)
    case 'findings':
      return label('navFindings', locale)
  }
}
