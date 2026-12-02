/**
 * Browser-side compatibility aliases allowing external DSH-compatible plugin bundles
 * (`window.__ModuleLoader__.load(...)`, `window.__DSH_BOOT__`, `@deepseek-ai/*` module
 * requests) to run against Tzs's single shared React/Cordis/UI runtime without polluting
 * Tzs's own canonical `@tzs/*` and `window.__TZS_*` namespaces.
 *
 * The table is generated from the Node-side authority
 * (`packages/platform/compat/src/module-aliases.ts`) by
 * `tools/aliases/gen-client-aliases.mts`. Resolution is dynamic rather than a fixed
 * registration set: an external bundle asks for a specifier while loading, long after
 * boot, so the loader must be able to answer a name nobody pre-registered — including
 * subpaths (`@deepseek-ai/dsh-api-gateway/client`).
 * @module @tzs/client-web/compat-aliases
 */

import * as UiPrimitives from '@tzs/client-ui-primitives'
import { DSH_CLIENT_MODULE_ALIASES } from './generated/dsh-client-aliases.generated.ts'

export { DSH_CLIENT_MODULE_ALIASES }

const DSH_SCOPE = '@deepseek-ai/'

/**
 * Resolve one legacy DSH specifier to its canonical Tzs specifier, preserving a
 * subpath the way the Node-side hook does: the alias table is keyed by package
 * name, so `@scope/pkg/sub/path` resolves through `@scope/pkg`.
 */
export function resolveClientDshAlias(specifier: string): string | undefined {
  const direct = DSH_CLIENT_MODULE_ALIASES[specifier]
  if (direct !== undefined) return direct
  if (!specifier.startsWith(DSH_SCOPE)) return undefined
  const [scope, name, ...rest] = specifier.split('/')
  if (scope === undefined || name === undefined) return undefined
  const mapped = DSH_CLIENT_MODULE_ALIASES[`${scope}/${name}`]
  if (mapped === undefined) return undefined
  return rest.length === 0 ? mapped : `${mapped}/${rest.join('/')}`
}

/**
 * Keep three whale-era symbols answering under their legacy names for third-party
 * bundles only: Tzs itself ships zero whale/DeepSeek marks.
 */
export function withLegacyPrimitives(legacySpec: string, targetExports: Record<string, unknown>): Record<string, unknown> {
  if (legacySpec !== '@deepseek-ai/dsh-client-ui-primitives') return targetExports
  return {
    ...targetExports,
    FishLogo: UiPrimitives.TzsEmblem,
    FISH_LOGO_VIEWBOX: UiPrimitives.TZS_EMBLEM_VIEWBOX,
    FISH_LOGO_PATH: UiPrimitives.TZS_EMBLEM_PATH,
  }
}

/**
 * Mirror the canonical boot object under the legacy global that external plugin
 * bundles still read. The Tzs entry point writes `__TZS_BOOT__` only; this is the
 * single place the legacy name is installed.
 */
export function installLegacyBootAlias(): void {
  const g = globalThis as Record<string, unknown>
  if (g['__TZS_BOOT__'] !== undefined && g['__DSH_BOOT__'] === undefined) {
    g['__DSH_BOOT__'] = g['__TZS_BOOT__']
  }
}

export interface ClientAliasTarget {
  register(id: string, exports: Readonly<Record<string, unknown>>): void
  require(specifier: string): Record<string, unknown>
}

/**
 * Register every alias whose canonical target this bundle actually carries, and
 * install the legacy globals. Targets the platform module set does not include yet
 * are skipped: the table stays complete while the carried set grows, and a request
 * for a skipped name still resolves through {@link resolveClientDshAlias} once the
 * package lands in `PLATFORM_MODULES`.
 */
export function installClientCompatAliases(
  loader: ClientAliasTarget,
  options?: { readonly installGlobals?: boolean },
): void {
  for (const [legacySpec, canonicalSpec] of Object.entries(DSH_CLIENT_MODULE_ALIASES)) {
    try {
      loader.register(legacySpec, withLegacyPrimitives(legacySpec, loader.require(canonicalSpec)))
    } catch {
      // This bundle does not carry that package yet.
    }
  }

  if (options?.installGlobals === true) {
    ;(globalThis as Record<string, unknown>)['__ModuleLoader__'] = loader
    installLegacyBootAlias()
  }
}
