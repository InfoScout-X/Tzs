/**
 * Right Dockkit Workbench (`RightWorkbench`) hosting 5 live inspectable panels:
 * - `files`: workspace directory browser (`FileTypeIcon` + `ReadBlock` / Markdown `MarkdownText` preview)
 * - `diff`: Git diff viewer (`DiffBlock` over `parseGitDiffToHunks`)
 * - `terminal`: interactive PTY WebSocket terminal (`/api/v1/terminals*`) + historical `run_command` logs
 * - `browser`: built-in Browser-Use preview (`/api/v1/browser/sessions*`)
 * - `deliverables`: ticket artifacts & live LSP language server status (`/api/v1/lsp/status`)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  DockController,
  DockSurface,
  FloatLayer,
  type DockLabels,
  type TabRecord,
} from '@tzs/client-ui-dockkit'
import {
  Button,
  DiffBlock,
  FileTypeIcon,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  MarkdownText,
  ReadBlock,
  SegmentedTabs,
  Tag,
  TerminalBlock,
  languageForPath,
} from '@tzs/client-ui-primitives'
import type {
  BrowserSession,
  LspServerStatus,
  TerminalSession,
  TicketRunLog,
  TzsHostClient,
  WorkspaceFileEntry,
} from '../api/host-client.ts'
import { SessionMap } from './SessionMap.tsx'
import type { Locale } from '../shell/AppShell.tsx'
import { parseGitDiffToHunks } from '../components/diff-parser.ts'
import { getPrimitiveLabels } from '../components/primitive-labels.ts'

export type WorkbenchTabKind = 'files' | 'diff' | 'terminal' | 'browser' | 'deliverables' | 'session-map'

export interface RightWorkbenchProps {
  readonly client: TzsHostClient | null
  readonly workspaceDir: string | undefined
  readonly runLog: TicketRunLog | null
  readonly ticketArtifacts: readonly { readonly kind: string; readonly uri: string }[]
  readonly locale: Locale
  readonly sessionId?: string | undefined
  readonly onSessionContinued?: ((sessionId: string) => void) | undefined
  readonly requestedTab?: WorkbenchTabKind | undefined
  readonly requestedTabNonce?: number | undefined
  readonly onClose: () => void
}

interface WorkspaceFileContent {
  readonly path: string
  readonly content: string
  readonly truncated: boolean
  readonly size: number
}

interface TerminalEntry {
  readonly key: string
  readonly command: string
  readonly output: string
  readonly exitCode?: number | undefined
  readonly running: boolean
}

function tryParseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return undefined
  } catch {
    return undefined
  }
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|mdx|markdown)$/iu.test(path)
}

function buildDockLabels(zh: boolean): DockLabels {
  return {
    emptyPane: zh ? '暂无打开面板，请从上方切换' : 'Empty pane',
    splitPane: zh ? '分栏视图' : 'Split pane',
    splitPaneDisabled: zh ? '分栏数已达上限' : 'Split limit reached',
    splitPaneNarrow: zh ? '宽度不足，无法分栏' : 'Too narrow to split',
    closeTab: zh ? '关闭标签' : 'Close tab',
    addTab: zh ? '新建标签' : 'New tab',
    dockFloat: zh ? '停靠回工作台' : 'Dock back',
    closeFloat: zh ? '关闭浮窗' : 'Close float',
    dropZone: {
      center: zh ? '放入此分栏' : 'Drop into pane',
      left: zh ? '向左侧分栏' : 'Split left',
      right: zh ? '向右侧分栏' : 'Split right',
      top: zh ? '向上侧分栏' : 'Split top',
      bottom: zh ? '向下侧分栏' : 'Split bottom',
    },
  }
}

export function RightWorkbench({
  client,
  workspaceDir,
  runLog,
  ticketArtifacts,
  locale,
  sessionId,
  onSessionContinued,
  requestedTab,
  requestedTabNonce,
  onClose,
}: RightWorkbenchProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const primitiveLabels = getPrimitiveLabels(locale)
  const dockLabels = useMemo(() => buildDockLabels(zh), [zh])

  const controllerRef = useRef<DockController | null>(null)
  if (controllerRef.current === null) {
    const ctrl = new DockController({
      makeInitialTab: (id) => ({
        id,
        kind: 'files',
        contentId: 'files',
        title: zh ? '文件' : 'Files',
      }),
      makePaneTab: (id) => ({
        id,
        kind: 'files',
        contentId: `files:${id}`,
        title: zh ? '文件' : 'Files',
      }),
      mode: 'push',
    })
    ctrl.setExpanded(true)
    ctrl.openContent({ contentId: 'diff', kind: 'diff', title: zh ? '变更 Diff' : 'Diff' })
    ctrl.openContent({ contentId: 'terminal', kind: 'terminal', title: zh ? '终端' : 'Terminal' })
    ctrl.openContent({ contentId: 'browser', kind: 'browser', title: zh ? '浏览器' : 'Browser' })
    ctrl.openContent({ contentId: 'deliverables', kind: 'deliverables', title: zh ? '产物' : 'Outputs' })
    ctrl.openContent({ contentId: 'files', kind: 'files', title: zh ? '文件' : 'Files' })
    controllerRef.current = ctrl
  }
  const controller = controllerRef.current
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )

  const [activeSegment, setActiveSegment] = useState<WorkbenchTabKind>('files')
  useEffect(() => {
    if (sessionId === undefined && activeSegment === 'session-map') setActiveSegment('files')
  }, [activeSegment, sessionId])

  useEffect(() => {
    const activePane = snapshot.state.nodes[snapshot.state.activePaneId]
    if (activePane?.kind === 'pane' && activePane.activeTabId !== undefined) {
      const tab = snapshot.state.tabs[activePane.activeTabId]
      if (
        tab?.kind === 'files' ||
        tab?.kind === 'diff' ||
        tab?.kind === 'terminal' ||
        tab?.kind === 'browser' ||
        tab?.kind === 'deliverables' || tab?.kind === 'session-map'
      ) {
        setActiveSegment(tab.kind)
      }
    }
  }, [snapshot])

  const focusSegment = useCallback(
    (kind: WorkbenchTabKind) => {
      const titles: Record<WorkbenchTabKind, string> = {
        files: zh ? '文件' : 'Files',
        diff: zh ? '变更 Diff' : 'Diff',
        terminal: zh ? '终端' : 'Terminal',
        browser: zh ? '浏览器' : 'Browser',
        deliverables: zh ? '产物' : 'Outputs',
        'session-map': zh ? '会话地图' : 'Session map',
      }
      controller.openContent({
        contentId: kind,
        kind,
        title: titles[kind],
      })
      setActiveSegment(kind)
    },
    [controller, zh],
  )

  useEffect(() => {
    if (requestedTab !== undefined) {
      focusSegment(requestedTab)
    }
  }, [requestedTab, requestedTabNonce, focusSegment])

  // ── Files & Markdown Preview ──────────────────────────────────────────────
  const [relDir, setRelDir] = useState('')
  const [entries, setEntries] = useState<readonly WorkspaceFileEntry[]>([])
  const [selectedFile, setSelectedFile] = useState<WorkspaceFileContent | null>(null)
  const [markdownPreview, setMarkdownPreview] = useState(true)
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState<string | null>(null)

  const loadDirectory = useCallback(
    async (targetRel: string) => {
      if (client === null || !workspaceDir) {
        setEntries([])
        return
      }
      setFilesLoading(true)
      setFilesError(null)
      try {
        const res = await client.get<{ readonly items?: readonly WorkspaceFileEntry[] }>(
          `/api/v1/workspaces/files?workspace=${encodeURIComponent(workspaceDir)}&path=${encodeURIComponent(targetRel)}`,
        )
        setEntries(res.items ?? [])
        setRelDir(targetRel)
      } catch (error) {
        setFilesError(error instanceof Error ? error.message : String(error))
      } finally {
        setFilesLoading(false)
      }
    },
    [client, workspaceDir],
  )

  useEffect(() => {
    setSelectedFile(null)
    setRelDir('')
    void loadDirectory('')
  }, [workspaceDir, loadDirectory])

  const openWorkspaceFile = useCallback(
    async (filePath: string) => {
      if (client === null || !workspaceDir) return
      setFilesLoading(true)
      setFilesError(null)
      try {
        const res = await client.get<WorkspaceFileContent>(
          `/api/v1/workspaces/file?workspace=${encodeURIComponent(workspaceDir)}&path=${encodeURIComponent(filePath)}`,
        )
        setSelectedFile(res)
      } catch (error) {
        setFilesError(error instanceof Error ? error.message : String(error))
      } finally {
        setFilesLoading(false)
      }
    },
    [client, workspaceDir],
  )

  const navigateParent = (): void => {
    const clean = relDir.replace(/[\\/]+$/u, '')
    if (clean.length === 0) return
    const parts = clean.split(/[\\/]/u).filter(Boolean)
    parts.pop()
    void loadDirectory(parts.join('/'))
  }

  // ── Diff Hunks ────────────────────────────────────────────────────────────
  const diffHunks = useMemo(
    () => (runLog?.git?.diff ? parseGitDiffToHunks(runLog.git.diff) : []),
    [runLog?.git?.diff],
  )

  // ── Interactive PTY WebSocket + RunLog Terminal History ───────────────────
  const [ptyList, setPtyList] = useState<readonly TerminalSession[]>([])
  const [activePtyId, setActivePtyId] = useState<string | null>(null)
  const [ptyOutput, setPtyOutput] = useState('')
  const [ptyState, setPtyState] = useState<string>('idle')
  const [ptyInput, setPtyInput] = useState('')
  const [ptyBusy, setPtyBusy] = useState(false)
  const [ptyError, setPtyError] = useState<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)

  const refreshTerminals = useCallback(async () => {
    if (client === null) return
    try {
      const qs = workspaceDir ? `?workspace=${encodeURIComponent(workspaceDir)}` : ''
      const res = await client.get<{ readonly items?: readonly TerminalSession[] }>(`/api/v1/terminals${qs}`)
      const items = res.items ?? []
      setPtyList(items)
      setActivePtyId((prev) => {
        if (prev && items.some((t) => t.terminalId === prev)) return prev
        return items[0]?.terminalId ?? null
      })
    } catch {
      // ignore if host doesn't support PTY
    }
  }, [client, workspaceDir])

  useEffect(() => {
    if (activeSegment === 'terminal') {
      void refreshTerminals()
    }
  }, [activeSegment, refreshTerminals])

  useEffect(() => {
    if (client === null || activePtyId === null || typeof WebSocket === 'undefined') {
      return
    }
    const existing = ptyList.find((t) => t.terminalId === activePtyId)
    setPtyOutput(existing?.recentOutput ?? '')
    setPtyState(existing?.state ?? 'running')

    const ws = new WebSocket(client.terminalWsUrl(activePtyId))
    wsRef.current = ws
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          readonly type?: unknown
          readonly data?: unknown
          readonly state?: unknown
        }
        if (frame.type === 'output' && typeof frame.data === 'string') {
          setPtyOutput((prev) => (prev + frame.data).slice(-64_000))
        } else if (frame.type === 'state' && typeof frame.state === 'string') {
          setPtyState(frame.state)
        }
      } catch {
        setPtyOutput((prev) => (prev + String(event.data)).slice(-64_000))
      }
    }
    ws.onerror = () => {
      setPtyError(zh ? '终端 WebSocket 连接异常' : 'Terminal WebSocket error')
    }
    return () => {
      ws.close()
      if (wsRef.current === ws) wsRef.current = null
    }
  }, [client, activePtyId, zh])

  const createPtyTerminal = async (): Promise<void> => {
    if (client === null || !workspaceDir || ptyBusy) return
    setPtyBusy(true)
    setPtyError(null)
    try {
      const created = await client.post<TerminalSession>('/api/v1/terminals', {
        workspaceDir,
        cols: 100,
        rows: 26,
      })
      setPtyList((prev) => [created, ...prev])
      setActivePtyId(created.terminalId)
      setPtyOutput(created.recentOutput ?? '')
      setPtyState(created.state)
    } catch (error) {
      setPtyError(error instanceof Error ? error.message : String(error))
    } finally {
      setPtyBusy(false)
    }
  }

  const sendPtyBytes = async (data: string): Promise<void> => {
    if (client === null || activePtyId === null) return
    const ws = wsRef.current
    if (ws !== null && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data }))
      return
    }
    await client.post(`/api/v1/terminals/${encodeURIComponent(activePtyId)}/input`, { data })
  }

  const closePtyTerminal = async (terminalId: string): Promise<void> => {
    if (client === null) return
    try {
      await client.delete(`/api/v1/terminals/${encodeURIComponent(terminalId)}`)
      setPtyList((prev) => prev.filter((t) => t.terminalId !== terminalId))
      if (activePtyId === terminalId) {
        setActivePtyId(null)
        setPtyOutput('')
      }
    } catch (error) {
      setPtyError(error instanceof Error ? error.message : String(error))
    }
  }

  const terminalEntries = useMemo<readonly TerminalEntry[]>(() => {
    const map = new Map<string, TerminalEntry>()
    const order: string[] = []
    for (const ev of runLog?.events ?? []) {
      if (ev.kind === 'tool-start') {
        const toolName = typeof ev.payload['toolName'] === 'string' ? ev.payload['toolName'] : ''
        if (toolName !== 'run_command') continue
        const callId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : `cmd-${String(ev.seq)}`
        const argsRaw = typeof ev.payload['arguments'] === 'string' ? ev.payload['arguments'] : ''
        const argsObj = tryParseJson(argsRaw)
        const command = typeof argsObj?.['command'] === 'string' ? argsObj['command'] : argsRaw
        order.push(callId)
        map.set(callId, { key: callId, command, output: '', running: true })
      } else if (ev.kind === 'tool-output') {
        const callId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : ''
        const existing = map.get(callId)
        if (existing !== undefined) {
          const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
          map.set(callId, { ...existing, output: existing.output + chunk })
        }
      } else if (ev.kind === 'tool-end') {
        const callId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : ''
        const existing = map.get(callId)
        if (existing !== undefined) {
          const preview =
            typeof ev.payload['outputPreview'] === 'string' ? ev.payload['outputPreview'] : existing.output
          const err = typeof ev.payload['error'] === 'string' ? `\n${ev.payload['error']}` : ''
          const ok = ev.payload['ok'] !== false
          map.set(callId, {
            ...existing,
            output: `${existing.output || preview}${err}`,
            running: false,
            exitCode: ok ? 0 : 1,
          })
        }
      }
    }
    return order.map((id) => map.get(id)!).filter(Boolean)
  }, [runLog?.events])

  // ── Built-in Browser-Use Panel ────────────────────────────────────────────
  const [browserDriverAvailable, setBrowserDriverAvailable] = useState<boolean>(true)
  const [browserDriverPath, setBrowserDriverPath] = useState<string | undefined>(undefined)
  const [browserSession, setBrowserSession] = useState<BrowserSession | null>(null)
  const [browserUrlDraft, setBrowserUrlDraft] = useState('https://example.com')
  const [browserBusy, setBrowserBusy] = useState(false)
  const [browserError, setBrowserError] = useState<string | null>(null)

  const refreshBrowser = useCallback(async () => {
    if (client === null) return
    try {
      const res = await client.get<{
        readonly driverAvailable: boolean
        readonly driverPath?: string
        readonly items: readonly BrowserSession[]
      }>('/api/v1/browser/sessions')
      setBrowserDriverAvailable(res.driverAvailable)
      setBrowserDriverPath(res.driverPath)
      setBrowserSession(res.items[0] ?? null)
      if (res.items[0]?.url) {
        setBrowserUrlDraft(res.items[0].url)
      }
    } catch (error) {
      setBrowserError(error instanceof Error ? error.message : String(error))
    }
  }, [client])

  useEffect(() => {
    if (activeSegment === 'browser') {
      void refreshBrowser()
    }
  }, [activeSegment, refreshBrowser])

  const launchOrNavigateBrowser = async (): Promise<void> => {
    if (client === null || browserBusy) return
    setBrowserBusy(true)
    setBrowserError(null)
    try {
      const targetUrl = browserUrlDraft.trim() || 'about:blank'
      if (browserSession === null) {
        const created = await client.post<BrowserSession>('/api/v1/browser/sessions', { url: targetUrl })
        setBrowserSession(created)
      } else {
        const updated = await client.post<BrowserSession>(
          `/api/v1/browser/sessions/${encodeURIComponent(browserSession.browserSessionId)}/actions`,
          { action: 'navigate', url: targetUrl },
        )
        setBrowserSession(updated)
      }
    } catch (error) {
      setBrowserError(error instanceof Error ? error.message : String(error))
    } finally {
      setBrowserBusy(false)
    }
  }

  const closeBrowser = async (): Promise<void> => {
    if (client === null || browserSession === null) return
    setBrowserBusy(true)
    try {
      await client.delete(`/api/v1/browser/sessions/${encodeURIComponent(browserSession.browserSessionId)}`)
      setBrowserSession(null)
    } catch (error) {
      setBrowserError(error instanceof Error ? error.message : String(error))
    } finally {
      setBrowserBusy(false)
    }
  }

  // ── LSP Language Server Status ────────────────────────────────────────────
  const [lspServers, setLspServers] = useState<readonly LspServerStatus[]>([])

  const refreshLsp = useCallback(async () => {
    if (client === null) return
    try {
      const qs = workspaceDir ? `?workspace=${encodeURIComponent(workspaceDir)}` : ''
      const res = await client.get<{ readonly servers?: readonly LspServerStatus[] }>(`/api/v1/lsp/status${qs}`)
      setLspServers(res.servers ?? [])
    } catch {
      // ignore
    }
  }, [client, workspaceDir])

  useEffect(() => {
    if (activeSegment === 'deliverables') {
      void refreshLsp()
    }
  }, [activeSegment, refreshLsp])

  const renderTab = useCallback(
    (tab: TabRecord): React.ReactNode => {
      if (tab.kind === 'files') {
        if (!workspaceDir) {
          return (
            <div style={{ padding: 16, color: 'var(--dsw-alias-label-tertiary)', fontSize: 13 }}>
              {zh ? '当前未选择或绑定项目工作区。' : 'No workspace selected or bound.'}
            </div>
          )
        }
        return (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' }}>
            <div className="tzs-wb-subbar">
              <Button variant="ghost" size="sm" disabled={relDir.length === 0 || filesLoading} onClick={navigateParent} title={zh ? '返回上级目录' : 'Parent directory'}>
                <IconChevronLeftOutlineRegular size={13} />
              </Button>
              <span className="tzs-wb-path-label" title={`${workspaceDir}${relDir ? `/${relDir}` : ''}`}>
                {relDir || '/'}
              </span>
              <Button variant="ghost" size="sm" disabled={filesLoading} onClick={() => void loadDirectory(relDir)}>
                <IconRefreshOutlineRegular size={13} />
              </Button>
            </div>
            {filesError !== null && (
              <div style={{ padding: 10, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>
                {filesError}
              </div>
            )}
            <div style={{ flex: 1, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="tzs-nav-row"
                    data-active={selectedFile?.path === entry.path ? 'true' : undefined}
                    onClick={() => {
                      if (entry.kind === 'dir') {
                        setSelectedFile(null)
                        void loadDirectory(entry.path)
                      } else {
                        void openWorkspaceFile(entry.path)
                      }
                    }}
                    style={{ justifyContent: 'space-between' }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      {entry.kind === 'dir' ? (
                        <FileTypeIcon kind="folder" size={16} />
                      ) : (
                        <FileTypeIcon path={entry.name} size={16} />
                      )}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {entry.name}
                      </span>
                    </span>
                    {entry.size !== undefined && entry.kind === 'file' && (
                      <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-caption)' }}>
                        {entry.size > 1024 ? `${(entry.size / 1024).toFixed(1)}KB` : `${String(entry.size)}B`}
                      </span>
                    )}
                  </button>
                ))}
                {entries.length === 0 && !filesLoading && (
                  <div style={{ padding: 12, fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                    {zh ? '目录为空' : 'Directory is empty'}
                  </div>
                )}
              </div>

              {selectedFile !== null && (
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
                    {selectedFile.truncated ? (
                      <Tag tone="warning">{zh ? '内容过大，已截断预览' : 'Preview truncated'}</Tag>
                    ) : (
                      <span />
                    )}
                    {isMarkdownPath(selectedFile.path) && (
                      <Button variant="outline" size="sm" onClick={() => setMarkdownPreview((p) => !p)}>
                        {markdownPreview ? (zh ? '查看源码' : 'Source') : zh ? 'Markdown 预览' : 'Preview'}
                      </Button>
                    )}
                  </div>
                  {isMarkdownPath(selectedFile.path) && markdownPreview ? (
                    <div className="tzs-settings-card" style={{ padding: 14 }}>
                      <MarkdownText text={selectedFile.content} labels={primitiveLabels.markdown} />
                    </div>
                  ) : (
                    <ReadBlock
                      label={selectedFile.path}
                      lines={selectedFile.content.split(/\r?\n/u).map((text, idx) => ({ number: idx + 1, text }))}
                      totalLines={selectedFile.content.split(/\r?\n/u).length}
                      lang={languageForPath(selectedFile.path)}
                      labels={primitiveLabels.read}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )
      }

      if (tab.kind === 'diff') {
        if (diffHunks.length === 0) {
          return (
            <div style={{ padding: 16, fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {runLog?.git?.isGitRepo === false
                ? zh
                  ? '当前工作区尚未初始化 Git 仓库。'
                  : 'Workspace is not a Git repository.'
                : zh
                  ? '当前任务尚无代码变更 Diff。'
                  : 'No Git diff recorded for this task yet.'}
            </div>
          )
        }
        return (
          <div style={{ height: '100%', overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {runLog?.git?.status && (
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-secondary)',
                  fontSize: 11.5,
                  fontFamily: 'var(--ds-font-family-code)',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {runLog.git.status}
              </pre>
            )}
            <DiffBlock diffs={diffHunks} labels={primitiveLabels.diff} />
          </div>
        )
      }

      if (tab.kind === 'terminal') {
        return (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' }}>
            <div className="tzs-wb-subbar">
              <Button variant="primary" size="sm" disabled={!workspaceDir || ptyBusy} onClick={() => void createPtyTerminal()}>
                <IconPlusOutlineRegular size={13} />
                <span style={{ marginLeft: 4 }}>{zh ? '新建交互终端' : 'New PTY'}</span>
              </Button>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0, overflowX: 'auto' }}>
                {ptyList.map((term) => (
                  <button
                    key={term.terminalId}
                    type="button"
                    className="tzs-pty-pill"
                    data-active={activePtyId === term.terminalId ? 'true' : undefined}
                    onClick={() => setActivePtyId(term.terminalId)}
                  >
                    <span>{term.terminalId.slice(0, 9)}</span>
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={zh ? '关闭终端' : 'Close terminal'}
                      style={{ display: 'inline-flex', alignItems: 'center' }}
                      onClick={(e) => {
                        e.stopPropagation()
                        void closePtyTerminal(term.terminalId)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.stopPropagation()
                          void closePtyTerminal(term.terminalId)
                        }
                      }}
                    >
                      <IconCloseOutlineRegular size={11} />
                    </span>
                  </button>
                ))}
              </div>
              {activePtyId !== null && <Tag tone={ptyState === 'running' ? 'success' : 'neutral'}>{ptyState}</Tag>}
            </div>

            {ptyError !== null && (
              <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>
                {ptyError}
              </div>
            )}

            <div style={{ flex: 1, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {activePtyId !== null ? (
                <div className="tzs-pty-box">
                  <pre className="tzs-pty-viewport">
                    {ptyOutput || (zh ? '（交互终端已连接，输入命令回车执行）' : '(Interactive PTY connected. Type a command below.)')}
                  </pre>
                  <div className="tzs-pty-input-row">
                    <input
                      type="text"
                      className="tzs-pty-input"
                      value={ptyInput}
                      onChange={(e) => setPtyInput(e.target.value)}
                      placeholder={zh ? '输入命令并回车发送到 PTY...' : 'Send command to PTY...'}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          const cmd = ptyInput
                          setPtyInput('')
                          void sendPtyBytes(`${cmd}\r\n`)
                        }
                      }}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void sendPtyBytes('\u0003')}
                      title="Ctrl+C"
                    >
                      Ctrl+C
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        const cmd = ptyInput
                        setPtyInput('')
                        void sendPtyBytes(`${cmd}\r\n`)
                      }}
                    >
                      <IconSendOutlineRegular size={12} />
                    </Button>
                  </div>
                </div>
              ) : (
                <div style={{ padding: 12, fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                  {zh ? '点击上方“新建交互终端”以打开实时双向 PTY 会话。' : 'Click "New PTY" above to open a live interactive terminal.'}
                </div>
              )}

              {terminalEntries.map((item) => (
                <TerminalBlock
                  key={item.key}
                  command={item.command}
                  cwd={workspaceDir ?? ''}
                  output={item.output}
                  running={item.running}
                  {...(item.exitCode === undefined ? {} : { exitCode: item.exitCode })}
                  labels={primitiveLabels.terminal}
                />
              ))}
            </div>
          </div>
        )
      }

      if (tab.kind === 'browser') {
        return (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' }}>
            <div className="tzs-wb-subbar">
              <input
                type="text"
                className="tzs-browser-url-input"
                value={browserUrlDraft}
                onChange={(e) => setBrowserUrlDraft(e.target.value)}
                placeholder="https://..."
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void launchOrNavigateBrowser()
                  }
                }}
              />
              <Button variant="primary" size="sm" disabled={browserBusy} onClick={() => void launchOrNavigateBrowser()}>
                <IconPlayOutlineRegular size={12} />
                <span style={{ marginLeft: 4 }}>{browserSession === null ? (zh ? '启动' : 'Launch') : zh ? '打开' : 'Go'}</span>
              </Button>
              {browserSession !== null && (
                <Button variant="ghost" size="sm" disabled={browserBusy} onClick={() => void closeBrowser()}>
                  <IconCloseOutlineRegular size={13} />
                </Button>
              )}
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="tzs-settings-card" style={{ gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 500, fontSize: 13 }}>
                    <IconGlobeOutlineRegular size={15} />
                    <span>{zh ? '内置 Browser-Use 预览' : 'Built-in Browser-Use'}</span>
                  </div>
                  <Tag tone={browserDriverAvailable ? 'success' : 'warning'}>
                    {browserDriverAvailable ? (zh ? '驱动就绪' : 'Driver Ready') : zh ? '降级模式' : 'Degraded'}
                  </Tag>
                </div>
                {browserDriverPath && (
                  <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)', wordBreak: 'break-all' }}>
                    {browserDriverPath}
                  </div>
                )}
                {!browserDriverAvailable && (
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>
                    {zh
                      ? '未在本机检测到可用的 Edge / Chromium 浏览器驱动，请安装后重启或配置浏览器路径。'
                      : 'No local Edge or Chromium executable detected on this host.'}
                  </div>
                )}
              </div>

              {browserError !== null && (
                <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-error-primary)' }}>{browserError}</div>
              )}

              {browserSession !== null && (
                <div className="tzs-settings-card" style={{ gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontWeight: 500, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {browserSession.title}
                    </span>
                    <Tag tone="info">{browserSession.state}</Tag>
                  </div>
                  <div style={{ fontSize: 12, fontFamily: 'var(--ds-font-family-code)', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' }}>
                    {browserSession.url}
                  </div>
                  {browserSession.screenshotDataUrl && (
                    <img
                      src={browserSession.screenshotDataUrl}
                      alt={browserSession.title}
                      style={{ width: '100%', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)' }}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )
      }

      // deliverables + LSP status
      return (
        <div style={{ height: '100%', overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' }}>
              {zh ? '交付产物' : 'Deliverables'}
            </div>
            {ticketArtifacts.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                {zh ? '当前尚无归档交付产物。' : 'No archived deliverables yet.'}
              </div>
            ) : (
              ticketArtifacts.map((art, idx) => (
                <div key={`${art.kind}-${String(idx)}`} className="tzs-settings-card" style={{ gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <Tag tone="info">{art.kind}</Tag>
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      fontFamily: 'var(--ds-font-family-code)',
                      wordBreak: 'break-all',
                      color: 'var(--dsw-alias-label-secondary)',
                    }}
                  >
                    {art.uri}
                  </div>
                </div>
              ))
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' }}>
                {zh ? 'LSP 语言服务器状态' : 'LSP Language Servers'}
              </span>
              <Button variant="ghost" size="sm" onClick={() => void refreshLsp()}>
                <IconRefreshOutlineRegular size={12} />
              </Button>
            </div>
            {lspServers.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                {zh ? '正在探测本地 LSP 服务...' : 'Checking local LSP servers...'}
              </div>
            ) : (
              lspServers.map((srv) => (
                <div key={`${srv.language}-${srv.binary}`} className="tzs-settings-card" style={{ gap: 4, padding: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontWeight: 500, fontSize: 12.5 }}>{`${srv.language} (${srv.binary})`}</span>
                    <Tag tone={srv.state === 'ready' ? 'success' : srv.state === 'degraded' ? 'warning' : 'neutral'}>
                      {srv.state}
                    </Tag>
                  </div>
                  {(srv.commandPath || srv.detail) && (
                    <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' }}>
                      {srv.commandPath ?? srv.detail}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )
    },
    [
      workspaceDir,
      zh,
      relDir,
      filesLoading,
      filesError,
      entries,
      selectedFile,
      markdownPreview,
      primitiveLabels,
      diffHunks,
      runLog?.git,
      ptyBusy,
      ptyList,
      activePtyId,
      ptyState,
      ptyError,
      ptyOutput,
      ptyInput,
      terminalEntries,
      browserUrlDraft,
      browserBusy,
      browserSession,
      browserDriverAvailable,
      browserDriverPath,
      browserError,
      ticketArtifacts,
      lspServers,
      loadDirectory,
      openWorkspaceFile,
      refreshLsp,
    ],
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div
        style={{
          padding: '6px 10px',
          borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <SegmentedTabs
            size="sm"
            label={zh ? '工作台面板' : 'Workbench panels'}
            value={activeSegment}
            onChange={(val) => focusSegment(val)}
            items={[
              { value: 'files', label: zh ? '文件' : 'Files', id: 'wb-tab-files', panelId: 'wb-panel' },
              {
                value: 'diff',
                label: diffHunks.length > 0 ? `${zh ? '变更' : 'Diff'} (${String(diffHunks.length)})` : zh ? '变更' : 'Diff',
                id: 'wb-tab-diff',
                panelId: 'wb-panel',
              },
              { value: 'terminal', label: zh ? '终端' : 'Terminal', id: 'wb-tab-term', panelId: 'wb-panel' },
              { value: 'browser', label: zh ? '浏览器' : 'Browser', id: 'wb-tab-browser', panelId: 'wb-panel' },
              { value: 'deliverables', label: zh ? '产物' : 'Outputs', id: 'wb-tab-out', panelId: 'wb-panel' },
              ...(sessionId === undefined ? [] : [{ value: 'session-map' as const, label: zh ? '会话地图' : 'Session map', id: 'wb-tab-map', panelId: 'wb-panel' }]),
            ]}
          />
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} title={zh ? '收起右侧工作台' : 'Collapse workbench'}>
          <IconCloseOutlineRegular size={14} />
        </Button>
      </div>

      {activeSegment === 'session-map' && client !== null && sessionId !== undefined && onSessionContinued !== undefined
        ? <SessionMap key={sessionId} api={client.wave2} sessionId={sessionId} zh={zh} onContinued={onSessionContinued} />
        : null}
      <div id="wb-panel" hidden={activeSegment === 'session-map'} style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
        <DockSurface
          state={snapshot.state}
          canSplit={snapshot.canSplit}
          hideSplitWhenBlocked
          intents={controller}
          labels={dockLabels}
          renderTab={renderTab}
        />
        {typeof document !== 'undefined' && (
          <FloatLayer
            state={snapshot.state}
            intents={controller}
            labels={dockLabels}
            renderTab={renderTab}
          />
        )}
      </div>
    </div>
  )
}
