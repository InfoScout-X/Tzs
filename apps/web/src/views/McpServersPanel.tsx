// 复用形态: F2 | 来源: apps/web/src/views/SkillsMcpView.tsx:38
/**
 * MCP connector lifecycle panel: configuration → connect → tools/list → call → disconnect.
 *
 * Owned by the MCP connector module (35 号方案 §7.4). It renders next to the MCP
 * preset catalog in `SkillsMcpView` but never treats a preset as configured or
 * connected: state comes only from `/api/v1/mcp/servers`.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, Tag } from '@tzs/client-ui-primitives'
import type { TzsHostClient } from '../api/host-client.ts'
import type { Locale } from '../shell/AppShell.tsx'

type ConnectorState = 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'degraded' | 'error' | 'failed'

interface ServerView {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string | undefined
  readonly args?: readonly string[] | undefined
  readonly url?: string | undefined
  readonly envRefs?: Readonly<Record<string, string>> | undefined
  readonly headerRefs?: Readonly<Record<string, string>> | undefined
  readonly enabled: boolean
  readonly presetId?: string | undefined
  readonly revision?: number | undefined
  readonly configHash?: string | undefined
  readonly state?: ConnectorState | undefined
  readonly generation?: number | undefined
  readonly toolCount?: number | undefined
  readonly hasInlineSecrets?: boolean | undefined
  readonly lastError?: { readonly code: string; readonly message: string } | undefined
}

interface ToolView {
  readonly qualifiedName: string
  readonly name: string
  readonly description?: string | undefined
  readonly readOnly: boolean
  readonly idempotentHint: boolean
}

interface CallResult {
  readonly callId: string
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly structuredContent?: unknown
  readonly contentText?: string | undefined
  readonly errorCode?: string | undefined
  readonly errorMessage?: string | undefined
  readonly durationMs: number
  readonly idempotentReplay: boolean
}

interface Diagnostics {
  readonly state: ConnectorState
  readonly generation: number
  readonly toolCount: number
  readonly configHash?: string | undefined
  readonly lastError?: { readonly code: string; readonly message: string } | undefined
  readonly transportDiagnostics?: string | undefined
  readonly closeResult?: { readonly closeConfirmed: boolean; readonly cleanupError?: string | undefined } | undefined
}

export interface PresetView {
  readonly id: string
  readonly displayName: string
  readonly description?: string | undefined
  readonly category?: string | undefined
  readonly tags?: readonly string[] | undefined
  /** Static catalog.json metadata, not a runtime connection state. */
  readonly availability?: string | undefined
  readonly hasMcpConfig?: boolean | undefined
  readonly requiredCredentials?: readonly string[] | undefined
}

const PRESET_PAGE_SIZE = 12
const blankDraft = {
  name: '', transport: 'stdio' as ServerView['transport'], command: '', args: '', url: '', envRefs: '', headerRefs: '',
}

const formatRefs = (refs: Readonly<Record<string, string>> | undefined): string =>
  Object.entries(refs ?? {}).map(([name, key]) => name + '=' + key).join('\n')

/** Read-only catalog fetch: never connects, never starts an MCP child process. */
export async function loadMcpPresets(client: TzsHostClient): Promise<readonly PresetView[]> {
  const response = await client.get<{ readonly items?: readonly PresetView[] }>('/api/v1/mcp')
  return response.items ?? []
}

const STATE_TONE: Readonly<Record<ConnectorState, 'neutral' | 'info' | 'success' | 'warning' | 'danger'>> = {
  disabled: 'neutral',
  disconnected: 'neutral',
  connecting: 'info',
  connected: 'success',
  degraded: 'warning',
  error: 'danger',
  failed: 'danger',
}

function newRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${String(Date.now())}-${String(Math.random()).slice(2)}`
}

function parseRefs(text: string): Record<string, string> | undefined {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const index = line.indexOf('=')
      if (index <= 0) throw new Error('Expected a credential reference in NAME=credentialKey format')
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()] as const
    })
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const envelope = (error as { error?: { code?: string; message?: string } }).error
    if (envelope !== undefined) return `${envelope.code ?? 'error'}: ${envelope.message ?? ''}`
  }
  return String(error)
}

export function McpServersPanel({ client, locale }: {
  readonly client: TzsHostClient
  readonly locale: Locale
}): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [servers, setServers] = useState<readonly ServerView[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [tools, setTools] = useState<readonly ToolView[]>([])
  const [toolName, setToolName] = useState<string>('')
  const [argsText, setArgsText] = useState('{}')
  const [timeoutText, setTimeoutText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [result, setResult] = useState<CallResult | null>(null)
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [draft, setDraft] = useState(blankDraft)
  const [editor, setEditor] = useState<{ readonly server?: ServerView } | null>(null)
  const editorId = useId()
  const editorRegion = useRef<HTMLElement>(null)
  useEffect(() => { if (editor !== null) editorRegion.current?.focus() }, [editor])
  const [presets, setPresets] = useState<readonly PresetView[]>([])
  const [presetError, setPresetError] = useState<string | null>(null)
  const [presetsLoading, setPresetsLoading] = useState(true)

  const loadServers = useCallback(async (): Promise<void> => {
    try {
      const response = await client.get<{ readonly items?: readonly ServerView[] }>('/api/v1/mcp/servers')
      const items = response.items ?? []
      setServers(items)
      setSelected((current) => current ?? items[0]?.name ?? null)
    } catch (err) {
      setError(errorText(err))
    }
  }, [client])

  const loadPresets = useCallback(async (): Promise<void> => {
    try {
      setPresets(await loadMcpPresets(client))
      setPresetError(null)
    } catch (err) {
      setPresetError(errorText(err))
    } finally {
      setPresetsLoading(false)
    }
  }, [client])

  useEffect(() => {
    void loadServers()
    void loadPresets()
  }, [loadServers, loadPresets])

  const current = useMemo(() => servers.find((server) => server.name === selected) ?? null, [servers, selected])
  const currentTool = useMemo(() => tools.find((tool) => tool.name === toolName) ?? null, [tools, toolName])
  const configuredNames = useMemo(() => new Set(servers.map((server) => server.name)), [servers])

  const run = async (label: string, action: () => Promise<void>): Promise<void> => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try {
      await action()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const connect = (server: ServerView): Promise<void> => run(`connect:${server.name}`, async () => {
    await client.post(`/api/v1/mcp/servers/${encodeURIComponent(server.name)}/connect`, {
      clientRequestId: newRequestId(),
      ...server.configHash === undefined ? {} : { configHash: server.configHash },
    })
    const listing = await client.get<{ readonly tools?: readonly ToolView[] }>(
      `/api/v1/mcp/servers/${encodeURIComponent(server.name)}/tools`,
    )
    setTools(listing.tools ?? [])
    setToolName(listing.tools?.[0]?.name ?? '')
    setResult(null)
    setNotice(zh ? `已连接，列举 ${String(listing.tools?.length ?? 0)} 个工具` : `Connected; listed ${String(listing.tools?.length ?? 0)} tools`)
    await loadServers()
  })

  const disconnect = (server: ServerView): Promise<void> => run(`disconnect:${server.name}`, async () => {
    const response = await client.post<{ readonly stoppedCalls?: readonly unknown[] }>(
      `/api/v1/mcp/servers/${encodeURIComponent(server.name)}/disconnect`,
      { reason: 'ui' },
    )
    setTools([])
    setToolName('')
    setDiagnostics(null)
    setTools([])
    setNotice(
      (response.stoppedCalls?.length ?? 0) === 0
        ? (zh ? '已断开，无在途调用' : 'Disconnected; no calls were in flight')
        : (zh
            ? `已断开；${String(response.stoppedCalls?.length)} 个在途调用结果未知（未声称已回滚）`
            : `Disconnected; ${String(response.stoppedCalls?.length)} in-flight call(s) have unknown outcomes (no rollback claimed)`),
    )
    await loadServers()
  })

  const callTool = (): Promise<void> => run('call', async () => {
    if (current === null) throw new Error(zh ? '请先选择服务器' : 'Select a server first')
    if (toolName === '') throw new Error(zh ? '请先选择工具' : 'Select a tool first')
    const args = JSON.parse(argsText === '' ? '{}' : argsText) as Record<string, unknown>
    const timeoutMs = Number(timeoutText)
    const response = await client.post<CallResult>(
      `/api/v1/mcp/servers/${encodeURIComponent(current.name)}/tools/${encodeURIComponent(toolName)}/call`,
      {
        clientRequestId: newRequestId(),
        args,
        ...Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {},
        ...currentTool?.readOnly === false && confirmed ? { confirm: true } : {},
        ...current.generation === undefined ? {} : { generation: current.generation },
      },
    )
    setResult(response)
    await loadServers()
  })

  const showDiagnostics = (server: ServerView): Promise<void> => run(`diagnostics:${server.name}`, async () => {
    setDiagnostics(await client.get<Diagnostics>(`/api/v1/mcp/servers/${encodeURIComponent(server.name)}/diagnostics`))
  })

  const openEditor = (server?: ServerView): void => {
    if (server?.hasInlineSecrets === true) return
    setDraft(server === undefined ? blankDraft : {
      name: server.name, transport: server.transport, command: server.command ?? '',
      args: server.args?.join('\n') ?? '', url: server.url ?? '',
      envRefs: formatRefs(server.envRefs), headerRefs: formatRefs(server.headerRefs),
    })
    setError(null)
    setEditor(server === undefined ? {} : { server })
  }

  const saveConfig = (): Promise<void> => run('save', async () => {
    if (editor === null) return
    const name = draft.name.trim()
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) throw new Error(zh ? '名称需匹配 [A-Za-z0-9_-]{1,32}' : 'Name must match [A-Za-z0-9_-]{1,32}')
    const previous = editor.server
    // PUT replaces the public configuration and does not accept If-Match.
    // Re-read before saving so stale edits do not silently replace known changes.
    const { items = [] } = await client.get<{ readonly items?: readonly ServerView[] }>('/api/v1/mcp/servers')
    const latest = items.find(server => server.name === name)
    // Listing never returns plaintext inline credentials. Do not use replace
    // to edit (or accidentally overwrite from Add) a configuration it cannot carry.
    if (previous === undefined && latest !== undefined) {
      throw new Error(label('该名称已存在，请从服务器列表编辑。', 'This name already exists. Edit it from the server list.'))
    }
    if (previous !== undefined && (latest === undefined || latest.configHash !== previous.configHash
      || latest.revision !== previous.revision || latest.hasInlineSecrets === true)) {
      throw new Error(label('服务器配置已变化，请重新打开编辑。', 'The configuration changed. Reopen the editor.'))
    }
    const envRefs = parseRefs(draft.envRefs)
    const headerRefs = parseRefs(draft.headerRefs)
    const args = previous !== undefined && draft.args === (previous.args?.join('\n') ?? '')
      ? previous.args
      : draft.args === '' ? undefined : draft.args.split('\n')
    await client.put(`/api/v1/mcp/servers/${encodeURIComponent(name)}/config`, {
      transport: draft.transport,
      ...(draft.transport === 'stdio' ? { command: draft.command.trim(), args } : { url: draft.url.trim() }),
      ...(envRefs === undefined ? {} : { envRefs }),
      ...(headerRefs === undefined ? {} : { headerRefs }),
      ...(previous === undefined ? {} : { enabled: previous.enabled, presetId: previous.presetId }),
    })
    setEditor(null)
    setNotice(zh ? '配置已保存；旧连接已失效，需重新连接' : 'Saved; the previous connection was retired, reconnect to use it')
    setSelected(name)
    setTools([])
    setResult(null)
    await loadServers()
  })

  const label = (zhText: string, enText: string): string => (zh ? zhText : enText)

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14 }}>{label('已配置的 MCP 连接', 'Configured MCP connections')}</strong>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button size="sm" aria-expanded={editor !== null && editor.server === undefined}
            aria-controls={editorId} disabled={busy !== null} onClick={() => openEditor()}>
            {label('＋ 新增服务器', '+ Add server')}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void Promise.all([loadServers(), loadPresets()])}>
            {label('刷新', 'Refresh')}
          </Button>
        </div>
        <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
          {label('预设目录中的条目默认未配置、未连接。', 'Catalog presets start unconfigured and disconnected.')}
        </span>
      </div>

      {editor !== null && <section id={editorId} ref={editorRegion} tabIndex={-1} aria-labelledby={editorId + '-label'} style={{
        display: 'flex', flexDirection: 'column', gap: 6, padding: 10, borderRadius: 8,
        border: '0.5px solid var(--dsw-alias-border-l2)',
      }}>
        <strong id={editorId + '-label'} style={{ fontSize: 13 }}>
          {editor.server === undefined ? label('新增服务器配置', 'New server configuration')
            : label('编辑服务器配置', 'Edit server configuration')}
        </strong>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <input value={draft.name} readOnly={editor.server !== undefined} aria-label={label('服务器名称', 'Server name')}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder={label('名称（字母数字_-）', 'name ([A-Za-z0-9_-])')} style={{ flex: '1 1 160px', padding: 6, fontSize: 12 }} />
          <select value={draft.transport} aria-label={label('传输协议', 'Transport')} onChange={(event) => setDraft({ ...draft, transport: event.target.value === 'streamable-http' ? 'streamable-http' : 'stdio' })}
            style={{ padding: 6, fontSize: 12 }}>
            <option value="stdio">stdio</option>
            <option value="streamable-http">streamable-http</option>
          </select>
        </div>
        {draft.transport === 'stdio' ? (
          <>
            <input value={draft.command} aria-label={label('可执行文件路径', 'Command')} onChange={(event) => setDraft({ ...draft, command: event.target.value })}
              placeholder={label('可执行文件路径', 'command')} style={{ padding: 6, fontSize: 12 }} />
            <textarea value={draft.args} aria-label={label('参数', 'Arguments')} onChange={(event) => setDraft({ ...draft, args: event.target.value })} rows={2}
              placeholder={label('参数，每行一个', 'arguments, one per line')} style={{ padding: 6, fontSize: 12, fontFamily: 'monospace' }} />
          </>
        ) : (
          <input value={draft.url} aria-label={label('服务器 URL', 'Server URL')} onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            placeholder="https://…/mcp" style={{ padding: 6, fontSize: 12 }} />
        )}
        <textarea value={draft.envRefs} aria-label={label('环境凭证引用', 'Environment credential references')} onChange={(event) => setDraft({ ...draft, envRefs: event.target.value })} rows={2}
          placeholder={label('环境变量引用：NAME=凭证Key（每行一个，不存明文）', 'env refs: NAME=credentialKey (one per line, no plaintext)')}
          style={{ padding: 6, fontSize: 12, fontFamily: 'monospace' }} />
        {draft.transport === 'streamable-http' && <textarea value={draft.headerRefs} rows={2}
          aria-label={label('请求头凭证引用', 'Header credential references')}
          onChange={event => setDraft({ ...draft, headerRefs: event.target.value })}
          placeholder={label('请求头引用：NAME=凭证Key（每行一项，不写明文）', 'header refs: NAME=credentialKey (one per line, no plaintext)')}
          style={{ padding: 6, fontSize: 12, fontFamily: 'monospace' }} />}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Button size="sm" disabled={busy !== null} onClick={() => void saveConfig()}>
            {label('保存配置', 'Save configuration')}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => { setEditor(null); setError(null) }}>
            {label('取消', 'Cancel')}
          </Button>
          {busy === 'save' && <span role="status">{label('正在保存…', 'Saving…')}</span>}
        </div>
      </section>}

      {servers.length === 0 && (
        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>
          {label('还没有已配置的服务器，可使用「新增服务器」配置。', 'No configured servers yet. Use Add server.')}
        </div>
      )}

      {servers.map((server) => {
        const state = server.state ?? (server.enabled ? 'disconnected' : 'disabled')
        const isCurrent = server.name === selected
        return (
          <div
            key={server.name}
            className="tzs-settings-card"
            style={{ display: 'flex', flexDirection: 'column', gap: 6, outline: isCurrent ? '1px solid var(--dsw-alias-border-l2)' : 'none' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => { setSelected(server.name); setTools([]); setResult(null); setDiagnostics(null) }}
                style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', font: 'inherit' }}
              >
                <strong style={{ fontSize: 13.5 }}>{server.name}</strong>
              </button>
              <Tag tone={STATE_TONE[state]}>{state}</Tag>
              <Tag tone="neutral">{server.transport}</Tag>
              <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
                rev {String(server.revision ?? 1)} · gen {String(server.generation ?? 0)} · {label('工具', 'tools')} {String(server.toolCount ?? 0)}
              </span>
              {server.hasInlineSecrets === true && (
                <Tag tone="warning">{label('含内联密钥', 'inline secret stored')}</Tag>
              )}
              <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                <Button size="sm" variant="outline" aria-controls={editorId} aria-expanded={editor?.server?.name === server.name}
                  disabled={busy !== null || server.hasInlineSecrets === true}
                  title={server.hasInlineSecrets === true ? label('此配置含不可回填的内联凭证，已锁定编辑。',
                    'Editing is locked because the configuration contains hidden inline credentials.') : undefined}
                  onClick={() => openEditor(server)}>
                  {label('编辑', 'Edit')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy !== null || !server.enabled}
                  onClick={() => void connect(server)}>
                  {label('连接', 'Connect')}
                </Button>
                <Button size="sm" variant="outline"
                  disabled={busy !== null || state === 'disconnected' || state === 'disabled' || state === 'error'}
                  onClick={() => void disconnect(server)}>
                  {label('断开', 'Disconnect')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void showDiagnostics(server)}>
                  {label('诊断', 'Diagnostics')}
                </Button>
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)', wordBreak: 'break-all' }}>
              {server.transport === 'stdio' ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}` : server.url ?? ''}
            </div>
            {server.lastError !== undefined && (
              <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary)' }}>
                {server.lastError.code}: {server.lastError.message}
              </div>
            )}
          </div>
        )
      })}

      {current !== null && tools.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10, borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)' }}>
          <strong style={{ fontSize: 13 }}>{label('工具调用', 'Tool call')} · {current.name}</strong>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {tools.map((tool) => (
              <Button
                key={tool.qualifiedName}
                size="sm"
                variant={tool.name === toolName ? 'primary' : 'outline'}
                onClick={() => { setToolName(tool.name); setConfirmed(false); setResult(null) }}
              >
                {tool.name}
                {tool.readOnly ? ' · RO' : ''}
              </Button>
            ))}
          </div>
          {currentTool?.description !== undefined && (
            <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>{currentTool.description}</div>
          )}
          <textarea
            value={argsText}
            onChange={(event) => setArgsText(event.target.value)}
            rows={3}
            spellCheck={false}
            style={{ fontFamily: 'monospace', fontSize: 12, padding: 6, borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' }}
          />
          {currentTool?.readOnly === false && (
            <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
              {label('确认执行（该工具可能产生副作用）', 'Confirm this call may have side effects')}
            </label>
          )}
          <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
            {label('超时（毫秒，可空）', 'Timeout (ms, optional)')}
            <input value={timeoutText} onChange={(event) => setTimeoutText(event.target.value)} inputMode="numeric"
              style={{ width: 90, padding: 4, fontSize: 12 }} />
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Button size="sm" disabled={busy !== null} onClick={() => void callTool()}>
              {label('调用', 'Call')}
            </Button>
            {result !== null && (
              <span style={{ fontSize: 12, color: result.status === 'succeeded' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-error-primary)' }}>
                {result.status} · {String(result.durationMs)}ms{result.idempotentReplay ? ' · replay' : ''}
                {result.errorCode !== undefined ? ` · ${result.errorCode}: ${result.errorMessage ?? ''}` : ''}
              </span>
            )}
          </div>
          {result !== null && (result.structuredContent !== undefined || result.contentText !== undefined) && (
            <pre style={{ margin: 0, fontSize: 11.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-label-secondary)' }}>
              {result.structuredContent !== undefined ? JSON.stringify(result.structuredContent, null, 2) : result.contentText}
            </pre>
          )}
        </div>
      )}

      {diagnostics !== null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 10, borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)' }}>
          <strong style={{ fontSize: 13 }}>{label('诊断', 'Diagnostics')}</strong>
          <span style={{ fontSize: 11.5 }}>
            {diagnostics.state} · gen {String(diagnostics.generation)} · {label('工具', 'tools')} {String(diagnostics.toolCount)}
          </span>
          {diagnostics.lastError !== undefined && (
            <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary)' }}>
              {diagnostics.lastError.code}: {diagnostics.lastError.message}
            </span>
          )}
          {diagnostics.transportDiagnostics !== undefined && (
            <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-label-caption)' }}>
              {diagnostics.transportDiagnostics}
            </pre>
          )}
          {diagnostics.closeResult !== undefined && (
            <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
              close: {String(diagnostics.closeResult.closeConfirmed)}
              {diagnostics.closeResult.cleanupError !== undefined ? ` · ${diagnostics.closeResult.cleanupError}` : ''}
            </span>
          )}
        </div>
      )}


      <McpPresetCatalog
        presets={presets}
        configuredNames={configuredNames}
        locale={locale}
        loading={presetsLoading}
        error={presetError}
      />

      {notice !== null && (
        <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>{notice}</div>
      )}
      {error !== null && (
        <div role="alert" style={{ fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
      )}
    </section>
  )
}

