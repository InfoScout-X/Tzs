/**
 * The `tzs` launcher: mount one profile's composition over the Cordis Loader,
 * wire fail-loud guards and bounded shutdown, and leave process lifetime to the
 * mounted plugins.
 *
 * Two entry shapes share this file. {@link runConfig} boots an explicit config
 * path with explicit patches — what M0 uses to prove the boot path, and what
 * tests drive. {@link runProfile} resolves a profile directory under
 * `$TZS_HOME/profiles/<name>`, stacks its patch layers, and boots the profile's
 * empty root config.
 * @module @tzs/cli/profile-boot
 */

import { dirname, join, resolve } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@tzs/cordis'
import {
  boot,
  initProfile,
  installFailLoud,
  loadProfile,
  PluginPackages,
  readProfilePatches,
  reportSkippedBundles,
  resolveProfileDir,
  PROFILE_PATCH_FILENAME,
  type ProfileContext,
} from '@tzs/app-boot'
import type { PatchOptions } from '@tzs/cordis-plugin-include'
import { resolveTzsHome, tzsPath } from '@tzs/home-paths'
import type { LaunchEnvironmentSnapshot } from '@tzs/launch-environment'
import { openStateDirectory, type OpenedState } from '@tzs/orchestration-store'
import { createProcessShutdown, type ProcessShutdown } from './process-shutdown.ts'
import { provideStateDirectory } from './state-service.ts'

/** Diagnostic prefix for every launcher-owned message. */
export const NAME = 'tzs'

