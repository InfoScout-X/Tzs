// 复用形态: F2 | 来源: packages/mcp/mcp-manager/src/index.ts:141
/**
 * 复用形态: F2 | 来源: packages/mcp/mcp-manager/src/index.ts:141
 *
 * Connection lifecycle for MCP servers configured through the desktop Host:
 * `disabled → disconnected → connecting → connected ⇄ degraded`, with `error`
 * reachable from `connecting` and `disconnected` from any live state.
 *
 * Differences from `@tzs/mcp-manager` are deliberate and narrow: this manager
 * mounts no Cordis tool registry, never reconnects on its own, and exposes the
 * per-call contract the Host API needs (idempotency key, generation-bound tool
 * handles, tool-level confirmation, and an `unknown` outcome when a side effect
 * may have happened). Configuration, persistence, and principal checks stay with
 * the caller; this module only owns live state and truthfully reported results.
 *
 * @module @tzs/mcp-presets/lifecycle
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  createHttpTransport,
  createStdioTransport,
  McpTransportError,
  MCP_PROTOCOL_VERSION,
  type McpTransport,
  type McpTransportCloseResult,
} from './transport.ts'

/** Connector state machine values (35 号方案 §6.2 `mcp.state`). */
export type McpConnectionState = 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'degraded' | 'error'

/** One configured server as the lifecycle reads it. */
export interface McpConnectorConfig {
  readonly serverId: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly url?: string
  /** Environment name → credential key; the value is a reference, never a secret. */
  readonly envRefs?: Readonly<Record<string, string>>
  /** Header name → credential key; the value is a reference, never a secret. */
  readonly headerRefs?: Readonly<Record<string, string>>
  /** Legacy inline values kept for existing profiles; never echoed by any view. */
  readonly env?: Readonly<Record<string, string>>
  /** Legacy inline values kept for existing profiles; never echoed by any view. */
  readonly headers?: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly revision: number
}

/** Stable failure codes surfaced through the Host API. */
export type McpLifecycleErrorCode =
  | 'MCP_CONFIG_INVALID'
  | 'MCP_CONFIG_CONFLICT'
  | 'MCP_NOT_CONFIGURED'
  | 'MCP_DISABLED'
  | 'MCP_UNAVAILABLE'
  | 'MCP_NOT_CONNECTED'
  | 'MCP_DEGRADED'
  | 'MCP_STALE_HANDLE'
  | 'MCP_TOOL_NOT_FOUND'
  | 'MCP_TOOL_CONFLICT'
  | 'MCP_APPROVAL_REQUIRED'
  | 'MCP_CALL_TIMEOUT'
  | 'MCP_IDEMPOTENCY_CONFLICT'
  | 'MCP_CREDENTIAL_MISSING'

const RETRYABLE: Readonly<Record<McpLifecycleErrorCode, boolean>> = {
  MCP_CONFIG_INVALID: false,
  MCP_CONFIG_CONFLICT: false,
  MCP_NOT_CONFIGURED: false,
  MCP_DISABLED: false,
  MCP_UNAVAILABLE: true,
  MCP_NOT_CONNECTED: false,
  MCP_DEGRADED: false,
  MCP_STALE_HANDLE: false,
  MCP_TOOL_NOT_FOUND: false,
  MCP_TOOL_CONFLICT: false,
  MCP_APPROVAL_REQUIRED: false,
  MCP_CALL_TIMEOUT: false,
  MCP_IDEMPOTENCY_CONFLICT: false,
  MCP_CREDENTIAL_MISSING: false,
}

/** A lifecycle refusal or failure with a stable code the API layer can map 1:1. */
export class McpLifecycleError extends Error {
  readonly retryable: boolean

  constructor(
    readonly code: McpLifecycleErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'McpLifecycleError'
    this.retryable = RETRYABLE[code]
  }
}

/** One tool as `tools/list` reported it. */
export interface McpToolView {
  /** Model-facing qualified name: `<serverId>/<toolName>`. */
  readonly qualifiedName: string
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly readOnly: boolean
  /** True when the server declares the call safe to repeat after a timeout. */
  readonly idempotentHint: boolean
}

/** Server list entry; `configured: false` is a catalog preset that was never configured. */
export interface McpServerView {
  readonly serverId: string
  readonly configured: boolean
  readonly enabled: boolean
  readonly transport?: 'stdio' | 'streamable-http'
  readonly state: McpConnectionState
  readonly revision: number
  readonly configHash?: string
  readonly generation: number
  readonly toolCount: number
  readonly connectedAt?: string
  readonly closedAt?: string
  readonly lastError?: { readonly code: string; readonly message: string }
}