export function filterMcpPresets(presets: readonly PresetView[], query: string): readonly PresetView[] {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return presets
  return presets.filter((preset) => [
    preset.id,
    preset.displayName,
    preset.description ?? '',
    preset.category ?? '',
    ...(preset.tags ?? []),
  ].join(' ').toLowerCase().includes(normalized))
}

/** Read-only bundled catalog. It has no client and no connect/call controls. */
export function McpPresetCatalog({
  presets,
  configuredNames,
  locale,
  pageSize = PRESET_PAGE_SIZE,
  loading = false,
  error = null,
}: {
  readonly presets: readonly PresetView[]
  readonly configuredNames: ReadonlySet<string>
  readonly locale: Locale
  readonly pageSize?: number
  readonly loading?: boolean
  readonly error?: string | null
}): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const label = (zhText: string, enText: string): string => (zh ? zhText : enText)
  const [expanded, setExpanded] = useState(false)
  const catalogId = useId()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const filtered = filterMcpPresets(presets, query)
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const visible = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize)

  return (
    <div
      data-mcp-preset-catalog=""
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10, borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13 }}>
          {label(`随包预设目录（${String(presets.length)}）`, `Bundled preset catalog (${String(presets.length)})`)}
        </strong>
        <Tag tone="neutral">{label('只读目录', 'read-only catalog')}</Tag>
        <Button size="sm" variant="outline" aria-expanded={expanded} aria-controls={catalogId}
          onClick={() => { setExpanded(open => !open) }}>
          {expanded ? label('收起目录', 'Collapse catalog') : label('展开目录', 'Expand catalog')}
        </Button>
        {!expanded && loading && <span role="status">{label('正在读取目录…', 'Loading catalog…')}</span>}
        {!expanded && error !== null && <span role="status">{label('目录读取失败', 'Catalog unavailable')}</span>}
      </div>
      {expanded && <div id={catalogId} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>
          {label(
            '状态列为真实运行态；目录条目来自 catalog.json 静态元数据，默认全部“未配置 / 未连接”。本分区只读，不会连接服务器或拉起 MCP 子进程。',
            'The status column is runtime state. Entries come from static catalog.json metadata and start unconfigured / disconnected. This section is read-only and never connects or starts an MCP child process.',
          )}
        </div>
        <input
          value={query}
          onChange={(event) => { setQuery(event.target.value); setPage(0) }}
          placeholder={label('搜索预设名称、ID、分类或标签', 'Search preset name, ID, category or tag')}
          aria-label={label('搜索随包预设', 'Search bundled presets')}
          style={{ padding: 6, fontSize: 12 }}
        />
        {error !== null && (
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>
            {label('预设目录加载失败：', 'Preset catalog failed: ')}{error}
          </div>
        )}
        {loading && (
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
            {label('正在读取预设目录…', 'Loading preset catalog…')}
          </div>
        )}
        {!loading && filtered.length === 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>
            {query.trim() === ''
              ? label('随包预设目录为空。', 'The bundled preset catalog is empty.')
              : label('没有匹配的预设。', 'No presets match this search.')}
          </div>
        )}
        {visible.map((preset) => {
          const configured = configuredNames.has(preset.id)
          return (
            <div
              key={preset.id}
              data-mcp-preset={preset.id}
              style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '7px 8px', borderRadius: 6, background: 'var(--dsw-alias-bg-l2)' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 12.5 }}>{preset.displayName}</strong>
                <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-caption)', fontFamily: 'monospace' }}>{preset.id}</span>
                <span data-mcp-preset-status={configured ? 'configured' : 'unconfigured'}>
                  <Tag tone={configured ? 'success' : 'neutral'}>
                    {configured ? label('已配置', 'configured') : label('未配置 / 未连接', 'unconfigured / disconnected')}
                  </Tag>
                </span>
                {preset.category !== undefined && <Tag tone="neutral">{preset.category}</Tag>}
              </div>
              {preset.description !== undefined && preset.description !== '' && (
                <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>{preset.description}</div>
              )}
              <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-caption)' }}>
                {label('目录元数据', 'Catalog metadata')}
                {preset.availability !== undefined ? ` · ${preset.availability}` : ''}
                {preset.hasMcpConfig === true ? ` · ${label('自带配置模板', 'config template bundled')}` : ''}
                {preset.requiredCredentials !== undefined && preset.requiredCredentials.length > 0
                  ? ` · ${label('需要凭证', 'requires credentials')}: ${preset.requiredCredentials.join(', ')}`
                  : ''}
              </div>
            </div>
          )
        })}
        {filtered.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5 }}>
            <Button size="sm" variant="outline" disabled={safePage === 0}
              onClick={() => setPage(Math.max(0, safePage - 1))}>
              {label('上一页', 'Previous')}
            </Button>
            <span style={{ color: 'var(--dsw-alias-label-caption)' }}>
              {label(
                `第 ${String(safePage + 1)} / ${String(pageCount)} 页 · 共 ${String(filtered.length)} 条`,
                `Page ${String(safePage + 1)} / ${String(pageCount)} · ${String(filtered.length)} entries`,
              )}
            </span>
            <Button size="sm" variant="outline" disabled={safePage >= pageCount - 1}
              onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}>
              {label('下一页', 'Next')}
            </Button>
          </div>
        )}
      </div>}
    </div>
  )
}
