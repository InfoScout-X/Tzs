/**
 * Locked DSH 0.2.2-rc.5 / Cordis 4.1.0 compatibility baseline declarations.
 *
 * Tzs preserves the DSH service contracts directly rather than translating them.
 * This module defines the canonical baseline versions, core services, stripped
 * vendor-specific services, and reserved APIs that external plugins may not call.
 * @module @tzs/compat/baseline
 */

/** Locked DSH runtime contract baseline version (`07 §2`). */
export const DSH_BASELINE_VERSION = '0.2.2-rc.5' as const

/** Locked vendored Cordis runtime baseline version (`07 §2`). */
export const CORDIS_BASELINE_VERSION = '4.1.0' as const

/**
 * Canonical list of DSH 0.2.2-rc.5 core Cordis services preserved natively by Tzs.
 */
export const BASELINE_SERVICES = [
  'agents',
  'llm',
  'tools',
  'sessions',
  'sessionController',
  'sessionPersistence',
  'shell',
  'fs',
  'sandbox',
  'approval',
  'subagents',
  'mcp',
  'jobs',
  'compaction',
  'skills',
  'storageDomain',
  'systemPrompt',
  'tokenMeter',
  'webServer',
  'settings',
  'subprocess',
] as const

/** Union of all canonical DSH 0.2.2-rc.5 baseline service names. */
export type BaselineServiceName = (typeof BASELINE_SERVICES)[number]

/** Fast membership lookup for {@link BASELINE_SERVICES}. */
export const BASELINE_SERVICE_SET: ReadonlySet<string> = new Set<string>(BASELINE_SERVICES)

/**
 * DSH services intentionally stripped from Tzs for product independence (`§2.1 #3`, `07 §2`, `12 R8`).
 * Each stripped service has an explicit shim in `@tzs/compat/shims` that never fakes cloud success.
 */
export const STRIPPED_DSH_SERVICES = [
  'deepseekAccount',
  'deepseekMarketplace',
  'productTelemetryOtel',
] as const

/** Union of stripped DSH service names. */
export type StrippedDshServiceName = (typeof STRIPPED_DSH_SERVICES)[number]

/** Fast membership lookup for {@link STRIPPED_DSH_SERVICES}. */
export const STRIPPED_DSH_SERVICE_SET: ReadonlySet<string> = new Set<string>(STRIPPED_DSH_SERVICES)

/**
 * Reserved internal APIs always rejected for external plugins (`07 §3`).
 */
export const RESERVED_APIS = [
  'appendPluginRecord',
  'experimental/*',
] as const

/** Union of reserved API patterns. */
export type ReservedApiPattern = (typeof RESERVED_APIS)[number]

/**
 * Client UI package banned by the CF ban list due to version-drift white-screen risk (`07 §3`, `10 §3`).
 */
export const BANNED_CLIENT_UI_PRIMITIVES = 'dsh-client-ui-primitives' as const

/**
 * Check whether a service name is part of the canonical DSH 0.2.2-rc.5 baseline.
 * @param service - Cordis service name to test.
 * @returns `true` if the service is natively provided by the baseline.
 */
export function isBaselineService(service: string): service is BaselineServiceName {
  return BASELINE_SERVICE_SET.has(service)
}

/**
 * Check whether a service name is one of the stripped DeepSeek-specific DSH services.
 * @param service - Cordis service name to test.
 * @returns `true` if the service was stripped in Tzs.
 */
export function isStrippedDshService(service: string): service is StrippedDshServiceName {
  return STRIPPED_DSH_SERVICE_SET.has(service)
}

/**
 * Check whether an API identifier matches any entry in {@link RESERVED_APIS}.
 * Matches `appendPluginRecord`, `experimental`, `experimental/*`, and any `experimental/<subpath>`.
 * @param api - API identifier declared or referenced by a plugin.
 * @returns `true` if the API is reserved and forbidden for external plugins.
 */
export function isReservedApi(api: string): boolean {
  const normalized = api.trim()
  if (normalized === 'appendPluginRecord') return true
  if (normalized === 'experimental' || normalized.startsWith('experimental/')) return true
  return false
}
