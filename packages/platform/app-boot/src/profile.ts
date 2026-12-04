/**
 * Profile discovery, initialization, and patch-layer composition for the
 * `tzs --profile` launcher family.
 *
 * A profile is a directory under `$TZS_HOME/profiles/<name>` holding a
 * `package.json` (out-of-tree plugin dependencies plus the profile manifest
 * `tzs.profile` with its ordered `bundles` list) and a `cordis.patch.yml`
 * (the user's own patch layer, applied after every bundle layer). Bundles are
 * npm packages whose manifest declares
 * `"tzs": { "bundle": { "patch": "./cordis.patch.yml" } }` (one file, or an
 * ordered list of files); the tree is composed by applying each bundle's patch
 * lists in `tzs.profile.bundles` order over an empty entry list, then the
 * profile's own patches, then any launcher layers (`--patch` files and
 * flag-derived patches).
 *
 * Module resolution is two-anchor by construction: a bundle name resolves
 * first from the Tzs installation (the launcher's own package), then from the
 * profile directory. Pnpm-managed entries in the profile's `node_modules`
 * resolve first.
 * @module @tzs/app-boot/profile
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { EntryOptions } from '@tzs/cordis-plugin-loader'
import { applyEntryPatches, type PatchOptions } from '@tzs/cordis-plugin-include'
import { resolveTzsHome } from '@tzs/home-paths'
import {
  readPackageBundle,
  readProfileBundles,
  withProfileBundles,
  type TzsBundleManifest,
  type TzsPackageManifest,
} from '@tzs/package-manifest'
import { assertBundlePlatform } from './bundle-platform.ts'
import { evaluatePluginCompatibility, pluginCompatibilityWarning } from './plugin-compatibility.ts'
import { readProfileVersionExemptions } from './profile-compatibility.ts'
import { loadOverlayPatches } from './index.ts'

/** Directory under the Tzs home holding every profile. */
export const PROFILES_DIR = 'profiles'

/** The user patch layer inside a profile directory (hot-reloaded on long-lived surfaces). */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** Package metadata accepted by the profile reader; local profiles need no published identity. */
export type ProfileManifest = Partial<TzsPackageManifest>

/**
 * The patch files a bundle declares, as written: one file for a string
 * `patch`, the listed files in order for an array.
 * @param bundle - the bundle's `tzs.bundle` declaration, as read from package.json.
 * @returns the package-relative patch file paths in application order.
 * @throws {Error} when `patch` is neither a string nor a list of strings.
 */
export function bundlePatchFiles(bundle: TzsBundleManifest): string[] {
  const declared = typeof bundle.patch === 'string' ? [bundle.patch] : bundle.patch
  if (!Array.isArray(declared) || !declared.every(file => typeof file === 'string')) {
    throw new Error('tzs.bundle.patch must be a file path or a list of file paths')
  }
  return declared
}

/**
 * Resolve a bundle declaration to its ordered absolute patch files.
 * @param packageDir - absolute directory of the bundle package.
 * @param bundle - the bundle's `tzs.bundle` declaration, as read from package.json.
 * @returns the absolute patch file paths in application order.
 * @throws {Error} when `patch` is neither a string nor a list of strings.
 */
export function bundlePatchPaths(packageDir: string, bundle: TzsBundleManifest): string[] {
  return bundlePatchFiles(bundle).map(file => join(packageDir, file))
}

/** One resolved bundle layer of a profile. */
export interface ProfileLayer {
  /** The bundle's package name, as listed in `tzs.profile.bundles`. */
  packageName: string
  /** Absolute directory of the resolved bundle package. */
  packageDir: string
  /** Absolute paths of the bundle's patch files, in application order. */
  patchPaths: readonly string[]
  /** The parsed patch lists of every file, concatenated in application order. */
  patches: PatchOptions[]
}

