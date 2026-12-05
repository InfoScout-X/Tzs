/**
 * Typed contracts for the Tzs v3.0 Direct Chat, Attachment, Interactive PTY,
 * Browser-Use, LSP, and Schedule HTTP/SSE/WS endpoints (`§5.1`, `§5.2`, `§6.2`, `§8`).
 *
 * All Direct Chat sessions persist exclusively in Domain A (`Session v4` with
 * `ownerKind: 'direct'`) and never touch Domain B (`orchestrator.sqlite`).
 * @module @tzs/api/direct-chat-types
 */

import type { DirectActor, DirectGoalPlanTodoSnapshot, DirectPlanDecisionRequest } from '@tzs/contracts'

/** Permission presets available in Direct Chat (`§5.2`, `§7`). */
export type PermissionPreset =
  | 'read-only'
  | 'workspace-write'
  | 'auto-review'
  | 'full-access'

/** Approval outcomes for L4/L5 interactive tool/command confirmation (`§5.2`). */
export type ApprovalOutcome =
  | 'approve-once'
  | 'approve-session'
  | 'deny'
  | 'timeout-deny'

/** Turn lifecycle states for a Direct Chat session (`§8`). */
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

/** Delivery mode for `POST /api/v1/sessions/:id/messages` (`§6.2`). */
export type DirectMessageDelivery = 'prompt' | 'steer' | 'followup'

/** Uploaded attachment metadata stored under Domain D (`spill/attachments/`). */
export interface AttachmentDescriptor {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly kind: 'image' | 'file'
  readonly url: string
  readonly createdAt: string
}

/** Pending command/tool approval item waiting on the operator (`§6.2`, `§8`). */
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

/** One choice in an interactive `ask_user` question (`§6.2`). */
export interface QuestionOptionView {
  readonly id: string
  readonly label: string
  readonly description?: string
}

/** Pending structured `ask_user` question waiting on the operator (`§6.2`, `§8`). */
export interface PendingQuestionView {
  readonly questionId: string
  readonly sessionId: string
  readonly prompt: string
  readonly multiSelect: boolean
  readonly allowFreeText: boolean
  readonly options: readonly QuestionOptionView[]
  readonly createdAt: string
}

