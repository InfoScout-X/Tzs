/**
 * Bridge between `@tzs/mcp-presets` (142 catalog presets + credential resolution) and
 * `@tzs/mcp-client` / `@tzs/mcp-manager` transport configuration (`00-specification-v3.md` §2.1 #10).
 *
 * Resolves `${credentials:<NAME>}` placeholders cleanly, collects resolved secret values for
 * downstream redaction, reports failure-isolated `'degraded'` entries on {@link HealthBoard},
 * and produces server-qualified configurations compatible with `McpClientHost.validate()`.
 * @module @tzs/mcp-presets/bridge
 */

import { sanitizeHealthDetail, type HealthBoard } from '@tzs/core'
import {
  extractCredentialReferences,
  lookupCredentialSecret,
  resolveMcpServerConfig,
  type McpCredentialLookup,
  type McpPresetEntry,
} from './catalog.ts'

/** Sanitized `@tzs/mcp-client`-compatible stdio server input configuration. */
export interface McpClientStdioBridgeConfig {
  readonly transport: 'stdio'
  readonly serverName: string
  readonly command: string
  readonly args?: string[]
  readonly env?: Record<string, string>
  readonly cwd?: string
  readonly toolCallTimeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly expandTemplates?: boolean
  readonly failOnStartupError?: boolean
  readonly toolLoading?: 'eager' | 'on-demand'
}

/** Sanitized `@tzs/mcp-client`-compatible Streamable HTTP server input configuration. */
export interface McpClientHttpBridgeConfig {
  readonly transport: 'streamable-http'
  readonly serverName: string
  readonly url: string
  readonly headers?: Record<string, string>
  readonly toolCallTimeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly closeTimeoutMs?: number
  readonly expandTemplates?: boolean
  readonly failOnStartupError?: boolean
  readonly toolLoading?: 'eager' | 'on-demand'
}

/** Discriminated configuration input accepted by `@tzs/mcp-client`'s `McpClientHost`. */
export type McpClientBridgeConfig = McpClientStdioBridgeConfig | McpClientHttpBridgeConfig

/** Options controlling {@link presetToMcpClientConfig}. */
export interface PresetBridgeOptions {
  /** Override public MCP server namespace (defaults to sanitized `serverName` or `preset.id`). */
  readonly publicServerName?: string
  /** Working directory for stdio MCP server child processes. */
  readonly cwd?: string
  /** Tool loading strategy (`'eager'` registers immediately on `ctx.tools`). */
  readonly toolLoading?: 'eager' | 'on-demand'
  /** Fail host activation when initial startup fails (defaults to `false` for fault isolation). */
  readonly failOnStartupError?: boolean
  /** Individual MCP tool-call timeout in ms. */
  readonly toolCallTimeoutMs?: number
  /** Connection + initial tool sync budget in ms. */
  readonly startupTimeoutMs?: number
  /** Optional HealthBoard to record `'degraded'` under `mcp:<preset.id>` when resolution fails. */
  readonly healthBoard?: HealthBoard
}

/** Result returned by {@link presetToMcpClientConfig}. */
export interface PresetBridgeResult {
  readonly presetId: string
  readonly serverName: string
  readonly config: McpClientBridgeConfig
  /** Distinct resolved secret strings captured for redaction; never log directly. */
  readonly trackedSecrets: readonly string[]
}

/** Normalize a server name to `[A-Za-z0-9_-]{1,32}` required by `@tzs/mcp-client`. */
export function normalizeMcpServerName(rawName: string): string {
  const cleaned = rawName.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned.length === 0) return 'mcp-server'
  return cleaned.slice(0, 32)
}

/**
 * Convert an {@link McpPresetEntry} + local credentials lookup into a concrete
 * `@tzs/mcp-client` / `@tzs/mcp-manager` configuration input.
 */
export async function presetToMcpClientConfig(
  preset: McpPresetEntry,
  serverName: string | undefined,
  credentialsLookup: McpCredentialLookup,
  options: PresetBridgeOptions = {},
): Promise<PresetBridgeResult> {
  const trackedSecrets = new Set<string>()
  const candidateKeys = new Set<string>(preset.requiredCredentials)

  try {
    const resolved = await resolveMcpServerConfig(preset, credentialsLookup, serverName)
    const rawServer = preset.servers[resolved.serverName]
    if (rawServer !== undefined) {
      for (const key of extractCredentialReferences(rawServer)) {
        candidateKeys.add(key)
      }
    }
    for (const key of candidateKeys) {
      const direct = await lookupCredentialSecret(credentialsLookup, key)
      if (direct !== undefined && direct.length > 0) trackedSecrets.add(direct)
      const scoped = await lookupCredentialSecret(credentialsLookup, `${preset.id}:${key}`)
      if (scoped !== undefined && scoped.length > 0) trackedSecrets.add(scoped)
    }

    const publicServerName = normalizeMcpServerName(options.publicServerName ?? resolved.serverName)
    const shared = {
      serverName: publicServerName,
      expandTemplates: false,
      failOnStartupError: options.failOnStartupError ?? false,
      ...(options.toolLoading === undefined ? {} : { toolLoading: options.toolLoading }),
      ...(options.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: options.toolCallTimeoutMs }),
      ...(options.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: options.startupTimeoutMs }),
    }

    if (resolved.transport === 'stdio') {
      if (resolved.command === undefined || resolved.command.trim().length === 0) {
        throw new Error(`MCP preset "${preset.id}" stdio server "${resolved.serverName}" is missing command`)
      }
      return {
        presetId: preset.id,
        serverName: publicServerName,
        trackedSecrets: [...trackedSecrets],
        config: {
          ...shared,
          transport: 'stdio',
          command: resolved.command,
          args: [...(resolved.args ?? [])],
          env: { ...(resolved.env ?? {}) },
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        },
      }
    }

    if (resolved.url === undefined || resolved.url.trim().length === 0) {
      throw new Error(`MCP preset "${preset.id}" ${resolved.transport} server "${resolved.serverName}" is missing url`)
    }
    return {
      presetId: preset.id,
      serverName: publicServerName,
      trackedSecrets: [...trackedSecrets],
      config: {
        ...shared,
        transport: 'streamable-http',
        url: resolved.url,
        headers: { ...(resolved.headers ?? {}) },
      },
    }
  } catch (error: unknown) {
    let raw = error instanceof Error ? error.message : String(error)
    for (const secret of trackedSecrets) {
      if (secret.length > 0 && raw.includes(secret)) {
        raw = raw.replaceAll(secret, '[REDACTED]')
      }
    }
    const clean = sanitizeHealthDetail(raw) || 'MCP preset resolution failed'
    options.healthBoard?.report(`mcp:${preset.id}`, 'degraded', clean)
    throw error
  }
}
