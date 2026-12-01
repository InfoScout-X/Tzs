/**
 * Public package manifest and plugin display types, with no runtime exports.
 * @module @tzs/package-manifest
 */

export type {
  ClientModuleStylesheetDescriptor,
  ClientModuleStyleContext,
  ClientModuleMeta,
  ClientModuleMetaFactory,
  ClientBundleRequire,
  ClientModuleFactory,
  TzsClientModuleManifest,
} from './client-module.ts'

export type {
  TzsBundleManifest,
  TzsClientManifest,
  TzsEnginesManifest,
  TzsManifest,
  TzsPackageManifest,
  TzsProfileManifest,
  LocalizedText,
  PluginLocalizedMeta,
} from './types.ts'

import type { TzsBundleManifest, TzsManifest, TzsPackageManifest } from './types.ts'

/** Resolve canonical `package.json.tzs`, falling back to legacy `package.json.dsh` for external plugins. */
export function readPackageTzsManifest(
  pkg: Pick<TzsPackageManifest, 'tzs' | 'dsh'> | null | undefined,
): TzsManifest | undefined {
  if (pkg === null || pkg === undefined) return undefined
  return pkg.tzs ?? pkg.dsh
}

/**
 * Read the bundle declaration of a package manifest (§5.3: `tzs.bundle`, then legacy `dsh.bundle`).
 *
 * The lookup happens at the `bundle` key, not at the manifest level: a package that declares a
 * canonical `tzs.client` while its bundle rows still live under the legacy `dsh.bundle` keeps
 * working, which is the shape a half-migrated external plugin has.
 *
 * @param pkg - a `package.json` object.
 * @returns the bundle declaration, or undefined when the package is not a bundle.
 */
export function readPackageBundle(
  pkg: Pick<TzsPackageManifest, 'tzs' | 'dsh'> | null | undefined,
): TzsBundleManifest | undefined {
  if (pkg === null || pkg === undefined) return undefined
  return pkg.tzs?.bundle ?? pkg.dsh?.bundle
}

/**
 * Read the `§5.3` profile bundle selection with one truth source at a time.
 *
 * `tzs.profile.bundles` wins outright when it is declared; `dsh.profile.bundles` is only
 * consulted when the canonical key is absent, so a half-migrated manifest cannot split the
 * selection between the two keys. A key that is declared but not a list of package names is a
 * defect in the manifest and throws instead of silently reading as "no bundles" — the failure
 * the split-brain gap produced was an install that appeared to succeed and selected nothing.
 *
 * @param pkg - a `package.json` object, the profile root or a bundle manifest.
 * @returns the selected bundle names in declaration order; empty when neither key is declared.
 * @throws TypeError when a declared key does not hold a list of package names.
 */
export function readProfileBundles(
  pkg: Pick<TzsPackageManifest, 'tzs' | 'dsh'> | null | undefined,
): string[] {
  if (pkg === null || pkg === undefined) return []
  const canonical = pkg.tzs?.profile?.bundles
  if (canonical !== undefined) return packageNameList(canonical, 'tzs.profile.bundles')
  const legacy = pkg.dsh?.profile?.bundles
  if (legacy !== undefined) return packageNameList(legacy, 'dsh.profile.bundles')
  return []
}

/**
 * Set the `§5.3` selection on a manifest, writing only the canonical key.
 *
 * The legacy key is dropped rather than mirrored: two copies of the same list drift the moment
 * one writer forgets the other, and the whole point of the split-brain fix is that exactly one
 * key decides. The input manifest is not mutated.
 *
 * @param pkg - manifest to update.
 * @param bundles - bundle names to record, in overlay order.
 * @returns a new manifest with `tzs.profile.bundles` set and `dsh.profile.bundles` removed.
 */
export function withProfileBundles<T extends Pick<TzsPackageManifest, 'tzs' | 'dsh'>>(
  pkg: T,
  bundles: readonly string[],
): T {
  // Read first: a declared-but-malformed selection must fail the write rather than be silently
  // replaced, because the operator needs the broken value to diagnose the manifest.
  readProfileBundles(pkg)
  const next: T = { ...pkg, tzs: { ...pkg.tzs, profile: { ...pkg.tzs?.profile, bundles: [...bundles] } } }
  if (pkg.dsh === undefined) return next
  const { profile, ...legacyRest } = pkg.dsh
  const { bundles: _dropped, ...profileRest } = profile ?? {}
  const legacy = { ...legacyRest, ...Object.keys(profileRest).length === 0 ? {} : { profile: profileRest } }
  // An emptied `dsh` block is noise that invites a later reader to treat it as declared.
  if (Object.keys(legacy).length === 0) {
    const { dsh: _empty, ...rest } = next
    return rest as T
  }
  return { ...next, dsh: legacy }
}

function packageNameList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry === '')) {
    throw new TypeError(`${field} must be a list of package names`)
  }
  return [...(value as string[])]
}