/** One persisted/streamed event in a Direct Chat session timeline. */
export interface DirectSessionEventView {
  readonly seq: number
  readonly sessionId: string
  readonly kind: string
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

/** Compact Direct Chat session summary returned by `GET /api/v1/sessions`. */
export interface DirectSessionSummaryView {
  readonly sessionId: string
  readonly ownerKind: 'direct'
  readonly title: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string
  readonly permissionPreset: PermissionPreset
  readonly maxSteps: number
  readonly turnState: DirectTurnState
  readonly messageCount: number
  readonly pendingApprovalCount: number
  readonly pendingQuestionCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Full Direct Chat session detail returned by `GET /api/v1/sessions/:id`. */
export interface DirectSessionDetailView extends DirectSessionSummaryView {
  readonly events: readonly DirectSessionEventView[]
  readonly pendingApprovals: readonly PendingApprovalView[]
  readonly pendingQuestions: readonly PendingQuestionView[]
}

/** Payload for `POST /api/v1/sessions`. */
export interface CreateDirectSessionRequest {
  readonly workspaceDir: string
  readonly title?: string
  readonly provider?: string
  readonly modelId?: string
  readonly reasoningEffort?: string
  readonly permissionPreset?: PermissionPreset
  readonly maxSteps?: number
}

/** Payload for `PATCH /api/v1/sessions/:id`. */
export interface UpdateDirectSessionRequest {
  readonly title?: string
  readonly provider?: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionPreset?: PermissionPreset
  readonly maxSteps?: number
}

/** Payload for `POST /api/v1/sessions/:id/messages`. */
export interface SendDirectMessageRequest {
  readonly text: string
  readonly delivery?: DirectMessageDelivery
  readonly attachments?: readonly string[]
  readonly fileReferences?: readonly string[]
  /**
   * Idempotency key for one composer submission (`35 §6.4`:
   * `command:<sessionId>:<clientRequestId>` for goal/plan/todo commands).
   */
  readonly clientRequestId?: string
}

/** Reply for `POST /api/v1/sessions/:id/messages`. */
export interface SendDirectMessageResponse {
  readonly accepted: true
  readonly sessionId: string
  readonly delivery: DirectMessageDelivery
  readonly turnState: DirectTurnState
  readonly commandResult?: string
}

/** Interactive PTY terminal state machine (`§8`). */
export type TerminalState = 'spawning' | 'running' | 'exited' | 'killed'

/** One interactive PTY terminal session (`§6.2`). */
export interface TerminalSessionView {
  readonly terminalId: string
  readonly workspaceDir: string
  readonly shell: string
  readonly cols: number
  readonly rows: number
  readonly state: TerminalState
  readonly exitCode: number | null
  readonly wsPath: string
  readonly createdAt: string
  readonly recentOutput: string
}

/** Browser-Use session state machine (`§8`). */
export type BrowserSessionState = 'idle' | 'launching' | 'attached' | 'acting' | 'closed'

/** One live Browser-Use session (`§6.2`). */
export interface BrowserSessionView {
  readonly browserSessionId: string
  readonly state: BrowserSessionState
  readonly url: string
  readonly title: string
  readonly driver: string
  readonly screenshotDataUrl?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** LSP language server status entry (`§6.2`, `§8`). */
export interface LspServerStatusView {
  readonly language: string
  readonly binary: string
  readonly state: 'stopped' | 'starting' | 'ready' | 'degraded'
  readonly commandPath?: string
  readonly detail?: string
}

/** Persisted schedule entry (`§6.2`). */
export interface ScheduleItemView {
  readonly scheduleId: string
  readonly name: string
  readonly cron?: string
  readonly runAt?: string
  readonly prompt: string
  readonly workspaceDir: string
  readonly enabled: boolean
  readonly createdAt: string
  readonly lastRunAt?: string
}

/** Raw attachment payload returned by `GET /api/v1/attachments/:id`. */
export interface AttachmentContentView {
  readonly descriptor: AttachmentDescriptor
  readonly data: Buffer
}

/** Backend port wiring all §6.2 Direct Chat, PTY, Browser, LSP, and Schedule routes. */
export interface DirectChatPort {
  listSessions(query?: {
    readonly workspaceDir?: string
    readonly limit?: number
    readonly cursor?: string
  }): Promise<{
    readonly items: readonly DirectSessionSummaryView[]
    readonly nextCursor?: string
  }>
  createSession(input: CreateDirectSessionRequest): Promise<DirectSessionDetailView>
  getSession(sessionId: string): Promise<DirectSessionDetailView>
  readGoalPlanTodo?(sessionId: string): DirectGoalPlanTodoSnapshot
  decideGoalPlan?(sessionId: string, input: DirectPlanDecisionRequest, actor: DirectActor): Promise<DirectGoalPlanTodoSnapshot>
  /** Live decisions only; never serializes the session history. */
  getPendingInteractions?(sessionId: string): Pick<DirectSessionDetailView, 'sessionId' | 'pendingApprovals' | 'pendingQuestions'>
  updateSession(
    sessionId: string,
    patch: UpdateDirectSessionRequest,
  ): Promise<DirectSessionDetailView>
  deleteSession(sessionId: string): Promise<{ readonly deleted: true; readonly sessionId: string }>
  sendMessage(
    sessionId: string,
    input: SendDirectMessageRequest,
  ): Promise<SendDirectMessageResponse>
  cancelTurn(sessionId: string): Promise<{ readonly cancelled: boolean; readonly sessionId: string }>
  subscribeSessionEvents(
    sessionId: string,
    listener: (event: DirectSessionEventView) => void,
  ): () => void
  decideApproval(
    sessionId: string,
    approvalId: string,
    outcome: Exclude<ApprovalOutcome, 'timeout-deny'>,
  ): Promise<{ readonly approvalId: string; readonly outcome: ApprovalOutcome }>
  answerQuestion(
    sessionId: string,
    questionId: string,
    answer: { readonly selectedOptionIds?: readonly string[]; readonly text?: string },
  ): Promise<{ readonly questionId: string; readonly answered: true }>