/** Result of one explicit connect. */
export interface McpConnectResult {
  readonly state: McpConnectionState
  readonly generation: number
  readonly configHash: string
  readonly serverInfo?: { readonly name?: string; readonly version?: string }
  readonly protocolVersion?: string
  readonly tools: readonly McpToolView[]
}

/** Tool listing bound to one connection generation. */
export interface McpToolListResult {
  readonly generation: number
  readonly tools: readonly McpToolView[]
}

/** Terminal or indeterminate result of one tool call. */
export interface McpCallResult {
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
  /** True when this response replays the recorded outcome of the same idempotency key. */
  readonly idempotentReplay: boolean
}

/** In-flight call that did not settle before disconnect finished. */
export interface McpStoppedCall {
  readonly callId: string
  readonly toolName: string
  readonly status: 'unknown'
}

/** Result of one explicit disconnect. */
export interface McpDisconnectResult {
  readonly state: 'disconnected'
  readonly generation: number
  readonly stoppedCalls: readonly McpStoppedCall[]
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}

/** Operator diagnostics for one server; never contains resolved credentials. */
export interface McpServerDiagnostics {
  readonly serverId: string
  readonly state: McpConnectionState
  readonly generation: number
  readonly configHash?: string
  readonly transport?: 'stdio' | 'streamable-http'
  readonly toolCount: number
  readonly lastError?: { readonly code: string; readonly message: string }
  readonly transportDiagnostics?: string
  readonly closeResult?: McpTransportCloseResult
}

/** Options for {@link McpLifecycle}. */
export interface McpLifecycleOptions {
  /** Live configuration read; the caller owns persistence and revision bumps. */
  listConfigs(): readonly McpConnectorConfig[]
  /** Resolve a credential reference to its secret at connect time only. */
  resolveSecret?(key: string): string | undefined | Promise<string | undefined>
  /** Startup budget for handshake plus the first `tools/list` (default 30s). */
  readonly startupTimeoutMs?: number
  /** Default per-call budget (default 30s). */
  readonly callTimeoutMs?: number
  /** Budget for closing one transport generation (default 5s). */
  readonly closeTimeoutMs?: number
  /** How long disconnect waits for in-flight calls before declaring them unknown (default 10s). */
  readonly drainTimeoutMs?: number
  /** Structured event sink (`mcp.state.changed`, `mcp.call.finished`). */
  log?(event: Readonly<Record<string, unknown>>): void
}

interface McpToolDescriptor {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly readOnlyHint: boolean
  readonly idempotentHint: boolean
}

interface InFlightCall {
  readonly toolName: string
  readonly settled: Promise<unknown>
  readonly finish: (status: 'settled' | 'unknown') => void
  /** Set when disconnect gave up waiting: the caller must see `unknown` whatever arrives later. */
  declaredUnknown: boolean
}

interface CallOutcomeRecord {
  readonly fingerprint: string
  readonly result: McpCallResult
}

interface ServerRuntime {
  state: McpConnectionState
  generation: number
  configHash?: string | undefined
  transport?: McpTransport | undefined
  tools: ReadonlyMap<string, McpToolDescriptor>
  serverInfo?: { readonly name?: string; readonly version?: string } | undefined
  protocolVersion?: string | undefined
  connectedAt?: string | undefined
  closedAt?: string | undefined
  lastError?: { readonly code: string; readonly message: string } | undefined
  closeResult?: McpTransportCloseResult | undefined
  secrets: string[]
  readonly inFlight: Map<string, InFlightCall>
  readonly pendingCalls: Map<string, { readonly fingerprint: string; readonly promise: Promise<McpCallResult> }>
  readonly outcomes: Map<string, CallOutcomeRecord>
  connecting?: { readonly key: string; readonly promise: Promise<McpConnectResult> }
  operations: Promise<unknown>
}

const MAX_REMEMBERED_OUTCOMES = 200
const MAX_DIAGNOSTIC_CHARS = 2_000

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Hash the parts of a configuration that decide which process/endpoint a generation talks to. */
export function mcpConfigHash(config: McpConnectorConfig): string {
  return createHash('sha256').update(stableJson({
    transport: config.transport,
    command: config.command ?? null,
    args: config.args ?? [],
    cwd: config.cwd ?? null,
    url: config.url ?? null,
    envRefs: config.envRefs ?? {},
    headerRefs: config.headerRefs ?? {},
    env: config.env === undefined ? null : Object.keys(config.env).sort(),
    headers: config.headers === undefined ? null : Object.keys(config.headers).sort(),
    enabled: config.enabled,
  })).digest('hex')
}

function textOfContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const texts = content.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const block = item as Record<string, unknown>
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  })
  return texts.length === 0 ? undefined : texts.join('\n')
}

function readTool(value: unknown): McpToolDescriptor | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.name !== 'string' || raw.name.trim() === '') return undefined
  const annotations = typeof raw.annotations === 'object' && raw.annotations !== null
    ? raw.annotations as Record<string, unknown>
    : undefined
  return {
    name: raw.name,
    ...typeof raw.description === 'string' ? { description: raw.description } : {},
    ...raw.inputSchema === undefined ? {} : { inputSchema: raw.inputSchema },
    readOnlyHint: annotations?.readOnlyHint === true,
    idempotentHint: annotations?.idempotentHint === true,
  }
}

/** Live connections, their tool catalogs, and the outcomes already reported for each idempotency key. */
export class McpLifecycle {
  private readonly runtimes = new Map<string, ServerRuntime>()
  private readonly startupTimeoutMs: number
  private readonly callTimeoutMs: number
  private readonly closeTimeoutMs: number
  private readonly drainTimeoutMs: number

  constructor(private readonly options: McpLifecycleOptions) {
    this.startupTimeoutMs = options.startupTimeoutMs ?? 30_000
    this.callTimeoutMs = options.callTimeoutMs ?? 30_000
    this.closeTimeoutMs = options.closeTimeoutMs ?? 5_000
    this.drainTimeoutMs = options.drainTimeoutMs ?? 10_000
  }

  /** Config plus runtime state, without connecting or probing anything. */
  list(): McpServerView[] {
    const configs = this.options.listConfigs()
    return configs.map((config) => {
      const runtime = this.runtimes.get(config.serverId)
      const state = runtime?.state
        ?? (config.enabled ? 'disconnected' : 'disabled')
      return {
        serverId: config.serverId,
        configured: true,
        enabled: config.enabled,
        transport: config.transport,
        state,
        revision: config.revision,
        generation: runtime?.generation ?? 0,
        toolCount: runtime?.tools.size ?? 0,
        ...runtime?.configHash === undefined ? {} : { configHash: runtime.configHash },
        ...runtime?.connectedAt === undefined ? {} : { connectedAt: runtime.connectedAt },
        ...runtime?.closedAt === undefined ? {} : { closedAt: runtime.closedAt },
        ...runtime?.lastError === undefined ? {} : { lastError: runtime.lastError },
      }
    })
  }

  /**
   * Invalidate one server's live generation after its configuration changed.
   * The old transport is closed without waiting; every previously issued tool
   * handle becomes stale because the generation counter advances.
   */
  async retire(serverId: string, reason = 'configuration changed'): Promise<void> {
    const runtime = this.runtimes.get(serverId)
    if (runtime === undefined) return
    await this.enqueue(runtime, async () => {
      const hadConnection = runtime.state === 'connected' || runtime.state === 'degraded' || runtime.state === 'connecting'
      this.detach(runtime, 'MCP_STALE_HANDLE', reason)
      if (hadConnection) {
        runtime.generation += 1
        runtime.state = 'disconnected'
        this.options.log?.({ event: 'mcp.state.changed', serverId, to: 'disconnected', reason, configHash: runtime.configHash })
      }
    })
  }

  /**
   * Connect one server. Idempotent for the same `configHash`: a repeat while
   * connected returns the current generation, a repeat while connecting joins
   * the in-flight attempt, and neither starts a second process.
   */
  async connect(
    serverId: string,
    options: { readonly configHash?: string; readonly clientRequestId: string },
  ): Promise<McpConnectResult> {
    const config = this.requireConfig(serverId)
    if (!config.enabled) throw new McpLifecycleError('MCP_DISABLED', `MCP server "${serverId}" is disabled`)
    const configHash = mcpConfigHash(config)
    if (options.configHash !== undefined && options.configHash !== configHash) {
      throw new McpLifecycleError(
        'MCP_CONFIG_CONFLICT',
        `MCP server "${serverId}" changed since it was read; reload the server list before connecting`,
      )
    }
    const runtime = this.runtimeFor(serverId)
    if (runtime.connecting !== undefined && runtime.connecting.key === configHash) return runtime.connecting.promise
    if (runtime.state === 'connected' && runtime.configHash === configHash) {
      return {
        state: 'connected',
        generation: runtime.generation,
        configHash,
        tools: this.toolViews(serverId, runtime),
        ...runtime.serverInfo === undefined ? {} : { serverInfo: runtime.serverInfo },
        ...runtime.protocolVersion === undefined ? {} : { protocolVersion: runtime.protocolVersion },
      }
    }
    if (runtime.state === 'connecting' && runtime.configHash === configHash) {
      throw new McpLifecycleError('MCP_UNAVAILABLE', `MCP server "${serverId}" is already connecting`)
    }
    const promise = this.enqueue(runtime, async () => this.open(serverId, config, configHash, options.clientRequestId))
    runtime.connecting = { key: configHash, promise }
    try {
      return await promise
    } finally {
      if (runtime.connecting?.promise === promise) delete runtime.connecting
    }
  }

