/**
 * Typed HTTP + SSE client bridging `@tzs/web-frontend` to `@tzs/desktop-host`'s `/api/v1/*`
 * management API and Electron's hardened `window.tzsShell` preload bridge.
 */

import { Wave2HostApi, chatFailure } from './wave2.ts'

export class HostHttpError extends Error {
  readonly code: string | undefined
  readonly details: unknown

  constructor(readonly status: number, body: unknown, fallback: string) {
    const data = body !== null && typeof body === 'object'
      ? body as { readonly message?: unknown; readonly error?: { readonly message?: unknown; readonly details?: unknown }; readonly details?: unknown }
      : {}
    const message = data.error?.message ?? data.message
    super(typeof message === 'string' ? message : fallback)
    this.name = 'HostHttpError'
    this.code = chatFailure(body).code
    this.details = data.error?.details ?? data.details ?? body
  }
}

export interface HostConnection {
  readonly origin: string
  readonly token: string
}

export interface TzsShellBridge {
  getHostConnection(): Promise<HostConnection>
  onHostChanged?(listener: (connection: HostConnection) => void): () => void
  openWindow?(route: string): Promise<string>
  requestClose?(windowId: string): Promise<unknown>
  pickDirectory(): Promise<string | null>
  pickLarkCli?(): Promise<string | null>
  openExternal(url: string): Promise<void>
  setTitleBarTheme(dark: boolean): Promise<void>
}

export interface LegacyBootManifest {
  readonly brand: string
  readonly version: string
  readonly build: string
  readonly modules: readonly {
    readonly id: string
    readonly name: string
    readonly url: string
  }[]
}

type BootManifest = LegacyBootManifest | { readonly release?: { readonly version: string; readonly commit?: string } }

declare global {
  interface Window {
    tzsShell?: TzsShellBridge
    __TZS_BOOT__?: BootManifest
  }
}

export interface TicketStageView {
  readonly stage: 'working' | 'person' | 'idle' | 'ended'
  readonly action?: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' | 'queued'
}

export interface TicketSummary {
  readonly ticketId: string
  readonly title: string
  readonly stage: TicketStageView
  readonly outcome?: string | undefined
  readonly latestReport?: { readonly state: string; readonly at: string } | undefined
  readonly waitsForPerson: boolean
  readonly workspaceDir?: string | undefined
  readonly provider?: string | undefined
  readonly modelId?: string | undefined
}

export interface TicketExecutionBinding {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string | undefined
  readonly maxSteps: number
}

export interface TicketDetail extends TicketSummary {
  readonly acceptanceEligible?: boolean
  readonly verification?: import('@tzs/contracts').DeliveryVerification
  readonly revision: number
  readonly mandate: { readonly strength: 'explicit' | 'inferred'; readonly revalidatedAt: string }
  readonly assignments: readonly {
    readonly assignmentId: string
    readonly state: 'pending' | 'running' | 'ended'
    readonly attempt: number
    readonly startedAt: string | null
    readonly endedAt: string | null
  }[]
  readonly inputs: readonly {
    readonly inputId: string
    readonly deliveryStatus: string
    readonly at: string
  }[]
  readonly artifacts: readonly { readonly kind: string; readonly uri: string }[]
  readonly traceId: string
}

