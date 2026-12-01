/**
 * Host-side DSH → Tzs Node module resolution aliases (`@tzs/compat`).
 *
 * Allows unmodified external DSH Host plugins (importing `@deepseek-ai/cordis` or
 * `@deepseek-ai/dsh-*`) to share the exact same singleton `@tzs/*` modules and
 * Cordis Context inside `tzs-desktop-host`.
 * @module @tzs/compat/module-aliases
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Canonical DSH package name → Tzs workspace package name. */
export const DSH_TO_TZS_PACKAGE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  '@deepseek-ai/cordis': '@tzs/cordis',
  '@deepseek-ai/cosmokit': '@tzs/cosmokit',
  '@deepseek-ai/schemastery': '@tzs/schemastery',
  '@deepseek-ai/cordis-plugin-group': '@tzs/cordis-plugin-group',
  '@deepseek-ai/cordis-plugin-hmr': '@tzs/cordis-plugin-hmr',
  '@deepseek-ai/cordis-plugin-include': '@tzs/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-loader': '@tzs/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-logger-console': '@tzs/cordis-plugin-logger-console',
  '@deepseek-ai/cordis-plugin-timer': '@tzs/cordis-plugin-timer',
  '@deepseek-ai/dsh-brand': '@tzs/brand',
  '@deepseek-ai/dsh-client-store': '@tzs/client-store',
  '@deepseek-ai/dsh-client-ui-dockkit': '@tzs/client-ui-dockkit',
  '@deepseek-ai/dsh-client-ui-primitives': '@tzs/client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots': '@tzs/client-ui-slots',
  '@deepseek-ai/dsh-client-ui-theme': '@tzs/client-ui-theme',
  '@deepseek-ai/dsh-util-code-language': '@tzs/util-code-language',
  '@deepseek-ai/dsh-util-file-drag': '@tzs/util-file-drag',
  '@deepseek-ai/dsh-util-values': '@tzs/util-values',
  '@deepseek-ai/dsh-util-workspace-path': '@tzs/util-workspace-path',
  // S2 session/storage/spill & runtime foundation aliases
  '@deepseek-ai/node-addon-system': '@tzs/node-addon-system',
  '@deepseek-ai/dsh-attachment': '@tzs/attachment',
  '@deepseek-ai/dsh-compaction-image-offload': '@tzs/compaction-image-offload',
  '@deepseek-ai/dsh-output-retention': '@tzs/output-retention',
  '@deepseek-ai/dsh-scope': '@tzs/scope',
  '@deepseek-ai/dsh-session': '@tzs/session',
  '@deepseek-ai/dsh-session-format': '@tzs/session-format',
  '@deepseek-ai/dsh-session-format-catalog': '@tzs/session-format-catalog',
  '@deepseek-ai/dsh-session-format-v0-to-v1': '@tzs/session-format-v0-to-v1',
  '@deepseek-ai/dsh-session-format-v1-to-v2': '@tzs/session-format-v1-to-v2',
  '@deepseek-ai/dsh-session-format-v2-to-v3': '@tzs/session-format-v2-to-v3',
  '@deepseek-ai/dsh-session-format-v3-to-v4': '@tzs/session-format-v3-to-v4',
  '@deepseek-ai/dsh-session-persistence': '@tzs/session-persistence',
  '@deepseek-ai/dsh-session-persistence-jsonl': '@tzs/session-persistence-jsonl',
  '@deepseek-ai/dsh-session-persistence-sqlite': '@tzs/session-persistence-sqlite',
  '@deepseek-ai/dsh-session-projection': '@tzs/session-projection',
  '@deepseek-ai/dsh-session-projection-cache': '@tzs/session-projection-cache',
  '@deepseek-ai/dsh-session-query': '@tzs/session-query',
  '@deepseek-ai/dsh-session-query-sqlite': '@tzs/session-query-sqlite',
  '@deepseek-ai/dsh-session-stats': '@tzs/session-stats',
  '@deepseek-ai/dsh-session-title': '@tzs/session-title',
  '@deepseek-ai/dsh-session-turn-outline': '@tzs/session-turn-outline',
  '@deepseek-ai/dsh-spill': '@tzs/spill',
  '@deepseek-ai/dsh-spill-local': '@tzs/spill-local',
  '@deepseek-ai/dsh-storage': '@tzs/storage',
  '@deepseek-ai/dsh-storage-domain': '@tzs/storage-domain',
  '@deepseek-ai/dsh-storage-json': '@tzs/storage-json',
  '@deepseek-ai/dsh-storage-sqlite': '@tzs/storage-sqlite',
  '@deepseek-ai/dsh-timeout': '@tzs/timeout',
  '@deepseek-ai/dsh-typert-protocol': '@tzs/typert-protocol',
  '@deepseek-ai/dsh-util-crypto': '@tzs/util-crypto',
  '@deepseek-ai/dsh-util-time': '@tzs/util-time',
  // Reserved / active S3-S10 core DSH packages aligned to Tzs workspace names
  '@deepseek-ai/dsh-agent': '@tzs/agent',
  '@deepseek-ai/dsh-agent-default-model': '@tzs/agent-default-model',
  '@deepseek-ai/dsh-agent-loop': '@tzs/agent-loop',
  '@deepseek-ai/dsh-agent-tool-presentation': '@tzs/agent-tool-presentation',
  '@deepseek-ai/dsh-app-boot': '@tzs/app-boot',
  '@deepseek-ai/dsh-atomic-write': '@tzs/atomic-write',
  '@deepseek-ai/dsh-cmdline': '@tzs/cmdline',
  '@deepseek-ai/dsh-command-compact': '@tzs/command-compact',
  '@deepseek-ai/dsh-commands': '@tzs/commands',
  '@deepseek-ai/dsh-compaction': '@tzs/compaction',
  '@deepseek-ai/dsh-compaction-basic': '@tzs/compaction-basic',
  '@deepseek-ai/dsh-compaction-tool-result-pruner': '@tzs/compaction-tool-result-pruner',
  '@deepseek-ai/dsh-config-editor': '@tzs/config-editor',
  '@deepseek-ai/dsh-error': '@tzs/error',
  '@deepseek-ai/dsh-fs': '@tzs/fs',
  '@deepseek-ai/dsh-fs-patch': '@tzs/fs-patch',
  '@deepseek-ai/dsh-hmr': '@tzs/hmr',
  '@deepseek-ai/dsh-home-paths': '@tzs/home-paths',
  '@deepseek-ai/dsh-launch-environment': '@tzs/launch-environment',
  '@deepseek-ai/dsh-llm': '@tzs/llm',
  '@deepseek-ai/dsh-llm-retry': '@tzs/llm-retry',
  '@deepseek-ai/dsh-message-quotes': '@tzs/message-quotes',
  '@deepseek-ai/dsh-package-manifest': '@tzs/package-manifest',
  '@deepseek-ai/dsh-plugin-manager': '@tzs/plugin-manager',
  '@deepseek-ai/dsh-ptc-runtime': '@tzs/ptc-runtime',
  '@deepseek-ai/dsh-sandbox': '@tzs/sandbox',
  '@deepseek-ai/dsh-sandbox-policy': '@tzs/sandbox-policy',
  '@deepseek-ai/dsh-session-checkpoint-policy': '@tzs/session-checkpoint-policy',
  '@deepseek-ai/dsh-session-telemetry': '@tzs/session-telemetry',
  '@deepseek-ai/dsh-session-title-first-prompt-llm': '@tzs/session-title-first-prompt-llm',
  '@deepseek-ai/dsh-session-title-llm': '@tzs/session-title-llm',
  '@deepseek-ai/dsh-settings': '@tzs/settings',
  '@deepseek-ai/dsh-skill': '@tzs/skills',
  '@deepseek-ai/dsh-system-prompt': '@tzs/system-prompt',
  '@deepseek-ai/dsh-token-meter': '@tzs/token-meter',
  '@deepseek-ai/dsh-tool-executor-native': '@tzs/tool-executor-native',
  '@deepseek-ai/dsh-tool-executor-ptc': '@tzs/tool-executor-ptc',
  '@deepseek-ai/dsh-tools': '@tzs/tools',
  '@deepseek-ai/dsh-user-approval': '@tzs/user-approval',
  '@deepseek-ai/dsh-working-directory': '@tzs/working-directory',
  '@deepseek-ai/dsh-workspace': '@tzs/workspace',
  // S4 Engineering Tools, Subprocess, PTY, Shell, Web, Plan, Todo, Goal, Schedule
  '@deepseek-ai/dsh-agent-instructions': '@tzs/agent-instructions',
  '@deepseek-ai/dsh-attachment-local': '@tzs/attachment-local',
  '@deepseek-ai/dsh-bash-local': '@tzs/bash-local',
  '@deepseek-ai/dsh-bash-sandbox': '@tzs/bash-sandbox',
  '@deepseek-ai/dsh-chunked-list': '@tzs/chunked-list',
  '@deepseek-ai/dsh-command-goal': '@tzs/command-goal',
  '@deepseek-ai/dsh-deliverable-file-references': '@tzs/deliverable-file-references',
  '@deepseek-ai/dsh-deque': '@tzs/deque',
  '@deepseek-ai/dsh-file-reference': '@tzs/file-reference',
  '@deepseek-ai/dsh-file-reference-local': '@tzs/file-reference-local',
  '@deepseek-ai/dsh-fs-local': '@tzs/fs-local',
  '@deepseek-ai/dsh-fs-observation-policy': '@tzs/fs-observation-policy',
  '@deepseek-ai/dsh-fs-sandbox': '@tzs/fs-sandbox',
  '@deepseek-ai/dsh-goal': '@tzs/goal',
  '@deepseek-ai/dsh-goal-round-driver': '@tzs/goal-round-driver',
  '@deepseek-ai/dsh-http-proxy': '@tzs/http-proxy',
  '@deepseek-ai/dsh-jobs': '@tzs/jobs',
  '@deepseek-ai/dsh-jobs-local': '@tzs/jobs-local',
  '@deepseek-ai/dsh-lazy-require': '@tzs/lazy-require',
  '@deepseek-ai/dsh-native-command': '@tzs/native-command',
  '@deepseek-ai/dsh-plan-mode': '@tzs/plan-mode',
  '@deepseek-ai/dsh-ptc-runtime-node': '@tzs/ptc-runtime-node',
  '@deepseek-ai/dsh-pwsh-local': '@tzs/pwsh-local',
  '@deepseek-ai/dsh-pwsh-sandbox': '@tzs/pwsh-sandbox',
  '@deepseek-ai/dsh-repeat-tool-reminder': '@tzs/repeat-tool-reminder',
  '@deepseek-ai/dsh-schedule': '@tzs/schedule',
  '@deepseek-ai/dsh-shell': '@tzs/shell',
  '@deepseek-ai/dsh-shell-env': '@tzs/shell-env',
  '@deepseek-ai/dsh-spill-policy': '@tzs/spill-policy',
  '@deepseek-ai/dsh-subagent': '@tzs/subagent',
  '@deepseek-ai/dsh-subprocess': '@tzs/subprocess',
  '@deepseek-ai/dsh-subprocess-local': '@tzs/subprocess-local',
  '@deepseek-ai/dsh-terminal': '@tzs/terminal',
  '@deepseek-ai/dsh-terminal-bash': '@tzs/terminal-bash',
  '@deepseek-ai/dsh-time-context': '@tzs/time-context',
  '@deepseek-ai/dsh-tool-bash': '@tzs/tool-bash',
  '@deepseek-ai/dsh-tool-bash-persistent': '@tzs/tool-bash-persistent',
  '@deepseek-ai/dsh-tool-call-timeout-policy': '@tzs/tool-call-timeout-policy',
  '@deepseek-ai/dsh-tool-fs': '@tzs/tool-fs',
  '@deepseek-ai/dsh-tool-fs-search': '@tzs/tool-fs-search',
  '@deepseek-ai/dsh-tool-goal': '@tzs/tool-goal',
  '@deepseek-ai/dsh-tool-jobs': '@tzs/tool-jobs',
  '@deepseek-ai/dsh-tool-present': '@tzs/tool-present',
  '@deepseek-ai/dsh-tool-pwsh': '@tzs/tool-pwsh',
  '@deepseek-ai/dsh-tool-pwsh-persistent': '@tzs/tool-pwsh-persistent',
  '@deepseek-ai/dsh-tool-schedule': '@tzs/tool-schedule',
  '@deepseek-ai/dsh-tool-str-replace-editor': '@tzs/tool-str-replace-editor',
  '@deepseek-ai/dsh-tool-todo': '@tzs/tool-todo',
  '@deepseek-ai/dsh-tool-web': '@tzs/tool-web',
  '@deepseek-ai/dsh-user-questions': '@tzs/user-questions',
  '@deepseek-ai/dsh-util-ripgrep': '@tzs/util-ripgrep',
  '@deepseek-ai/dsh-web': '@tzs/web',
  '@deepseek-ai/dsh-web-fetch-http': '@tzs/web-fetch-http',
  '@deepseek-ai/dsh-win32-process': '@tzs/win32-process',
  '@deepseek-ai/dsh-workspace-changes': '@tzs/workspace-changes',
  // S5 Windows ACL Sandbox, Permission Presets, Ask-User & Credentials
  '@deepseek-ai/dsh-authorization': '@tzs/authorization',
  '@deepseek-ai/dsh-credentials': '@tzs/credentials',
  '@deepseek-ai/dsh-credentials-local': '@tzs/credentials-local',
  '@deepseek-ai/dsh-permission-presets': '@tzs/permission-presets',
  '@deepseek-ai/dsh-sandbox-local': '@tzs/sandbox-local',
  '@deepseek-ai/dsh-sandbox-windows-acl': '@tzs/sandbox-windows-acl',
  '@deepseek-ai/dsh-tool-ask-user': '@tzs/tool-ask-user',
  // S6 Host Webserver, Presets, Subagents, Agent Team, Skills & MCP
  '@deepseek-ai/dsh-agent-preset': '@tzs/agent-preset',
  '@deepseek-ai/dsh-agent-preset-registry': '@tzs/agent-preset-registry',
  '@deepseek-ai/dsh-agent-team': '@tzs/agent-team',
  '@deepseek-ai/dsh-host-webserver': '@tzs/host-webserver',
  '@deepseek-ai/dsh-mcp-client': '@tzs/mcp-client',
  '@deepseek-ai/dsh-mcp-manager': '@tzs/mcp-manager',
  '@deepseek-ai/dsh-mcp-resources': '@tzs/mcp-resources',
  '@deepseek-ai/dsh-skill-filesystem': '@tzs/skill-filesystem',
  '@deepseek-ai/dsh-subagent-fork-in-process': '@tzs/subagent-fork-in-process',
  '@deepseek-ai/dsh-subagent-spawn-in-process': '@tzs/subagent-spawn-in-process',
  '@deepseek-ai/dsh-tool-agent-team': '@tzs/tool-agent-team',
  '@deepseek-ai/dsh-tool-skill': '@tzs/tool-skill',
  '@deepseek-ai/dsh-tool-subagent': '@tzs/tool-subagent',
  '@deepseek-ai/dsh-tool-subagent-control': '@tzs/tool-subagent-control',
  '@deepseek-ai/dsh-tool-workspace-dependencies': '@tzs/tool-workspace-dependencies',
  // S7 Browser-Use & LSP
  '@deepseek-ai/dsh-browser-use': '@tzs/browser-use',
  '@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp': '@tzs/experimental-browser-use-chrome-devtools-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp': '@tzs/experimental-browser-use-playwright-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-runtime': '@tzs/experimental-browser-use-runtime',
  '@deepseek-ai/dsh-lsp': '@tzs/lsp',
  '@deepseek-ai/dsh-lsp-stdio': '@tzs/lsp-stdio',
  '@deepseek-ai/dsh-tool-lsp': '@tzs/tool-lsp',
  // S14 web-app bundle roster (upstream `dsh.client` packages and their
  // transitive dependencies that are not part of the vendor surface).
  '@deepseek-ai/dsh-anonymous-user-id': '@tzs/anonymous-user-id',
  '@deepseek-ai/dsh-api-gateway': '@tzs/api-gateway',
  '@deepseek-ai/dsh-api-job-controller': '@tzs/api-job-controller',
  '@deepseek-ai/dsh-api-remote-access': '@tzs/api-remote-access',
  '@deepseek-ai/dsh-api-remotes': '@tzs/api-remotes',
  '@deepseek-ai/dsh-api-session-controller': '@tzs/api-session-controller',
  '@deepseek-ai/dsh-api-settings-controller': '@tzs/api-settings-controller',
  '@deepseek-ai/dsh-api-terminal-controller': '@tzs/api-terminal-controller',
  '@deepseek-ai/dsh-api-workspace-controller': '@tzs/api-workspace-controller',
  '@deepseek-ai/dsh-api-workspace-files': '@tzs/api-workspace-files',
  '@deepseek-ai/dsh-client-config': '@tzs/client-config',
  '@deepseek-ai/dsh-client-connection': '@tzs/client-connection',
  '@deepseek-ai/dsh-client-file-upload': '@tzs/client-file-upload',
  '@deepseek-ai/dsh-client-hmr': '@tzs/client-hmr',
  '@deepseek-ai/dsh-client-locale': '@tzs/client-locale',
  '@deepseek-ai/dsh-client-modules': '@tzs/client-modules',
  '@deepseek-ai/dsh-client-product-analytics': '@tzs/client-product-analytics',
  '@deepseek-ai/dsh-client-resources': '@tzs/client-resources',
  '@deepseek-ai/dsh-client-script-realm': '@tzs/client-script-realm',
  '@deepseek-ai/dsh-client-shortcuts': '@tzs/client-shortcuts',
  '@deepseek-ai/dsh-client-ui-account-notifications': '@tzs/client-ui-account-notifications',
  '@deepseek-ai/dsh-client-ui-agent-preset': '@tzs/client-ui-agent-preset',
  '@deepseek-ai/dsh-client-ui-agent-team': '@tzs/client-ui-agent-team',
  '@deepseek-ai/dsh-client-ui-approval': '@tzs/client-ui-approval',
  '@deepseek-ai/dsh-client-ui-attachment': '@tzs/client-ui-attachment',
  '@deepseek-ai/dsh-client-ui-brand-official': '@tzs/client-ui-brand-official',
  '@deepseek-ai/dsh-client-ui-chat': '@tzs/client-ui-chat',
  '@deepseek-ai/dsh-client-ui-commands': '@tzs/client-ui-commands',
  '@deepseek-ai/dsh-client-ui-connector-account': '@tzs/client-ui-connector-account',
  '@deepseek-ai/dsh-client-ui-context-menu': '@tzs/client-ui-context-menu',
  '@deepseek-ai/dsh-client-ui-conversation': '@tzs/client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-cordis': '@tzs/client-ui-cordis',
  '@deepseek-ai/dsh-client-ui-deliverables': '@tzs/client-ui-deliverables',
  '@deepseek-ai/dsh-client-ui-entry-customization': '@tzs/client-ui-entry-customization',
  '@deepseek-ai/dsh-client-ui-file-actions': '@tzs/client-ui-file-actions',
  '@deepseek-ai/dsh-client-ui-file-drag': '@tzs/client-ui-file-drag',
  '@deepseek-ai/dsh-client-ui-goal': '@tzs/client-ui-goal',
  '@deepseek-ai/dsh-client-ui-input-trigger': '@tzs/client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-jobs': '@tzs/client-ui-jobs',
  '@deepseek-ai/dsh-client-ui-layout': '@tzs/client-ui-layout',
  '@deepseek-ai/dsh-client-ui-message-feedback': '@tzs/client-ui-message-feedback',
  '@deepseek-ai/dsh-client-ui-model-selection': '@tzs/client-ui-model-selection',
  '@deepseek-ai/dsh-client-ui-open-in-app': '@tzs/client-ui-open-in-app',
  '@deepseek-ai/dsh-client-ui-permission-presets': '@tzs/client-ui-permission-presets',
  '@deepseek-ai/dsh-client-ui-plan': '@tzs/client-ui-plan',
  '@deepseek-ai/dsh-client-ui-plugin-manager': '@tzs/client-ui-plugin-manager',
  '@deepseek-ai/dsh-client-ui-reference': '@tzs/client-ui-reference',
  '@deepseek-ai/dsh-client-ui-renderer': '@tzs/client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-schedule': '@tzs/client-ui-schedule',
  '@deepseek-ai/dsh-client-ui-secret-mask': '@tzs/client-ui-secret-mask',
  '@deepseek-ai/dsh-client-ui-session': '@tzs/client-ui-session',
  '@deepseek-ai/dsh-client-ui-session-panel': '@tzs/client-ui-session-panel',
  '@deepseek-ai/dsh-client-ui-session-status': '@tzs/client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-settings': '@tzs/client-ui-settings',
  '@deepseek-ai/dsh-client-ui-settings-account': '@tzs/client-ui-settings-account',
  '@deepseek-ai/dsh-client-ui-settings-agent-loop': '@tzs/client-ui-settings-agent-loop',
  '@deepseek-ai/dsh-client-ui-settings-general': '@tzs/client-ui-settings-general',
  '@deepseek-ai/dsh-client-ui-settings-models': '@tzs/client-ui-settings-models',
  '@deepseek-ai/dsh-client-ui-settings-session-log': '@tzs/client-ui-settings-session-log',
  '@deepseek-ai/dsh-client-ui-settings-shell': '@tzs/client-ui-settings-shell',
  '@deepseek-ai/dsh-client-ui-settings-subagent': '@tzs/client-ui-settings-subagent',
  '@deepseek-ai/dsh-client-ui-settings-web-search': '@tzs/client-ui-settings-web-search',
  '@deepseek-ai/dsh-client-ui-shortcuts': '@tzs/client-ui-shortcuts',
  '@deepseek-ai/dsh-client-ui-sidebar': '@tzs/client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar-browser': '@tzs/client-ui-sidebar-browser',
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview': '@tzs/client-ui-sidebar-documentpreview',
  '@deepseek-ai/dsh-client-ui-sidebar-files': '@tzs/client-ui-sidebar-files',
  '@deepseek-ai/dsh-client-ui-sidebar-right': '@tzs/client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-sidebar-terminal': '@tzs/client-ui-sidebar-terminal',
  '@deepseek-ai/dsh-client-ui-skill': '@tzs/client-ui-skill',
  '@deepseek-ai/dsh-client-ui-subagent': '@tzs/client-ui-subagent',
  '@deepseek-ai/dsh-client-ui-tool': '@tzs/client-ui-tool',
  '@deepseek-ai/dsh-client-ui-trajectory': '@tzs/client-ui-trajectory',
  '@deepseek-ai/dsh-client-ui-user-questions': '@tzs/client-ui-user-questions',
  '@deepseek-ai/dsh-client-ui-workflow-run': '@tzs/client-ui-workflow-run',
  '@deepseek-ai/dsh-client-ui-workspace': '@tzs/client-ui-workspace',
  '@deepseek-ai/dsh-command-feedback': '@tzs/command-feedback',
  '@deepseek-ai/dsh-cordis-client-runner': '@tzs/cordis-client-runner',
  '@deepseek-ai/dsh-cordis-host-runner': '@tzs/cordis-host-runner',
  '@deepseek-ai/dsh-deepseek-account': '@tzs/deepseek-account',
  '@deepseek-ai/dsh-host-directory-picker': '@tzs/host-directory-picker',
  '@deepseek-ai/dsh-host-open-in-app': '@tzs/host-open-in-app',
  '@deepseek-ai/dsh-host-plugin-inventory': '@tzs/host-plugin-inventory',
  '@deepseek-ai/dsh-host-product-telemetry-otel': '@tzs/host-product-telemetry-otel',
  '@deepseek-ai/dsh-message-feedback': '@tzs/message-feedback',
  '@deepseek-ai/dsh-office-kit': '@tzs/office-kit',
  '@deepseek-ai/dsh-official-bundles': '@tzs/official-bundles',
  '@deepseek-ai/dsh-otel': '@tzs/otel',
  '@deepseek-ai/dsh-plugin-detail': '@tzs/plugin-detail',
  '@deepseek-ai/dsh-plugin-market': '@tzs/plugin-market',
  '@deepseek-ai/dsh-plugin-market-index': '@tzs/plugin-market-index',
  '@deepseek-ai/dsh-session-log-export': '@tzs/session-log-export',
  '@deepseek-ai/dsh-session-reference': '@tzs/session-reference',
  '@deepseek-ai/dsh-tool-workflow': '@tzs/tool-workflow',
  '@deepseek-ai/dsh-typert-registry': '@tzs/typert-registry',
  '@deepseek-ai/dsh-util-text-search': '@tzs/util-text-search',
  '@deepseek-ai/dsh-workflow': '@tzs/workflow',
})