  /** List the current generation's tools; a closed or failed server has no listing. */
  async listTools(serverId: string): Promise<McpToolListResult> {
    const runtime = this.runtimes.get(serverId)
    if (runtime === undefined || runtime.state !== 'connected') {
      throw new McpLifecycleError(
        runtime?.state === 'degraded' ? 'MCP_DEGRADED' : 'MCP_NOT_CONNECTED',
        `MCP server "${serverId}" is not connected`,
      )
    }
    return { generation: runtime.generation, tools: this.toolViews(serverId, runtime) }
  }

  /**
   * Call one tool under the current generation. A repeated `clientRequestId`
   * replays the recorded outcome instead of executing again, and a non-read-only
   * tool requires `confirmed: true` before anything is sent.
   */
  async callTool(
    serverId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    options: {
      readonly clientRequestId: string
      readonly timeoutMs?: number
      readonly confirmed?: boolean
      readonly generation?: number
    },
  ): Promise<McpCallResult> {
    const runtime = this.runtimes.get(serverId)
    if (runtime === undefined || runtime.state !== 'connected') {
      throw new McpLifecycleError(
        runtime?.state === 'degraded' ? 'MCP_DEGRADED' : 'MCP_NOT_CONNECTED',
        `MCP server "${serverId}" is not connected`,
      )
    }
    if (options.generation !== undefined && options.generation !== runtime.generation) {
      throw new McpLifecycleError(
        'MCP_STALE_HANDLE',
        `MCP tool handle for "${serverId}" belongs to generation ${String(options.generation)}; the live generation is ${String(runtime.generation)}`,
      )
    }
    const tool = runtime.tools.get(toolName)
    if (tool === undefined) {
      throw new McpLifecycleError('MCP_TOOL_NOT_FOUND', `MCP server "${serverId}" exposes no tool "${toolName}"`)
    }
    const qualifiedName = `${serverId}/${toolName}`
    const fingerprint = stableJson({ tool: toolName, args })
    const remembered = runtime.outcomes.get(options.clientRequestId)
    if (remembered !== undefined) {
      if (remembered.fingerprint !== fingerprint) {
        throw new McpLifecycleError(
          'MCP_IDEMPOTENCY_CONFLICT',
          `clientRequestId "${options.clientRequestId}" was already used for a different MCP call`,
        )
      }
      return { ...remembered.result, idempotentReplay: true }
    }
    if (!tool.readOnlyHint && options.confirmed !== true) {
      this.options.log?.({
        event: 'mcp.call.denied',
        serverId,
        toolName,
        code: 'MCP_APPROVAL_REQUIRED',
        clientRequestId: options.clientRequestId,
      })
      throw new McpLifecycleError(
        'MCP_APPROVAL_REQUIRED',
        `MCP tool "${qualifiedName}" can have side effects; confirm it explicitly before calling`,
      )
    }

    const transport = runtime.transport
    if (transport === undefined) throw new McpLifecycleError('MCP_NOT_CONNECTED', `MCP server "${serverId}" has no live transport`)
    const key = `${String(runtime.generation)}:${options.clientRequestId}`
    const pending = runtime.pendingCalls.get(key)
    if (pending !== undefined) {
      if (pending.fingerprint !== fingerprint) {
        throw new McpLifecycleError(
          'MCP_IDEMPOTENCY_CONFLICT',
          `clientRequestId "${options.clientRequestId}" was already used for a different MCP call`,
        )
      }
      return { ...await pending.promise, idempotentReplay: true }
    }

    // Reserve before dispatch so overlapping attempts cannot both perform the side effect.
    const completion = Promise.withResolvers<McpCallResult>()
    runtime.pendingCalls.set(key, { fingerprint, promise: completion.promise })
    void this.dispatchCall(runtime, transport, serverId, tool, args, fingerprint, options)
      .then(completion.resolve, completion.reject)
    try {
      return await completion.promise
    } finally {
      runtime.pendingCalls.delete(key)
    }
  }