/** A loaded profile: resolved bundle layers plus the user's own patch layer. */
export interface Profile {
  /** The profile name (its directory basename). */
  name: string
  /** Absolute profile directory. */
  dir: string
  /** Bundle layers in `tzs.profile.bundles` order. */
  layers: ProfileLayer[]
  /** Absolute path of the profile's own patch file. */
  patchPath: string
  /** The profile's own patches; empty when the file is absent. */
  patches: PatchOptions[]
  /** Selected bundles that contributed no layer, in `tzs.profile.bundles` order, with why. */
  skippedBundles: SkippedBundle[]
}

/** A selected bundle the profile could not load, or whose own Tzs requirements the profile does not exempt. */
export interface SkippedBundle {
  /** The bundle's package name from `tzs.profile.bundles`. */
  packageName: string
  /** The resolution, manifest, compatibility, or patch-loading failure. */
  reason: string
}

/**
 * Print each skipped bundle once; loading never prints, so launchers call this once per start.
 * @param binName - the diagnostic prefix.
 * @param profile - the loaded profile.
 */
export function reportSkippedBundles(binName: string, profile: Pick<Profile, 'skippedBundles'>): void {
  for (const { packageName, reason } of profile.skippedBundles) {
    process.stderr.write(`${binName}: skipping profile bundle ${JSON.stringify(packageName)}: ${reason}\n`)
  }
}

/**
 * Resolve a profile's directory under the Tzs home.
 * @param name - the profile name (`tzs --profile <name>`).
 * @param home - the Tzs home; defaults to {@link resolveTzsHome}.
 * @returns the absolute profile directory (which may not exist yet).
 */
export function resolveProfileDir(name: string, home: string = resolveTzsHome()): string {
  if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..'
    // Node reserves this name for dependency lookup.
    || name === 'node_modules') {
    throw new Error(`tzs: invalid profile name ${JSON.stringify(name)}`)
  }
  return join(home, PROFILES_DIR, name)
}

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this tzs profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

// The hoisted linker gives out-of-tree plugins a flat node_modules whose
// missing peers (cordis and friends) use the runtime resolution, so every plugin shares the
// installation's single cordis instance instead of a duplicate. pnpm ≥10
// reads its settings from pnpm-workspace.yaml, not .npmrc.
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/**
 * Initialize a profile directory: manifest, empty user patch layer, and the
 * pnpm settings out-of-tree plugins need. Existing files are never touched,
 * so re-running is a no-op on an initialized profile.
 * @param dir - the profile directory from {@link resolveProfileDir}.
 * @param bundles - the initial `tzs.profile.bundles` layer list.
 */
export function initProfile(dir: string, bundles: readonly string[]): void {
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const manifest: ProfileManifest & { private: boolean } = {
      name: `tzs-profile-${basename(dir)}`,
      version: '0.0.0',
      private: true,
      dependencies: {},
      tzs: { profile: { bundles: [...bundles] } },
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE)
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)
}

/** Where the bundle installer records every mutation it applied to this profile. */
const OPERATIONS_LOG_PATH = join('.plugin-manager', 'operations.json')

/**
 * Whether the installer ever wrote an operation into this profile.
 *
 * The log file itself is not the signal: the installer creates it on every launch to hold the
 * `revision` counter, so an untouched profile still has one with an empty `operations` list.
 * Only a recorded operation proves the operator installed or removed something.
 * @param dir - the profile directory.
 * @returns whether the operations log holds at least one operation.
 */
function hasRecordedOperations(dir: string): boolean {
  const path = join(dir, OPERATIONS_LOG_PATH)
  if (!existsSync(path)) return false
  try {
    const log = JSON.parse(readFileSync(path, 'utf8')) as { operations?: unknown }
    return Array.isArray(log.operations) && log.operations.length > 0
  } catch {
    // An unreadable log may still describe an operator's choice; never seed over that.
    return true
  }
}