/**
 * Rewrite a legacy `@deepseek-ai/*` package or subpath specifier into its
 * canonical `@tzs/*` equivalent, or `undefined` when unrelated.
 */
export function resolveDshPackageAlias(specifier: string): string | undefined {
  const direct = DSH_TO_TZS_PACKAGE_ALIASES[specifier]
  if (direct !== undefined) return direct

  if (!specifier.startsWith('@deepseek-ai/')) return undefined
  const parts = specifier.split('/')
  if (parts.length < 3) return undefined
  const pkgName = `${parts[0]!}/${parts[1]!}`
  const mappedPkg = DSH_TO_TZS_PACKAGE_ALIASES[pkgName]
  if (mappedPkg === undefined) return undefined
  return `${mappedPkg}/${parts.slice(2).join('/')}`
}

/** Options controlling how aliased `@tzs/*` targets are anchored for external plugins. */
export interface DshModuleAliasHookOptions {
  /** Additional parent module URLs (e.g. host entrypoint `import.meta.url`) tried as fallbacks. */
  readonly anchorURLs?: readonly string[] | undefined
}

/** Discover all `@tzs/*` workspace / installed package manifest URLs reachable from candidate anchors. */
function buildTzsPackageAnchorMap(anchors: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()

  const registerPkgJson = (pkgJsonPath: string): void => {
    try {
      const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown }
      if (typeof raw.name === 'string' && raw.name.startsWith('@tzs/') && !map.has(raw.name)) {
        map.set(raw.name, pathToFileURL(pkgJsonPath).href)
      }
    } catch {
      // ignore unreadable package.json
    }
  }

  const scanNodeModulesTzs = (nmTzsDir: string): void => {
    if (!existsSync(nmTzsDir)) return
    try {
      for (const entry of readdirSync(nmTzsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const pkgJsonPath = join(nmTzsDir, entry.name, 'package.json')
        if (existsSync(pkgJsonPath)) registerPkgJson(pkgJsonPath)
      }
    } catch {
      // ignore unreadable directory
    }
  }

  const scanPackagesTree = (packagesDir: string): void => {
    if (!existsSync(packagesDir)) return
    try {
      for (const group of readdirSync(packagesDir, { withFileTypes: true })) {
        if (!group.isDirectory()) continue
        const groupDir = join(packagesDir, group.name)
        const directPkg = join(groupDir, 'package.json')
        if (existsSync(directPkg)) registerPkgJson(directPkg)
        for (const pkg of readdirSync(groupDir, { withFileTypes: true })) {
          if (!pkg.isDirectory()) continue
          const pkgJsonPath = join(groupDir, pkg.name, 'package.json')
          if (existsSync(pkgJsonPath)) registerPkgJson(pkgJsonPath)
        }
      }
    } catch {
      // ignore unreadable packages dir
    }
  }

  const visitedRoots = new Set<string>()
  for (const anchor of anchors) {
    let dir: string
    try {
      dir = anchor.startsWith('file:') ? dirname(fileURLToPath(anchor)) : dirname(resolve(anchor))
    } catch {
      continue
    }
    for (let depth = 0; depth < 8; depth += 1) {
      if (!visitedRoots.has(dir)) {
        visitedRoots.add(dir)
        scanNodeModulesTzs(join(dir, 'node_modules', '@tzs'))
        if (existsSync(join(dir, 'pnpm-workspace.yaml')) && existsSync(join(dir, 'packages'))) {
          scanPackagesTree(join(dir, 'packages'))
        }
        const vendorCordis = join(dir, 'vendor', 'cordis', 'package.json')
        if (existsSync(vendorCordis)) registerPkgJson(vendorCordis)
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return map
}

function splitPackageSpecifier(specifier: string): { pkgName: string; subpath: string } | undefined {
  if (!specifier.startsWith('@')) return undefined
  const parts = specifier.split('/')
  if (parts.length < 2) return undefined
  const pkgName = `${parts[0]!}/${parts[1]!}`
  const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.'
  return { pkgName, subpath }
}

function resolveFileFallbackFromPkgJson(pkgJsonUrl: string, subpath: string): string | undefined {
  try {
    const pkgDir = dirname(fileURLToPath(pkgJsonUrl))
    const raw = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      main?: unknown
      exports?: unknown
    }
    const pickExportTarget = (entry: unknown): string | undefined => {
      if (typeof entry === 'string') return entry
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>
        for (const cond of ['import', 'node', 'default']) {
          const hit = pickExportTarget(rec[cond])
          if (hit !== undefined) return hit
        }
      }
      return undefined
    }
    let relTarget: string | undefined
    if (raw.exports !== null && typeof raw.exports === 'object' && !Array.isArray(raw.exports)) {
      relTarget = pickExportTarget((raw.exports as Record<string, unknown>)[subpath])
    }
    if (relTarget === undefined && subpath === '.' && typeof raw.main === 'string') {
      relTarget = raw.main
    }
    if (relTarget === undefined) return undefined
    const absTarget = resolve(pkgDir, relTarget)
    if (existsSync(absTarget) && statSync(absTarget).isFile()) {
      return pathToFileURL(absTarget).href
    }
  } catch {
    // ignore fallback errors
  }
  return undefined
}

/**
 * Install synchronous Node ESM + CJS module alias hooks mapping legacy
 * `@deepseek-ai/*` imports to Tzs's canonical `@tzs/*` singleton modules.
 * @returns idempotent disposer removing the hook.
 */
export function installDshModuleAliasHook(options?: DshModuleAliasHookOptions): () => void {
  const anchors: string[] = []
  const pushAnchor = (url: string | undefined): void => {
    if (url && !anchors.includes(url)) anchors.push(url)
  }
  for (const url of options?.anchorURLs ?? []) pushAnchor(url)
  pushAnchor(import.meta.url)
  if (process.argv[1] && existsSync(process.argv[1])) {
    pushAnchor(pathToFileURL(resolve(process.argv[1])).href)
  }
  pushAnchor(pathToFileURL(resolve(process.cwd(), 'package.json')).href)

  const pkgAnchorMap = buildTzsPackageAnchorMap(anchors)

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = resolveDshPackageAlias(specifier)
      if (mapped === undefined) {
        return nextResolve(specifier, context)
      }
      try {
        return nextResolve(mapped, context)
      } catch (firstErr) {
        // External plugin directories live outside the monorepo's node_modules tree;
        // retry resolution anchored at the host/compat module graph so they share singletons.
        for (const anchorURL of anchors) {
          if (anchorURL === context.parentURL) continue
          try {
            return nextResolve(mapped, { ...context, parentURL: anchorURL })
          } catch {
            // Try the next anchor URL
          }
        }
        // Under strict pnpm dependency trees, transitive workspace packages (e.g. @tzs/util-values)
        // may not appear directly in host/compat dependencies. Resolve via the target package's
        // own manifest anchor or built entrypoint so every mapped @tzs/* singleton resolves cleanly.
        const split = splitPackageSpecifier(mapped)
        if (split !== undefined) {
          const pkgJsonUrl = pkgAnchorMap.get(split.pkgName)
          if (pkgJsonUrl !== undefined) {
            try {
              return nextResolve(mapped, { ...context, parentURL: pkgJsonUrl })
            } catch {
              const directUrl = resolveFileFallbackFromPkgJson(pkgJsonUrl, split.subpath)
              if (directUrl !== undefined) {
                return { url: directUrl, shortCircuit: true }
              }
            }
          }
        }
        throw firstErr
      }
    },
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    hook.deregister()
  }
}