  private async dispatchCall(
    runtime: ServerRuntime,
    transport: McpTransport,
    serverId: string,
    tool: McpToolDescriptor,
    args: Readonly<Record<string, unknown>>,
    fingerprint: string,
    options: { readonly clientRequestId: string; readonly timeoutMs?: number },
  ): Promise<McpCallResult> {
    const toolName = tool.name
    const qualifiedName = `${serverId}/${toolName}`
    const callId = randomUUID()
    const startedAt = Date.now()
    const timeoutMs = options.timeoutMs ?? this.callTimeoutMs
    let settle: (status: 'settled' | 'unknown') => void = () => undefined
    const settled = new Promise<'settled' | 'unknown'>((resolve) => {
      settle = resolve
    })
    const record: InFlightCall = {
      toolName,
      settled,
      finish: (status) => { settle(status) },
      declaredUnknown: false,
    }
    runtime.inFlight.set(callId, record)
    this.options.log?.({ event: 'mcp.call.started', serverId, toolName, callId, readOnly: tool.readOnlyHint, generation: runtime.generation })

    let result: McpCallResult
    let transportLost = false
    try {
      const raw = await transport.request('tools/call', { name: tool.name, arguments: args }, timeoutMs)
      const response = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
      const contentText = textOfContent(response.content)
      const isError = response.isError === true
      result = {
        callId,
        serverId,
        toolName: tool.name,
        qualifiedName,
        status: isError ? 'failed' : 'succeeded',
        ...response.structuredContent === undefined ? {} : { structuredContent: response.structuredContent },
        ...contentText === undefined ? {} : { contentText },
        ...isError ? { errorCode: 'MCP_TOOL_ERROR', errorMessage: contentText ?? 'MCP tool reported an error' } : {},
        durationMs: Date.now() - startedAt,
        generation: runtime.generation,
        readOnly: tool.readOnlyHint,
        idempotentReplay: false,
      }
    } catch (error: unknown) {
      // A timeout leaves the server alive (a slow call is not a dead transport); a dead
      // process or broken framing means this generation can no longer be trusted.
      transportLost = error instanceof McpTransportError
        && (error.code === 'MCP_PROCESS_EXITED' || error.code === 'MCP_PROTOCOL_ERROR')
      result = this.failureResult(error, {
        callId, serverId, toolName: tool.name, qualifiedName,
        durationMs: Date.now() - startedAt, generation: runtime.generation, readOnly: tool.readOnlyHint,
      })
    } finally {
      runtime.inFlight.delete(callId)
      settle('settled')
    }
    if (record.declaredUnknown) {
      // Disconnect already told the caller this outcome is unknowable; a late reply must not rewrite it.
      result = {
        ...result,
        status: 'unknown',
        errorCode: 'MCP_CALL_UNKNOWN',
        errorMessage: 'the server was disconnected before this call settled; its side effect cannot be confirmed',
      }
    }
    if (runtime.state === 'connected' && transportLost) {
      runtime.state = 'degraded'
      this.options.log?.({ event: 'mcp.state.changed', serverId, from: 'connected', to: 'degraded', code: result.errorCode })
    }
    this.remember(runtime, options.clientRequestId, { fingerprint, result })
    this.options.log?.({
      event: 'mcp.call.finished',
      serverId,
      toolName,
      callId,
      status: result.status,
      durationMs: result.durationMs,
      readOnly: result.readOnly,
    })
    return result
  }

