/** The bundle package names the dsh installation selects, offers, installs on demand, or retires. */

/** Installation-owned defaults used when a shipped profile is first opened. */
export interface ProfileTemplate {
  /** Ordered bundle layer list. */
  bundles: readonly string[]
}

/** The shipped profile templates auto-initialized on first use, by name. */
export const PROFILE_TEMPLATES: Record<string, ProfileTemplate> = {
  acp: {
    bundles: ['@tzs/base', '@tzs/acp-app'],
  },
  web: {
    bundles: ['@tzs/base', '@tzs/web-app'],
  },
  headless: {
    bundles: ['@tzs/base', '@tzs/headless'],
  },
  sdk: {
    bundles: ['@tzs/base', '@tzs/sdk-app'],
  },
  'sdk-minimal': {
    bundles: ['@tzs/sdk-minimal'],
  },
}

/**
 * Installation-owned bundle tuples that an earlier release wrote into a shipped profile; app-boot replaces an exact
 * match with the {@link PROFILE_TEMPLATES} entry of the same name and leaves every other list untouched.
 */
export const INSTALLATION_OWNED_PROFILE_TUPLES: Readonly<Record<string, readonly string[]>> = {
  headless: ['@tzs/base', '@tzs/web-app', '@tzs/headless'],
}

/** Bundles an earlier release shipped and the installation no longer carries; app-boot removes them from profiles. */
export const RETIRED_BUNDLES: ReadonlySet<string> = new Set([
  // The Web composition mounts Schedule itself
  // ([upgrade guide](../../../../docs/upgrade-guide/v0.2.0-rc.2/schedule-bundle-retired/guide.md)).
  '@tzs/experimental-schedule-bundle',
  '@tzs/experimental-agent-team-profile',
])

/** The bundle list a `dsh plugin` init uses for a name with no shipped template. */
export const DEFAULT_PROFILE_BUNDLES: readonly string[] = ['@tzs/base']

/**
 * The bundles the dsh installation ships for a person to switch on: each a
 * runtime dependency of the installation that declares `dsh.bundle.patch`,
 * an `icon`, and `./locale/*.json` display metadata, selected by no shipped
 * template, and offered switched off by the plugin manager when listed
 * ([rationale](../../../../.agents/notes/implemented/process/2026-09-15-shipped-optional-bundles.md),
 * [admission](../../../../.agents/notes/implemented/architecture/2026-09-21-experimental-capabilities-as-optional-bundles.md)).
 */
export const OPTIONAL_BUNDLES: readonly string[] = [
  '@tzs/personalized-recommendations',
  '@tzs/cua-bundle',
  '@tzs/cua-mcp',
  '@tzs/timeline',
  '@tzs/experimental-session-search',
  '@tzs/experimental-ralph-bundle',
  '@tzs/experimental-terminal-bundle',
  '@tzs/experimental-badge-skill-bundle',
  '@tzs/experimental-session-titles-bundle',
  '@tzs/experimental-voice-input-bundle',
  '@tzs/experimental-cot-translation-bundle',
  '@tzs/experimental-auto-review',
  '@tzs/experimental-inspector-profile',
  '@tzs/experimental-liveshare',
  '@tzs/experimental-plugin-market-bundle',
  '@tzs/experimental-tool-worktree',
  '@tzs/experimental-forge-bundle',
  '@tzs/deepseek-chat-import',
]

/** Public DSH release members available through the ordinary on-demand bundle installer. */
export const ON_DEMAND_BUNDLES: readonly string[] = [
  '@tzs/subagent-claude-code',
  '@tzs/subagent-codex',
]
