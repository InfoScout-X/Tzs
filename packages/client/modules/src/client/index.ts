/**
 * Browser half (the standard `./client` export): the module-system class and
 * wire contract, plus the enrollment plugin face. The module system itself is
 * built by the shell kernel BEFORE cordis exists (the bootstrap exception —
 * the mechanism that loads plugins cannot arrive through itself). The host
 * parser-preloads this ordinary client bundle into the pending registration
 * queue. The HTML-installed loader facade materializes this bundle and calls
 * its bootstrap export, which constructs the system and retains the same
 * exports for this package's graph row. The plugin face enrolls the module
 * system attached to its own Loader as `ctx.modules` and `ctx.clientModules`.
 * @module @tzs/client-modules/client
 */
import type { Context } from '@tzs/cordis'
import type { Loader } from '@tzs/cordis-plugin-loader'
import { ClientModuleSystem } from './system.ts'
import { parseBootManifest } from './manifest.ts'
import type { SyncedConfig, SyncedConfigService } from '@tzs/client-config/types'
import type {
  ClientBootstrapModule, ClientModuleCreateOptions, ClientModuleLoader, ClientModuleLoaderTarget,
} from './manifest.ts'

export { ClientModuleSystem }
export { tearDownEntryFiber } from './entry-lifecycle.ts'
export type { ClientReleaseChange } from './release-change.ts'
export type { ClientEntries, ClientEntryState } from './entries.ts'
export { exactPackageSpecifier, parseBootManifest, parseDshClient, stripClientSuffix } from './manifest.ts'
export { bootCriticalEntryIds } from './manifest.ts'
export type {
  BootManifest, BootModuleRow, BootPluginRow, ClientBootstrapModule, ClientBundleRegistration,
  ClientModuleCreateOptions, ClientModuleLoader, ClientModuleLoaderTarget, ClientModuleRecord,
  ClientModuleSystemOptions, TzsWindow,
  WebBootEntry, WebBootGraph, WebBootRelease,
} from './manifest.ts'

/**
 * Build the live module system from the HTML facade's materialized modules bundle.
 * @param target - Stable registration facade whose pending queue becomes the live sink.
 * @param bootstrapModule - This bundle's id and already-materialized exports.
 * @param options - Raw boot graph, delivered manifests, and optional bundle transport.
 * @returns The created module system.
 */
export function createClientModuleSystem(
  target: ClientModuleLoaderTarget,
  bootstrapModule: ClientBootstrapModule,
  options: ClientModuleCreateOptions,
): ClientModuleSystem {
  return new ClientModuleSystem({
    manifest: parseBootManifest(options.boot),
    staticModules: options.staticModules,
    registrationTarget: target,
    bootstrapModule,
    ...(options.loadBundle === undefined ? {} : { loadBundle: options.loadBundle }),
    ...(options.resolveAsset === undefined ? {} : { resolveAsset: options.resolveAsset }),
  })
}

/** Required service: the Loader whose internal module system and synced configuration this plugin publishes. */
export const inject = ['loader']

/**
 * Enroll the kernel-built module system as `ctx.modules` and `ctx.clientModules`,
 * plus its synced configuration lookup as `ctx.config`.
 *
 * Spec M10 queries the published seam by its contract name `clientModules`; the
 * `modules` spelling predates it and stays as a compatibility alias because
 * client bundles and the shell already inject it. Both names share one instance,
 * matching the Host half, where `ClientModuleRegistry` is `ctx.clientModules`.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  const loader: Loader = ctx.loader
  const modules = loader.internal as unknown as ClientModuleLoader | undefined
  if (modules?.version !== 'client') {
    throw new Error('client-modules: the Loader has no client module system')
  }
  ctx.reflect.provide('modules', modules)
  ctx.reflect.provide('clientModules', modules)
  const config: SyncedConfigService = {
    resolveConfigByPackage: <C>(packageName: string) => modules.entries.resolveConfigByPackage(packageName) as SyncedConfig<C> | undefined,
  }
  ctx.reflect.provide('config', config)
}