  /**
   * Disconnect one server: refuse new calls immediately, wait up to the drain
   * budget for in-flight calls, and report the ones still outstanding as
   * `unknown` — never as cancelled side effects.
   */
  async disconnect(serverId: string, options?: { readonly reason?: string }): Promise<McpDisconnectResult> {
    const runtime = this.runtimes.get(serverId)
    if (runtime === undefined) {
      throw new McpLifecycleError('MCP_NOT_CONNECTED', `MCP server "${serverId}" has no live connection`)
    }
    return this.enqueue(runtime, async () => {
      const generation = runtime.generation
      const transport = runtime.transport
      runtime.state = 'disconnected'
      runtime.closedAt = new Date().toISOString()
      runtime.transport = undefined
      runtime.tools = new Map()
      this.options.log?.({
        event: 'mcp.state.changed',
        serverId,
        to: 'disconnected',
        reason: options?.reason ?? 'disconnect',
        configHash: runtime.configHash,
      })
      const stoppedCalls = await this.drain(runtime)
      const close = transport === undefined ? { closeConfirmed: true } : await transport.close(this.closeTimeoutMs)
      runtime.closeResult = close
      runtime.generation = generation + 1
      if (!close.closeConfirmed) {
        runtime.lastError = { code: 'MCP_UNAVAILABLE', message: close.cleanupError ?? 'connection cleanup is unconfirmed' }
      }
      return {
        state: 'disconnected',
        generation: runtime.generation,
        stoppedCalls,
        closeConfirmed: close.closeConfirmed,
        ...close.cleanupError === undefined ? {} : { cleanupError: close.cleanupError },
      }
    })
  }

  /** Diagnostics for one configured server. */
  diagnostics(serverId: string): McpServerDiagnostics {
    const config = this.requireConfig(serverId)
    const runtime = this.runtimes.get(serverId)
    const rawTransport = runtime?.transport?.diagnostics()
    return {
      serverId,
      state: runtime?.state ?? (config.enabled ? 'disconnected' : 'disabled'),
      generation: runtime?.generation ?? 0,
      toolCount: runtime?.tools.size ?? 0,
      ...runtime?.configHash === undefined ? {} : { configHash: runtime.configHash },
      ...runtime?.lastError === undefined ? {} : { lastError: runtime.lastError },
      ...rawTransport === undefined || rawTransport === ''
        ? {}
        : { transportDiagnostics: this.redact(runtime?.secrets ?? [], rawTransport) },
      ...runtime?.closeResult === undefined ? {} : { closeResult: runtime.closeResult },
    }
  }

