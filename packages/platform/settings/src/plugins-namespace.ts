// 复用形态: F4 | 来源: packages/client/ui-settings/src/index.ts:1
// sync-upstream: yes | 上游 `client/ui-settings` 仍随本仓演进，本文件只借它的入口形状
// （`Config` + `apply` + `configure({ auto: true })`），不复制其实现，故跟随升级。
/** The built-in `tzs.plugins` settings namespace: the registry keys of `§5.5`. */
import { readProfileBundlesOf, type ProfileContext } from '@tzs/app-boot'
import type { Context, Volatile } from '@tzs/cordis'
import z from '@tzs/schemastery'
import type {} from './index.ts'

/** Profile entry id of the built-in namespace. */
export const PLUGINS_NAMESPACE = 'tzs.plugins'

/** Refusal for a direct write to the projected bundle list. */
export const BUNDLES_READ_ONLY = 'tzs.plugins.bundles mirrors the profile manifest; change it through POST/DELETE /api/v1/plugins/bundles'

/** Registry keys of `§5.5`, live while the owning profile is loaded. */
export interface Config {
  /** Installed bundles, projected from the authoritative profile manifest. */
  bundles: Volatile<string[]>
  /** Per-plugin enable switches, authoritative in the workbench store. */
  enabled: Volatile<Record<string, boolean>>
  /** Local plugin directories registered by the operator. */
  local: Volatile<string[]>
  /** Requested permissions keyed by plugin name. */
  permissions: Volatile<Record<string, string[]>>
}

/** Form schema of {@link Config}; every key is live, so reads never remount the entry. */
export const Config = z.object({
  bundles: z.array(z.string()).default([]).volatile(),
  enabled: z.dict(z.boolean()).default({}).volatile(),
  local: z.array(z.string()).default([]).volatile(),
  permissions: z.dict(z.array(z.string())).default({}).volatile(),
})

/** Name reported in Loader diagnostics. */
export const name = PLUGINS_NAMESPACE

/** How often the projection re-reads the profile manifest, in milliseconds. */
const REFRESH_MS = 500

/** Publish the namespace and keep `bundles` equal to the profile manifest.
 *
 * The projection has to live in this entry rather than behind a getter: a volatile Config may
 * only hold plain data, and the settings service reads the Loader's effective config. The
 * manifest value is therefore pushed in through `entry.update`, the one path that commits
 * volatile references without remounting the plugin (`vendor/loader/src/config/entry.ts:160`).
 * The starting value comes from the entry's own config, so a freshly booted profile never
 * triggers a write before the first real manifest change.
 * @param ctx The entry's context.
 */
export function apply(ctx: Context): void {
  // `inject` rather than a declared dependency: the Host mounts `settings` after the profile
  // boots, so a manifest-level `inject` would leave this entry pending forever.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: true }, ctx.fiber))
  })
  ctx.effect(() => {
    const profile = ctx.profileContext
    const refresh = (): void => {
      const entry = ctx.fiber.entry
      if (entry === undefined) return
      let bundles: string[]
      try {
        bundles = readProfileBundlesOf('tzs', profile.dir)
      } catch (error) {
        // A manifest being replaced mid-read is the transaction's problem to report, not a
        // reason to take the settings namespace down with it.
        ctx.logger.warn(error)
        return
      }
      const current = (entry.options.config as { bundles?: unknown } | undefined)?.bundles
      if (JSON.stringify(current) === JSON.stringify(bundles)) return
      const config = { ...(entry.options.config as object | undefined), bundles }
      void entry.update({ config }).catch((error: unknown) => { ctx.logger.warn(error) })
    }
    const timer = setInterval(refresh, REFRESH_MS)
    // Deferred by one macrotask, not by one interval: the fiber is not `ACTIVE` while `apply` runs,
    // so an immediate `entry.update` would take the ordinary lifecycle path and remount this plugin
    // instead of committing the volatile ref. One tick later the projection is already correct, so a
    // profile that selects bundles never reports an empty list after boot.
    const first = setTimeout(refresh, 0)
    // A reload is the one moment the manifest and the running entry can disagree for long.
    const off = ctx.on('app-boot/config-reload', refresh)
    return () => { clearInterval(timer); clearTimeout(first); off() }
  })
}

/** Read the profile the projection mirrors, for hosts that mount this entry themselves. */
export type { ProfileContext }
