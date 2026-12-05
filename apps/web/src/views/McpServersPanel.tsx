// 复用形态: F2 | 来源: apps/web/src/views/SkillsMcpView.tsx:38
/**
 * MCP connector lifecycle panel: configuration → connect → tools/list → call → disconnect.
 *
 * Owned by the MCP connector module (35 号方案 §7.4). It renders next to the MCP
 * preset catalog in `SkillsMcpView` but never treats a preset as configured or
 * connected: state comes only from `/api/v1/mcp/servers`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
      if (index <= 0) throw new Error(`Expected NAME=credentialKey, got "${line}"`)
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
  const [draft, setDraft] = useState({
    name: '',
    transport: 'stdio' as 'stdio' | 'streamable-http',
    command: '',
    args: '',
    url: '',
    envRefs: '',
  })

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

  useEffect(() => { void loadServers() }, [loadServers])

  const current = useMemo(() => servers.find((server) => server.name === selected) ?? null, [servers, selected])
  const currentTool = useMemo(() => tools.find((tool) => tool.name === toolName) ?? null, [tools, toolName])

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

  const saveConfig = (): Promise<void> => run('save', async () => {
    const name = draft.name.trim()
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) throw new Error(zh ? '名称需匹配 [A-Za-z0-9_-]{1,32}' : 'Name must match [A-Za-z0-9_-]{1,32}')
    const envRefs = parseRefs(draft.envRefs)
    const args = draft.args.trim() === '' ? undefined : draft.args.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    await client.put(`/api/v1/mcp/servers/${encodeURIComponent(name)}/config`, {
      transport: draft.transport,
      ...draft.transport === 'stdio' ? { command: draft.command.trim() } : { url: draft.url.trim() },
      ...args === undefined ? {} : { args },
      ...envRefs === undefined ? {} : { envRefs },
    })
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
        <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
          {label('预设目录中的条目默认未配置、未连接。', 'Catalog presets start unconfigured and disconnected.')}
        </span>
      </div>

      {servers.length === 0 && (
        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}>
          {label('还没有已配置的服务器，可在下方新增。', 'No configured servers yet. Add one below.')}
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

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 10, borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)' }}>
        <strong style={{ fontSize: 13 }}>{label('新增 / 修改配置', 'Add or update a configuration')}</strong>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder={label('名称（字母数字_-）', 'name ([A-Za-z0-9_-])')} style={{ flex: '1 1 160px', padding: 6, fontSize: 12 }} />
          <select value={draft.transport} onChange={(event) => setDraft({ ...draft, transport: event.target.value === 'streamable-http' ? 'streamable-http' : 'stdio' })}
            style={{ padding: 6, fontSize: 12 }}>
            <option value="stdio">stdio</option>
            <option value="streamable-http">streamable-http</option>
          </select>
        </div>
        {draft.transport === 'stdio' ? (
          <>
            <input value={draft.command} onChange={(event) => setDraft({ ...draft, command: event.target.value })}
              placeholder={label('可执行文件路径', 'command')} style={{ padding: 6, fontSize: 12 }} />
            <textarea value={draft.args} onChange={(event) => setDraft({ ...draft, args: event.target.value })} rows={2}
              placeholder={label('参数，每行一个', 'arguments, one per line')} style={{ padding: 6, fontSize: 12, fontFamily: 'monospace' }} />
          </>
        ) : (
          <input value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            placeholder="https://…/mcp" style={{ padding: 6, fontSize: 12 }} />
        )}
        <textarea value={draft.envRefs} onChange={(event) => setDraft({ ...draft, envRefs: event.target.value })} rows={2}
          placeholder={label('环境变量引用：NAME=凭证Key（每行一个，不存明文）', 'env refs: NAME=credentialKey (one per line, no plaintext)')}
          style={{ padding: 6, fontSize: 12, fontFamily: 'monospace' }} />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Button size="sm" disabled={busy !== null} onClick={() => void saveConfig()}>
            {label('保存配置', 'Save configuration')}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void loadServers()}>
            {label('刷新', 'Refresh')}
          </Button>
          {busy !== null && <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-caption)' }}>{busy}…</span>}
        </div>
      </div>

      {notice !== null && (
        <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>{notice}</div>
      )}
      {error !== null && (
        <div style={{ fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
      )}
    </section>
  )
}
