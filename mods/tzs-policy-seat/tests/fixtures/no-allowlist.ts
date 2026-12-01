import type { Settings } from '@tzs/plugin-api'

/**
 * Managed settings with permissions but no MCP allowlist or denylist.
 */
export const NO_ALLOWLIST: Settings = { permissions: { allow: [] } }