export interface TicketRunEvent {
  readonly seq: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly kind: string
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

export interface TicketRunLog {
  readonly config?: TicketExecutionBinding | undefined
  readonly events: readonly TicketRunEvent[]
  readonly git?: {
    readonly isGitRepo: boolean
    readonly status: string
    readonly diff: string
    readonly truncated: boolean
  } | undefined
}

export interface LlmCatalogModel {
  readonly id: string
  readonly provider: string
  readonly providerName?: string
  readonly description?: string
  readonly reasoning?: {
    readonly supported: boolean
    readonly efforts: readonly string[]
    readonly defaultEffort?: string
  }
  readonly displayName?: string | undefined
  readonly contextWindow?: number | undefined
  readonly maxOutputTokens?: number | undefined
  readonly capabilities?: {
    readonly reasoning?: boolean
    readonly toolUse?: boolean
    readonly vision?: boolean
  } | undefined
}

export interface LlmProviderSummary {
  readonly id: string
  readonly displayName: string
  readonly routes: readonly string[]
}

export interface LlmDefaultSelection {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string | undefined
}

export interface WorkspaceRecord {
  readonly path: string
  readonly name: string
  readonly addedAt: string
  readonly lastUsedAt: string
}

export interface WorkspaceFileEntry {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'dir'
  readonly size?: number | undefined
}

export interface PluginSummary {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly kind: 'builtin' | 'bundled' | 'external'
  readonly enabled: boolean
  readonly installed?: boolean | undefined
  readonly settingsNamespace?: string | undefined
  readonly hasClientUi: boolean
  readonly clientUrl?: string | undefined
  readonly sourcePath?: string | undefined
  readonly state?: string | undefined
  readonly hasHostEntry?: boolean | undefined
  readonly hostLoaded?: boolean | undefined
  readonly routes?: readonly string[] | undefined
  readonly generation?: string | undefined
  readonly lastError?: string | undefined
}

export type PermissionPreset = 'read-only' | 'workspace-write' | 'auto-review' | 'full-access'
export type ApprovalOutcome = 'approve-once' | 'approve-session' | 'deny' | 'timeout-deny'
export type DirectTurnState =
  | 'idle'
  | 'preparing_context'
  | 'streaming_llm'
  | 'awaiting_approval'
  | 'awaiting_user_question'
  | 'executing_tools'
  | 'running_subagents'
  | 'compacting'
  | 'cancelled'
  | 'error'
export type DirectMessageDelivery = 'prompt' | 'steer' | 'followup'

export interface AttachmentDescriptor {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly kind: 'image' | 'file'
  readonly url: string
  readonly createdAt: string
}

export interface PendingApprovalView {
  readonly approvalId: string
  readonly sessionId: string
  readonly toolName: string
  readonly summary: string
  readonly riskLevel: 'low' | 'medium' | 'high'
  readonly arguments: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly expiresAt: string
}

export interface QuestionOptionView {
  readonly id: string
  readonly label: string
  readonly description?: string | undefined
}

export interface PendingQuestionView {
  readonly questionId: string
  readonly sessionId: string
  readonly prompt: string
  readonly multiSelect: boolean
  readonly allowFreeText: boolean
  readonly options: readonly QuestionOptionView[]
  readonly createdAt: string
}

export interface DirectSessionEvent {
  readonly seq: number
  readonly sessionId: string
  readonly kind: string
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

export interface DirectSessionSummary {
  readonly sessionId: string
  readonly ownerKind: 'direct'
  readonly title: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string | undefined
  readonly permissionPreset: PermissionPreset
  readonly maxSteps: number
  readonly turnState: DirectTurnState
  readonly messageCount: number
  readonly pendingApprovalCount: number
  readonly pendingQuestionCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface DirectSessionDetail extends DirectSessionSummary {
  readonly events: readonly DirectSessionEvent[]
  readonly pendingApprovals: readonly PendingApprovalView[]
  readonly pendingQuestions: readonly PendingQuestionView[]
}

export interface TerminalSession {
  readonly terminalId: string
  readonly workspaceDir: string
  readonly shell: string
  readonly cols: number
  readonly rows: number
  readonly state: 'spawning' | 'running' | 'exited' | 'killed'
  readonly exitCode: number | null
  readonly wsPath: string
  readonly createdAt: string
  readonly recentOutput: string
}

export interface BrowserSession {
  readonly browserSessionId: string
  readonly state: 'idle' | 'launching' | 'attached' | 'acting' | 'closed'
  readonly url: string
  readonly title: string
  readonly driver: string
  readonly screenshotDataUrl?: string | undefined
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LspServerStatus {
  readonly language: string
  readonly binary: string
  readonly state: 'stopped' | 'starting' | 'ready' | 'degraded'
  readonly commandPath?: string | undefined
  readonly detail?: string | undefined
}

export interface ScheduleItem {
  readonly scheduleId: string
  readonly name: string
  readonly cron?: string | undefined
  readonly runAt?: string | undefined
  readonly prompt: string
  readonly workspaceDir: string
  readonly enabled: boolean
  readonly createdAt: string
  readonly lastRunAt?: string | undefined
}

export type AgentMode = 'direct-chat' | 'superagent'

export interface UserPreferences {
  readonly defaultMode: AgentMode
  readonly lastActiveMode: AgentMode
  readonly defaultPermissionPreset: PermissionPreset
  readonly theme: 'light' | 'dark' | 'system'
  readonly locale: 'zh-Hans' | 'en'
}

export interface McpServerConfig {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string | undefined
  readonly args?: readonly string[] | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly url?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly enabled: boolean
  readonly presetId?: string | undefined
  readonly createdAt: string
}

export class TzsHostClient {
  readonly wave2 = new Wave2HostApi(this)
  private connection: HostConnection

  constructor(connection: HostConnection) {
    this.connection = connection
  }

  get origin(): string {
    return this.connection.origin
  }

  get token(): string {
    return this.connection.token
  }

