/**
 * Failure-isolated MCP client manager (`00-specification.md` Line 8, §5.1, §11.4, §13 T5).
 *
 * Connects configured MCP presets via a pluggable {@link McpTransportConnector} using
 * `Promise.allSettled`, records degraded health entries in {@link HealthBoard} whenever a
 * single MCP server fails to connect or disconnects, strips all credential material from
 * diagnostics, and guarantees that one failing server never blocks healthy integrations.
 * @module @tzs/mcp-presets/manager
 */

import { sanitizeHealthDetail, type HealthBoard } from '@tzs/core'
import {
  lookupCredentialSecret,
  resolveMcpServerConfig,
  type McpCredentialLookup,
  type McpCredentialLookupFn,
  type McpPresetEntry,
  type ResolvedMcpServerConfig,
} from './catalog.ts'

/** Active MCP server connection returned by {@link McpTransportConnector.connect}. */
export interface McpConnection {
  /** Execute a tool on the connected MCP server. */
  callTool(toolName: string, args: Readonly<Record<string, unknown>>): Promise<unknown>
  /** Close the underlying transport cleanly. */
  disconnect(): Promise<void> | void
  /**
   * Optional hook for transports that emit unexpected disconnection events.
   * May return an unsubscribe callback invoked during {@link McpClientManager.disconnectAll}.
   */
  onDisconnect?(listener: (reason?: string) => void): (() => void) | void
}

/** Pluggable transport connector responsible for opening MCP connections. */
export interface McpTransportConnector {
  connect(serverName: string, config: ResolvedMcpServerConfig): Promise<McpConnection>
}

/** Configuration options for {@link McpClientManager}. */
export interface McpClientManagerOptions {
  /** Transport connector used to establish MCP server sessions. */
  readonly connector: McpTransportConnector
  /** Optional {@link HealthBoard} where per-server health (`mcp:<id>`) is recorded. */
  readonly healthBoard?: HealthBoard
}

/** Per-server connection outcome produced by {@link McpClientManager.connectAll}. */
export interface McpServerConnectOutcome {
  readonly presetId: string
  readonly serverName: string
  readonly connected: boolean
  readonly error?: string
}

/** Aggregate result returned by {@link McpClientManager.connectAll}. */
export interface McpConnectBatchResult {
  readonly total: number
  readonly connected: readonly string[]
  readonly failed: readonly McpServerConnectOutcome[]
  readonly outcomes: readonly McpServerConnectOutcome[]
}

interface ActiveConnectionEntry {
  readonly presetId: string
  readonly serverName: string
  readonly connection: McpConnection
  readonly unsubscribeDisconnect?: () => void
  readonly trackedSecrets: ReadonlySet<string>
}

function scrubMcpDetail(raw: string, trackedSecrets: ReadonlySet<string>): string {
  let clean = raw
  for (const secret of trackedSecrets) {
    if (secret.length > 0 && clean.includes(secret)) {
      clean = clean.replaceAll(secret, '[REDACTED]')
    }
  }
  const sanitized = sanitizeHealthDetail(clean)
  return sanitized === '' ? 'MCP server error' : sanitized
}

function formatErrorMessage(error: unknown, trackedSecrets: ReadonlySet<string>): string {
  const raw = error instanceof Error ? error.message : String(error)
  return scrubMcpDetail(raw, trackedSecrets)
}

/**
 * Manages live MCP server connections with strict per-server failure isolation (`§5.1`, `§11.4`, `§13 T5`).
 *
 * A failure while resolving credentials, connecting a transport, or receiving an unexpected
 * disconnect records a sanitized English `'degraded'` entry on `HealthBoard` under `mcp:<id>`
 * and never prevents healthy MCP servers from connecting or serving tool calls.
 */
export class McpClientManager {
  private readonly connector: McpTransportConnector
  private readonly healthBoard: HealthBoard | undefined
  private readonly connections = new Map<string, ActiveConnectionEntry>()