/** The empty root entry list a profile tree patches over. */
const PROFILE_ROOT_CONFIG = `# tzs profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's tzs.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

/** Root config filename inside a profile directory. */
export const PROFILE_ROOT_FILENAME = 'cordis.yml'

/** Absolute path of this installation's package.json; both `src/` and `lib/` sit one level under `apps/cli`. */
export const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** The home-level user patch layer (`$TZS_HOME/cordis.patch.yml`), applied over every profile layer. */
export function homePatchPath(): string {
  return join(resolveTzsHome(), PROFILE_PATCH_FILENAME)
}

/** What a surface must supply to boot one tree. */
export interface RunConfigOptions {
  /** Absolute config path already resolved by {@link resolveConfigPath}. */
  configPath: string
  /** Patches applied over the included tree, in order. */
  patches?: readonly PatchOptions[]
  /**
   * State directory this Host owns. When set, the directory lock is taken before any plugin
   * mounts and the opened store is published as `orchestratorState`; when absent the tree boots
   * without orchestration state, which is what composition tests need.
   */
  stateDirectory?: string
  /**
   * How long to wait for a competing Host to release `stateDirectory`. Defaults to the store's
   * own wait, which is long enough for a restart and too long for a caller that wants the refusal.
   */
  stateWaitMs?: number
  /** Host setup run after Loader installation and before any config entry mounts. */
  prepare?: (ctx: Context) => Promise<void> | void
}

/** A booted application: the settled root context, its teardown, and its shutdown controller. */
export interface RunningApp {
  ctx: Context
  /**
   * Tears the application down: disposes the tree, closes the state directory, and removes this
   * launch's process listeners. Idempotent. A caller that only disposes `ctx.fiber` leaves the
   * state directory locked and the listeners installed, so hosts use this instead.
   */
  dispose(): Promise<void>
  /** Signal-driven exit path; prefer {@link RunningApp.dispose} when the process should survive. */
  shutdown: ProcessShutdown
}

/**
 * Boot one config path and return the settled tree.
 * @param options - config path, patches, state directory, and optional host preparation.
 * @returns the settled root context and a shutdown controller bound to it.
 * @throws after disposing startup resources; cleanup failures retain the original error.
 */
export async function runConfig(options: RunConfigOptions): Promise<RunningApp> {
  const app: { current?: Context; state?: OpenedState } = {}
  // Every listener this call installs is removed by `dispose`, so booting twice in one process
  // does not leave a stale SIGTERM handler or a fail-loud guard pointing at a dead tree.
  const uninstall: (() => void)[] = []
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => disposal ??= (async () => {
    try {
      await app.current?.fiber.dispose()
    } finally {
      // The store closes after the tree, never before it: a disposer may still write on the way
      // out, and closing first would turn those writes into "database is closed" errors.
      await app.state?.close()
      for (const undo of uninstall.splice(0).reverse()) undo()
    }
  })()
  try {
    const shutdown = createProcessShutdown(dispose)
    const signalShutdown = new AbortController()
    const interrupt = (code: number): void => {
      signalShutdown.abort()
      shutdown.interrupt(code)
    }
    // Signals own teardown throughout the startup window, not only after boot settles.
    const onTerm = (): void => { interrupt(0) }
    const onInt = (): void => { interrupt(130) }
    process.on('SIGTERM', onTerm)
    process.on('SIGINT', onInt)
    uninstall.push(() => {
      process.off('SIGTERM', onTerm)
      process.off('SIGINT', onInt)
    })
    uninstall.push(installFailLoud(NAME, process, async () => {
      await dispose()
    }))
    // The lock is taken before the first plugin mounts, so a second Host is refused here rather
    // than discovering the clash after both have written to the domain.
    const state = options.stateDirectory === undefined
      ? undefined
      : await openStateDirectory({
        directory: options.stateDirectory,
        ...options.stateWaitMs === undefined ? {} : { waitMs: options.stateWaitMs },
      })
    if (state !== undefined) app.state = state
    const ctx = await boot(NAME, options.configPath, [...options.patches ?? []], async (hostCtx) => {
      app.current = hostCtx
      if (state !== undefined) provideStateDirectory(hostCtx, state)
      // Mounted before any config-tree entry so every plugin's display metadata reader
      // resolves through one lookup table instead of each caller's own require paths.
      await hostCtx.plugin(PluginPackages)
      await options.prepare?.(hostCtx)
    })
    app.current = ctx
    return { ctx, dispose, shutdown }
  } catch (error) {
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'tzs: startup and cleanup failed')
    }
    throw error
  }
}

/** Options accepted by {@link runProfile}. */
export interface RunProfileOptions {
  /** Launched profile name (`tzs --profile <name>`). */
  profile: string
  /** Launch-time environment snapshot; exposed to plugins through `launchEnvironment`. */
  environment: LaunchEnvironmentSnapshot
  /** `--patch` overlay paths, in argv order. */
  patchFiles: readonly string[]
  /** Application-owned install anchor overriding {@link INSTALL_ANCHOR}. */
  installAnchor?: string
  /** Tzs home override; defaults to {@link resolveTzsHome}. */
  home?: string
}

/**
 * Boot one profile: resolve its directory, compose bundle layers plus its own
 * patch file plus argv overlays, then boot the profile's empty root over them.
 * @param options - profile name, environment snapshot, overlays, anchors.
 * @returns the settled root context and a shutdown controller bound to it.
 * @throws when the profile does not exist or any layer is malformed.
 */
export async function runProfile(options: RunProfileOptions): Promise<RunningApp> {
  const home = options.home ?? resolveTzsHome()
  const installAnchor = options.installAnchor ?? INSTALL_ANCHOR
  const dir = resolveProfileDir(options.profile, home)
  // The root config is an empty list by contract; only create it, never rewrite it.
  initProfile(dir, [])
  const rootConfigPath = join(dir, PROFILE_ROOT_FILENAME)
  if (!existsSync(rootConfigPath)) writeFileSync(rootConfigPath, PROFILE_ROOT_CONFIG)
  const profile = loadProfile(NAME, options.profile, installAnchor, home)
  reportSkippedBundles(NAME, profile)
  const context: ProfileContext = {
    name: options.profile,
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor,
    startedBundles: profile.layers.map(layer => layer.packageName),
    cwd: process.cwd(),
    home,
    overlayPaths: options.patchFiles.map(file => resolve(file)),
    telemetryDisabledEnv: process.env.TZS_TELEMETRY_DISABLED,
  }
  const configPath = join(profile.dir, PROFILE_ROOT_FILENAME)
  return runConfig({
    configPath,
    patches: readProfilePatches(NAME, context, profile),
    stateDirectory: tzsPath({ category: 'state', tzsHome: home }, 'orchestrator'),
    prepare: (ctx) => {
      ctx.provide('profileContext', context)
    },
  })
}

/** Directory of this checkout's `profiles/` folder; the M0 composition lives there. */
export function repositoryProfilesDir(): string {
  return resolve(dirname(INSTALL_ANCHOR), '..', '..', 'profiles')
}
