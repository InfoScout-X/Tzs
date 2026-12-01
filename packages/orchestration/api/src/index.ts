/**
 * `@tzs/api` — the management HTTP surface.
 *
 * Three layers, each able to be read on its own: {@link listen} owns the socket,
 * {@link Api} owns routing and the `§8.0` preamble, and the read model behind it lives in
 * `@tzs/core`. Nothing here writes to the store directly; every mutation goes through the
 * single-writer `Engine`.
 * @module @tzs/api
 */
export {
  Api,
  createLlmManagementPort,
  type AddChannelPackAccountRequest,
  type ApiDeps,
  type ApiQueries,
  type ChannelPackAccountSummary,
  type CreateLlmManagementPortOptions,
  type LlmDefaultSelection,
  type LlmManagementPort,
  type LlmProviderSummary,
  type MemorySearchHandler,
  type MemorySearchInput,
  type PluginInstallContext,
  type PluginInstallHandler,
  type PluginSummaryView,
  type RateLimitOptions,
  type TaskRuntimePort,
  type TicketExecutionBindingView,
  type TicketRunEventView,
  type WorkbenchManagementPort,
  type WorkBuddyOAuthPollResponse,
  type WorkBuddyOAuthStartResponse,
  type WorkspaceEntryView,
  type WorkspaceFileContentView,
  type WorkspaceFileEntryView,
} from './routes.ts'
export {
  mintToken,
  startHost,
  type Clock,
  type HostOptions,
  type HostReady,
  type HostRuntimeContext,
  type HostRuntimeWiring,
  type RunningHost,
} from './host.ts'
export { listen, type Bound, type ListenOptions, type NonApiFallbackHandler } from './server.ts'
export {
  API_PREFIX,
  MAX_BODY_BYTES,
  SAME_ORIGIN_HEADER,
  readJsonBody,
  requireSameOrigin,
  requireToken,
  writeFailure,
  writeJson,
  writeTimeout,
  type Principal,
} from './transport.ts'
export type {
  AgentMode,
  ApprovalOutcome,
  AttachmentContentView,
  AttachmentDescriptor,
  BrowserSessionState,
  BrowserSessionView,
  CreateDirectSessionRequest,
  DirectChatPort,
  DirectMessageDelivery,
  DirectSessionDetailView,
  DirectSessionEventView,
  DirectSessionSummaryView,
  DirectTurnState,
  LspServerStatusView,
  McpServerConfigView,
  PendingApprovalView,
  PendingQuestionView,
  PermissionPreset,
  QuestionOptionView,
  ScheduleItemView,
  SendDirectMessageRequest,
  SendDirectMessageResponse,
  TerminalSessionView,
  TerminalState,
  UpdateDirectSessionRequest,
  UpdateUserPreferencesRequest,
  UpsertMcpServerRequest,
  UserPreferencesView,
} from './direct-chat-types.ts'