  /**
   * @param connectorOrOptions - Either a {@link McpTransportConnector} or {@link McpClientManagerOptions}.
   * @param healthBoard - Optional {@link HealthBoard} when passing a connector directly.
   */
  constructor(
    connectorOrOptions: McpTransportConnector | McpClientManagerOptions,
    healthBoard?: HealthBoard,
  ) {
    if ('connect' in connectorOrOptions) {
      this.connector = connectorOrOptions
      this.healthBoard = healthBoard
    } else {
      this.connector = connectorOrOptions.connector
      this.healthBoard = connectorOrOptions.healthBoard ?? healthBoard
    }
  }

  /**
   * Connect all configured servers across the supplied presets via `Promise.allSettled`.
   *
   * Never rejects when individual presets fail; every failed server is reported as `'degraded'`
   * on the configured {@link HealthBoard} (`mcp:<presetId>`) with sanitized English detail.
   *
   * @param presets - MCP presets to connect.
   * @param credentialsLookup - {@link LocalCredentialsShim} or lookup callback for `${credentials:<NAME>}`.
   * @returns Batch outcome listing connected servers and isolated per-server failures.
   */
  async connectAll(
    presets: readonly McpPresetEntry[],
    credentialsLookup: McpCredentialLookup,
  ): Promise<McpConnectBatchResult> {
    const tasks: Array<() => Promise<McpServerConnectOutcome>> = []

    for (const preset of presets) {
      const serverNames = Object.keys(preset.servers).sort()
      if (!preset.hasMcpConfig || serverNames.length === 0) {
        tasks.push(async () => {
          const detail = `MCP preset "${preset.id}" has no standalone server configuration`
          this.healthBoard?.report(`mcp:${preset.id}`, 'degraded', detail)
          return {
            presetId: preset.id,
            serverName: preset.id,
            connected: false,
            error: detail,
          }
        })
        continue
      }

      for (const serverName of serverNames) {
        tasks.push(() => this.connectSingleServer(preset, serverName, credentialsLookup))
      }
    }

    const settled = await Promise.allSettled(tasks.map(task => task()))
    const outcomes: McpServerConnectOutcome[] = []
    const connected: string[] = []
    const failed: McpServerConnectOutcome[] = []

    for (let i = 0; i < settled.length; i += 1) {
      const entry = settled[i]
      if (entry === undefined) continue
      if (entry.status === 'fulfilled') {
        outcomes.push(entry.value)
        if (entry.value.connected) {
          connected.push(entry.value.serverName)
        } else {
          failed.push(entry.value)
        }
      } else {
        const message = formatErrorMessage(entry.reason, new Set())
        const fallback: McpServerConnectOutcome = {
          presetId: 'unknown',
          serverName: 'unknown',
          connected: false,
          error: message,
        }
        outcomes.push(fallback)
        failed.push(fallback)
      }
    }

    return {
      total: outcomes.length,
      connected,
      failed,
      outcomes,
    }
  }

  /**
   * Invoke a tool on an active connected MCP server.
   * @param serverName - Connected MCP server name.
   * @param toolName - Tool identifier exposed by the MCP server.
   * @param args - Tool argument object.
   * @returns Tool response payload from the MCP server.
   * @throws Error when the server is not connected or the tool invocation fails (sanitized).
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Readonly<Record<string, unknown>> = {},
  ): Promise<unknown> {
    const trimmedServer = serverName.trim()
    const trimmedTool = toolName.trim()
    if (trimmedServer === '') {
      throw new Error('MCP server name must not be empty')
    }
    if (trimmedTool === '') {
      throw new Error('MCP tool name must not be empty')
    }
    const active = this.connections.get(trimmedServer)
    if (active === undefined) {
      throw new Error(`MCP server "${trimmedServer}" is not connected`)
    }
    try {
      return await active.connection.callTool(trimmedTool, args)
    } catch (error: unknown) {
      const sanitized = formatErrorMessage(error, active.trackedSecrets)
      throw new Error(
        `MCP tool "${trimmedTool}" failed on server "${trimmedServer}": ${sanitized}`,
      )
    }
  }

  /**
   * Record an unexpected disconnection for an active MCP server, remove it from active state,
   * and report `'degraded'` on the {@link HealthBoard} without affecting other servers.
   * @param serverName - Disconnected MCP server name.
   * @param reason - Optional English disconnect reason (automatically scrubbed).
   */
  reportDisconnect(serverName: string, reason?: string): void {
    const active = this.connections.get(serverName)
    if (active === undefined) return
    this.connections.delete(serverName)
    active.unsubscribeDisconnect?.()
    const baseDetail =
      reason !== undefined && reason.trim() !== ''
        ? `MCP server "${serverName}" disconnected: ${reason}`
        : `MCP server "${serverName}" disconnected unexpectedly`
    const detail = scrubMcpDetail(baseDetail, active.trackedSecrets)
    this.healthBoard?.report(`mcp:${active.presetId}`, 'degraded', detail)
  }

