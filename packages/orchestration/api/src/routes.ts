/**
 * The `§8` routes.
 *
 * One handler per line of the specification, and nothing between them but the shared
 * preamble: same-origin marker, bearer token, rate limit, body ceiling, then the route.
 * The order is `§8.0`'s, not an accident of how the handlers were written — an
 * unauthenticated caller must not learn whether a ticket id exists, so the token is
 * checked before the path is even matched.
 *
 * Every write goes through `Engine`, which owns the transaction and the idempotency ledger.
 * This layer parses, authorises and renders; it never decides what a command *means*.
 * @module @tzs/api/routes
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ApiError,
  DeliveryContract,
  FindingListQuery,
  InterventionDecideRequest,
  MemorySearchQuery,
  PluginInstallRequest,
  TicketDecideRequest,
  TicketInputRequest,
  TicketListQuery,
  TicketStopRequest,
  TriggerRequest,
  parseRequest,
  resolveSearchQuery,
  type FindingListQueryValue,
  type MemoryHit,
  type MemorySearchQueryValue,
  type Page,
  type PluginInstallRequestValue,
  type PluginInstallResponse,
  type StageFilter,
  type TicketDecideRequestValue,
  type TicketDecideResponse,
  type TicketDetail,
  type TicketInputRequestValue,
  type TicketListQueryValue,
  type TicketModelSnapshotView,
  type TicketStopRequestValue,
} from '@tzs/contracts'
import type { CommandContext, Engine, InterventionDecideOptions, TriggerInput } from '@tzs/core'
import { computeModelContextProfile, type LlmProviderAdapter, type ModelDescriptor } from '@tzs/llm'
import { routeV03, type V03ManagementPort } from './v03-routes.ts'
import {
  API_PREFIX,
  MAX_BODY_BYTES,
  readJsonBody,
  requireSameOrigin,
  requireToken,
  writeFailure,
  writeJson,
  writeTimeout,
  writeSerializedJson,
  type Principal,
  type SerializedJson,
} from './transport.ts'
import type {
  AgentMode,
  ApprovalOutcome,
  CreateDirectSessionRequest,
  DirectChatPort,
  DirectMessageDelivery,
  DirectSessionEventView,
  McpConnectRequest,
  McpConnectResultView,
  McpDisconnectRequest,
  McpDisconnectResultView,
  McpServerConfigView,
  McpServerDiagnosticsView,
  McpToolCallRequest,
  McpToolCallResultView,
  McpToolListView,
  PermissionPreset,
  UpdateDirectSessionRequest,
  UpdateUserPreferencesRequest,
  UpsertMcpServerRequest,
  UserPreferencesView,
} from './direct-chat-types.ts'

/** The read model the routes ask, narrowed to what they actually call. */
export interface ApiQueries {
  listTickets(query: { stage?: StageFilter; cursor?: string; limit?: number }): unknown
  ticketDetail(ticketId: string): TicketDetail
  stageOf(ticketId: string): unknown
  listFindings(query: FindingListQueryValue): unknown
  health(): unknown
  state(): unknown
}

/** Sliding-window rate limit configuration (`§8.0`, `§8.1`, `§8.10`). */
export interface RateLimitOptions {
  /** Maximum requests allowed per principal within `windowMs`. */
  readonly maxRequests: number
  /** Window duration in milliseconds. */
  readonly windowMs: number
  /** Wall clock in epoch milliseconds; injected so tests can advance time cleanly. */
  readonly now?: () => number
}

/** Resolved search query passed to an optional `§8.9 GET /memory/search` port. */
export interface MemorySearchInput {
  readonly q: string
  readonly trigram: boolean
  readonly scope?: string
  readonly limit?: number
  readonly cursor?: string
  readonly includeArchived?: boolean
}

/** Optional `§8.9 GET /memory/search` backend port. */
export type MemorySearchHandler = (
  query: MemorySearchInput,
) => Page<MemoryHit> | Promise<Page<MemoryHit>>

/** Request context handed to an optional `§8.10 POST /plugins/install` port. */
export interface PluginInstallContext {
  readonly principal: Principal
  readonly traceId: string
  readonly idempotencyKey?: string
}

/** Optional `§8.10 POST /plugins/install` backend port. */
export type PluginInstallHandler = (
  request: PluginInstallRequestValue,
  context: PluginInstallContext,
) => PluginInstallResponse | Promise<PluginInstallResponse>

/** Read-only summary of one registered LLM provider adapter. */
export interface LlmProviderSummary {
  readonly id: string
  readonly displayName: string
  readonly routes: readonly string[]
}

/** Default LLM selection persisted by the Host. */
export interface LlmDefaultSelection {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string
}

/** Result returned by `POST /api/v1/llm/workbuddy/oauth/start`. */
export interface WorkBuddyOAuthStartResponse {
  readonly state: string
  readonly authUrl: string
  readonly region: 'cn' | 'global'
  readonly expiresAtMs: number
  readonly expiresInSeconds: number
}

/** Sanitized result returned by `GET /api/v1/llm/workbuddy/oauth/{state}`. */
export interface WorkBuddyOAuthPollResponse {
  readonly done: boolean
  readonly status: 'pending' | 'authenticated' | 'expired' | 'error'
  readonly accountId?: string
  readonly label?: string
  readonly error?: string
}

/** Input accepted by `POST /api/v1/llm/channel-pack/accounts`. */
export interface AddChannelPackAccountRequest {
  readonly id: string
  readonly provider: string
  readonly nickname?: string
  readonly credential: Readonly<Record<string, unknown>>
}

/** Sanitized summary returned after adding a Channel-Pack account. */
export interface ChannelPackAccountSummary {
  readonly id: string
  readonly provider: string
  readonly nickname?: string
  readonly enabled: boolean
}

/** Optional LLM registry and account-pool read/write port exposed by `/api/v1/llm/*`. */
export interface LlmManagementPort {
  listProviders(): readonly LlmProviderSummary[]
  listModels(filter?: {
    readonly provider?: string
    readonly includeHidden?: boolean
  }): readonly ModelDescriptor[]
  resolveModel(provider: string, modelId: string): ModelDescriptor | undefined
  /** Compute a context budget/profile payload for a resolved model (injected by the host composition). */
  getContextProfile?(provider: string, modelId: string): unknown
  listPoolStatuses(): Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>
  /** Start a WorkBuddy QR OAuth login session (`cn` or `global`). */
  startWorkBuddyOAuth?(region: 'cn' | 'global'): Promise<WorkBuddyOAuthStartResponse>
  /** Poll a WorkBuddy QR OAuth login session (sanitized; never returns raw tokens). */
  pollWorkBuddyOAuth?(state: string): Promise<WorkBuddyOAuthPollResponse>
  /** Add or update a Channel-Pack / OFM account credential in Vault + Pool. */
  addChannelPackAccount?(input: AddChannelPackAccountRequest): Promise<ChannelPackAccountSummary>
  /** Remove a Channel-Pack / OFM account from Pool + Vault. */
  removeChannelPackAccount?(provider: string, accountId: string): Promise<boolean>
  /** Trigger live probing/refresh of account pools and return sanitized statuses. */
  probePools?(): Promise<Readonly<Record<string, unknown>>>
  /** Explicitly import existing local DSH / WorkBuddy / Our-Free-Model pools into Tzs's isolated vault. */
  importExistingPools?(): Promise<Readonly<Record<string, unknown>>>
  /** Read current default LLM selection. */
  getDefaultModel?(): Promise<LlmDefaultSelection | undefined> | LlmDefaultSelection | undefined
  /** Persist default LLM selection. */
  setDefaultModel?(
    input: LlmDefaultSelection,
  ): Promise<LlmDefaultSelection> | LlmDefaultSelection
  /** Read the SuperAgent default model, which is independent of Direct Chat's default. */
  getSuperAgentDefaultModel?(): Promise<SuperAgentDefaultModelView> | SuperAgentDefaultModelView
  /** Persist the SuperAgent default model; only new tickets are affected. */
  setSuperAgentDefaultModel?(
    input: LlmDefaultSelection,
  ): Promise<SuperAgentDefaultModelView> | SuperAgentDefaultModelView
}

/** SuperAgent default model plus where the value came from (`§6.2 modelBinding.source`). */
export interface SuperAgentDefaultModelView {
  readonly model: LlmDefaultSelection | null
  readonly source: 'superagent_default' | 'legacy_default' | 'unset'
}

/** One persisted workspace directory entry returned by `/api/v1/workspaces`. */
export interface WorkspaceEntryView {
  readonly path: string
  readonly name: string
  readonly addedAt: string
  readonly lastUsedAt: string
}

/** One file/folder entry returned by `GET /api/v1/workspaces/files`. */
export interface WorkspaceFileEntryView {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'dir'
  readonly size?: number
}

/** File contents returned by `GET /api/v1/workspaces/file`. */
export interface WorkspaceFileContentView {
  readonly path: string
  readonly content: string
  readonly truncated: boolean
  readonly size: number
}

/** One plugin entry exposed by `/api/v1/plugins`. */
export interface PluginSummaryView {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly kind: 'builtin' | 'bundled' | 'external'
  readonly enabled: boolean
  readonly installed?: boolean
  readonly settingsNamespace?: string
  readonly hasClientUi: boolean
  readonly clientUrl?: string
  readonly sourcePath?: string
  readonly state?: string
  readonly hasHostEntry?: boolean
  readonly hostLoaded?: boolean
  readonly routes?: readonly string[]
  readonly generation?: string
  readonly lastError?: string
}

/**
 * One bundle row as `§5.4` projects it.
 *
 * Declared structurally rather than imported from `@tzs/compat`: the API layer depends on
 * contracts only, and the Desktop Host narrows its installer into this shape.
 */
export interface BundleRowView {
  readonly id: string
  readonly name: string
  readonly packageName: string
  readonly version: string | null
  readonly selected: boolean
  readonly active: boolean
  readonly source: 'builtin' | 'installed'
  readonly patchPath: string | null
  readonly rows: number
  readonly lastError: { readonly code: string; readonly message: string } | null
  readonly skipped: boolean
}

/** What {@link BundleManagementPort.listBundles} answers (`§5.4`, `§6.1`). */
export interface BundleListResultView {
  /** Revision the `ETag` header carries. */
  readonly revision: number
  readonly rows: readonly BundleRowView[]
}

/** Body of `§6.1 POST /plugins/bundles`. */
export interface BundleInstallRequestView {
  readonly name: string
  readonly version?: string | undefined
  readonly patch?: string | undefined
  readonly approval?:
    | { readonly installId: string; readonly decision: 'approve' | 'reject' }
    | undefined
}

/** Per-request facts the bundle port threads into the operation log (`§5.8`). */
export interface BundleManagementContext {
  readonly principal: Principal
  readonly traceId: string
  readonly idempotencyKey?: string | undefined
  /** Parsed `If-Match`; `undefined` means the caller asked for no precondition. */
  readonly ifMatch?: number | undefined
}

/** One answer from the bundle port, including the revision its `ETag` carries. */
export interface BundleManagementReply {
  readonly status: number
  readonly body: unknown
  readonly revision?: number | undefined
}

/** Aggregate `/health` view of bundle management (`§4.4.1`). */
export interface BundleHealthView {
  readonly available: boolean
  readonly revision: number
  readonly total: number
  readonly active: number
  readonly selected: number
  readonly failed: number
  readonly recoveryRequired: boolean
}

/**
 * Optional `§6.1` bundle transaction port.
 *
 * Every method is the S17 operation-log transaction, not a cache: a Host without a wired
 * profile answers `503 bundle-management-unavailable` rather than inventing rows.
 */
export interface BundleManagementPort {
  listBundles(): Promise<BundleListResultView> | BundleListResultView
  installBundle(
    request: BundleInstallRequestView,
    context: BundleManagementContext,
  ): Promise<BundleManagementReply> | BundleManagementReply
  removeBundle(
    name: string,
    context: BundleManagementContext,
  ): Promise<BundleManagementReply> | BundleManagementReply
  /** `/health` aggregate; omitted means the health check reports the port as absent. */
  bundleHealth?(): Promise<BundleHealthView> | BundleHealthView
}

/** Per-mode ContextForge counters reported by `/health` (`§S18.6`). */
export interface ContextModeHealthView {
  readonly requests: number
  readonly calibratorSamples: number
  readonly compactionSucceeded: number
  readonly compactionFailed: number
  readonly ledgerRows: number
}

/**
 * Aggregate `/health` view of the shared context runtime (`§S18.6`).
 *
 * Counters only: no session identifier, no filesystem path, no credential ever leaves the
 * Host through this view, so it can be served to any principal that can read `/health`.
 */
export interface ContextHealthView {
  readonly available: boolean
  readonly compactionReady: boolean
  readonly ledgerReady: boolean
  readonly byMode: {
    readonly direct: ContextModeHealthView
    readonly worker: ContextModeHealthView
  }
}

/** Optional context-runtime health port; absent means the Host runs without ContextForge. */
export interface ContextHealthPort {
  contextHealth(): Promise<ContextHealthView> | ContextHealthView
}

/** Query accepted by `GET /skills`; mirrors the Desktop Host skill catalog view. */
export interface SkillCatalogQueryView {
  readonly source?: string
  readonly includeErrors?: boolean
  readonly cursor?: string
  readonly limit?: number
}

/** Optional workbench management port (plugins, skills, MCP presets). */
export interface WorkbenchManagementPort {
  listPlugins(): Promise<readonly PluginSummaryView[]> | readonly PluginSummaryView[]
  togglePlugin(id: string, enabled: boolean): Promise<PluginSummaryView> | PluginSummaryView
  removeBundledPlugin?(id: string): Promise<PluginSummaryView> | PluginSummaryView
  registerLocalPlugin?(dirPath: string): Promise<PluginSummaryView> | PluginSummaryView
  reportClientPluginStatus?(
    id: string,
    ok: boolean,
    error?: string,
    generation?: string,
  ): Promise<PluginSummaryView> | PluginSummaryView
  listSkills?(): readonly Readonly<Record<string, unknown>>[]
  /**
   * Skill catalog page with per-source counts and diagnostics (`§7.4`).
   * Hosts that only implement `listSkills` keep the flat `{ items }` shape.
   */
  listSkillCatalog?(query: SkillCatalogQueryView): unknown
  listMcpPresets?(): readonly Readonly<Record<string, unknown>>[]
  getPreferences?(): UserPreferencesView
  updatePreferences?(patch: UpdateUserPreferencesRequest): UserPreferencesView
  listMcpServers?(): readonly McpServerConfigView[]
  upsertMcpServer?(input: UpsertMcpServerRequest): McpServerConfigView | Promise<McpServerConfigView>
  removeMcpServer?(name: string): { readonly deleted: true; readonly name: string } | Promise<{ readonly deleted: true; readonly name: string }>
  /** `PUT /mcp/servers/:id/config`; the caller owns revision bumps and old-generation retirement. */
  putMcpServerConfig?(serverId: string, input: UpsertMcpServerRequest): McpServerConfigView | Promise<McpServerConfigView>
  /** `POST /mcp/servers/:id/connect`; idempotent for the same `configHash`. */
  connectMcpServer?(serverId: string, input: McpConnectRequest): Promise<McpConnectResultView>
  /** `GET /mcp/servers/:id/tools`. */
  listMcpTools?(serverId: string): Promise<McpToolListView>
  /** `POST /mcp/servers/:id/tools/:tool/call`. */
  callMcpTool?(serverId: string, toolName: string, input: McpToolCallRequest): Promise<McpToolCallResultView>
  /** `POST /mcp/servers/:id/disconnect`. */
  disconnectMcpServer?(serverId: string, input: McpDisconnectRequest): Promise<McpDisconnectResultView>
  /** `GET /mcp/servers/:id/diagnostics`. */
  mcpDiagnostics?(serverId: string): McpServerDiagnosticsView
}

