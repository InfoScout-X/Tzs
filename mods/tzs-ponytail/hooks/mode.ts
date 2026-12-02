/**
 * 复用形态: F4 | 来源: feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md:1512-1526
 * 同步: 档位集合取 D.3 第一处重写（仅 off/full），存储键取 D.3 的会话命名空间
 * sync-upstream: no
 */

/** The two levels this mod has: the rules are on, or they are not. */
export type PonytailLevel = 'off' | 'full'

/** What a session starts at when neither the store nor the config says otherwise. */
export const DEFAULT_PONYTAIL_LEVEL: PonytailLevel = 'full'

/** The store key a session's level lives under; never a process-wide flag. */
export function levelKeyOf(sessionId: string): string {
  return `tzs.session.${sessionId}`
}

/**
 * The level `raw` names, or a refusal: the upstream lite/ultra tiers were not
 * ported, so accepting them silently would promise rules that do not exist.
 * @param raw the argument the user typed after `/ponytail`.
 */
export function parsePonytailLevel(raw: string): PonytailLevel {
  const level = raw.trim()
  if (level === 'off' || level === 'full') return level
  throw new Error(`invalid-params: level must be "off" or "full", got "${level}"`)
}

/**
 * The level a fresh read should treat as set: what the store holds, else the
 * plugin's configured default, else full. A stored value that is not a level
 * is ignored rather than trusted — a store written by an older build must not
 * wedge a session.
 */
export function resolvePonytailLevel(stored: unknown, configured: unknown): PonytailLevel {
  if (stored === 'off' || stored === 'full') return stored
  if (configured === 'off' || configured === 'full') return configured
  return DEFAULT_PONYTAIL_LEVEL
}