/**
 * Hand a profile that has never carried a selection its installation default (§5.8).
 *
 * A profile an earlier release initialized with an empty `bundles` list keeps that list: the
 * default is written only while nothing proves the operator had a say, i.e. the selection is
 * still empty *and* the operations log records no install or removal. A recorded operation
 * survives every restart, so a bundle the operator switched off never comes back.
 * @param dir - the profile directory.
 * @param bundles - the default layer list to write when the profile is untouched.
 * @returns whether the manifest was written.
 */
export function seedDefaultBundles(dir: string, bundles: readonly string[]): boolean {
  if (bundles.length === 0 || !existsSync(join(dir, 'package.json'))) return false
  if (hasRecordedOperations(dir)) return false
  if (readProfileBundlesOf('tzs', dir).length > 0) return false
  writeProfileBundles(dir, bundles)
  return true
}

/** Directory where the link backend of an early release projected bundle-carried packages into a profile. */
const LINK_PROJECTION_DIR = '.tzs-module-fallback'

/**
 * Remove the package projections a link-backend launch left in a profile.
 * Only symlinks under the profile's `node_modules` whose target lies inside
 * `<profile>/.tzs-module-fallback/node_modules` are unlinked, then that directory is removed;
 * pnpm-installed packages and every other symlink stay. A profile without the directory is untouched.
 * @param dir - the profile directory.
 */
export function removeLinkProjections(dir: string): void {
  const owned = join(dir, LINK_PROJECTION_DIR)
  if (!existsSync(owned)) return
  const ownedModules = join(owned, 'node_modules')
  for (const link of symlinksUnder(join(dir, 'node_modules'))) {
    if (pointsInto(link, ownedModules)) unlinkSync(link)
  }
  rmSync(owned, { recursive: true, force: true })
}

/** Top-level and scoped entries under a node_modules directory that are symlinks or junctions. */
function symlinksUnder(modules: string): string[] {
  const links: string[] = []
  if (!existsSync(modules)) return links
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    const path = join(modules, entry.name)
    if (entry.isSymbolicLink()) {
      links.push(path)
    } else if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of readdirSync(path, { withFileTypes: true })) {
        if (child.isSymbolicLink()) links.push(join(path, child.name))
      }
    }
  }
  return links
}

