/** The package names the plugin manager protects, hides, orders, or marks experimental. */

/**
 * Plugin packages the plugin manager refuses to disable or remove, because management itself needs them; a bundle that
 * contains one is read-only as well. Removing a name drops only this `management-required` refusal; the manager's own
 * entry, installation-carried bundles, and unaddressable rows stay protected by their own rules.
 */
export const PROTECTED_PLUGINS: ReadonlySet<string> = new Set([
  '@tzs/compat', '@tzs/cordis-plugin-loader',
  '@tzs/cordis-plugin-include', '@tzs/api-gateway',
  '@tzs/host-webserver', '@tzs/client-modules',
  '@tzs/client-ui-plugin-manager',
  '@tzs/host-plugin-inventory', '@tzs/typert-registry',
  '@tzs/api-remotes', '@tzs/api-remote-access',
  '@tzs/cordis-plugin-timer', '@tzs/client-connection',
  '@tzs/host-frontend-static', '@tzs/tools',
  '@tzs/hmr',
])

/**
 * Built-in profile bundles, the standalone worktree tool, and the Computer Use MCP profile
 * bundle, which have no plugin manager page.
 * Their Host availability and activation stay intact.
 */
export const HIDDEN_BUNDLES: ReadonlySet<string> = new Set([
  '@tzs/base',
  '@tzs/web-app',
  '@tzs/headless',
  '@tzs/sdk-app',
  '@tzs/acp-app',
  '@tzs/sdk-minimal',
  '@tzs/experimental-tool-worktree',
  '@tzs/cua-mcp',
])

/**
 * The optional bundles the plugin manager's main and More lists rank first, in this order. {@link MORE_BUNDLES}, not
 * this list, decides whether a bundle appears on the main list.
 */
export const EXTENSION_BUNDLES: readonly string[] = [
  '@tzs/experimental-voice-input-bundle',
  '@tzs/experimental-plugin-market-bundle',
  '@tzs/experimental-auto-review',
]

/**
 * The optional bundles the plugin manager's main list leaves out until the profile enables them; its More list,
 * which includes every eligible bundle, ranks them last in this order.
 */
export const MORE_BUNDLES: readonly string[] = [
  '@tzs/personalized-recommendations',
  '@tzs/experimental-inspector-profile',
  '@tzs/cua-bundle',
  '@tzs/timeline',
  '@tzs/experimental-terminal-bundle',
  '@tzs/experimental-cot-translation-bundle',
  '@tzs/experimental-session-search',
  '@tzs/experimental-session-titles-bundle',
  '@tzs/experimental-badge-skill-bundle',
  '@tzs/experimental-ralph-bundle',
  '@tzs/deepseek-chat-import',
  '@tzs/subagent-codex',
  '@tzs/subagent-claude-code',
]

/** Official bundles the plugin manager marks with the Experimental badge. */
export const EXPERIMENTAL_BUNDLES: ReadonlySet<string> = new Set([
  '@tzs/personalized-recommendations',
  '@tzs/cua-bundle',
  '@tzs/cua-mcp',
  '@tzs/timeline',
  '@tzs/experimental-terminal-bundle',
  '@tzs/experimental-voice-input-bundle',
  '@tzs/experimental-auto-review',
  '@tzs/experimental-inspector-profile',
  '@tzs/experimental-forge-bundle',
  '@tzs/experimental-tool-worktree',
  '@tzs/experimental-cot-translation-bundle',
  '@tzs/experimental-session-search',
  '@tzs/experimental-session-titles-bundle',
  '@tzs/experimental-badge-skill-bundle',
  '@tzs/experimental-ralph-bundle',
  '@tzs/experimental-plugin-market-bundle',
  '@tzs/experimental-liveshare',
  '@tzs/deepseek-chat-import',
])