  updateConnection(next: HostConnection): void {
    this.connection = next
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      'x-tzs-request': '1',
      ...extra,
    }
    if (this.connection.token.trim().length > 0) {
      h['authorization'] = `Bearer ${this.connection.token}`
    }
    return h
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.connection.origin}${path}`
    const init: RequestInit = {
      method,
      ...(signal === undefined ? {} : { signal }),
      headers: this.headers({
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extraHeaders,
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    const res = await fetch(url, init)
    const text = await res.text()
    let parsed: unknown
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {}
    } catch {
      parsed = { raw: text }
    }
    if (!res.ok) {
      throw new HostHttpError(res.status, parsed, `HTTP ${String(res.status)} on ${method} ${path}`)
    }
    return parsed as T
  }

  get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', path, undefined, undefined, signal)
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body)
  }

  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body)
  }

  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, body)
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>('DELETE', path)
  }

  async rpc<T>(method: 'session/fork' | 'settings/describe' | 'settings/mutate' | 'credentials/set', args: Readonly<Record<string, unknown>>): Promise<T> {
    const rpcId = crypto.randomUUID()
    const response = await this.post<{
      readonly type: string
      readonly rpcId: string
      readonly result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
    }>(`/api/${method}`, { type: 'client-request', rpcId, method, payload: { args } })
    if (response.type !== 'server-response' || response.rpcId !== rpcId) throw new Error('Unmatched Host response')
    if (!response.result.ok) throw new HostHttpError(200, { error: response.result.error }, 'Host operation failed')
    return response.result.value
  }

  attachmentUrl(attachmentId: string): string {
    const tokenParam = this.connection.token.trim().length > 0
      ? `?token=${encodeURIComponent(this.connection.token)}`
      : ''
    return `${this.connection.origin}/api/v1/attachments/${encodeURIComponent(attachmentId)}${tokenParam}`
  }

  terminalWsUrl(terminalId: string): string {
    const wsOrigin = this.connection.origin.replace(/^http/iu, 'ws')
    const tokenParam = this.connection.token.trim().length > 0
      ? `?token=${encodeURIComponent(this.connection.token)}`
      : ''
    return `${wsOrigin}/api/v1/terminals/${encodeURIComponent(terminalId)}/ws${tokenParam}`
  }

  reportClientPluginStatus(id: string, ok: boolean, error?: string, generation?: string): Promise<PluginSummary> {
    return this.post<PluginSummary>('/api/v1/plugins/client-status', {
      id,
      ok,
      ...(error === undefined ? {} : { error }),
      ...(generation === undefined ? {} : { generation }),
    })
  }

  /** Subscribe to `/api/v1/tickets/:id/events` SSE stream with Bearer auth over `fetch`. */
  subscribeTicketEvents(
    ticketId: string,
    onEvent: (event: TicketRunEvent) => void,
    onError?: (error: Error) => void,
  ): () => void {
    const controller = new AbortController()
    const run = async (): Promise<void> => {
      try {
        const res = await fetch(
          `${this.connection.origin}/api/v1/tickets/${encodeURIComponent(ticketId)}/events`,
          {
            method: 'GET',
            headers: this.headers({ accept: 'text/event-stream' }),
            signal: controller.signal,
          },
        )
        if (!res.ok || res.body === null) {
          throw new Error(`SSE stream failed (${String(res.status)})`)
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const chunks = buffer.split(/\r?\n\r?\n/u)
          buffer = chunks.pop() ?? ''
          for (const chunk of chunks) {
            const dataLines = chunk
              .split(/\r?\n/u)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
            if (dataLines.length === 0) continue
            const raw = dataLines.join('\n')
            if (raw === '' || raw === '[DONE]') continue
            try {
              const parsed = JSON.parse(raw) as TicketRunEvent
              onEvent(parsed)
            } catch {
              // ignore non-JSON heartbeat frames
            }
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return
        onError?.(error instanceof Error ? error : new Error(String(error)))
      }
    }
    void run()
    return () => controller.abort()
  }

  /** Subscribe to `/api/v1/sessions/:id/stream` Direct Chat SSE stream with Bearer auth. */
  subscribeSessionEvents(
    sessionId: string,
    onEvent: (event: DirectSessionEvent) => void,
    onError?: (error: Error) => void,
  ): () => void {
    const controller = new AbortController()
    const run = async (): Promise<void> => {
      try {
        const res = await fetch(
          `${this.connection.origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/stream`,
          {
            method: 'GET',
            headers: this.headers({ accept: 'text/event-stream' }),
            signal: controller.signal,
          },
        )
        if (!res.ok || res.body === null) {
          throw new Error(`Direct Chat SSE stream failed (${String(res.status)})`)
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const chunks = buffer.split(/\r?\n\r?\n/u)
          buffer = chunks.pop() ?? ''
          for (const chunk of chunks) {
            const dataLines = chunk
              .split(/\r?\n/u)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
            if (dataLines.length === 0) continue
            const raw = dataLines.join('\n')
            if (raw === '' || raw === '[DONE]') continue
            try {
              onEvent(JSON.parse(raw) as DirectSessionEvent)
            } catch {
              // ignore non-JSON heartbeat frames
            }
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return
        onError?.(error instanceof Error ? error : new Error(String(error)))
      }
    }
    void run()
    return () => controller.abort()
  }
}

export async function resolveInitialHostConnection(): Promise<HostConnection> {
  if (typeof window !== 'undefined' && window.tzsShell !== undefined) {
    return window.tzsShell.getHostConnection()
  }
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '')
  const origin = params.get('origin') ?? (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:0')
  const token = params.get('token') ?? ''
  return { origin, token }
}
