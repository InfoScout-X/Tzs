/**
 * Public API surface for `@tzs/mcp-presets`.
 *
 * Provides validated access to the 142 imported third-party MCP presets, local credential
 * substitution without secret leakage, and failure-isolated MCP client lifecycle management.
 * @module @tzs/mcp-presets
 */

export {
  CREDENTIAL_PLACEHOLDER_PATTERN,
  DEFAULT_MCP_CATALOG_PATH,
  McpCredentialError,
  McpLicenseAuditSchema,
  McpPresetCatalogSchema,
  McpPresetEntrySchema,
  McpPresetUnavailableError,
  McpServerConfigSchema,
  extractCredentialReferences,
  getMcpPreset,
  listMcpPresets,
  loadMcpPresetCatalog,
  lookupCredentialSecret,
  resolveMcpServerConfig,
  type McpCredentialLookup,
  type McpCredentialLookupFn,
  type McpCredentialProvider,
  type McpLicenseAudit,
  type McpPresetAvailability,
  type McpPresetCatalog,
  type McpPresetEntry,
  type McpServerConfig,
  type McpTransportKind,
  type ResolvedMcpServerConfig,
} from './catalog.ts'

export {
  McpClientManager,
  type McpClientManagerOptions,
  type McpConnectBatchResult,
  type McpConnection,
  type McpServerConnectOutcome,
  type McpTransportConnector,
} from './manager.ts'

export {
  normalizeMcpServerName,
  presetToMcpClientConfig,
  type McpClientBridgeConfig,
  type McpClientHttpBridgeConfig,
  type McpClientStdioBridgeConfig,
  type PresetBridgeOptions,
  type PresetBridgeResult,
} from './bridge.ts'

export {
  McpLifecycle,
  McpLifecycleError,
  mcpConfigHash,
  type McpCallResult,
  type McpConnectResult,
  type McpConnectionState,
  type McpConnectorConfig,
  type McpDisconnectResult,
  type McpLifecycleErrorCode,
  type McpLifecycleOptions,
  type McpServerDiagnostics,
  type McpServerView,
  type McpStoppedCall,
  type McpToolListResult,
  type McpToolView,
} from './lifecycle.ts'

export {
  MCP_PROTOCOL_VERSION,
  McpTransportError,
  type McpTransport,
  type McpTransportCloseResult,
  type HttpTransportOptions,
  type StdioTransportOptions,
} from './transport.ts'
