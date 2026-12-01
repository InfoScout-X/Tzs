/**
 * Deterministic package lookup for configured plugin specifiers.
 *
 * Tzs publishes the resolution table through the profile layer rather than a
 * runtime interception: `packageOf` falls back to Node's own lookup order and
 * `metaOf` reads display metadata without importing the target module.
 * @module @tzs/app-boot/plugin-packages
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Service, type Context } from '@tzs/cordis'
import type { PluginLocalizedMeta } from '@tzs/package-manifest'
import { readPluginMeta } from './package-meta.ts'
import { barePackageName } from './specifier.ts'

/** Runtime module resolution metadata published for hot profile recomposition. */
export interface RuntimeResolution {
  readonly entries: readonly { readonly scope: string; readonly packageDir: string }[]
  readonly linkedRoots: readonly { readonly realPath: string }[]
}

/** The package that owns a resolved module. */
export interface PluginPackage {
  /** Manifest package name. */
  name: string
  /** Manifest version when declared. */
  version: string | undefined
  /** Absolute package directory. */
  dir: string
  /** Absolute package.json path. */
  manifestPath: string
  /** Parsed manifest shared by metadata readers. */
  manifest: Record<string, unknown>
}

/** Optional resolution table owned by {@link PluginPackages}. */
export interface PluginPackagesConfig {
  /** Complete package table; omit it to expose native package lookup only. */
  resolution?: RuntimeResolution
}

declare module '@tzs/cordis' {
  interface Context {
    /** Optional package lookup; absent when a composition resolves through Node alone. */
    pluginPackages?: PluginPackages
  }
}

function readPackage(dir: string, fallbackName: string): PluginPackage | undefined {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return undefined
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  const name = manifest.name
  const version = manifest.version
  return {
    name: typeof name === 'string' ? name : fallbackName,
    version: typeof version === 'string' ? version : undefined,
    dir,
    manifestPath,
    manifest,
  }
}

function packageDirFromParent(name: string, parentURL: string): string | undefined {
  for (const searchPath of createRequire(parentURL).resolve.paths(name) as string[]) {
    const candidate = join(searchPath, name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/**
 * A package table the running process cannot adopt.
 *
 * Tzs publishes the resolution at boot and has no interception layer, so a
 * changed table always waits for the restart the caller already reports. The
 * type exists so callers can tell "this needs a restart" from a real failure.
 */
export class ResolutionRestartRequired extends Error {
  /** @param message diagnostic naming what could not be adopted. */
  constructor(message: string) {
    super(message)
    this.name = 'ResolutionRestartRequired'
  }
}

/** Package lookup shared by metadata consumers in one profile process. */
export class PluginPackages extends Service {
  private packages = new Map<string, PluginPackage | undefined>()
  private current: RuntimeResolution | undefined

  constructor(ctx: Context, config: PluginPackagesConfig = {}) {
    super(ctx, 'pluginPackages')
    this.current = config.resolution
  }

  /** The published runtime resolution, or `undefined` when Node resolves packages alone. */
  get resolution(): RuntimeResolution | undefined {
    return this.current
  }

  /**
   * Publish a complete successor generation for this process.
   * Publication does not unload modules or clear Node caches.
   * @param successor - the next complete resolution table.
   */
  replace(successor: RuntimeResolution): void {
    this.current = successor
    this.packages = new Map()
  }

  /**
   * Recompose the table from the profile on disk.
   *
   * Tzs has no runtime interception, so nothing recomputed here could take
   * effect without a restart: this reports that instead of pretending.
   */
  async refresh(): Promise<void> {
    throw new ResolutionRestartRequired('plugin-packages: the profile resolution is fixed at boot; restart to publish a new package table')
  }

  /**
   * Locate the package named by a specifier without requiring a package export.
   * @param specifier - module specifier whose package owns the requested module.
   * @param parentURL - URL whose Node lookup order applies.
   * @returns the parsed package, or undefined when no package owns the request.
   */
  packageOf(specifier: string, parentURL: string): PluginPackage | undefined {
    const name = barePackageName(specifier)
    if (name === undefined) return undefined
    const dir = packageDirFromParent(name, parentURL)
    if (dir === undefined) return undefined
    const key = JSON.stringify({ dir, name })
    if (!this.packages.has(key)) this.packages.set(key, readPackage(dir, name))
    return this.packages.get(key)
  }

  /**
   * Read display metadata without loading or activating the target plugin.
   * @param specifier - configured package module, including package subpaths.
   * @param parentURL - owning Loader tree's resolution base.
   * @returns local display metadata or its diagnostic; undefined for non-package requests or absent metadata.
   */
  metaOf(specifier: string, parentURL: string): PluginLocalizedMeta | undefined {
    return readPluginMeta(specifier, parentURL)
  }
}