  /** Disconnect every live server; used on Host shutdown. */
  async closeAll(): Promise<void> {
    for (const [serverId, runtime] of this.runtimes) {
      if (runtime.transport === undefined && runtime.state !== 'connecting') continue
      try {
        await this.disconnect(serverId, { reason: 'host shutdown' })
      } catch {
        // Shutdown continues: an already-closed server has nothing left to release.
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private async open(
    serverId: string,
    config: McpConnectorConfig,
    configHash: string,
    clientRequestId: string,
  ): Promise<McpConnectResult> {
    const runtime = this.runtimeFor(serverId)
    if (runtime.state === 'connected' && runtime.configHash === configHash) {
      return {
        state: 'connected',
        generation: runtime.generation,
        configHash,
        tools: this.toolViews(serverId, runtime),
      }
    }
    if (runtime.transport !== undefined) {
      // A different generation (config change or explicit reconnect) retires the old one first.
      const previous = runtime.transport
      runtime.transport = undefined
      runtime.tools = new Map()
      await previous.close(this.closeTimeoutMs)
    }
    const secrets: string[] = []
    const env: Record<string, string> = { ...(config.env ?? {}) }
    const headers: Record<string, string> = { ...(config.headers ?? {}) }
    try {
      for (const [name, key] of Object.entries(config.envRefs ?? {})) {
        const value = await this.resolveSecret(key, serverId)
        secrets.push(value)
        env[name] = value
      }
      for (const [name, key] of Object.entries(config.headerRefs ?? {})) {
        const value = await this.resolveSecret(key, serverId)
        secrets.push(value)
        headers[name] = value
      }
    } catch (error: unknown) {
      // A missing reference is a configuration failure, not a running connection.
      const native = error instanceof McpLifecycleError
        ? error
        : new McpLifecycleError('MCP_CREDENTIAL_MISSING', error instanceof Error ? error.message : String(error))
      runtime.state = 'error'
      runtime.configHash = configHash
      runtime.lastError = { code: native.code, message: native.message }
      this.options.log?.({ event: 'mcp.state.changed', serverId, from: 'connecting', to: 'error', errorCode: native.code })
      throw native
    }
    const from: McpConnectionState = runtime.state
    runtime.state = 'connecting'
    runtime.configHash = configHash
    runtime.secrets = secrets
    delete runtime.lastError
    this.options.log?.({ event: 'mcp.state.changed', serverId, from, to: 'connecting', configHash, clientRequestId })

    if (config.transport === 'stdio' && (config.command ?? '') === '') {
      runtime.state = 'error'
      runtime.lastError = { code: 'MCP_CONFIG_INVALID', message: 'stdio transport requires a command' }
      throw new McpLifecycleError('MCP_CONFIG_INVALID', `MCP server "${serverId}" has no command for stdio transport`)
    }
    if (config.transport === 'streamable-http' && (config.url ?? '') === '') {
      runtime.state = 'error'
      runtime.lastError = { code: 'MCP_CONFIG_INVALID', message: 'streamable-http transport requires a url' }
      throw new McpLifecycleError('MCP_CONFIG_INVALID', `MCP server "${serverId}" has no url for streamable-http transport`)
    }

    const transport = config.transport === 'stdio'
      ? createStdioTransport({
          command: config.command ?? '',
          args: config.args ?? [],
          ...config.cwd === undefined || config.cwd === '' ? {} : { cwd: config.cwd },
          env,
        })
      : createHttpTransport({ url: config.url ?? '', headers })
    try {
      const handshake = await transport.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'tzs-desktop-host', version: '1' },
      }, this.startupTimeoutMs)
      const info = typeof handshake === 'object' && handshake !== null ? handshake as Record<string, unknown> : {}
      await transport.notify('notifications/initialized')
      const tools = await this.listAllTools(transport)
      runtime.transport = transport
      runtime.tools = tools
      runtime.generation += 1
      runtime.state = 'connected'
      runtime.connectedAt = new Date().toISOString()
      delete runtime.closedAt
      const serverInfo = typeof info.serverInfo === 'object' && info.serverInfo !== null
        ? info.serverInfo as Record<string, unknown>
        : undefined
      runtime.serverInfo = serverInfo === undefined
        ? undefined
        : {
            ...typeof serverInfo.name === 'string' ? { name: serverInfo.name } : {},
            ...typeof serverInfo.version === 'string' ? { version: serverInfo.version } : {},
          }
      runtime.protocolVersion = typeof info.protocolVersion === 'string' ? info.protocolVersion : undefined
      this.options.log?.({
        event: 'mcp.state.changed',
        serverId,
        from: 'connecting',
        to: 'connected',
        configHash,
        toolCount: tools.size,
      })
      return {
        state: 'connected',
        generation: runtime.generation,
        configHash,
        tools: this.toolViews(serverId, runtime),
        ...runtime.serverInfo === undefined ? {} : { serverInfo: runtime.serverInfo },
        ...runtime.protocolVersion === undefined ? {} : { protocolVersion: runtime.protocolVersion },
      }
    } catch (error: unknown) {
      const close = await transport.close(this.closeTimeoutMs)
      runtime.closeResult = close
      runtime.state = 'error'
      runtime.configHash = configHash
      if (error instanceof McpLifecycleError) {
        runtime.lastError = { code: error.code, message: error.message }
        this.options.log?.({ event: 'mcp.state.changed', serverId, from: 'connecting', to: 'error', configHash, errorCode: error.code })
        throw error
      }
      const diagnostic = this.redact(secrets, transport.diagnostics())
      const message = this.redact(secrets, error instanceof Error ? error.message : String(error))
      runtime.lastError = { code: 'MCP_UNAVAILABLE', message }
      this.options.log?.({
        event: 'mcp.state.changed',
        serverId,
        from: 'connecting',
        to: 'error',
        configHash,
        errorCode: 'MCP_UNAVAILABLE',
        ...diagnostic === '' ? {} : { diagnostic },
      })
      throw new McpLifecycleError('MCP_UNAVAILABLE', `MCP server "${serverId}" failed to start: ${message}`)
    }
  }

