import type { Settings } from '@tzs/plugin-api'

/**
 * Managed settings with an MCP allowlist naming the corp server and one
 * policy-installed plugin, `suite`.
 */
export const MANAGED_POLICY: Settings = {
  allowedMcpServers: [{ serverName: 'corp' }],
  enabledPlugins: { 'suite@corp-market': true },
}