  /**
   * Check whether a named MCP server currently has an active connection.
   * @param serverName - MCP server name.
   * @returns `true` if connected, `false` otherwise.
   */
  isConnected(serverName: string): boolean {
    return this.connections.has(serverName.trim())
  }

  /**
   * List all currently connected MCP server names in deterministic lexical order.
   * @returns Sorted array of active server names.
   */
  listConnectedServers(): readonly string[] {
    return [...this.connections.keys()].sort()
  }

  /**
   * Disconnect every active MCP connection cleanly and release all tracked references.
   *
   * Uses `Promise.allSettled` so a single teardown failure never leaks or blocks closing
   * remaining connections.
   */
  async disconnectAll(): Promise<void> {
    const snapshot = [...this.connections.values()]
    this.connections.clear()

    for (const entry of snapshot) {
      entry.unsubscribeDisconnect?.()
    }

    const settled = await Promise.allSettled(
      snapshot.map(async entry => {
        await entry.connection.disconnect()
      }),
    )

    for (let i = 0; i < settled.length; i += 1) {
      const result = settled[i]
      const entry = snapshot[i]
      if (result?.status === 'rejected' && entry !== undefined) {
        const sanitized = formatErrorMessage(result.reason, entry.trackedSecrets)
        this.healthBoard?.report(
          `mcp:${entry.presetId}`,
          'degraded',
          `Failed to disconnect MCP server "${entry.serverName}": ${sanitized}`,
        )
      }
    }
  }

  private async connectSingleServer(
    preset: McpPresetEntry,
    serverName: string,
    credentialsLookup: McpCredentialLookup,
  ): Promise<McpServerConnectOutcome> {
    const trackedSecrets = new Set<string>()
    const trackingLookup: McpCredentialLookupFn = async key => {
      const value = await lookupCredentialSecret(credentialsLookup, key)
      if (value !== undefined && value !== '') {
        trackedSecrets.add(value)
      }
      return value
    }

    try {
      const resolvedConfig = await resolveMcpServerConfig(preset, trackingLookup, serverName)
      const connection = await this.connector.connect(serverName, resolvedConfig)

      const existing = this.connections.get(serverName)
      if (existing !== undefined) {
        this.connections.delete(serverName)
        existing.unsubscribeDisconnect?.()
        await Promise.allSettled([Promise.resolve(existing.connection.disconnect())])
      }

      const maybeUnsub = connection.onDisconnect?.(reason => {
        if (this.connections.get(serverName)?.connection === connection) {
          this.reportDisconnect(serverName, reason)
        }
      })

      const entry: ActiveConnectionEntry = {
        presetId: preset.id,
        serverName,
        connection,
        ...(typeof maybeUnsub === 'function' ? { unsubscribeDisconnect: maybeUnsub } : {}),
        trackedSecrets,
      }
      this.connections.set(serverName, entry)
      this.healthBoard?.report(`mcp:${preset.id}`, 'ok', `Connected MCP server "${serverName}"`)

      return {
        presetId: preset.id,
        serverName,
        connected: true,
      }
    } catch (error: unknown) {
      const sanitized = formatErrorMessage(error, trackedSecrets)
      const detail = `Failed to connect MCP server "${serverName}": ${sanitized}`
      this.healthBoard?.report(`mcp:${preset.id}`, 'degraded', detail)
      return {
        presetId: preset.id,
        serverName,
        connected: false,
        error: detail,
      }
    }
  }
}
