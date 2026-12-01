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

import type { TzsManifest, TzsPackageManifest } from './types.ts'

/** Resolve canonical `package.json.tzs`, falling back to legacy `package.json.dsh` for external plugins. */
export function readPackageTzsManifest(
  pkg: Pick<TzsPackageManifest, 'tzs' | 'dsh'> | null | undefined,
): TzsManifest | undefined {
  if (pkg === null || pkg === undefined) return undefined
  return pkg.tzs ?? pkg.dsh
}