/** One persisted/streamed Coding Agent run event delivered over run-log and SSE. */
export interface TicketRunEventView {
  readonly seq: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly kind: string
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

type WorkerPermissionPreset = Extract<PermissionPreset, 'read-only' | 'workspace-write'>

/** Per-ticket workspace & model binding returned by `POST /tasks` and `GET /tickets/{id}/run-log`. */
export interface TicketExecutionBindingView {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: string
  readonly maxSteps: number
  readonly permissionPreset?: WorkerPermissionPreset
}

/** Optional task workspace binding, run-log, and SSE streaming port. */
export interface TaskRuntimePort {
  /** Validate and canonicalize an existing workspace directory before `engine.intake()`. */
  validateWorkspaceDir(workspaceDir: string): Promise<string>
  /** Resolve the canonical quota key without changing the bound working directory. */
  resolveWorkspaceRepo?(workspaceDir: string): Promise<string>
  /** A locally configured allowlist, not a request-supplied actor identity. */
  allowsAutomationSource?(source: string): boolean
  /** Synchronously bind workspace + model config to `ticketId` immediately after `engine.intake()`. */
  bindTicketExecution(input: {
    readonly ticketId: string
    readonly workspaceDir: string
    readonly provider?: string
    readonly modelId?: string
    readonly reasoningEffort?: string
    readonly maxSteps?: number
    readonly permissionPreset?: WorkerPermissionPreset
  }): TicketExecutionBindingView
  /** Read the immutable model snapshot bound when `ticketId` was created, if one exists. */
  getTicketModelSnapshot?(ticketId: string): TicketModelSnapshotView | undefined
  /** Read execution config, persisted run events, and read-only git diff snapshot for `ticketId`. */
  getTicketRunLog(
    ticketId: string,
    options?: { readonly afterSeq?: number; readonly limit?: number },
  ): Promise<{
    readonly config?: TicketExecutionBindingView
    readonly events: readonly TicketRunEventView[]
    readonly git?: Readonly<Record<string, unknown>>
  }>
  /** Subscribe to live Coding Agent events for `ticketId`; returns an unsubscribe function. */
  subscribeTicketEvents(
    ticketId: string,
    listener: (event: TicketRunEventView) => void,
  ): () => void
  /** Return all persisted ticket->workspace/model bindings for sidebar folder grouping. */
  listTicketBindings?(): readonly TicketExecutionBindingView[]
  /** List registered workspaces. */
  listWorkspaces?(): readonly WorkspaceEntryView[]
  /** Validate and persist a workspace directory. */
  addWorkspace?(workspaceDir: string, name?: string): Promise<WorkspaceEntryView>
  /** Remove a workspace directory from the registry (never deletes files on disk). */
  removeWorkspace?(workspaceDir: string): boolean
  /** List files under a workspace-guarded directory. */
  listWorkspaceFiles?(workspaceDir: string, relPath?: string): Promise<readonly WorkspaceFileEntryView[]>
  /** Read UTF-8 text file under a workspace-guarded directory. */
  readWorkspaceFile?(workspaceDir: string, relPath: string): Promise<WorkspaceFileContentView>
}

/** Options accepted by {@link createLlmManagementPort}. */
export interface CreateLlmManagementPortOptions {
  /** Optional model-to-context-profile planner (e.g. `@tzs/context-forge` `planModelContextBudget`). */
  readonly computeContextProfile?: (model: ModelDescriptor) => unknown
  readonly startWorkBuddyOAuth?: (region: 'cn' | 'global') => Promise<WorkBuddyOAuthStartResponse>
  readonly pollWorkBuddyOAuth?: (state: string) => Promise<WorkBuddyOAuthPollResponse>
  readonly addChannelPackAccount?: (input: AddChannelPackAccountRequest) => Promise<ChannelPackAccountSummary>
  readonly removeChannelPackAccount?: (provider: string, accountId: string) => Promise<boolean>
  readonly probePools?: () => Promise<Readonly<Record<string, unknown>>>
  readonly importExistingPools?: () => Promise<Readonly<Record<string, unknown>>>
  readonly getDefaultModel?: () => Promise<LlmDefaultSelection | undefined> | LlmDefaultSelection | undefined
  readonly setDefaultModel?: (input: LlmDefaultSelection) => Promise<LlmDefaultSelection> | LlmDefaultSelection
  readonly getSuperAgentDefaultModel?: () => Promise<SuperAgentDefaultModelView> | SuperAgentDefaultModelView
  readonly setSuperAgentDefaultModel?: (
    input: LlmDefaultSelection,
  ) => Promise<SuperAgentDefaultModelView> | SuperAgentDefaultModelView
}

const POOL_HOST_PATH_FIELDS: ReadonlySet<string> = new Set([
  'vaultDir',
  'probeStorePath',
  'baseDir',
  'statePath',
  'permanentLocksPath',
  'deadModelsPath',
])

function stripHostPathsFromPoolSnapshot(snapshot: unknown): unknown {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
    return snapshot
  }
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(snapshot as Record<string, unknown>)) {
    if (POOL_HOST_PATH_FIELDS.has(key)) continue
    clean[key] = value
  }
  return clean
}

/**
 * Wrap any `@tzs/llm` {@link LlmRegistry} or {@link LlmService} into an {@link LlmManagementPort}
 * that resolves both synchronous and asynchronous `poolStatus()` snapshots cleanly and strips
 * host-local filesystem paths before HTTP serialization.
 * @param llm - Registry or Cordis `LlmService` instance.
 * @param options - Optional context profile planner hook.
 * @returns Management port ready for `ApiDeps.llm` / `HostOptions.llm`.
 */
export function createLlmManagementPort(
  llm: {
    listAdapters(): readonly LlmProviderAdapter[]
    listModels(filter?: { readonly provider?: string; readonly includeHidden?: boolean }): readonly ModelDescriptor[]
    resolveModel(provider: string, modelId: string): ModelDescriptor | undefined
    listPoolStatuses(): Readonly<Record<string, unknown>>
  },
  options?: CreateLlmManagementPortOptions,
): LlmManagementPort {
  return {
    listProviders(): readonly LlmProviderSummary[] {
      return llm.listAdapters().map((provider) => ({
        id: provider.id,
        displayName: provider.displayName,
        routes: [...provider.routes],
      }))
    },
    listModels(filter): readonly ModelDescriptor[] {
      return llm.listModels(filter)
    },
    resolveModel(provider, modelId): ModelDescriptor | undefined {
      return llm.resolveModel(provider, modelId)
    },
    getContextProfile(provider, modelId): unknown {
      const model = llm.resolveModel(provider, modelId)
      if (model === undefined) return undefined
      if (options?.computeContextProfile !== undefined) {
        return options.computeContextProfile(model)
      }
      return { profile: computeModelContextProfile(model) }
    },
    async listPoolStatuses(): Promise<Readonly<Record<string, unknown>>> {
      const raw = llm.listPoolStatuses()
      const entries = await Promise.all(
        Object.entries(raw).map(async ([providerId, snapshot]) => [
          providerId,
          stripHostPathsFromPoolSnapshot(await Promise.resolve(snapshot)),
        ] as const),
      )
      return Object.fromEntries(entries)
    },
    ...(options?.startWorkBuddyOAuth === undefined ? {} : { startWorkBuddyOAuth: options.startWorkBuddyOAuth }),
    ...(options?.pollWorkBuddyOAuth === undefined ? {} : { pollWorkBuddyOAuth: options.pollWorkBuddyOAuth }),
    ...(options?.addChannelPackAccount === undefined ? {} : { addChannelPackAccount: options.addChannelPackAccount }),
    ...(options?.removeChannelPackAccount === undefined
      ? {}
      : { removeChannelPackAccount: options.removeChannelPackAccount }),
    ...(options?.probePools === undefined
      ? {}
      : {
          async probePools(): Promise<Readonly<Record<string, unknown>>> {
            const raw = await options.probePools!()
            const entries = Object.entries(raw).map(([providerId, snapshot]) => [
              providerId,
              stripHostPathsFromPoolSnapshot(snapshot),
            ] as const)
            return Object.fromEntries(entries)
          },
        }),
    ...(options?.importExistingPools === undefined
      ? {}
      : { importExistingPools: options.importExistingPools }),
    ...(options?.getDefaultModel === undefined ? {} : { getDefaultModel: options.getDefaultModel }),
    ...(options?.setDefaultModel === undefined ? {} : { setDefaultModel: options.setDefaultModel }),
    ...(options?.getSuperAgentDefaultModel === undefined
      ? {}
      : { getSuperAgentDefaultModel: options.getSuperAgentDefaultModel }),
    ...(options?.setSuperAgentDefaultModel === undefined
      ? {}
      : { setSuperAgentDefaultModel: options.setSuperAgentDefaultModel }),
  }
}

/** What the routes need from the process around them. */
/** Adapter for the durable desktop Schedule service; HTTP owns authentication and body limits. */
export interface ScheduleManagementPort {
  list(query: URLSearchParams): Promise<unknown>
  create(body: unknown): Promise<unknown>
  action(id: string, action: 'edit' | 'delete' | 'pause' | 'resume' | 'run-now' | 'runs', body: unknown, query: URLSearchParams): Promise<unknown>
}

export interface ApiDeps {
  /** The single writer (`§3.7`), narrowed to the commands the wire may issue. */
  readonly engine: Pick<
    Engine,
    'intake' | 'input' | 'stopTicket' | 'decide' | 'decideIntervention' | 'ticket'
  >
  /** Read model (`§8.2`, `§8.3`, `§8.7`, `§8.11`). */
  readonly queries: ApiQueries
  /** Bearer token to the body it speaks for. Empty means every request is refused. */
  readonly tokens: ReadonlyMap<string, Principal>
  /** Ceiling override, for the oversized-body test. */
  readonly bodyLimit?: number
  /** Directory where oversized request bodies (`> bodyLimit`) are spilled to disk (`§11.1`). */
  readonly spillDirectory?: string
  /** Optional sliding-window rate limit (`§8.0`); defaults to 1,000 requests per 60s. */
  readonly rateLimit?: RateLimitOptions
  /** Server processing timeout in milliseconds (`§8.0`); defaults to 30,000 ms. */
  readonly requestTimeoutMs?: number
  /** Optional `§8.9` memory search port. */
  readonly memorySearch?: MemorySearchHandler
  /** Optional `§8.10` plugin installer port. */
  readonly pluginInstaller?: PluginInstallHandler
  /** Optional LLM registry and account-pool inspection/management port. */
  readonly llm?: LlmManagementPort
  /** Optional task workspace binding, run-log, and SSE streaming port. */
  readonly taskRuntime?: TaskRuntimePort
  /** Optional workbench plugin/skills/MCP management port. */
  readonly workbench?: WorkbenchManagementPort
  /** Optional `§6.1` bundle transaction port; absent means `503`. */
  readonly pluginBundles?: BundleManagementPort
  /** Optional `§S18.6` shared context-runtime health port; absent means no `context` key. */
  readonly contextHealth?: ContextHealthPort
  /** Optional supplier of `§8.8` intervention decision guards and execution callback. */
  readonly interventionOptions?: () => InterventionDecideOptions
  /** Optional hook notified immediately after `engine.stopTicket()` commits (`§8.5`). */
  readonly onTicketStopped?: (ticketId: string) => Promise<void> | void
  /** Optional §6.2 Direct Chat, Attachment, PTY, Browser, LSP, and Schedule port. */
  readonly directChat?: DirectChatPort
  readonly schedule?: ScheduleManagementPort
  readonly v03?: V03ManagementPort
  /** Optional `§14.2/G1` readiness report; absent means `/capabilities` answers `503`. */
  readonly capabilities?: () => unknown
}

/** A route's answer, before it becomes HTTP. */
interface Reply {
  readonly serializedJson?: SerializedJson
  readonly status: number
  readonly body: unknown
  /** Extra response headers; `§6.1` bundle routes carry `ETag` here. */
  readonly headers?: Readonly<Record<string, string>>
}

/** One parsed request, after the `§8.0` preamble has passed. */
interface Call {
  readonly method: string
  readonly segments: readonly string[]
  readonly query: URLSearchParams
  readonly request: IncomingMessage
  readonly principal: Principal
  readonly traceId: string
}

/** `§8.0`: default server processing ceiling in milliseconds. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** `§8.1`/`§6.1`: a bundle write may spend 120 s inside one real `pnpm` child. */
const BUNDLE_WRITE_TIMEOUT_MS = 120_000 + 60_000

/** `§8.0`: default rate limit per principal when none is explicitly configured. */
const DEFAULT_RATE_LIMIT: RateLimitOptions = {
  maxRequests: 1_000,
  windowMs: 60_000,
}

/** Principals permitted on human-only write and decision routes (`§8.0`). */
const HUMAN_PRINCIPALS: readonly Principal[] = ['root_user', 'admin']

/** Principals permitted to read ticket details (`§8.0`, `§8.3`). */
const TICKET_READ_PRINCIPALS: readonly Principal[] = ['root_user', 'admin', 'watchdog']

/** Internal sentinel thrown when the per-request processing timeout expires. */
class RequestTimeoutError extends Error {
  constructor() {
    super('Request processing timed out')
    this.name = 'RequestTimeoutError'
  }
}

/** Internal wrapper carrying a computed `Retry-After` header alongside a `rate-limited` error. */
class RateLimitExceededError extends Error {
  readonly apiError: ApiError
  readonly retryAfterSeconds: number