/** Whether a symlink's target directory is `root` or lies below it. */
function pointsInto(link: string, root: string): boolean {
  try {
    const target = resolve(dirname(link), readlinkSync(link))
    const parent = realpathSync.native(dirname(target))
    const rootPath = realpathSync.native(root)
    return parent === rootPath || parent.startsWith(rootPath + sep)
  } catch (error) {
    // A target whose parent no longer exists cannot be one of the projections this launch owns.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Read a profile's manifest.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory.
 * @returns the parsed manifest.
 */
export function readProfileManifest(binName: string, dir: string): ProfileManifest {
  const path = join(dir, 'package.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read profile manifest ${path}: ${String(error)}`)
  }
  // The field checks below validate the file data before trusting the parse type.
  const parsed = JSON.parse(raw) as ProfileManifest | null
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${binName}: profile manifest ${path} must hold a JSON object`)
  }
  return parsed
}

/**
 * Write a profile's manifest back (2-space JSON, trailing newline).
 * @param dir - the profile directory.
 * @param manifest - the manifest value to persist.
 */
export function writeProfileManifest(dir: string, manifest: ProfileManifest): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
}

/**
 * Read the `§5.3` bundle selection from a profile, without touching the disk twice.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory.
 * @returns the selected bundle names in overlay order.
 * @throws Error when a declared selection key does not hold a list of package names.
 */
export function readProfileBundlesOf(binName: string, dir: string): string[] {
  const manifest = readProfileManifest(binName, dir)
  try {
    return readProfileBundles(manifest)
  } catch (error) {
    throw new Error(`${binName}: ${join(dir, 'package.json')}: ${String(error)}`, { cause: error })
  }
}

/**
 * Replace the `§5.3` bundle selection of a profile, keeping exactly one truth source.
 *
 * The write goes through {@link writeProfileManifest} so the profile keeps its 2-space layout,
 * and `dsh.profile.bundles` is dropped rather than mirrored: two lists drift the first time a
 * writer updates only one of them.
 *
 * @param dir - the profile directory.
 * @param bundles - bundle names to record, in overlay order.
 */
export function writeProfileBundles(dir: string, bundles: readonly string[]): void {
  const manifest = readProfileManifest('tzs', dir)
  writeProfileManifest(dir, withProfileBundles(manifest, bundles))
}

/**
 * Resolve a package's root directory from one anchor without depending on the
 * package exporting `./package.json` (`require.resolve` would need that):
 * probe the require resolution paths for a directory holding the named
 * manifest. This is Node's own node_modules lookup order, so the result
 * matches what the Loader would import from the same anchor, and
 * `existsSync` follows the symlinks pnpm's isolated layout uses.
 */
function packageDirFromAnchor(anchor: string, packageName: string): string | undefined {
  // resolve.paths returns null only for builtins, which no bundle name is.
  for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/**
 * Resolve one bundle package's directory: installation anchor first, then the
 * profile directory. The installation-first order is the contract that the
 * in-box bundles always come from the same installation as the running tzs,
 * never from a profile-local copy. Resolution does not require the package to
 * export `./package.json`.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param packageName - the bundle's package name from `tzs.profile.bundles`.
 * @param installAnchor - absolute path of a file inside the tzs app package (its package.json).
 * @param profileDir - the profile directory (second anchor).
 * @returns the bundle package's absolute directory.
 */
function resolveLinkDependencyDir(profileDir: string, packageName: string): string | undefined {
  const pkgJsonPath = join(profileDir, 'package.json')
  if (!existsSync(pkgJsonPath)) return undefined
  let deps: Record<string, unknown> | undefined
  try {
    const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { dependencies?: unknown }
    if (raw.dependencies !== null && typeof raw.dependencies === 'object' && !Array.isArray(raw.dependencies)) {
      deps = raw.dependencies as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  const spec = deps?.[packageName]
  if (typeof spec !== 'string') return undefined
  let targetRaw: string | undefined
  if (spec.startsWith('link:')) targetRaw = spec.slice('link:'.length).trim()
  else if (spec.startsWith('file:')) targetRaw = spec.slice('file:'.length).trim()
  if (targetRaw === undefined || targetRaw === '') return undefined
  const candidate = resolve(profileDir, targetRaw)
  if (existsSync(join(candidate, 'package.json'))) return candidate
  if (existsSync(candidate)) {
    try {
      const subDirs = readdirSync(candidate, { withFileTypes: true }).filter((d) => d.isDirectory())
      if (subDirs.length === 1) {
        const nested = join(candidate, subDirs[0]!.name)
        if (existsSync(join(nested, 'package.json'))) return nested
      }
    } catch {
      // ignore unreadable directory
    }
  }
  return undefined
}

export function resolveBundleDir(
  binName: string, packageName: string, installAnchor: string, profileDir: string,
): string {
  for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {
    const dir = packageDirFromAnchor(anchor, packageName)
    if (dir !== undefined) return dir
  }
  const linkedDir = resolveLinkDependencyDir(profileDir, packageName)
  if (linkedDir !== undefined) return linkedDir
  throw new Error(
    `${binName}: cannot resolve profile bundle ${JSON.stringify(packageName)} from the tzs installation or ${profileDir}; `
    + `run 'tzs plugin --profile ${basename(profileDir)} install' if its dependency is not installed`,
  )
}

/**
 * Load an already initialized profile directory without resolving it through
 * the shared Tzs home. This is used by application-owned profiles whose
 * package project and lifecycle belong to that application.
 * Unreadable bundles, unsupported Host platforms, and bundles whose own tzs
 * requirements the profile does not exempt are skipped without changing the
 * manifest and listed in `skippedBundles`; nothing is printed.
 * @param binName - the diagnostic prefix on thrown errors.
 * @param dir - absolute profile package directory.
 * @param installAnchor - absolute path of the owning tzs app's package.json.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`;
 * `resolveBundle` answers for bundles the app itself ships, before the
 * dependency walk would report them missing.
 * @returns the successfully loaded bundle layers and optional user patch layer.
 */
export function loadProfileDirectory(
  binName: string,
  dir: string,
  installAnchor: string,
  options: { userLayer?: boolean; resolveBundle?: ((packageName: string) => string | undefined) | undefined } = {},
): Profile {
  const bundles = readProfileBundlesOf(binName, dir)
  const layers: ProfileLayer[] = []
  const skippedBundles: SkippedBundle[] = []
  const exemptions = bundles.length === 0 ? {} : readProfileVersionExemptions(dir)
  for (const packageName of bundles) {
    try {
      const packageDir = options.resolveBundle?.(packageName)
        ?? resolveBundleDir(binName, packageName, installAnchor, dir)
      const bundleManifest = readProfileManifest(binName, packageDir)
      const bundle = readPackageBundle(bundleManifest)
      if (bundle === undefined) {
        throw new Error(`${binName}: profile bundle ${JSON.stringify(packageName)} declares no tzs.bundle in its package.json`)
      }
      assertBundlePlatform(bundle.platforms, process.platform)
      // A bundle is not a plugin row, so row admission never reads its own tzs requirements.
      const issue = evaluatePluginCompatibility(bundleManifest, exemptions)
      if (issue !== undefined && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue))
      const patchPaths = bundlePatchPaths(packageDir, bundle)
      const patches = patchPaths.flatMap(patchPath => loadOverlayPatches(binName, patchPath))
      layers.push({ packageName, packageDir, patchPaths, patches })
    } catch (error) {
      skippedBundles.push({ packageName, reason: String(error) })
    }
  }
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  const patches = options.userLayer !== false && existsSync(patchPath)
    ? loadOverlayPatches(binName, patchPath)
    : []
  return { name: basename(dir), dir, layers, patchPath, patches, skippedBundles }
}

/**
 * Load a profile: resolve every `tzs.profile.bundles` entry to its patch
 * layer and parse the profile's own patch file. Unreadable bundles and
 * unsupported Host platforms are skipped and listed in `skippedBundles`;
 * profile manifest and user patch errors still throw.
 * @param binName - the diagnostic prefix on thrown errors.
 * @param name - the profile name.
 * @param installAnchor - absolute path of the tzs app's package.json (first resolution anchor).
 * @param home - the Tzs home; defaults to {@link resolveTzsHome}.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`, so a
 * bundles-only consumer cannot fail on a broken user layer.
 * @returns the loaded profile (empty `patches` when the user layer is skipped).
 */
export function loadProfile(
  binName: string, name: string, installAnchor: string, home: string = resolveTzsHome(),
  options: { userLayer?: boolean } = {},
): Profile {
  const dir = resolveProfileDir(name, home)
  if (!existsSync(join(dir, 'package.json'))) {
    throw new Error(
      `${binName}: profile ${JSON.stringify(name)} does not exist; create it with 'tzs plugin --profile ${name} add <package>'`,
    )
  }
  removeLinkProjections(dir)
  return loadProfileDirectory(binName, dir, installAnchor, options)
}

/**
 * Compose patch layers into the effective entry list over an empty root —
 * the same single `applyEntryPatches` call the boot include makes, so flag
 * derivation and config dumps see exactly what mounts.
 * @param layers - patch lists in application order.
 * @param warn - sink for skipped-patch diagnostics; defaults to silent (boot repeats them).
 * @returns the composed entry list.
 */
export function composeEntries(
  layers: readonly PatchOptions[][], warn: (message: string) => void = () => {},
): EntryOptions[] {
  return applyEntryPatches([], structuredClone(layers.flat()), (message: string, ...args: unknown[]) => {
    let index = 0
    warn(message.replace(/%C/g, () => JSON.stringify(args[index++])))
  }).data
}