  private async listAllTools(transport: McpTransport): Promise<ReadonlyMap<string, McpToolDescriptor>> {
    const tools = new Map<string, McpToolDescriptor>()
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const raw = await transport.request('tools/list', cursor === undefined ? {} : { cursor }, this.startupTimeoutMs)
      const body = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
      const items = Array.isArray(body.tools) ? body.tools : []
      for (const item of items) {
        const tool = readTool(item)
        if (tool === undefined) continue
        if (tools.has(tool.name)) {
          throw new McpLifecycleError('MCP_TOOL_CONFLICT', `MCP server exposes duplicate tool name "${tool.name}"`)
        }
        tools.set(tool.name, tool)
      }
      cursor = typeof body.nextCursor === 'string' && body.nextCursor !== '' ? body.nextCursor : undefined
      if (cursor === undefined) break
    }
    return tools
  }

  private failureResult(
    error: unknown,
    base: {
      callId: string
      serverId: string
      toolName: string
      qualifiedName: string
      durationMs: number
      generation: number
      readOnly: boolean
    },
  ): McpCallResult {
    const timedOut = error instanceof McpTransportError && error.code === 'MCP_CALL_TIMEOUT'
    const message = error instanceof Error ? error.message : String(error)
    // A timeout on a tool that may have side effects is indeterminate, never "cancelled".
    const status = timedOut && !base.readOnly ? 'unknown' : 'failed'
    return {
      callId: base.callId,
      serverId: base.serverId,
      toolName: base.toolName,
      qualifiedName: base.qualifiedName,
      status,
      errorCode: timedOut ? 'MCP_CALL_TIMEOUT' : 'MCP_CALL_FAILED',
      errorMessage: message,
      durationMs: base.durationMs,
      generation: base.generation,
      readOnly: base.readOnly,
      idempotentReplay: false,
    }
  }

  private async drain(runtime: ServerRuntime): Promise<McpStoppedCall[]> {
    const entries = [...runtime.inFlight.entries()]
    if (entries.length === 0) return []
    const timeout = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.drainTimeoutMs)
      timer.unref()
    })
    await Promise.race([Promise.allSettled(entries.map(([, call]) => call.settled)), timeout])
    const stopped: McpStoppedCall[] = []
    for (const [callId, call] of entries) {
      if (runtime.inFlight.get(callId) !== call) continue
      call.declaredUnknown = true
      call.finish('unknown')
      stopped.push({ callId, toolName: call.toolName, status: 'unknown' })
    }
    return stopped
  }

  private detach(runtime: ServerRuntime, code: McpLifecycleErrorCode, reason: string): void {
    const transport = runtime.transport
    runtime.transport = undefined
    runtime.tools = new Map()
    runtime.lastError = { code, message: reason }
    if (transport !== undefined) void transport.close(this.closeTimeoutMs)
  }

  private remember(runtime: ServerRuntime, clientRequestId: string, record: CallOutcomeRecord): void {
    runtime.outcomes.set(clientRequestId, record)
    while (runtime.outcomes.size > MAX_REMEMBERED_OUTCOMES) {
      const oldest = runtime.outcomes.keys().next()
      if (oldest.done === true) break
      runtime.outcomes.delete(oldest.value)
    }
  }

  private toolViews(serverId: string, runtime: ServerRuntime): McpToolView[] {
    return [...runtime.tools.values()].map((tool) => ({
      qualifiedName: `${serverId}/${tool.name}`,
      name: tool.name,
      ...tool.description === undefined ? {} : { description: tool.description },
      ...tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema },
      readOnly: tool.readOnlyHint,
      idempotentHint: tool.idempotentHint,
    }))
  }

  private runtimeFor(serverId: string): ServerRuntime {
    let runtime = this.runtimes.get(serverId)
    if (runtime === undefined) {
      runtime = {
        state: 'disconnected',
        generation: 0,
        tools: new Map(),
        secrets: [],
        inFlight: new Map(),
        pendingCalls: new Map(),
        outcomes: new Map(),
        operations: Promise.resolve(),
      }
      this.runtimes.set(serverId, runtime)
    }
    return runtime
  }

  private requireConfig(serverId: string): McpConnectorConfig {
    const config = this.options.listConfigs().find((item) => item.serverId === serverId)
    if (config === undefined) {
      throw new McpLifecycleError('MCP_NOT_CONFIGURED', `MCP server "${serverId}" is not configured on this host`)
    }
    return config
  }

  private async resolveSecret(key: string, serverId: string): Promise<string> {
    const value = await this.options.resolveSecret?.(key)
    if (value === undefined || value === '') {
      throw new McpLifecycleError(
        'MCP_CREDENTIAL_MISSING',
        `MCP server "${serverId}" references credential "${key}", which this host cannot resolve`,
      )
    }
    return value
  }

  private enqueue<T>(runtime: ServerRuntime, op: () => Promise<T>): Promise<T> {
    const run = runtime.operations.then(op)
    runtime.operations = run.then(() => undefined, () => undefined)
    return run
  }

  private redact(secrets: readonly string[], text: string): string {
    let clean = text
    for (const secret of secrets) {
      if (secret.length > 0 && clean.includes(secret)) clean = clean.replaceAll(secret, '[REDACTED]')
    }
    return clean.length > MAX_DIAGNOSTIC_CHARS ? `${clean.slice(0, MAX_DIAGNOSTIC_CHARS)}…` : clean
  }
}