  uploadAttachment(input: {
    readonly name: string
    readonly mimeType: string
    readonly contentBase64: string
  }): Promise<AttachmentDescriptor>
  getAttachment(attachmentId: string): Promise<AttachmentContentView>

  listTerminals(workspaceDir?: string): Promise<readonly TerminalSessionView[]>
  createTerminal(input: {
    readonly workspaceDir: string
    readonly cols?: number
    readonly rows?: number
    readonly shell?: string
  }): Promise<TerminalSessionView>
  writeTerminalInput(terminalId: string, data: string): Promise<{ readonly ok: true }>
  resizeTerminal(
    terminalId: string,
    cols: number,
    rows: number,
  ): Promise<{ readonly ok: true; readonly cols: number; readonly rows: number }>
  closeTerminal(terminalId: string): Promise<{ readonly closed: true; readonly terminalId: string }>

  listBrowserSessions(): Promise<{
    readonly driverAvailable: boolean
    readonly driverPath?: string
    readonly items: readonly BrowserSessionView[]
  }>
  createBrowserSession(input: { readonly url?: string }): Promise<BrowserSessionView>
  runBrowserAction(
    browserSessionId: string,
    input: {
      readonly action: 'navigate' | 'screenshot' | 'click' | 'eval'
      readonly url?: string
      readonly selector?: string
      readonly script?: string
    },
  ): Promise<BrowserSessionView>
  closeBrowserSession(
    browserSessionId: string,
  ): Promise<{ readonly closed: true; readonly browserSessionId: string }>

  getLspStatus(workspaceDir?: string): Promise<{ readonly servers: readonly LspServerStatusView[] }>