  constructor(retryAfterSeconds: number) {
    const apiError = new ApiError('rate-limited')
    super(apiError.message)
    this.name = 'RateLimitExceededError'
    this.apiError = apiError
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * Enforce `§8.0` principal RBAC on a route.
 * @param call - authenticated request context.
 * @param allowed - principals permitted on this route.
 * @throws ApiError `unauthorized` when the caller's principal is outside `allowed`.
 */
function requirePrincipal(call: Call, allowed: readonly Principal[]): void {
  if (!allowed.includes(call.principal)) {
    throw new ApiError('unauthorized', `Principal ${call.principal} is not permitted on this route`)
  }
}

/**
 * Everything the wire knows about one command.
 *
 * The `traceId` is the request's own, so one `curl` and the events it produced share an id
 * the person can grep for (`§12.4` item 3). `causationId` is the same value: an HTTP request
 * has no predecessor command, and pointing at a made-up one would read as a chain that never
 * existed.
 * @param call - the request being served.
 * @param idempotencyKey - the key from body or header, when the caller sent one.
 * @returns the command identity the Engine expects.
 */
function commandFor(call: Call, idempotencyKey: string | undefined): CommandContext {
  return {
    commandId: randomUUID(),
    traceId: call.traceId,
    causationId: call.traceId,
    actor: { source: 'local', id: call.principal },
    principal: call.principal,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  }
}

/**
 * `§8.0`: every write accepts `Idempotency-Key`, and `§8.1` additionally lets it travel in
 * the body. The header wins when both are present — it is the one a retrying HTTP client
 * re-sends without touching the payload it is retrying.
 * @param request - incoming request.
 * @param inBody - the body's own key, if the schema has one.
 * @returns the key to hand the Engine, or `undefined`.
 */
function idempotencyKeyOf(
  request: IncomingMessage,
  inBody: string | undefined,
): string | undefined {
  const header = request.headers['idempotency-key']
  const value = Array.isArray(header) ? header[0] : header
  if (value !== undefined && value !== '') return value
  return inBody
}

/** Read one non-empty string field from an already-parsed request body. */
function stringField(source: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = source[field]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Read a `string → string` map, dropping non-string entries; empty maps are omitted. */
function stringRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

/**
 * `§8.4`'s `stale-revision` needs a revision the caller was looking at, and the body schema
 * has no room for it. `If-Match` is the HTTP mechanism built for exactly this claim — "act
 * on this version or not at all" — so the handler reads it rather than inventing a field the
 * contract does not define.
 * @param request - incoming request.
 * @returns the revision named by `If-Match`, or `undefined` when the caller skipped it.
 */
function expectedRevisionOf(request: IncomingMessage): number | undefined {
  const header = request.headers['if-match']
  const raw = Array.isArray(header) ? header[0] : header
  if (raw === undefined || raw === '') return undefined
  const stripped = raw.replace(/^W\//u, '').replaceAll('"', '').trim()
  const revision = Number(stripped)
  if (!Number.isInteger(revision) || revision < 1) {
    throw new ApiError('invalid-params', 'If-Match must be a positive integer revision', {
      field: 'If-Match',
    })
  }
  return revision
}

/** Decode one URL path segment or throw `400 invalid-params` on malformed percent-encoding. */
function safeDecodeSegment(segment: string, field: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new ApiError('invalid-params', `Malformed URL path encoding in ${field}`, { field })
  }
}

/**
 * Split `§8.10`'s single `spec` string into the `§6.1` body shape.
 *
 * The legacy endpoint takes `name` or `name@range`; the transaction takes them separately
 * because it digests the fields it acts on. An unscoped name may carry one `@`, and a scoped
 * name (`@scope/name@range`) may carry a second, so the split is on the last `@` that is not
 * the leading scope marker.
 * @param spec - the validated legacy specifier.
 * @returns the `{name, version?}` pair the bundle port expects.
 */
function splitInstallSpec(spec: string): BundleInstallRequestView {
  const at = spec.lastIndexOf('@')
  if (at <= 0) return { name: spec }
  return { name: spec.slice(0, at), version: spec.slice(at + 1) }
}

/**
 * Render a `§6.1` answer in the `§8.10` shape `{installId, status}`.
 *
 * The old endpoint has clients that only read those two fields, so a transaction answer is
 * translated rather than passed through: a `202 pending-approval` keeps its status, and a
 * committed install reports `installing` because the legacy contract never had `applied`.
 * @param body - the bundle port's answer body.
 * @returns the legacy body, or the original body when it carries no `status`.
 */
function legacyInstallBody(body: unknown): unknown {
  if (typeof body !== 'object' || body === null) return body
  const record = body as Record<string, unknown>
  const status = record['status']
  const installId = record['installId']
  if (typeof status !== 'string' || typeof installId !== 'string') return body
  return {
    installId,
    status: status === 'pending-approval' ? 'pending-approval' : 'installing',
  }
}

/** Flatten a query string into the plain object the request schemas expect. */
function queryObject(query: URLSearchParams): Record<string, string> {  const value: Record<string, string> = {}
  for (const [key, entry] of query) value[key] = entry
  return value
}

/**
 * `§8.2`: `stage` reaches the read model as the union the contract publishes, so an unknown
 * value is refused by the schema rather than silently matching nothing.
 * @param value - parsed list query.
 * @returns the same query, narrowed for the read model.
 */
function listQuery(value: TicketListQueryValue): {
  stage?: StageFilter
  cursor?: string
  limit?: number
} {
  return {
    ...(value.stage === undefined ? {} : { stage: value.stage }),
    ...(value.cursor === undefined ? {} : { cursor: value.cursor }),
    ...(value.limit === undefined ? {} : { limit: value.limit }),
  }
}

/** HTTP router implementing the `§8.0`–`§8.11` management API. */
export class Api {
  private readonly rateBuckets = new Map<Principal, number[]>()

  constructor(private readonly deps: ApiDeps) {}

  /** Admit fallback RPCs under the same credentials and rate bucket as management calls. */
  admitFallback(request: IncomingMessage, response: ServerResponse, traceId: string): Principal | undefined {
    try {
      requireSameOrigin(request)
      const principal = requireToken(request, this.deps.tokens)
      this.enforceRateLimit(principal)
      return principal
    } catch (error) {
      if (error instanceof RateLimitExceededError) {
        writeFailure(response, error.apiError, traceId, { 'retry-after': String(error.retryAfterSeconds) })
      } else {
        writeFailure(response, error, traceId)
      }
      return undefined
    }
  }

  /**
   * Serve one request.
   *
   * Failures never escape: `§8.0` promises an envelope, and an unhandled rejection in a
   * `node:http` listener terminates the process on modern Node. Processing exceeding
   * `requestTimeoutMs` answers `504` via {@link writeTimeout} without double-writing if the
   * underlying handler completes later.
   * @param request - incoming request.
   * @param response - server response.
   */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const traceId = randomUUID()

    // Long-lived SSE event streams & attachment binary downloads bypass the 30s JSON
    // request timeout after passing the §8.0 preamble (same-origin / loopback + bearer token).
    if (this.isTicketEventsStreamRequest(request)) {
      try {
        requireSameOrigin(request)
        const principal = requireToken(request, this.deps.tokens)
        this.enforceRateLimit(principal)
        const call = this.parse(request, principal, traceId)
        requirePrincipal(call, TICKET_READ_PRINCIPALS)
        const ticketId = safeDecodeSegment(call.segments[1] ?? '', 'ticketId')
        await this.streamTicketEvents(call, ticketId, response)
      } catch (error) {
        if (!response.headersSent && !response.writableEnded) {
          if (error instanceof RateLimitExceededError) {
            writeFailure(response, error.apiError, traceId, {
              'retry-after': String(error.retryAfterSeconds),
            })
          } else {
            writeFailure(response, error, traceId)
          }
        }
      }
      return
    }

    if (this.isDirectSessionStreamRequest(request)) {
      try {
        requireSameOrigin(request)
        const principal = requireToken(request, this.deps.tokens)
        this.enforceRateLimit(principal)
        const call = this.parse(request, principal, traceId)
        requirePrincipal(call, TICKET_READ_PRINCIPALS)
        const sessionId = safeDecodeSegment(call.segments[1] ?? '', 'sessionId')
        await this.streamDirectSessionEvents(call, sessionId, response)
      } catch (error) {
        if (!response.headersSent && !response.writableEnded) {
          if (error instanceof RateLimitExceededError) {
            writeFailure(response, error.apiError, traceId, {
              'retry-after': String(error.retryAfterSeconds),
            })
          } else {
            writeFailure(response, error, traceId)
          }
        }
      }
      return
    }

    if (this.isAttachmentDownloadRequest(request)) {
      try {
        const principal = this.authenticateStreamOrAsset(request)
        this.enforceRateLimit(principal)
        const call = this.parse(request, principal, traceId)
        requirePrincipal(call, TICKET_READ_PRINCIPALS)
        const attachmentId = safeDecodeSegment(call.segments[1] ?? '', 'attachmentId')
        const asset = await this.requireDirectChat().getAttachment(attachmentId)
        response.writeHead(200, {
          'content-type': asset.descriptor.mimeType || 'application/octet-stream',
          'content-length': String(asset.data.byteLength),
          'cache-control': 'private, max-age=300',
          'x-content-type-options': 'nosniff',
        })
        response.end(asset.data)
      } catch (error) {
        if (!response.headersSent && !response.writableEnded) {
          if (error instanceof RateLimitExceededError) {
            writeFailure(response, error.apiError, traceId, {
              'retry-after': String(error.retryAfterSeconds),
            })
          } else {
            writeFailure(response, error, traceId)
          }
        }
      }
      return
    }

    const timeoutMs = this.timeoutFor(request)
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        if (!response.headersSent && !response.writableEnded) {
          writeTimeout(response, traceId)
        }
        reject(new RequestTimeoutError())
      }, timeoutMs)
      timer.unref?.()
    })

    const workPromise = (async (): Promise<Reply> => {
      requireSameOrigin(request)
      const principal = requireToken(request, this.deps.tokens)
      this.enforceRateLimit(principal)
      return await this.route(this.parse(request, principal, traceId))
    })()
    // Absorb late rejections if timeout wins so Node never raises an unhandledRejection.
    workPromise.catch(() => {})

    try {
      const reply = await Promise.race([workPromise, timeoutPromise])
      if (!timedOut && !response.headersSent && !response.writableEnded) {
        if (reply.serializedJson === undefined) writeJson(response, reply.status, reply.body, reply.headers)
        else writeSerializedJson(response, reply.status, reply.serializedJson, reply.headers)
      }
    } catch (error) {
      if (error instanceof RequestTimeoutError || timedOut) {
        return
      }
      if (!response.headersSent && !response.writableEnded) {
        if (error instanceof RateLimitExceededError) {
          writeFailure(response, error.apiError, traceId, {
            'retry-after': String(error.retryAfterSeconds),
          })
        } else {
          writeFailure(response, error, traceId)
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Server processing ceiling for one request (§8.0).
   *
   * Bundle writes get `BUNDLE_WRITE_TIMEOUT_MS` because `§8.1` gives a real `pnpm` child a 120 s
   * budget; timing out at 30 s would answer `504` while the transaction kept running, which is
   * exactly the case the spec's replay rules exist for but should not be manufactured.
   */
  private timeoutFor(request: IncomingMessage): number {
    const configured = this.deps.requestTimeoutMs
    if (!this.isBundleMutation(request)) return configured ?? DEFAULT_REQUEST_TIMEOUT_MS
    return Math.max(configured ?? 0, BUNDLE_WRITE_TIMEOUT_MS)
  }

  private isBundleMutation(request: IncomingMessage): boolean {
    const method = request.method ?? 'GET'
    if (method !== 'POST' && method !== 'DELETE') return false
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    return url.pathname === `${API_PREFIX}/plugins/bundles`
      || url.pathname.startsWith(`${API_PREFIX}/plugins/bundles/`)
      // The legacy entry delegates to the same transaction, so it needs the same ceiling; a 30 s
      // timeout there would answer `504` while the install kept running.
      || url.pathname === `${API_PREFIX}/plugins/install`
  }

  /** Sliding-window rate limit check per authenticated principal (`§8.0`). */
  private enforceRateLimit(principal: Principal): void {
    const config = this.deps.rateLimit ?? DEFAULT_RATE_LIMIT
    const now = config.now?.() ?? Date.now()
    const cutoff = now - config.windowMs
    const bucket = this.rateBuckets.get(principal) ?? []
    let firstValid = 0
    while (firstValid < bucket.length && (bucket[firstValid] ?? 0) <= cutoff) {
      firstValid += 1
    }
    if (firstValid > 0) bucket.splice(0, firstValid)
    if (bucket.length >= config.maxRequests) {
      const oldest = bucket[0] ?? now
      const retryAfterMs = Math.max(1, oldest + config.windowMs - now)
      this.rateBuckets.set(principal, bucket)
      throw new RateLimitExceededError(Math.ceil(retryAfterMs / 1000))
    }
    bucket.push(now)
    this.rateBuckets.set(principal, bucket)
  }

  /** Turn the URL into segments, or refuse a path outside the `§8.0` base. */
  private parse(request: IncomingMessage, principal: Principal, traceId: string): Call {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(`${API_PREFIX}/`) && url.pathname !== API_PREFIX) {
      throw new ApiError('not-found', `no route for ${url.pathname}`)
    }
    const rest = url.pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/gu, '')
    return {
      method: request.method ?? 'GET',
      segments: rest === '' ? [] : rest.split('/'),
      query: url.searchParams,
      request,
      principal,
      traceId,
    }
  }

  private isTicketEventsStreamRequest(request: IncomingMessage): boolean {
    if ((request.method ?? 'GET') !== 'GET') return false
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false
    const rest = url.pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/gu, '')
    const segments = rest === '' ? [] : rest.split('/')
    return segments.length === 3 && segments[0] === 'tickets' && segments[2] === 'events'
  }

  private async streamTicketEvents(
    call: Call,
    ticketId: string,
    response: ServerResponse,
  ): Promise<void> {
    const taskRuntime = this.requireTaskRuntime()
    // Verify ticket exists before opening the SSE stream.
    this.deps.queries.ticketDetail(ticketId)

    const rawAfter = call.query.get('afterSeq') ?? call.request.headers['last-event-id']
    const afterSeqStr = Array.isArray(rawAfter) ? rawAfter[0] : rawAfter
    const afterSeq =
      afterSeqStr !== undefined && /^\d+$/u.test(afterSeqStr.trim()) ? Number(afterSeqStr.trim()) : 0

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.write(': connected\n\n')

    const writeEvent = (event: TicketRunEventView): void => {
      if (response.writableEnded || response.destroyed) return
      response.write(`id: ${String(event.seq)}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`)
    }

    const backlog = await taskRuntime.getTicketRunLog(ticketId, { afterSeq, limit: 200 })
    let lastSentSeq = afterSeq
    for (const event of backlog.events) {
      writeEvent(event)
      if (event.seq > lastSentSeq) lastSentSeq = event.seq
    }

    let cleanedUp = false
    const unsubscribe = taskRuntime.subscribeTicketEvents(ticketId, (event) => {
      if (event.seq <= lastSentSeq) return
      lastSentSeq = event.seq
      writeEvent(event)
    })

    const heartbeat = setInterval(() => {
      if (!response.writableEnded && !response.destroyed) {
        response.write(': ping\n\n')
      }
    }, 15_000)
    heartbeat.unref?.()

    await new Promise<void>((resolveDone) => {
      const cleanup = (): void => {
        if (cleanedUp) return
        cleanedUp = true
        clearInterval(heartbeat)
        unsubscribe()
        resolveDone()
      }
      call.request.once('close', cleanup)
      response.once('close', cleanup)
      response.once('finish', cleanup)
    })
  }

  private authenticateStreamOrAsset(request: IncomingMessage): Principal {
    const authHeader = request.headers['authorization']
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      requireSameOrigin(request)
      return requireToken(request, this.deps.tokens)
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const queryToken = url.searchParams.get('token')?.trim() ?? ''
    if (queryToken.length === 0) {
      throw new ApiError('unauthorized')
    }
    const principal = this.deps.tokens.get(queryToken)
    if (principal === undefined) {
      throw new ApiError('unauthorized')
    }
    return principal
  }

  private isDirectSessionStreamRequest(request: IncomingMessage): boolean {
    if ((request.method ?? 'GET') !== 'GET') return false
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false
    const rest = url.pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/gu, '')
    const segments = rest === '' ? [] : rest.split('/')
    return segments.length === 3 && segments[0] === 'sessions' && segments[2] === 'stream'
  }

  private isAttachmentDownloadRequest(request: IncomingMessage): boolean {
    if ((request.method ?? 'GET') !== 'GET') return false
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) return false
    const rest = url.pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/gu, '')
    const segments = rest === '' ? [] : rest.split('/')
    return segments.length === 2 && segments[0] === 'attachments'
  }

  private async streamDirectSessionEvents(
    call: Call,
    sessionId: string,
    response: ServerResponse,
  ): Promise<void> {
    const directChat = this.requireDirectChat()
    const snapshot = await directChat.getSession(sessionId)

    const rawAfter = call.query.get('afterSeq') ?? call.request.headers['last-event-id']
    const afterSeqStr = Array.isArray(rawAfter) ? rawAfter[0] : rawAfter
    const afterSeq =
      afterSeqStr !== undefined && /^\d+$/u.test(afterSeqStr.trim()) ? Number(afterSeqStr.trim()) : 0

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.write(': connected\n\n')

    const writeEvent = (event: DirectSessionEventView): void => {
      if (response.writableEnded || response.destroyed) return
      response.write(`id: ${String(event.seq)}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`)
    }

    let lastSentSeq = afterSeq
    for (const event of snapshot.events) {
      if (event.seq <= afterSeq) continue
      writeEvent(event)
      if (event.seq > lastSentSeq) lastSentSeq = event.seq
    }

    let cleanedUp = false
    const unsubscribe = directChat.subscribeSessionEvents(sessionId, (event) => {
      if (event.seq <= lastSentSeq) return
      lastSentSeq = event.seq
      writeEvent(event)
    })

    const heartbeat = setInterval(() => {
      if (!response.writableEnded && !response.destroyed) {
        response.write(': ping\n\n')
      }
    }, 15_000)
    heartbeat.unref?.()

    await new Promise<void>((resolveDone) => {
      const cleanup = (): void => {
        if (cleanedUp) return
        cleanedUp = true
        clearInterval(heartbeat)
        unsubscribe()
        resolveDone()
      }
      call.request.once('close', cleanup)
      response.once('close', cleanup)
      response.once('finish', cleanup)
    })
  }

  private async route(call: Call): Promise<Reply> {
    const v03 = await routeV03(call, this.deps.v03, () => this.body(call))
    if (v03 !== undefined) return v03
    const [first, second, third, fourth, fifth] = call.segments
    if (first === 'triggers' && second === undefined && call.method === 'POST') {
      return this.createTrigger(call)
    }
    if (first === 'tasks' && second === undefined && call.method === 'POST') {
      return this.createTask(call)
    }
    if (first === 'tickets') {
      if (second === undefined && call.method === 'GET') return this.listTickets(call)
      if (second === 'bindings' && third === undefined && call.method === 'GET') {
        return this.listTicketBindings(call)
      }
      if (second !== undefined && third === undefined && call.method === 'GET') {
        return this.ticketDetail(call, second)
      }
      if (second !== undefined && third === 'run-log' && fourth === undefined && call.method === 'GET') {
        return this.ticketRunLog(call, safeDecodeSegment(second, 'ticketId'))
      }
      if (second !== undefined && third === 'input' && call.method === 'POST') {
        return this.input(call, second)
      }
      if (second !== undefined && third === 'stop' && call.method === 'POST') {
        return this.stop(call, second)
      }
      if (second !== undefined && third === 'decide' && call.method === 'POST') {
        return this.decide(call, second)
      }
    }
    if (first === 'workspaces') {
      if (second === undefined && call.method === 'GET') return this.listWorkspaces(call)
      if (second === undefined && call.method === 'POST') return this.addWorkspace(call)
      if (second === undefined && call.method === 'DELETE') return this.removeWorkspace(call)
      if (second === 'files' && third === undefined && call.method === 'GET') {
        return this.listWorkspaceFiles(call)
      }
      if (second === 'file' && third === undefined && call.method === 'GET') {
        return this.readWorkspaceFile(call)
      }
    }
    if (first === 'watchdog' && second === 'findings' && call.method === 'GET') {
      return this.listFindings(call)
    }
    if (
      first === 'watchdog' &&
      second === 'interventions' &&
      third !== undefined &&
      fourth === 'decide' &&
      call.method === 'POST'
    ) {
      return this.decideIntervention(call, third)
    }
    if (first === 'memory' && second === 'search' && call.method === 'GET') {
      return this.searchMemory(call)
    }
    if (first === 'plugins') {
      if (second === undefined && call.method === 'GET') return this.listPlugins(call)
      if (second === 'install' && call.method === 'POST') return this.installPlugin(call)
      if (second === 'bundles') {
        if (third === undefined && call.method === 'GET') return this.listBundles(call)
        if (third === undefined && call.method === 'POST') return this.installBundle(call)
        // §6.1: the name is one path segment; decode before validating so `%2F` (a scoped name's
        // slash) routes as one bundle instead of splitting into two segments.
        if (third !== undefined && fourth === undefined && call.method === 'DELETE') {
          return this.removeBundle(call, safeDecodeSegment(third, 'name'))
        }
      }
      if (second === 'bundled' && third !== undefined && fourth === undefined && call.method === 'DELETE') {
        return this.removeBundledPlugin(call, safeDecodeSegment(third, 'id'))
      }
      if (second === 'toggle' && third === undefined && call.method === 'POST') {
        return this.togglePlugin(call)
      }
      if (second === 'register-local' && third === undefined && call.method === 'POST') {
        return this.registerLocalPlugin(call)
      }
      if (second === 'client-status' && third === undefined && call.method === 'POST') {
        return this.reportClientPluginStatus(call)
      }
    }
    if (first === 'skills' && second === undefined && call.method === 'GET') {
      return this.listSkills(call)
    }
    if (first === 'mcp') {
      if (second === undefined && call.method === 'GET') {
        return this.listMcpPresets(call)
      }
      if (second === 'servers') {
        if (third === undefined && call.method === 'GET') return this.listMcpServers(call)
        if (third === undefined && call.method === 'POST') return this.upsertMcpServer(call)
        if (third !== undefined && fourth === undefined && call.method === 'DELETE') {
          return this.removeMcpServer(call, safeDecodeSegment(third, 'name'))
        }
        if (third !== undefined) {
          // 35 号方案 §7.4: configuration, connection, listing, calling, disconnect, diagnostics.
          const serverId = safeDecodeSegment(third, 'name')
          if (fourth === 'config' && fifth === undefined && call.method === 'PUT') {
            return this.putMcpServerConfig(call, serverId)
          }
          if (fourth === 'connect' && fifth === undefined && call.method === 'POST') {
            return this.connectMcpServer(call, serverId)
          }
          if (fourth === 'disconnect' && fifth === undefined && call.method === 'POST') {
            return this.disconnectMcpServer(call, serverId)
          }
          if (fourth === 'tools' && fifth === undefined && call.method === 'GET') {
            return this.listMcpTools(call, serverId)
          }
          if (fourth === 'tools' && fifth !== undefined && call.segments.length === 6 && call.method === 'POST') {
            return this.callMcpTool(call, serverId, safeDecodeSegment(fifth, 'toolName'))
          }
          if (fourth === 'diagnostics' && fifth === undefined && call.method === 'GET') {
            return this.mcpDiagnostics(call, serverId)
          }
        }
      }
    }
    if (first === 'preferences' && second === undefined) {
      if (call.method === 'GET') return this.getPreferences(call)
      if (call.method === 'PUT') return this.updatePreferences(call)
    }
    if (first === 'settings' && second === 'superagent-model' && third === undefined) {
      if (call.method === 'GET') return this.getSuperAgentModel(call)
      if (call.method === 'PUT') return this.setSuperAgentModel(call)
    }
    if (first === 'llm') {
      if (call.method === 'GET') {
        if (second === 'providers' && third === undefined) {
          return this.listLlmProviders(call)
        }
        if (second === 'models' && third === undefined) {
          return this.listLlmModels(call)
        }
        if (
          second === 'models' &&
          third !== undefined &&
          call.segments.length >= 5 &&
          call.segments.at(-1) === 'context-profile'
        ) {
          const provider = safeDecodeSegment(third, 'provider')
          const modelId = call.segments
            .slice(3, -1)
            .map((segment) => safeDecodeSegment(segment, 'modelId'))
            .join('/')
          return this.llmContextProfile(call, provider, modelId)
        }
        if (second === 'pools' && third === undefined) {
          return this.listLlmPools(call)
        }
        if (second === 'defaults' && third === undefined) {
          return this.getLlmDefaults(call)
        }
        if (second === 'workbuddy' && third === 'oauth' && fourth !== undefined && fifth === undefined) {
          return this.pollWorkBuddyOAuth(call, safeDecodeSegment(fourth, 'state'))
        }
      }
      if (call.method === 'POST') {
        if (second === 'workbuddy' && third === 'oauth' && fourth === 'start' && fifth === undefined) {
          return this.startWorkBuddyOAuth(call)
        }
        if (second === 'channel-pack' && third === 'accounts' && fourth === undefined) {
          return this.addChannelPackAccount(call)
        }
        if (second === 'pools' && third === 'probe' && fourth === undefined) {
          return this.probeLlmPools(call)
        }
        if (second === 'pools' && third === 'import' && fourth === undefined) {
          return this.importLlmPools(call)
        }
      }
      if (call.method === 'PUT') {
        if (second === 'defaults' && third === undefined) {
          return this.setLlmDefaults(call)
        }
      }
      if (call.method === 'DELETE') {
        if (second === 'channel-pack' && third === 'accounts' && fourth !== undefined && fifth !== undefined) {
          return this.removeChannelPackAccount(
            call,
            safeDecodeSegment(fourth, 'provider'),
            safeDecodeSegment(fifth, 'accountId'),
          )
        }
      }
    }
    if (first === 'sessions') {
      if (second === undefined && call.method === 'GET') return this.listDirectSessions(call)
      if (second === undefined && call.method === 'POST') return this.createDirectSession(call)
      if (second !== undefined && third === undefined && call.method === 'GET') {
        return this.getDirectSession(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === undefined && call.method === 'PATCH') {
        return this.updateDirectSession(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === undefined && call.method === 'DELETE') {
        return this.deleteDirectSession(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === 'messages' && fourth === undefined && call.method === 'POST') {
        return this.sendDirectMessage(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === 'goal-plan-todo' && fourth === undefined && call.method === 'GET') {
        requirePrincipal(call, HUMAN_PRINCIPALS)
        const directChat = this.requireDirectChat()
        if (directChat.readGoalPlanTodo === undefined) throw new ApiError('not-found')
        return { status: 200, body: directChat.readGoalPlanTodo(safeDecodeSegment(second, 'sessionId')) }
      }
      if (second !== undefined && third === 'plan' && fourth === 'decide' && fifth === undefined && call.method === 'POST') {
        return this.decideDirectPlan(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === 'interactions' && fourth === undefined && call.method === 'GET') {
        requirePrincipal(call, HUMAN_PRINCIPALS)
        const directChat = this.requireDirectChat()
        if (directChat.getPendingInteractions === undefined) throw new ApiError('not-found')
        return { status: 200, body: directChat.getPendingInteractions(safeDecodeSegment(second, 'sessionId')) }
      }
      if (second !== undefined && third === 'cancel' && fourth === undefined && call.method === 'POST') {
        return this.cancelDirectTurn(call, safeDecodeSegment(second, 'sessionId'))
      }
      if (second !== undefined && third === 'approvals' && fourth !== undefined && fifth === undefined && call.method === 'POST') {
        return this.decideDirectApproval(
          call,
          safeDecodeSegment(second, 'sessionId'),
          safeDecodeSegment(fourth, 'approvalId'),
        )
      }
      if (second !== undefined && third === 'questions' && fourth !== undefined && fifth === undefined && call.method === 'POST') {
        return this.answerDirectQuestion(
          call,
          safeDecodeSegment(second, 'sessionId'),
          safeDecodeSegment(fourth, 'questionId'),
        )
      }
    }
    if (first === 'attachments' && second === undefined && call.method === 'POST') {
      return this.uploadAttachment(call)
    }
    if (first === 'terminals') {
      if (second === undefined && call.method === 'GET') return this.listTerminals(call)
      if (second === undefined && call.method === 'POST') return this.createTerminal(call)
      if (second !== undefined && third === 'input' && fourth === undefined && call.method === 'POST') {
        return this.writeTerminalInput(call, safeDecodeSegment(second, 'terminalId'))
      }
      if (second !== undefined && third === 'resize' && fourth === undefined && call.method === 'POST') {
        return this.resizeTerminal(call, safeDecodeSegment(second, 'terminalId'))
      }
      if (second !== undefined && third === undefined && call.method === 'DELETE') {
        return this.closeTerminal(call, safeDecodeSegment(second, 'terminalId'))
      }
    }
    if (first === 'browser' && second === 'sessions') {
      if (third === undefined && call.method === 'GET') return this.listBrowserSessions(call)
      if (third === undefined && call.method === 'POST') return this.createBrowserSession(call)
      if (third !== undefined && fourth === 'action' && fifth === undefined && call.method === 'POST') {
        return this.runBrowserAction(call, safeDecodeSegment(third, 'browserSessionId'))
      }
      if (third !== undefined && fourth === undefined && call.method === 'DELETE') {
        return this.closeBrowserSession(call, safeDecodeSegment(third, 'browserSessionId'))
      }
    }
    if (first === 'lsp' && second === 'status' && third === undefined && call.method === 'GET') {
      return this.getLspStatus(call)
    }
    if (first === 'schedules' && this.deps.schedule !== undefined) {
      const schedule = this.deps.schedule
      if (second === undefined && call.method === 'GET') {
        requirePrincipal(call, TICKET_READ_PRINCIPALS)
        return { status: 200, body: await schedule.list(call.query) }
      }
      if (second === undefined && call.method === 'POST') {
        requirePrincipal(call, HUMAN_PRINCIPALS)
        return { status: 201, body: await schedule.create(await this.body(call)) }
      }
      if (second !== undefined && fourth === undefined) {
        const id = safeDecodeSegment(second, 'scheduleId')
        if (third === 'runs' && call.method === 'GET') {
          requirePrincipal(call, TICKET_READ_PRINCIPALS)
          return { status: 200, body: await schedule.action(id, 'runs', undefined, call.query) }
        }
        if (third === undefined && call.method === 'PATCH') {
          requirePrincipal(call, HUMAN_PRINCIPALS)
          return { status: 200, body: await schedule.action(id, 'edit', await this.body(call), call.query) }
        }
        if (third === undefined && call.method === 'DELETE') {
          requirePrincipal(call, HUMAN_PRINCIPALS)
          return { status: 200, body: await schedule.action(id, 'delete', undefined, call.query) }
        }
        if ((third === 'pause' || third === 'resume' || third === 'run-now') && call.method === 'POST') {
          requirePrincipal(call, HUMAN_PRINCIPALS)
          return { status: 200, body: await schedule.action(id, third, await this.body(call), call.query) }
        }
      }
      throw new ApiError('not-found', 'Schedule endpoint not found')
    }
    if (first === 'schedules') {
      if (second === undefined && call.method === 'GET') return this.listSchedules(call)
      if (second === undefined && call.method === 'POST') return this.createSchedule(call)
      if (second !== undefined && third === undefined && call.method === 'DELETE') {
        return this.deleteSchedule(call, safeDecodeSegment(second, 'scheduleId'))
      }
    }
    if (first === 'health' && second === undefined && call.method === 'GET') {
      return await this.health()
    }
    if (first === 'state' && second === undefined && call.method === 'GET') {
      return { status: 200, body: this.deps.queries.state() }
    }
    if (first === 'capabilities' && second === undefined && call.method === 'GET') {
      // Readiness is owned by the composition that mounts the Remotes; this route only
      // carries its live report so a page can tell "not mounted" from "not permitted".
      if (this.deps.capabilities === undefined) {
        throw new ApiError('capability-report-unavailable', 'Capability reporting is not wired on this host')
      }
      return { status: 200, body: this.deps.capabilities() }
    }
    throw new ApiError('not-found', `no route for ${call.method} ${call.segments.join('/')}`)
  }

  // ----------------------------------------------------------------- writes

  /** `§8.1 POST /triggers`. */
  private workerOrigin(principal: Principal, automation: boolean, source: unknown): string | undefined {
    if (source === undefined) return automation ? 'automation:' + principal : undefined
    if (!automation || typeof source !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(source)) {
      throw new ApiError('invalid-params', 'automationSource requires automation and a valid source name', { field: 'automationSource' })
    }
    if (this.deps.taskRuntime?.allowsAutomationSource?.(source) !== true) {
      throw new ApiError('unauthorized', 'Automation source is not enabled on this Host')
    }
    return 'automation:' + principal + ':' + source
  }

  private async createTrigger(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest(TriggerRequest.extend({ deliveryContract: DeliveryContract.optional() }), await this.body(call))
    if (body.automation === true && body.workspaceDir === undefined) {
      throw new ApiError('invalid-params', 'Automation requires a bound workspace', { field: 'workspaceDir' })
    }
    const workerOrigin = this.workerOrigin(call.principal, body.automation === true, body.automationSource)
    const taskRuntime = body.workspaceDir === undefined ? undefined : this.requireTaskRuntime()
    const workspaceDir = body.workspaceDir === undefined ? undefined : await taskRuntime?.validateWorkspaceDir(body.workspaceDir)
    const workerRepo = workspaceDir === undefined ? undefined : await taskRuntime?.resolveWorkspaceRepo?.(workspaceDir)
    const trigger: TriggerInput = {
      source: body.source,
      thread: body.thread,
      externalId: body.externalId,
      text: body.text,
      // `§8.0`: the body is never the identity. A caller that writes `sender` describes the
      // person in the chat, not the token holder who opened the connection — and the token
      // holder is who the audit trail needs to name.
      actor: { source: 'local', id: call.principal },
      human: body.automation !== true,
      addressed: 'direct',
      ...(workspaceDir === undefined ? {} : { workspaceDir }),
      ...(body.sender === undefined && workerRepo === undefined && workerOrigin === undefined ? {} : { meta: {
        ...(body.sender === undefined ? {} : { sender: body.sender }),
        ...(workerRepo === undefined ? {} : { workerRepo }),
        ...(workerOrigin === undefined ? {} : { workerOrigin }),
      } }),
      ...(body.deliveryContract === undefined ? {} : { deliveryContract: body.deliveryContract }),
    }
    const result = this.deps.engine.intake(
      trigger,
      commandFor(call, idempotencyKeyOf(call.request, body.idempotencyKey)),
    )
    if (result.ticketId !== undefined && workspaceDir !== undefined && taskRuntime !== undefined) {
      const bound = this.deps.engine.ticket(result.ticketId).execution?.directory
      if (bound !== workspaceDir) throw new ApiError('conflict', 'Trigger already has a different workspace binding')
      taskRuntime.bindTicketExecution({ ticketId: result.ticketId, workspaceDir })
    }
    return {
      status: 202,
      body: {
        triggerId: result.triggerId,
        disposition: result.disposition,
        ...(result.ticketId === undefined ? {} : { ticketId: result.ticketId }),
      },
    }
  }

  /** `§8.4 POST /tickets/{id}/input`. */
  private async input(call: Call, ticketId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest<TicketInputRequestValue>(TicketInputRequest, await this.body(call))
    // `delivered` answers "will a running turn read this", not "did the row land". The row
    // always lands; whether anybody is holding the pen when it does is the fact the caller
    // is asking about, and only the attempt's own state can say it.
    const live = this.deps.engine.ticket(ticketId).assignments.at(-1)?.state === 'running'
    const inputId = this.deps.engine.input(
      ticketId,
      body.text,
      commandFor(call, idempotencyKeyOf(call.request, body.idempotencyKey)),
      expectedRevisionOf(call.request),
    )
    return { status: 202, body: { inputId, delivered: live } }
  }

  /** `§8.5 POST /tickets/{id}/stop`. */
  private async stop(call: Call, ticketId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest<TicketStopRequestValue>(TicketStopRequest, await this.body(call))
    const ticket = this.deps.engine.stopTicket(
      ticketId,
      body.reason,
      commandFor(call, idempotencyKeyOf(call.request, undefined)),
    )
    if (this.deps.onTicketStopped !== undefined) {
      await Promise.resolve(this.deps.onTicketStopped(ticketId)).catch(() => {
        // Stop fence is already committed in SQLite; background reap failures are recorded separately.
      })
    }
    // `§8.5`: a repeat stop answers with the instant of the first one, so the field reports
    // the fence that exists rather than the click that just happened.
    return { status: 202, body: { stopped: true, stopRequestedAt: ticket.ended?.at ?? '' } }
  }

  /** `§8.6 POST /tickets/{id}/decide`. */
  private async decide(call: Call, ticketId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest<TicketDecideRequestValue>(TicketDecideRequest, await this.body(call))
    // `§8.6`: two people deciding the same revision is `conflict`. The body has no field for
    // the view the caller was looking at, so `If-Match` carries it — the same mechanism
    // `§8.4` uses, answering `conflict` rather than `stale-revision` because a verdict is
    // contended and typing is not.
    const expectedRevision = expectedRevisionOf(call.request)
    const result = this.deps.engine.decide(
      ticketId,
      {
        action: body.action,
        ...(body.text === undefined ? {} : { text: body.text }),
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      },
      commandFor(call, idempotencyKeyOf(call.request, body.idempotencyKey)),
    )
    // The Engine reports what the domain did (`reopen`), not what the person clicked
    // (`rework`). `§8.6` names `DecisionKind` in the example, and reporting the request verb
    // would let a client believe the domain distinguishes two things it does not.
    const decision: TicketDecideResponse['decision'] = result.decision
    return {
      status: 200,
      body: { decision, ticketStage: this.deps.queries.stageOf(ticketId) },
    }
  }

  /** `§8.8 POST /watchdog/interventions/{requestId}/decide`. */
  private async decideIntervention(call: Call, requestId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest<InterventionDecideRequest>(
      InterventionDecideRequest,
      await this.body(call),
    )
    const result = this.deps.engine.decideIntervention(
      requestId,
      body.approve,
      commandFor(call, undefined),
      this.deps.interventionOptions?.(),
    )
    return {
      status: 200,
      body: { executed: result.executed, findingStatus: result.findingStatus },
    }
  }

  /**
   * `§8.10 POST /plugins/install`.
   *
   * Parsed before checking whether an installer is wired: a malformed `spec` is
   * `invalid-params` regardless of host wiring. When the Host has a bundle transaction port
   * this delegates to it — `§6.1` keeps one installer, not two — and renders the legacy
   * `{installId, status}` shape from the transaction's answer.
   */
  private async installPlugin(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = parseRequest<PluginInstallRequestValue>(PluginInstallRequest, await this.body(call))
    if (this.deps.pluginBundles !== undefined) {
      const target = splitInstallSpec(body.spec)
      const reply = await this.deps.pluginBundles.installBundle(target, this.bundleContext(call))
      return { status: reply.status, body: legacyInstallBody(reply.body) }
    }
    if (this.deps.pluginInstaller === undefined) {
      throw new ApiError('internal', 'Plugin installation is not configured on this host')
    }
    const idempotencyKey = idempotencyKeyOf(call.request, undefined)
    const result = await this.deps.pluginInstaller(body, {
      principal: call.principal,
      traceId: call.traceId,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    })
    return { status: 202, body: result }
  }

  // ------------------------------------------------------------ bundle APIs

  /**
   * `§8.11 GET /health`, with the `§4.4.1` bundle aggregate folded in.
   *
   * The aggregate is counts and closed enums only: no profile path, session id, credential or
   * bundle name reaches the wire, so the endpoint stays safe to poll from a watchdog. A port
   * that cannot read its operation log reports `available: false`, which degrades the whole
   * response rather than hiding the problem behind an `ok`.
   */
  private async health(): Promise<Reply> {
    const base = this.deps.queries.health()
    const wired = this.deps.pluginBundles?.bundleHealth !== undefined || this.deps.contextHealth !== undefined
    if (!wired) return { status: 200, body: base }
    let degraded = false
    let bundles: BundleHealthView | undefined
    if (this.deps.pluginBundles?.bundleHealth !== undefined) {
      try {
        bundles = await this.deps.pluginBundles.bundleHealth()
      } catch {
        bundles = {
          available: false,
          revision: 0,
          total: 0,
          active: 0,
          selected: 0,
          failed: 0,
          recoveryRequired: true,
        }
      }
      degraded ||= !bundles.available || bundles.recoveryRequired
    }
    const context = await this.readContextHealth()
    if (context !== undefined) {
      degraded ||= !context.available || !context.compactionReady || !context.ledgerReady
    }
    const body = typeof base === 'object' && base !== null
      ? { ...base, ...(bundles === undefined ? {} : { bundles }), ...(context === undefined ? {} : { context }) }
      : { status: 'ok', checks: [], ...(bundles === undefined ? {} : { bundles }), ...(context === undefined ? {} : { context }) }
    return { status: 200, body: degraded ? { ...body, status: 'degraded' } : body }
  }

  /**
   * Read the `§S18.6` context-runtime aggregate, converting a broken port into a degraded view.
   *
   * A port that throws must still leave `/health` answerable: the whole point of the section is
   * that an operator learns the context runtime is unusable, not that the health probe 500s.
   */
  private async readContextHealth(): Promise<ContextHealthView | undefined> {
    if (this.deps.contextHealth === undefined) return undefined
    try {
      return await this.deps.contextHealth.contextHealth()
    } catch {
      const zero = { requests: 0, calibratorSamples: 0, compactionSucceeded: 0, compactionFailed: 0, ledgerRows: 0 }
      return { available: false, compactionReady: false, ledgerReady: false, byMode: { direct: zero, worker: zero } }
    }
  }

  /**
   * `§6.1 GET /plugins/bundles`.
   *
   * Read-only and rate-cheap: the row projection comes straight from the profile manifest, so
   * `watchdog` may read it. No pagination query exists — `?page=1` is a caller error, not an
   * ignored parameter.
   */
  private async listBundles(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    for (const key of call.query.keys()) {
      throw new ApiError('invalid-params', `GET /plugins/bundles accepts no query parameter (${key})`, {
        field: key,
      })
    }
    if (this.deps.pluginBundles === undefined) {
      throw new ApiError('bundle-management-unavailable', 'Bundle management is not wired on this host')
    }
    const result = await this.deps.pluginBundles.listBundles()
    return {
      status: 200,
      body: { items: result.rows },
      headers: { etag: `"${String(result.revision)}"` },
    }
  }

  /**
   * `§6.1 POST /plugins/bundles`.
   *
   * The `If-Match` and `Idempotency-Key` headers are parsed here so a malformed one is
   * `400 invalid-params` before the transaction opens. `requestTimeoutMs` is raised per call
   * because a real `pnpm add` is allowed the full 120 s budget the spec gives it.
   */
  private async installBundle(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const body = await this.bundleBody(call)
    if (this.deps.pluginBundles === undefined) {
      throw new ApiError('bundle-management-unavailable', 'Bundle management is not wired on this host')
    }
    const reply = await this.deps.pluginBundles.installBundle(body, this.bundleContext(call))
    return this.bundleReply(reply)
  }

  /** `§6.1 DELETE /plugins/bundles/{name}`. */
  private async removeBundle(call: Call, name: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.pluginBundles === undefined) {
      throw new ApiError('bundle-management-unavailable', 'Bundle management is not wired on this host')
    }
    const reply = await this.deps.pluginBundles.removeBundle(name, this.bundleContext(call))
    return this.bundleReply(reply)
  }

  /** Parse the `§6.1` body shape; unknown keys and wrong types are `invalid-params`. */
  private async bundleBody(call: Call): Promise<BundleInstallRequestView> {
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const record = raw as Record<string, unknown>
    const name = record['name']
    if (typeof name !== 'string' || name.trim() === '') {
      throw new ApiError('invalid-params', 'name (string) is required', { field: 'name' })
    }
    const version = record['version']
    if (version !== undefined && typeof version !== 'string') {
      throw new ApiError('invalid-params', 'version must be a string when present', { field: 'version' })
    }
    const patch = record['patch']
    if (patch !== undefined && typeof patch !== 'string') {
      throw new ApiError('invalid-params', 'patch must be a string when present', { field: 'patch' })
    }
    const approval = record['approval']
    if (approval !== undefined) {
      if (typeof approval !== 'object' || approval === null || Array.isArray(approval)) {
        throw new ApiError('invalid-params', 'approval must be an object when present', { field: 'approval' })
      }
      const decision = (approval as Record<string, unknown>)['decision']
      const installId = (approval as Record<string, unknown>)['installId']
      if (typeof installId !== 'string' || installId === '') {
        throw new ApiError('invalid-params', 'approval.installId is required', { field: 'approval.installId' })
      }
      if (decision !== 'approve' && decision !== 'reject') {
        throw new ApiError('invalid-params', 'approval.decision must be approve or reject', {
          field: 'approval.decision',
        })
      }
    }
    return {
      name,
      ...(version === undefined ? {} : { version }),
      ...(patch === undefined ? {} : { patch }),
      ...(approval === undefined
        ? {}
        : {
            approval: {
              installId: (approval as { installId: string }).installId,
              decision: (approval as { decision: 'approve' | 'reject' }).decision,
            },
          }),
    }
  }

  /** `§5.8` per-request facts: principal, trace id, key and `If-Match`. */
  private bundleContext(call: Call): BundleManagementContext {
    const idempotencyKey = idempotencyKeyOf(call.request, undefined)
    const ifMatch = expectedRevisionOf(call.request)
    return {
      principal: call.principal,
      traceId: call.traceId,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(ifMatch === undefined ? {} : { ifMatch }),
    }
  }

  /** Attach the post-commit revision as `ETag` so the next `If-Match` has something to send. */
  private bundleReply(reply: BundleManagementReply): Reply {
    return {
      status: reply.status,
      body: reply.body,
      ...(reply.revision === undefined ? {} : { headers: { etag: `"${String(reply.revision)}"` } }),
    }
  }

  // ------------------------------------------------------------------ reads

  /** `§8.2 GET /tickets`. */
  private listTickets(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const query = parseRequest<TicketListQueryValue>(TicketListQuery, queryObject(call.query))
    return { status: 200, body: this.deps.queries.listTickets(listQuery(query)) }
  }

  /** `§8.3 GET /tickets/{id}`. */
  private ticketDetail(call: Call, ticketId: string): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const detail = this.deps.queries.ticketDetail(ticketId)
    // The snapshot lives in the worker's run store, not the orchestrator row, so the host
    // overlays it here. Record-projected snapshots (above) remain for rows that carry one.
    const snapshot = this.deps.taskRuntime?.getTicketModelSnapshot?.(ticketId)
    return {
      status: 200,
      body: snapshot === undefined
        ? detail
        : { ...detail, execution: { ...(detail.execution ?? {}), modelSnapshot: snapshot } },
    }
  }

  /** `§8.7 GET /watchdog/findings`. */
  private listFindings(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const query = parseRequest<FindingListQueryValue>(FindingListQuery, queryObject(call.query))
    return { status: 200, body: this.deps.queries.listFindings(query) }
  }

  /**
   * `§8.9 GET /memory/search`.
   *
   * Parsed before checking whether a search backend is wired: an empty `q` is `empty-query`
   * regardless of host wiring.
   */
  private async searchMemory(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const query = parseRequest<MemorySearchQueryValue>(MemorySearchQuery, queryObject(call.query))
    const resolved = resolveSearchQuery(query.q)
    if (query.includeArchived && !query.scope?.trim()) {
      throw new ApiError('invalid-params', 'Archived memory search requires a scope', { field: 'scope' })
    }
    if (this.deps.memorySearch === undefined) {
      throw new ApiError('internal', 'Memory search is not configured on this host')
    }
    const input: MemorySearchInput = {
      q: resolved.q,
      trigram: resolved.trigram,
      ...(query.scope === undefined ? {} : { scope: query.scope }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.includeArchived === undefined ? {} : { includeArchived: query.includeArchived }),
    }
    return { status: 200, body: await this.deps.memorySearch(input) }
  }

  /** `GET /llm/providers`. */
  private listLlmProviders(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const llm = this.requireLlm()
    return { status: 200, body: { items: llm.listProviders() } }
  }

  /** `GET /llm/models`. */
  private listLlmModels(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const llm = this.requireLlm()
    const provider = call.query.get('provider') ?? undefined
    const includeHidden = call.query.get('includeHidden') === 'true'
    const items = llm.listModels({
      ...(provider === undefined || provider === '' ? {} : { provider }),
      includeHidden,
    })
    return { status: 200, body: { items } }
  }

  /** `GET /llm/models/{provider}/{modelId}/context-profile`. */
  private llmContextProfile(call: Call, provider: string, modelId: string): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const llm = this.requireLlm()
    const profile =
      llm.getContextProfile !== undefined
        ? llm.getContextProfile(provider, modelId)
        : (() => {
            const model = llm.resolveModel(provider, modelId)
            return model === undefined ? undefined : { profile: computeModelContextProfile(model) }
          })()
    if (profile === undefined) {
      throw new ApiError('not-found', `LLM model "${modelId}" was not found on provider "${provider}"`)
    }
    return { status: 200, body: profile }
  }

  /** `POST /tasks` — create a ticket bound to a validated workspace directory and LLM model. */
  private async createTask(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const text = typeof obj['text'] === 'string' ? obj['text'].trim() : ''
    if (text.length === 0) {
      throw new ApiError('invalid-params', 'text must be a non-empty string', { field: 'text' })
    }
    const permissionPreset = obj['permissionPreset'] === undefined ? 'workspace-write' : obj['permissionPreset']
    if (permissionPreset === 'auto-review' || permissionPreset === 'full-access') {
      throw new ApiError('invalid-params', 'This permission preset is not supported by SuperAgent workers', {
        field: 'permissionPreset', reason: 'unsupported-worker-permission-preset',
      })
    }
    if (permissionPreset !== 'read-only' && permissionPreset !== 'workspace-write') {
      throw new ApiError('invalid-params', 'Invalid permissionPreset', { field: 'permissionPreset' })
    }
    const workspaceDirRaw = typeof obj['workspaceDir'] === 'string' ? obj['workspaceDir'].trim() : ''
    if (workspaceDirRaw.length === 0) {
      throw new ApiError('invalid-params', 'workspaceDir must be a non-empty directory path', {
        field: 'workspaceDir',
      })
    }
    const provider = typeof obj['provider'] === 'string' && obj['provider'].trim().length > 0
      ? obj['provider'].trim()
      : undefined
    const modelId = typeof obj['modelId'] === 'string' && obj['modelId'].trim().length > 0
      ? obj['modelId'].trim()
      : undefined
    if ((provider !== undefined) !== (modelId !== undefined)) {
      throw new ApiError('invalid-params', 'provider and modelId must be specified together', {
        field: provider === undefined ? 'provider' : 'modelId',
      })
    }
    if (provider !== undefined && modelId !== undefined && this.deps.llm !== undefined) {
      const resolved = this.deps.llm.resolveModel(provider, modelId)
      if (resolved === undefined) {
        throw new ApiError('not-found', `LLM model "${modelId}" was not found on provider "${provider}"`)
      }
    }
    const reasoningEffort = typeof obj['reasoningEffort'] === 'string' && obj['reasoningEffort'].trim().length > 0
      ? obj['reasoningEffort'].trim()
      : undefined
    const maxSteps = typeof obj['maxSteps'] === 'number' && Number.isInteger(obj['maxSteps']) && obj['maxSteps'] >= 1
      ? Math.min(100, obj['maxSteps'])
      : undefined

    if (obj['automation'] !== undefined && typeof obj['automation'] !== 'boolean') {
      throw new ApiError('invalid-params', 'automation must be a boolean', { field: 'automation' })
    }
    const automation = obj['automation'] === true
    const workerOrigin = this.workerOrigin(call.principal, automation, obj['automationSource'])
    const canonicalWorkspace = await taskRuntime.validateWorkspaceDir(workspaceDirRaw)
    const workerRepo = await taskRuntime.resolveWorkspaceRepo?.(canonicalWorkspace)
    const thread = typeof obj['thread'] === 'string' && obj['thread'].trim().length > 0
      ? obj['thread'].trim()
      : `workspace:${randomUUID()}`
    const externalId = typeof obj['externalId'] === 'string' && obj['externalId'].trim().length > 0
      ? obj['externalId'].trim()
      : `task-${randomUUID()}`
    const inBodyKey = typeof obj['idempotencyKey'] === 'string' ? obj['idempotencyKey'] : undefined
    const deliveryContract = parseRequest(DeliveryContract.optional(), obj['deliveryContract'])

    const result = this.deps.engine.intake(
      {
        source: 'local',
        thread,
        externalId,
        text,
        ...(deliveryContract === undefined ? {} : { deliveryContract }),
        actor: { source: 'local', id: call.principal },
        // Only an authenticated root/admin may opt out of human admission. The
        // automation origin is derived from this principal, never from request metadata.
        human: !automation,
        addressed: 'direct',
        workspaceDir: canonicalWorkspace,
        ...(workerRepo === undefined && workerOrigin === undefined ? {} : { meta: {
          ...(workerRepo === undefined ? {} : { workerRepo }),
          ...(workerOrigin === undefined ? {} : { workerOrigin }),
        } }),
      },
      commandFor(call, idempotencyKeyOf(call.request, inBodyKey)),
    )

    let execution: TicketExecutionBindingView | undefined
    if (result.ticketId !== undefined) {
      const bound = this.deps.engine.ticket(result.ticketId).execution?.directory
      if (bound !== canonicalWorkspace) throw new ApiError('conflict', 'Task already has a different workspace binding')
      execution = taskRuntime.bindTicketExecution({
        ticketId: result.ticketId,
        workspaceDir: canonicalWorkspace,
        permissionPreset,
        ...(provider === undefined ? {} : { provider }),
        ...(modelId === undefined ? {} : { modelId }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(maxSteps === undefined ? {} : { maxSteps }),
      })
    }

    return {
      status: 202,
      body: {
        triggerId: result.triggerId,
        disposition: result.disposition,
        ...(result.ticketId === undefined ? {} : { ticketId: result.ticketId }),
        ...(execution === undefined ? {} : { execution }),
      },
    }
  }

  /** `GET /tickets/{id}/run-log`. */
  private async ticketRunLog(call: Call, ticketId: string): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    // Ensure ticket exists before exposing its run log.
    this.deps.queries.ticketDetail(ticketId)
    const rawAfter = call.query.get('afterSeq')
    const rawLimit = call.query.get('limit')
    const afterSeq = rawAfter !== null && /^\d+$/u.test(rawAfter) ? Number(rawAfter) : undefined
    const limit = rawLimit !== null && /^\d+$/u.test(rawLimit) ? Number(rawLimit) : undefined
    const log = await taskRuntime.getTicketRunLog(ticketId, {
      ...(afterSeq === undefined ? {} : { afterSeq }),
      ...(limit === undefined ? {} : { limit }),
    })
    return { status: 200, body: { ticketId, ...log } }
  }

  /** `GET /llm/pools`. */
  private async listLlmPools(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    const pools = await llm.listPoolStatuses()
    return { status: 200, body: { pools } }
  }

  /** `POST /llm/pools/probe`. */
  private async probeLlmPools(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    const pools = llm.probePools !== undefined
      ? await llm.probePools()
      : await llm.listPoolStatuses()
    return { status: 200, body: { pools } }
  }

  /** `POST /llm/workbuddy/oauth/start`. */
  private async startWorkBuddyOAuth(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.startWorkBuddyOAuth === undefined) {
      throw new ApiError('internal', 'WorkBuddy OAuth is not configured on this host')
    }
    const raw = await this.body(call)
    const region =
      typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>)['region'] === 'global'
        ? 'global'
        : 'cn'
    const result = await llm.startWorkBuddyOAuth(region)
    return { status: 200, body: result }
  }

  /** `GET /llm/workbuddy/oauth/{state}`. */
  private async pollWorkBuddyOAuth(call: Call, state: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.pollWorkBuddyOAuth === undefined) {
      throw new ApiError('internal', 'WorkBuddy OAuth is not configured on this host')
    }
    const result = await llm.pollWorkBuddyOAuth(state)
    return { status: 200, body: result }
  }

  /** `POST /llm/channel-pack/accounts`. */
  private async addChannelPackAccount(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.addChannelPackAccount === undefined) {
      throw new ApiError('internal', 'Channel-Pack account management is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const id = typeof obj['id'] === 'string' ? obj['id'].trim() : ''
    const provider = typeof obj['provider'] === 'string' ? obj['provider'].trim() : ''
    const nickname = typeof obj['nickname'] === 'string' && obj['nickname'].trim().length > 0
      ? obj['nickname'].trim()
      : undefined
    const credential = obj['credential']
    if (id.length === 0) {
      throw new ApiError('invalid-params', 'id must be a non-empty string', { field: 'id' })
    }
    if (provider.length === 0) {
      throw new ApiError('invalid-params', 'provider must be a non-empty string', { field: 'provider' })
    }
    if (typeof credential !== 'object' || credential === null || Array.isArray(credential)) {
      throw new ApiError('invalid-params', 'credential must be a JSON object', { field: 'credential' })
    }
    const created = await llm.addChannelPackAccount({
      id,
      provider,
      ...(nickname === undefined ? {} : { nickname }),
      credential: credential as Readonly<Record<string, unknown>>,
    })
    return { status: 201, body: created }
  }

  /** `DELETE /llm/channel-pack/accounts/{provider}/{accountId}`. */
  private async removeChannelPackAccount(
    call: Call,
    provider: string,
    accountId: string,
  ): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.removeChannelPackAccount === undefined) {
      throw new ApiError('internal', 'Channel-Pack account management is not configured on this host')
    }
    const removed = await llm.removeChannelPackAccount(provider, accountId)
    return { status: 200, body: { removed, provider, id: accountId } }
  }

  /** `GET /llm/defaults`. */
  private async getLlmDefaults(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const llm = this.requireLlm()
    const defaults = llm.getDefaultModel !== undefined ? await llm.getDefaultModel() : undefined
    return { status: 200, body: { defaults: defaults ?? null } }
  }

  /** `PUT /llm/defaults`. */
  private async setLlmDefaults(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.setDefaultModel === undefined) {
      throw new ApiError('internal', 'Default model persistence is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const provider = typeof obj['provider'] === 'string' ? obj['provider'].trim() : ''
    const modelId = typeof obj['modelId'] === 'string' ? obj['modelId'].trim() : ''
    const reasoningEffort = typeof obj['reasoningEffort'] === 'string' && obj['reasoningEffort'].trim().length > 0
      ? obj['reasoningEffort'].trim()
      : undefined
    if (provider.length === 0 || modelId.length === 0) {
      throw new ApiError('invalid-params', 'provider and modelId must be non-empty strings', {
        field: provider.length === 0 ? 'provider' : 'modelId',
      })
    }
    if (llm.resolveModel(provider, modelId) === undefined) {
      throw new ApiError('not-found', `LLM model "${modelId}" was not found on provider "${provider}"`)
    }
    const saved = await llm.setDefaultModel({
      provider,
      modelId,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    return { status: 200, body: { defaults: saved } }
  }

  /** `GET /settings/superagent-model`. */
  private async getSuperAgentModel(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.getSuperAgentDefaultModel === undefined) {
      throw new ApiError('internal', 'SuperAgent default model persistence is not configured on this host')
    }
    return { status: 200, body: await llm.getSuperAgentDefaultModel() }
  }

  /** `PUT /settings/superagent-model`; affects tickets created afterwards only. */
  private async setSuperAgentModel(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.setSuperAgentDefaultModel === undefined) {
      throw new ApiError('internal', 'SuperAgent default model persistence is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const provider = typeof obj['provider'] === 'string' ? obj['provider'].trim() : ''
    const modelId = typeof obj['modelId'] === 'string' ? obj['modelId'].trim() : ''
    const reasoningEffort = typeof obj['reasoningEffort'] === 'string' && obj['reasoningEffort'].trim().length > 0
      ? obj['reasoningEffort'].trim()
      : undefined
    if (provider.length === 0 || modelId.length === 0) {
      throw new ApiError('invalid-params', 'provider and modelId must be non-empty strings', {
        field: provider.length === 0 ? 'provider' : 'modelId',
      })
    }
    if (llm.resolveModel(provider, modelId) === undefined) {
      throw new ApiError('not-found', `LLM model "${modelId}" was not found on provider "${provider}"`)
    }
    const saved = await llm.setSuperAgentDefaultModel({
      provider,
      modelId,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    return { status: 200, body: saved }
  }

  /** `GET /tickets/bindings`. */
  private listTicketBindings(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = this.deps.taskRuntime?.listTicketBindings?.() ?? []
    return { status: 200, body: { items } }
  }

  /** `GET /workspaces`. */
  private listWorkspaces(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = this.deps.taskRuntime?.listWorkspaces?.() ?? []
    return { status: 200, body: { items } }
  }

  /** `POST /workspaces`. */
  private async addWorkspace(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    if (taskRuntime.addWorkspace === undefined) {
      throw new ApiError('internal', 'Workspace registry is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const workspacePath = typeof obj['path'] === 'string' ? obj['path'].trim() : ''
    const name = typeof obj['name'] === 'string' && obj['name'].trim().length > 0 ? obj['name'].trim() : undefined
    if (workspacePath.length === 0) {
      throw new ApiError('invalid-params', 'path must be a non-empty string', { field: 'path' })
    }
    const added = await taskRuntime.addWorkspace(workspacePath, name)
    return { status: 201, body: added }
  }

  /** `DELETE /workspaces?path=...`. */
  private removeWorkspace(call: Call): Reply {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    const workspacePath = call.query.get('path')?.trim() ?? ''
    if (workspacePath.length === 0) {
      throw new ApiError('invalid-params', 'path query parameter is required', { field: 'path' })
    }
    const removed = taskRuntime.removeWorkspace?.(workspacePath) ?? false
    return { status: 200, body: { removed, path: workspacePath } }
  }

  /** `GET /workspaces/files?workspace=...&path=...`. */
  private async listWorkspaceFiles(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    if (taskRuntime.listWorkspaceFiles === undefined) {
      throw new ApiError('internal', 'Workspace file browser is not configured on this host')
    }
    const workspace = call.query.get('workspace')?.trim() ?? ''
    const relPath = call.query.get('path')?.trim() ?? ''
    if (workspace.length === 0) {
      throw new ApiError('invalid-params', 'workspace query parameter is required', { field: 'workspace' })
    }
    const items = await taskRuntime.listWorkspaceFiles(workspace, relPath)
    return { status: 200, body: { workspace, path: relPath, items } }
  }

  /** `GET /workspaces/file?workspace=...&path=...`. */
  private async readWorkspaceFile(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const taskRuntime = this.requireTaskRuntime()
    if (taskRuntime.readWorkspaceFile === undefined) {
      throw new ApiError('internal', 'Workspace file reader is not configured on this host')
    }
    const workspace = call.query.get('workspace')?.trim() ?? ''
    const relPath = call.query.get('path')?.trim() ?? ''
    if (workspace.length === 0 || relPath.length === 0) {
      throw new ApiError('invalid-params', 'workspace and path query parameters are required', {
        field: workspace.length === 0 ? 'workspace' : 'path',
      })
    }
    const file = await taskRuntime.readWorkspaceFile(workspace, relPath)
    return { status: 200, body: file }
  }

  /** `POST /llm/pools/import`. */
  private async importLlmPools(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const llm = this.requireLlm()
    if (llm.importExistingPools === undefined) {
      throw new ApiError('internal', 'Pool import is not configured on this host')
    }
    const result = await llm.importExistingPools()
    return { status: 200, body: result }
  }

  /** `GET /plugins`. */
  private async listPlugins(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = this.deps.workbench !== undefined ? await this.deps.workbench.listPlugins() : []
    return { status: 200, body: { items } }
  }

  /** `POST /plugins/toggle`. */
  private async togglePlugin(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench === undefined) {
      throw new ApiError('internal', 'Plugin workbench is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const id = typeof obj['id'] === 'string' ? obj['id'].trim() : ''
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined
    if (id.length === 0 || enabled === undefined) {
      throw new ApiError('invalid-params', 'id (string) and enabled (boolean) are required', { field: 'id' })
    }
    const updated = await this.deps.workbench.togglePlugin(id, enabled)
    return { status: 200, body: updated }
  }

  /** Remove the current profile's activation of an installation-owned optional plugin. */
  private async removeBundledPlugin(call: Call, id: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const workbench = this.deps.workbench
    if (workbench?.removeBundledPlugin === undefined) throw new ApiError('not-found')
    return { status: 200, body: await workbench.removeBundledPlugin(id) }
  }

  /** `POST /plugins/register-local`. */
  private async registerLocalPlugin(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.registerLocalPlugin === undefined) {
      throw new ApiError('internal', 'Local plugin registration is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const dirPath = typeof (raw as Record<string, unknown>)['path'] === 'string'
      ? ((raw as Record<string, unknown>)['path'] as string).trim()
      : ''
    if (dirPath.length === 0) {
      throw new ApiError('invalid-params', 'path must be a non-empty string', { field: 'path' })
    }
    const registered = await this.deps.workbench.registerLocalPlugin(dirPath)
    return { status: 201, body: registered }
  }

  /** `POST /plugins/client-status`. */
  private async reportClientPluginStatus(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.reportClientPluginStatus === undefined) {
      throw new ApiError('internal', 'Plugin client status reporting is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const id = typeof obj['id'] === 'string' ? obj['id'].trim() : ''
    const ok = typeof obj['ok'] === 'boolean' ? obj['ok'] : undefined
    const error = typeof obj['error'] === 'string' ? obj['error'] : undefined
    const generation = obj['generation']
    if (id.length === 0 || ok === undefined) {
      throw new ApiError('invalid-params', 'id (string) and ok (boolean) are required', { field: 'id' })
    }
    if (generation !== undefined && (typeof generation !== 'string' || generation.trim() === '' || generation.length > 128)) {
      throw new ApiError('invalid-params', 'generation must be a non-empty string of at most 128 characters', { field: 'generation' })
    }
    const updated = await this.deps.workbench.reportClientPluginStatus(id, ok, error, generation)
    return { status: 200, body: updated }
  }

  /** `GET /skills`: catalog page, or the flat legacy list for hosts without a catalog. */
  private listSkills(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const source = call.query.get('source')?.trim()
    const rawIncludeErrors = call.query.get('includeErrors')
    let includeErrors: boolean | undefined
    if (rawIncludeErrors !== null) {
      const normalized = rawIncludeErrors.trim().toLowerCase()
      if (normalized !== 'true' && normalized !== 'false') {
        throw new ApiError('invalid-params', "includeErrors must be 'true' or 'false'", { field: 'includeErrors' })
      }
      includeErrors = normalized === 'true'
    }
    const cursor = call.query.get('cursor')?.trim()
    const rawLimit = call.query.get('limit')
    let limit: number | undefined
    if (rawLimit !== null && rawLimit.trim().length > 0) {
      const parsed = Number(rawLimit.trim())
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new ApiError('invalid-params', 'limit must be an integer between 1 and 200', { field: 'limit' })
      }
      limit = parsed
    }
    const query: SkillCatalogQueryView = {
      ...(source === undefined || source.length === 0 ? {} : { source }),
      ...(includeErrors === undefined ? {} : { includeErrors }),
      ...(cursor === undefined || cursor.length === 0 ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
    }
    try {
      const page = this.deps.workbench?.listSkillCatalog?.(query)
      if (page !== undefined) return { status: 200, body: page }
    } catch (error) {
      if (error instanceof Error && error.name === 'SkillCatalogCursorError') {
        throw new ApiError('invalid-params', error.message, { field: 'cursor' })
      }
      throw error
    }
    const items = this.deps.workbench?.listSkills?.() ?? []
    return { status: 200, body: { skills: items, items, sources: [], diagnostics: [], nextCursor: null, total: items.length } }
  }

  /** `GET /mcp`. */
  private listMcpPresets(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = this.deps.workbench?.listMcpPresets?.() ?? []
    return { status: 200, body: { items } }
  }

  /** `GET /preferences`. */
  private getPreferences(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const preferences = this.deps.workbench?.getPreferences?.() ?? {
      defaultMode: 'direct-chat' as AgentMode,
      lastActiveMode: 'direct-chat' as AgentMode,
      defaultPermissionPreset: 'workspace-write' as PermissionPreset,
      theme: 'light' as const,
      locale: 'zh-Hans' as const,
    }
    return { status: 200, body: { preferences } }
  }

  /** `PUT /preferences`. */
  private async updatePreferences(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.updatePreferences === undefined) {
      throw new ApiError('internal', 'User preference storage is not configured on this host')
    }
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const validMode = (v: unknown, field: string): AgentMode | undefined => {
      if (v === undefined) return undefined
      if (v === 'direct-chat' || v === 'superagent') return v
      throw new ApiError('invalid-params', `${field} must be direct-chat or superagent`, { field })
    }
    const defaultMode = validMode(obj['defaultMode'], 'defaultMode')
    const lastActiveMode = validMode(obj['lastActiveMode'], 'lastActiveMode')
    const rawPreset = obj['defaultPermissionPreset']
    let defaultPermissionPreset: PermissionPreset | undefined
    if (rawPreset !== undefined) {
      if (rawPreset !== 'read-only' && rawPreset !== 'workspace-write' && rawPreset !== 'auto-review' && rawPreset !== 'full-access') {
        throw new ApiError('invalid-params', 'Invalid defaultPermissionPreset', { field: 'defaultPermissionPreset' })
      }
      defaultPermissionPreset = rawPreset
    }
    const rawTheme = obj['theme']
    let theme: 'light' | 'dark' | 'system' | undefined
    if (rawTheme !== undefined) {
      if (rawTheme !== 'light' && rawTheme !== 'dark' && rawTheme !== 'system') {
        throw new ApiError('invalid-params', 'theme must be light, dark, or system', { field: 'theme' })
      }
      theme = rawTheme
    }
    const rawLocale = obj['locale']
    let locale: 'zh-Hans' | 'en' | undefined
    if (rawLocale !== undefined) {
      if (rawLocale !== 'zh-Hans' && rawLocale !== 'en') {
        throw new ApiError('invalid-params', 'locale must be zh-Hans or en', { field: 'locale' })
      }
      locale = rawLocale
    }
    const updated = this.deps.workbench.updatePreferences({
      ...(defaultMode === undefined ? {} : { defaultMode }),
      ...(lastActiveMode === undefined ? {} : { lastActiveMode }),
      ...(defaultPermissionPreset === undefined ? {} : { defaultPermissionPreset }),
      ...(theme === undefined ? {} : { theme }),
      ...(locale === undefined ? {} : { locale }),
    })
    return { status: 200, body: { preferences: updated } }
  }

  /** `GET /mcp/servers`. */
  private listMcpServers(call: Call): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = this.deps.workbench?.listMcpServers?.() ?? []
    return { status: 200, body: { items } }
  }

  /** `POST /mcp/servers`. */
  private async upsertMcpServer(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.upsertMcpServer === undefined) {
      throw new ApiError('internal', 'MCP server persistence is not configured on this host')
    }
    const created = await this.deps.workbench.upsertMcpServer(this.parseMcpServerPayload(await this.body(call)))
    return { status: 201, body: created }
  }

  /** `DELETE /mcp/servers/:name`. */
  private async removeMcpServer(call: Call, name: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.removeMcpServer === undefined) {
      throw new ApiError('internal', 'MCP server persistence is not configured on this host')
    }
    return { status: 200, body: await this.deps.workbench.removeMcpServer(name) }
  }

  /** `PUT /mcp/servers/:name/config` (35 号方案 §7.4). */
  private async putMcpServerConfig(call: Call, name: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.putMcpServerConfig === undefined) {
      throw new ApiError('internal', 'MCP server persistence is not configured on this host')
    }
    return {
      status: 200,
      body: await this.deps.workbench.putMcpServerConfig(name, this.parseMcpServerPayload(await this.body(call), name)),
    }
  }

  /** `POST /mcp/servers/:name/connect`. */
  private async connectMcpServer(call: Call, serverId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.connectMcpServer === undefined) {
      throw new ApiError('internal', 'MCP lifecycle is not configured on this host')
    }
    const body = await this.objectBody(call)
    const clientRequestId = idempotencyKeyOf(call.request, stringField(body, 'clientRequestId'))
    if (clientRequestId === undefined || clientRequestId.trim() === '') {
      throw new ApiError('invalid-params', 'clientRequestId (or Idempotency-Key) is required to connect an MCP server', { field: 'clientRequestId' })
    }
    const configHash = stringField(body, 'configHash')
    return {
      status: 200,
      body: await this.deps.workbench.connectMcpServer(serverId, {
        clientRequestId: clientRequestId.trim(),
        ...configHash === undefined ? {} : { configHash },
      }),
    }
  }

  /** `POST /mcp/servers/:name/disconnect`. */
  private async disconnectMcpServer(call: Call, serverId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.disconnectMcpServer === undefined) {
      throw new ApiError('internal', 'MCP lifecycle is not configured on this host')
    }
    const body = await this.objectBody(call)
    const reason = stringField(body, 'reason')
    return {
      status: 200,
      body: await this.deps.workbench.disconnectMcpServer(serverId, reason === undefined ? {} : { reason }),
    }
  }

  /** `GET /mcp/servers/:name/tools`. */
  private async listMcpTools(call: Call, serverId: string): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    if (this.deps.workbench?.listMcpTools === undefined) {
      throw new ApiError('internal', 'MCP lifecycle is not configured on this host')
    }
    return { status: 200, body: await this.deps.workbench.listMcpTools(serverId) }
  }

  /** `POST /mcp/servers/:name/tools/:tool/call`. */
  private async callMcpTool(call: Call, serverId: string, toolName: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    if (this.deps.workbench?.callMcpTool === undefined) {
      throw new ApiError('internal', 'MCP lifecycle is not configured on this host')
    }
    const body = await this.objectBody(call)
    const clientRequestId = idempotencyKeyOf(call.request, stringField(body, 'clientRequestId'))
    if (clientRequestId === undefined || clientRequestId.trim() === '') {
      throw new ApiError('invalid-params', 'clientRequestId (or Idempotency-Key) is required for an MCP tool call', { field: 'clientRequestId' })
    }
    const rawArgs = body['args']
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      throw new ApiError('invalid-params', 'args must be a JSON object', { field: 'args' })
    }
    const timeoutMs = typeof body['timeoutMs'] === 'number' && Number.isFinite(body['timeoutMs']) ? body['timeoutMs'] : undefined
    const generation = typeof body['generation'] === 'number' && Number.isFinite(body['generation']) ? body['generation'] : undefined
    return {
      status: 200,
      body: await this.deps.workbench.callMcpTool(serverId, toolName, {
        clientRequestId: clientRequestId.trim(),
        ...rawArgs === undefined ? {} : { args: rawArgs as Readonly<Record<string, unknown>> },
        ...body['confirm'] === true ? { confirm: true } : {},
        ...timeoutMs === undefined ? {} : { timeoutMs },
        ...generation === undefined ? {} : { generation },
      }),
    }
  }

  /** `GET /mcp/servers/:name/diagnostics`. */
  private mcpDiagnostics(call: Call, serverId: string): Reply {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    if (this.deps.workbench?.mcpDiagnostics === undefined) {
      throw new ApiError('internal', 'MCP lifecycle is not configured on this host')
    }
    return { status: 200, body: this.deps.workbench.mcpDiagnostics(serverId) }
  }

  /** Parse a body that may legitimately be absent into a plain object. */
  private async objectBody(call: Call): Promise<Record<string, unknown>> {
    const raw = await this.body(call)
    if (raw === undefined) return {}
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    return raw as Record<string, unknown>
  }

  /**
   * Validate one MCP server payload. `nameOverride` lets `PUT .../config` bind the
   * URL's server id so a body cannot rename the entry it is configuring.
   */
  private parseMcpServerPayload(raw: unknown, nameOverride?: string): UpsertMcpServerRequest {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const requested = typeof obj['name'] === 'string' ? obj['name'].trim() : ''
    const name = nameOverride ?? requested
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) {
      throw new ApiError('invalid-params', 'name must match [A-Za-z0-9_-]{1,32}', { field: 'name' })
    }
    if (nameOverride !== undefined && requested !== '' && requested !== nameOverride) {
      throw new ApiError('invalid-params', 'name in the body must match the server id in the path', { field: 'name' })
    }
    const transport = obj['transport']
    if (transport !== 'stdio' && transport !== 'streamable-http') {
      throw new ApiError('invalid-params', 'transport must be stdio or streamable-http', { field: 'transport' })
    }
    const command = typeof obj['command'] === 'string' ? obj['command'].trim() : undefined
    const url = typeof obj['url'] === 'string' ? obj['url'].trim() : undefined
    if (transport === 'stdio' && (!command || command.length === 0)) {
      throw new ApiError('invalid-params', 'command is required for stdio MCP server', { field: 'command' })
    }
    if (transport === 'streamable-http' && (!url || url.length === 0)) {
      throw new ApiError('invalid-params', 'url is required for streamable-http MCP server', { field: 'url' })
    }
    const args = Array.isArray(obj['args'])
      ? obj['args'].filter((a): a is string => typeof a === 'string')
      : undefined
    const env = stringRecord(obj['env'])
    const headers = stringRecord(obj['headers'])
    const envRefs = stringRecord(obj['envRefs'])
    const headerRefs = stringRecord(obj['headerRefs'])
    return {
      name,
      transport,
      ...(command === undefined ? {} : { command }),
      ...(args === undefined ? {} : { args }),
      ...(env === undefined ? {} : { env }),
      ...(url === undefined ? {} : { url }),
      ...(headers === undefined ? {} : { headers }),
      ...(envRefs === undefined ? {} : { envRefs }),
      ...(headerRefs === undefined ? {} : { headerRefs }),
      ...(typeof obj['enabled'] === 'boolean' ? { enabled: obj['enabled'] } : {}),
      ...(typeof obj['presetId'] === 'string' && obj['presetId'].trim().length > 0
        ? { presetId: obj['presetId'].trim() }
        : {}),
    }
  }

  private requireLlm(): LlmManagementPort {
    if (this.deps.llm === undefined) {
      throw new ApiError('internal', 'LLM subsystem is not configured on this host')
    }
    return this.deps.llm
  }

  private requireTaskRuntime(): TaskRuntimePort {
    if (this.deps.taskRuntime === undefined) {
      throw new ApiError('internal', 'Task execution runtime is not configured on this host')
    }
    return this.deps.taskRuntime
  }

  private requireDirectChat(): DirectChatPort {
    if (this.deps.directChat === undefined) {
      throw new ApiError('internal', 'Direct Chat runtime is not configured on this host')
    }
    return this.deps.directChat
  }

  private async listDirectSessions(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const directChat = this.requireDirectChat()
    const workspaceDir = call.query.get('workspace')?.trim()
    const cursor = call.query.get('cursor')?.trim()
    const rawLimit = call.query.get('limit')
    let limit: number | undefined
    if (rawLimit !== null && rawLimit.trim().length > 0) {
      const parsed = Number(rawLimit.trim())
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new ApiError('invalid-params', 'limit must be an integer between 1 and 200', { field: 'limit' })
      }
      limit = parsed
    }
    const result = await directChat.listSessions({
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(cursor ? { cursor } : {}),
      ...(limit === undefined ? {} : { limit }),
    })
    return { status: 200, body: result }
  }

  private async createDirectSession(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const workspaceDir = typeof obj['workspaceDir'] === 'string' ? obj['workspaceDir'].trim() : ''
    if (workspaceDir.length === 0) {
      throw new ApiError('invalid-params', 'workspaceDir must be a non-empty string', { field: 'workspaceDir' })
    }
    const preset = typeof obj['permissionPreset'] === 'string' ? obj['permissionPreset'] : undefined
    if (preset !== undefined && preset !== 'read-only' && preset !== 'workspace-write' && preset !== 'auto-review' && preset !== 'full-access') {
      throw new ApiError('invalid-params', 'Invalid permissionPreset', { field: 'permissionPreset' })
    }
    const req: CreateDirectSessionRequest = {
      workspaceDir,
      ...(typeof obj['title'] === 'string' ? { title: obj['title'] } : {}),
      ...(typeof obj['provider'] === 'string' ? { provider: obj['provider'] } : {}),
      ...(typeof obj['modelId'] === 'string' ? { modelId: obj['modelId'] } : {}),
      ...(typeof obj['reasoningEffort'] === 'string' ? { reasoningEffort: obj['reasoningEffort'] } : {}),
      ...(preset === undefined ? {} : { permissionPreset: preset as PermissionPreset }),
      ...(typeof obj['maxSteps'] === 'number' && Number.isInteger(obj['maxSteps']) && obj['maxSteps'] > 0
        ? { maxSteps: obj['maxSteps'] }
        : {}),
    }
    const created = await this.requireDirectChat().createSession(req)
    return { status: 201, body: created }
  }

  private async getDirectSession(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const session = await this.requireDirectChat().getSession(sessionId)
    return { status: 200, body: session }
  }

  private async decideDirectPlan(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const directChat = this.requireDirectChat()
    if (directChat.decideGoalPlan === undefined) throw new ApiError('not-found')
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Plan decision must be a JSON object', { field: 'body' })
    }
    const { planId, decision, revision, note } = raw as Record<string, unknown>
    if (Object.keys(raw).some(key => key !== 'planId' && key !== 'decision' && key !== 'revision' && key !== 'note')) {
      throw new ApiError('invalid-params', 'Plan decision accepts only planId, decision, revision and note')
    }
    if (typeof planId !== 'string' || planId.trim() === '' || planId.length > 128) {
      throw new ApiError('invalid-params', 'Invalid planId', { field: 'planId' })
    }
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'revise') {
      throw new ApiError('invalid-params', 'Invalid plan decision', { field: 'decision' })
    }
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new ApiError('invalid-params', 'revision must be a positive integer', { field: 'revision' })
    }
    if (note !== undefined && (typeof note !== 'string' || note.length > 4096)) {
      throw new ApiError('invalid-params', 'note must not exceed 4096 characters', { field: 'note' })
    }
    // The local Direct Chat owner is the root user; caller bodies cannot choose a role.
    const actor = { id: call.principal, role: call.principal === 'admin' ? 'admin' : 'owner' } as const
    return {
      status: 200,
      body: await directChat.decideGoalPlan(sessionId, { planId, decision, revision, ...(note === undefined ? {} : { note }) }, actor),
    }
  }

  private async updateDirectSession(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const preset = typeof obj['permissionPreset'] === 'string' ? obj['permissionPreset'] : undefined
    if (preset !== undefined && preset !== 'read-only' && preset !== 'workspace-write' && preset !== 'auto-review' && preset !== 'full-access') {
      throw new ApiError('invalid-params', 'Invalid permissionPreset', { field: 'permissionPreset' })
    }
    const patch: UpdateDirectSessionRequest = {
      ...(typeof obj['title'] === 'string' ? { title: obj['title'] } : {}),
      ...(typeof obj['provider'] === 'string' ? { provider: obj['provider'] } : {}),
      ...(typeof obj['modelId'] === 'string' ? { modelId: obj['modelId'] } : {}),
      ...(obj['reasoningEffort'] === null || typeof obj['reasoningEffort'] === 'string'
        ? { reasoningEffort: obj['reasoningEffort'] as string | null }
        : {}),
      ...(preset === undefined ? {} : { permissionPreset: preset as PermissionPreset }),
      ...(typeof obj['maxSteps'] === 'number' && Number.isInteger(obj['maxSteps']) && obj['maxSteps'] > 0
        ? { maxSteps: obj['maxSteps'] }
        : {}),
    }
    const updated = await this.requireDirectChat().updateSession(sessionId, patch)
    return { status: 200, body: updated }
  }

  private async deleteDirectSession(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const res = await this.requireDirectChat().deleteSession(sessionId)
    return { status: 200, body: res }
  }

  private async sendDirectMessage(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const text = typeof obj['text'] === 'string' ? obj['text'].trim() : ''
    const attachments = Array.isArray(obj['attachments'])
      ? obj['attachments'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined
    const fileReferences = Array.isArray(obj['fileReferences'])
      ? obj['fileReferences'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined
    if (text.length === 0 && (attachments === undefined || attachments.length === 0)) {
      throw new ApiError('invalid-params', 'text or non-empty attachments is required', { field: 'text' })
    }
    if (attachments !== undefined && attachments.length > 10) {
      throw new ApiError('invalid-params', 'At most 10 attachments are allowed per message', { field: 'attachments' })
    }
    const rawDelivery = typeof obj['delivery'] === 'string' ? obj['delivery'] : undefined
    if (rawDelivery !== undefined && rawDelivery !== 'prompt' && rawDelivery !== 'steer' && rawDelivery !== 'followup') {
      throw new ApiError('invalid-params', 'delivery must be prompt, steer, or followup', { field: 'delivery' })
    }
    const rawClientRequestId = obj['clientRequestId']
    if (rawClientRequestId !== undefined && typeof rawClientRequestId !== 'string') {
      throw new ApiError('invalid-params', 'clientRequestId must be a string', { field: 'clientRequestId' })
    }
    const clientRequestId = rawClientRequestId?.trim()
    if (clientRequestId !== undefined && (clientRequestId.length === 0 || clientRequestId.length > 128)) {
      throw new ApiError(
        'invalid-params',
        'clientRequestId must be non-empty and at most 128 characters',
        { field: 'clientRequestId' },
      )
    }
    const res = await this.requireDirectChat().sendMessage(sessionId, {
      text,
      ...(rawDelivery === undefined ? {} : { delivery: rawDelivery as DirectMessageDelivery }),
      ...(attachments === undefined ? {} : { attachments }),
      ...(fileReferences === undefined ? {} : { fileReferences }),
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    })
    return { status: 202, body: res }
  }

  private async cancelDirectTurn(call: Call, sessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const res = await this.requireDirectChat().cancelTurn(sessionId)
    return { status: 200, body: res }
  }

  private async decideDirectApproval(call: Call, sessionId: string, approvalId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const outcome = (raw as Record<string, unknown>)['outcome']
    if (outcome !== 'approve-once' && outcome !== 'approve-session' && outcome !== 'deny') {
      throw new ApiError('invalid-params', 'outcome must be approve-once, approve-session, or deny', {
        field: 'outcome',
      })
    }
    const res = await this.requireDirectChat().decideApproval(
      sessionId,
      approvalId,
      outcome as Exclude<ApprovalOutcome, 'timeout-deny'>,
    )
    return { status: 200, body: res }
  }

  private async answerDirectQuestion(call: Call, sessionId: string, questionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const selectedOptionIds = Array.isArray(obj['selectedOptionIds'])
      ? obj['selectedOptionIds'].filter((x): x is string => typeof x === 'string')
      : undefined
    const text = typeof obj['text'] === 'string' ? obj['text'] : undefined
    if ((selectedOptionIds === undefined || selectedOptionIds.length === 0) && (!text || text.trim().length === 0)) {
      throw new ApiError('invalid-params', 'selectedOptionIds or non-empty text is required', { field: 'text' })
    }
    const res = await this.requireDirectChat().answerQuestion(sessionId, questionId, {
      ...(selectedOptionIds === undefined ? {} : { selectedOptionIds }),
      ...(text === undefined ? {} : { text }),
    })
    return { status: 200, body: res }
  }

  private async uploadAttachment(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    // §6.1: attachments may upload up to 50 MiB (base64 overhead ~67 MiB JSON envelope)
    const raw = await readJsonBody(call.request, 70 * 1024 * 1024, this.deps.spillDirectory)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const name = typeof obj['name'] === 'string' ? obj['name'].trim() : ''
    const mimeType = typeof obj['mimeType'] === 'string' && obj['mimeType'].trim().length > 0
      ? obj['mimeType'].trim()
      : 'application/octet-stream'
    const contentBase64 = typeof obj['contentBase64'] === 'string' ? obj['contentBase64'] : ''
    if (name.length === 0 || contentBase64.length === 0) {
      throw new ApiError('invalid-params', 'name and contentBase64 are required', { field: 'name' })
    }
    const created = await this.requireDirectChat().uploadAttachment({ name, mimeType, contentBase64 })
    return { status: 201, body: created }
  }

  private async listTerminals(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const workspaceDir = call.query.get('workspace')?.trim()
    const items = await this.requireDirectChat().listTerminals(workspaceDir || undefined)
    return { status: 200, body: { items } }
  }

  private async createTerminal(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const workspaceDir = typeof obj['workspaceDir'] === 'string' ? obj['workspaceDir'].trim() : ''
    if (workspaceDir.length === 0) {
      throw new ApiError('invalid-params', 'workspaceDir must be a non-empty string', { field: 'workspaceDir' })
    }
    const created = await this.requireDirectChat().createTerminal({
      workspaceDir,
      ...(typeof obj['cols'] === 'number' ? { cols: obj['cols'] } : {}),
      ...(typeof obj['rows'] === 'number' ? { rows: obj['rows'] } : {}),
      ...(typeof obj['shell'] === 'string' ? { shell: obj['shell'] } : {}),
    })
    return { status: 201, body: created }
  }

  private async writeTerminalInput(call: Call, terminalId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const data = typeof (raw as Record<string, unknown>)['data'] === 'string'
      ? ((raw as Record<string, unknown>)['data'] as string)
      : undefined
    if (data === undefined) {
      throw new ApiError('invalid-params', 'data string is required', { field: 'data' })
    }
    const res = await this.requireDirectChat().writeTerminalInput(terminalId, data)
    return { status: 200, body: res }
  }

  private async resizeTerminal(call: Call, terminalId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const cols = typeof obj['cols'] === 'number' ? obj['cols'] : 0
    const rows = typeof obj['rows'] === 'number' ? obj['rows'] : 0
    if (!Number.isInteger(cols) || cols < 10 || !Number.isInteger(rows) || rows < 4) {
      throw new ApiError('invalid-params', 'Valid cols and rows are required', { field: 'cols' })
    }
    const res = await this.requireDirectChat().resizeTerminal(terminalId, cols, rows)
    return { status: 200, body: res }
  }

  private async closeTerminal(call: Call, terminalId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const res = await this.requireDirectChat().closeTerminal(terminalId)
    return { status: 200, body: res }
  }

  private async listBrowserSessions(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const res = await this.requireDirectChat().listBrowserSessions()
    return { status: 200, body: res }
  }

  private async createBrowserSession(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call).catch(() => ({}))
    const url = typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>)['url'] === 'string'
      ? ((raw as Record<string, unknown>)['url'] as string)
      : undefined
    const res = await this.requireDirectChat().createBrowserSession(url === undefined ? {} : { url })
    return { status: 201, body: res }
  }

  private async runBrowserAction(call: Call, browserSessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const action = obj['action']
    if (action !== 'navigate' && action !== 'screenshot' && action !== 'click' && action !== 'eval') {
      throw new ApiError('invalid-params', 'action must be navigate, screenshot, click, or eval', {
        field: 'action',
      })
    }
    const res = await this.requireDirectChat().runBrowserAction(browserSessionId, {
      action,
      ...(typeof obj['url'] === 'string' ? { url: obj['url'] } : {}),
      ...(typeof obj['selector'] === 'string' ? { selector: obj['selector'] } : {}),
      ...(typeof obj['script'] === 'string' ? { script: obj['script'] } : {}),
    })
    return { status: 200, body: res }
  }

  private async closeBrowserSession(call: Call, browserSessionId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const res = await this.requireDirectChat().closeBrowserSession(browserSessionId)
    return { status: 200, body: res }
  }

  private async getLspStatus(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const workspaceDir = call.query.get('workspace')?.trim()
    const res = await this.requireDirectChat().getLspStatus(workspaceDir || undefined)
    return { status: 200, body: res }
  }

  private async listSchedules(call: Call): Promise<Reply> {
    requirePrincipal(call, TICKET_READ_PRINCIPALS)
    const items = await this.requireDirectChat().listSchedules()
    return { status: 200, body: { items } }
  }

  private async createSchedule(call: Call): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const raw = await this.body(call)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ApiError('invalid-params', 'Request body must be a JSON object', { field: 'body' })
    }
    const obj = raw as Record<string, unknown>
    const name = typeof obj['name'] === 'string' ? obj['name'].trim() : ''
    const prompt = typeof obj['prompt'] === 'string' ? obj['prompt'].trim() : ''
    const workspaceDir = typeof obj['workspaceDir'] === 'string' ? obj['workspaceDir'].trim() : ''
    if (name.length === 0 || prompt.length === 0 || workspaceDir.length === 0) {
      throw new ApiError('invalid-params', 'name, prompt, and workspaceDir are required', { field: 'name' })
    }
    const created = await this.requireDirectChat().createSchedule({
      name,
      prompt,
      workspaceDir,
      ...(typeof obj['cron'] === 'string' ? { cron: obj['cron'] } : {}),
      ...(typeof obj['runAt'] === 'string' ? { runAt: obj['runAt'] } : {}),
    })
    return { status: 201, body: created }
  }

  private async deleteSchedule(call: Call, scheduleId: string): Promise<Reply> {
    requirePrincipal(call, HUMAN_PRINCIPALS)
    const res = await this.requireDirectChat().deleteSchedule(scheduleId)
    return { status: 200, body: res }
  }

  // ------------------------------------------------------------------ body

  private async body(call: Call): Promise<unknown> {
    return readJsonBody(
      call.request,
      this.deps.bodyLimit ?? MAX_BODY_BYTES,
      this.deps.spillDirectory,
    )
  }
}