  listSchedules(): Promise<readonly ScheduleItemView[]>
  createSchedule(input: {
    readonly name: string
    readonly cron?: string
    readonly runAt?: string
    readonly prompt: string
    readonly workspaceDir: string
  }): Promise<ScheduleItemView>
  deleteSchedule(scheduleId: string): Promise<{ readonly deleted: true; readonly scheduleId: string }>
}

/** Dual-mode active workbench selector (`§5.2`, `§11`). */
export type AgentMode = 'direct-chat' | 'superagent'

/** Persisted Domain C operator preferences (`§5.1`, `§11`). */
export interface UserPreferencesView {
  readonly defaultMode: AgentMode
  readonly lastActiveMode: AgentMode
  readonly defaultPermissionPreset: PermissionPreset
  readonly theme: 'light' | 'dark' | 'system'
  readonly locale: 'zh-Hans' | 'en'
}

/** Partial update payload for `PUT /api/v1/preferences`. */
export interface UpdateUserPreferencesRequest {
  readonly defaultMode?: AgentMode
  readonly lastActiveMode?: AgentMode
  readonly defaultPermissionPreset?: PermissionPreset
  readonly theme?: 'light' | 'dark' | 'system'
  readonly locale?: 'zh-Hans' | 'en'
}

/** Persisted Domain C MCP Server configuration entry (`§6.2`, `§11`). */
export interface McpServerConfigView {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  /** Legacy inline environment, accepted from old profiles; never returned by a view. */
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  /** Legacy inline headers, accepted from old profiles; never returned by a view. */
  readonly headers?: Readonly<Record<string, string>>
  /** Environment name → credential key. Resolved only when a connection starts. */
  readonly envRefs?: Readonly<Record<string, string>>
  /** Header name → credential key. Resolved only when a connection starts. */
  readonly headerRefs?: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly presetId?: string
  readonly createdAt: string
  /** Configuration revision, bumped by every accepted write. */
  readonly revision?: number
  /** Hash of the fields that decide which process or endpoint the connection talks to. */
  readonly configHash?: string
  /** Live connector state; absent means the host did not report one. */
  readonly state?: McpConnectionStateView
  readonly generation?: number
  readonly toolCount?: number
  readonly lastError?: { readonly code: string; readonly message: string }
  /** True when a legacy inline env/header value is still stored for this entry. */
  readonly hasInlineSecrets?: boolean
}

/** Connector state machine values (35 号方案 §6.2 `mcp.state`). */
export type McpConnectionStateView =
  | 'disabled'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'error'
  | 'failed'

/** Payload for `POST /api/v1/mcp/servers`. */
export interface UpsertMcpServerRequest {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly envRefs?: Readonly<Record<string, string>>
  readonly headerRefs?: Readonly<Record<string, string>>
  readonly enabled?: boolean
  readonly presetId?: string
}

/** Payload for `POST /api/v1/mcp/servers/:id/connect`. */
export interface McpConnectRequest {
  /** Hash the caller saw in the server list; a mismatch means the entry changed underneath it. */
  readonly configHash?: string
  /** Idempotency key; a repeat while connected returns the current generation. */
  readonly clientRequestId: string
}

/** Payload for `POST /api/v1/mcp/servers/:id/disconnect`. */
export interface McpDisconnectRequest {
  readonly reason?: string
}

/** Payload for `POST /api/v1/mcp/servers/:id/tools/:tool/call`. */
export interface McpToolCallRequest {
  readonly args?: Readonly<Record<string, unknown>>
  readonly clientRequestId: string
  /** Required for tools that are not declared read-only. */
  readonly confirm?: boolean
  readonly timeoutMs?: number
  /** Tool handle generation; a stale value is refused instead of retargeted. */
  readonly generation?: number
}

/** One tool as `tools/list` reported it. */
export interface McpToolView {
  readonly qualifiedName: string
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly readOnly: boolean
  readonly idempotentHint: boolean
}

/** Response of `POST /api/v1/mcp/servers/:id/connect`. */
export interface McpConnectResultView {
  readonly state: McpConnectionStateView
  readonly generation: number
  readonly configHash: string
  readonly protocolVersion?: string
  readonly serverInfo?: { readonly name?: string; readonly version?: string }
  readonly tools: readonly McpToolView[]
}

/** Response of `GET /api/v1/mcp/servers/:id/tools`. */
export interface McpToolListView {
  readonly generation: number
  readonly tools: readonly McpToolView[]
}

/** Response of `POST /api/v1/mcp/servers/:id/tools/:tool/call`. */
export interface McpToolCallResultView {
  readonly callId: string
  readonly serverId: string
  readonly toolName: string
  readonly qualifiedName: string
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly structuredContent?: unknown
  readonly contentText?: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly durationMs: number
  readonly generation: number
  readonly readOnly: boolean
  readonly idempotentReplay: boolean
}

/** Response of `POST /api/v1/mcp/servers/:id/disconnect`. */
export interface McpDisconnectResultView {
  readonly state: 'disconnected'
  readonly generation: number
  readonly stoppedCalls: readonly {
    readonly callId: string
    readonly toolName: string
    readonly status: 'unknown'
  }[]
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

/** Response of `GET /api/v1/mcp/servers/:id/diagnostics`. */
export interface McpServerDiagnosticsView {
  readonly serverId: string
  readonly state: McpConnectionStateView
  readonly generation: number
  readonly configHash?: string
  readonly transport?: 'stdio' | 'streamable-http'
  readonly toolCount: number
  readonly lastError?: { readonly code: string; readonly message: string }
  readonly transportDiagnostics?: string
  readonly closeResult?: {
    readonly closeConfirmed: boolean
    readonly cleanupError?: string
  }
}
