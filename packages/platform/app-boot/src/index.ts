/**
 * Shared boot glue for `tzs` profiles: load the gitignored `.env`, install the
 * fail-loud Loader guards, resolve the config path (snapshot-aware), load the
 * optional user patch layers from the Tzs home (`~/.tzs`), expose its path
 * resolver to config expressions, and drive the Cordis Loader against a leaf
 * `cordis.yml` until the tree settles.
 *
 * The account, marketplace, and product-telemetry glue of the harness this
 * launcher was derived from is not part of this module: profiles carry every
 * plugin, and the composition owns its own compatibility policy.
 * @module @tzs/app-boot
 */

import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { inspect, parseEnv } from 'node:util'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { Context, type FiberState } from '@tzs/cordis'
import Loader, {
  EntryTree, EntryValidationError, formatIssues, relocate, validateOptions, type Entry, type EntryGroup, type EntryOptions,
} from '@tzs/cordis-plugin-loader'
import Include, { applyEntryPatches, parseEntryYaml, stringifyEntryYaml, type PatchOptions } from '@tzs/cordis-plugin-include'
import Group from '@tzs/cordis-plugin-group'
import { resolveTzsHome, tzsHomePath, tzsPath } from '@tzs/home-paths'
import { createLaunchEnvironmentSnapshot, type LaunchEnvironmentSnapshot } from '@tzs/launch-environment'
import { captureStartupComposition, type StartupCompositionDiagnostic } from './startup-diagnostics.ts'
export type { StartupCompositionDiagnostic, StartupPluginState, StartupServiceState } from './startup-diagnostics.ts'

export { readBundlePatches, readProfilePatches, resolveTelemetryPatch, type ProfileContext, type ProfilePnpmInvocation } from './profile-context.ts'
export { getTzsRuntimeVersion, evaluatePluginCompatibility, pluginCompatibilityWarning, type PluginCompatibility } from './plugin-compatibility.ts'
export {
  PROFILE_COMPATIBILITY_FILENAME, readProfileCompatibility, readProfileVersionExemptions,
  setProfileVersionExemption, validatePluginVersionExemption, type ProfileCompatibility,
} from './profile-compatibility.ts'
export { prepareProfileEntries, prepareProfilePatches } from './compatibility-preflight.ts'
import { prepareProfilePatches } from './compatibility-preflight.ts'
export { readPluginMeta, resolvePluginResource } from './package-meta.ts'
export {
  PluginPackages,
  ResolutionRestartRequired,
  type PluginPackage,
  type PluginPackagesConfig,
  type RuntimeResolution,
} from './plugin-packages.ts'
export { assertBundlePlatform, UnsupportedBundlePlatformError } from './bundle-platform.ts'
export {
  composeEntries,
  bundlePatchFiles,
  bundlePatchPaths,
  initProfile,
  removeLinkProjections,
  loadProfile,
  loadProfileDirectory,
  PROFILE_PATCH_FILENAME,
  PROFILES_DIR,
  readProfileBundlesOf,
  readProfileManifest,
  reportSkippedBundles,
  resolveBundleDir,
  resolveProfileDir,
  seedDefaultBundles,
  writeProfileBundles,
  writeProfileManifest,
  type Profile,
  type ProfileLayer,
  type SkippedBundle,
  type ProfileManifest,
} from './profile.ts'

declare module '@tzs/cordis' {
  interface Context {
    /** Tzs-home path resolver available to Loader `!!js` config expressions. */
    tzsHomePath?: typeof tzsHomePath
    /** Tzs-home category path resolver available to Loader `!!js` config expressions. */
    tzsPath?: typeof tzsPath
  }
  interface Events {
    /** Emitted after profile recomposition reconciles active plugin configuration. */
    'app-boot/config-reload'(): void
  }
}

/**
 * Resolve the config to boot. Replay swaps a `cordis.yml` basename for
 * `cordis.snapshot.yml` in the same directory; every other mode keeps the path.
 * @param configPath - the requested config path (absolute, or relative to `cwd`).
 * @param snapshotMode - the bin's snapshot mode value; only `'replay'` swaps the basename.
 * @param cwd - the base a relative `configPath` resolves against.
 * @returns the absolute path of the config to boot.
 */
export function resolveConfigPath(
  configPath: string, snapshotMode: string | undefined, cwd: string = process.cwd(),
): string {
  const absolute = resolve(cwd, configPath)
  if (snapshotMode !== 'replay') return absolute
  const dir = dirname(absolute)
  const replayName = basename(absolute).replace(/cordis\.ya?ml$/, 'cordis.snapshot.yml')
  return resolve(dir, replayName)
}

/**
 * Load the optional gitignored `.env` from `dir`. Missing files fall back to the
 * ambient environment; other read failures are reported through `warn`.
 * @param binName - the diagnostic prefix on the warn line.
 * @param dir - the directory whose `.env` to load.
 * @param warn - sink for the one-line misconfiguration diagnostic.
 */
export function loadEnv(
  binName: string, dir: string = process.cwd(),
  warn: (line: string) => void = line => void process.stderr.write(line),
): void {
  try {
    process.loadEnvFile(resolve(dir, '.env'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      warn(`${binName}: failed to load .env: ${String(error)}\n`)
    }
    // ENOENT (no .env) is fine — rely on the ambient environment.
  }
}

/** Exact names no discovered file may set: they decide how this process starts or reaches the network. */
const BOOTSTRAP_NAMES = new Set([
  // Process launch and module resolution.
  'PATH', 'HOME', 'USERPROFILE', 'SHELL',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  // Interpreter startup hooks.
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
  'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  'PYTHONHOME',
  // Version-control hooks, config redirects, and ambient command selectors.
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR',
  'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
  'EDITOR', 'VISUAL', 'PAGER', 'BROWSER',
  // Network reach and trust.
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
])

/** Name prefixes no discovered file may set. */
const BOOTSTRAP_PREFIXES = ['TZS_', 'XDG_', 'DYLD_', 'BASH_FUNC_']

/** Proxy names the Tzs-home `.env` may set in any letter case: proxy clients read both spellings. */
const HOME_LAYER_PROXY_NAMES = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])

/**
 * Whether the Tzs-home `.env` alone may set a bootstrap-only name. Each such
 * name chooses where requests go; the invoking directory's file arrives with a
 * clone and keeps refusing them, while the home file is the user's own.
 * @param name - the variable name as the file spells it.
 * @returns true for a proxy name in any letter case.
 */
function isHomeLayerRouteName(name: string): boolean {
  return HOME_LAYER_PROXY_NAMES.has(name.toUpperCase())
}

/**
 * Whether a variable may come only from the inherited process environment.
 * @param name - the variable name.
 * @returns true when only the inherited environment may supply it.
 */
function isBootstrapOnly(name: string): boolean {
  const upper = name.toUpperCase()
  return BOOTSTRAP_NAMES.has(upper) || BOOTSTRAP_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/**
 * Parse one directory's `.env` without applying it, rejecting bootstrap-only
 * names before any value is materialized.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the directory whose `.env` to read.
 * @param warn - sink for the one-line unreadable-file diagnostic.
 * @param home - the resolved Tzs home; when `dir` is it, route names are allowed.
 * @returns the parsed entries, or `undefined` when the file is absent or unreadable.
 * @throws when the file declares a name this layer may not set.
 */
function readEnvLayer(
  binName: string, dir: string, warn: (line: string) => void, home: string,
): { path: string; values: Record<string, string> } | undefined {
  const path = resolve(dir, '.env')
  const isHome = resolve(dir) === home
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      warn(`${binName}: failed to load .env: ${String(error)}\n`)
    }
    // ENOENT (no .env) is fine — rely on the ambient environment.
    return undefined
  }
  // Parse once so validation and materialization use exactly the same entries.
  const values = parseEnv(content) as Record<string, string>
  for (const name of Object.keys(values)) {
    if (!isBootstrapOnly(name)) continue
    const homeLayerName = isHomeLayerRouteName(name)
    if (isHome && homeLayerName) continue
    const homeEnv = resolve(home, '.env')
    const remedy = homeLayerName
      ? `export ${name}, or put it in ${homeEnv}, which does not travel with a repository`
      : `export ${name} instead of putting it in a .env file`
    throw new Error(
      `${binName}: ${path} sets "${name}", which only the launching environment may set`
      + ' (it decides how this process starts, where its code and instructions load from, or how it'
      + ` reaches the network); ${remedy}`,
    )
  }
  return { path, values }
}

/**
 * Load the product CLI's inherited > invoking-directory `.env` > Tzs-home
 * `.env` snapshot. The Tzs home resolves before either file; both files are
 * checked before either is applied, and accepted values are materialized
 * without replacing inherited ones. The snapshot preserves which layer
 * supplied each value.
 * @param binName - the diagnostic prefix on the diagnostics.
 * @param cwd - the invoking directory whose `.env` is the project layer.
 * @param warn - sink for the one-line misconfiguration diagnostics.
 * @returns this run's frozen environment snapshot.
 * @throws when either file declares a bootstrap-only variable, except route names in the Tzs-home file.
 */
export function loadLayeredEnv(
  binName: string, cwd: string = process.cwd(),
  warn: (line: string) => void = line => void process.stderr.write(line),
): LaunchEnvironmentSnapshot {
  const home = resolveTzsHome()
  const inherited = { ...process.env } as Record<string, string>
  // Parse both layers first: a rejection must not leave one file applied.
  const project = readEnvLayer(binName, cwd, warn, home)
  const user = home === resolve(cwd) ? undefined : readEnvLayer(binName, home, warn, home)
  // Apply the checked values without replacing a higher-ranked name.
  for (const layer of [project, user]) {
    if (layer === undefined) continue
    for (const [name, value] of Object.entries(layer.values)) {
      if (process.env[name] === undefined) process.env[name] = value
    }
  }
  return createLaunchEnvironmentSnapshot([
    { source: 'process', values: inherited },
    ...project === undefined ? [] : [{ source: 'project-env' as const, path: project.path, values: project.values }],
    ...user === undefined ? [] : [{ source: 'user-env' as const, path: user.path, values: user.values }],
  ])
}

// Keyed on the context itself through a global symbol, not a module-level WeakMap: a checkout can
// hold two `app-boot` module instances (host imports `src`, a bundle row resolving through the
// install anchor imports `lib`), and a WeakMap in one is invisible to the other. The context is
// the same object in both, so the root Include must live there — otherwise `config-editor` asks
// the other copy to reload a profile it has never mounted.
const BOOTSTRAP_INCLUDE = Symbol.for('tzs.app-boot.bootstrap-include')

function rememberRootInclude(ctx: Context, entry: Entry): void {
  ;(ctx as unknown as Record<symbol, Entry>)[BOOTSTRAP_INCLUDE] = entry
}

function rootIncludeOf(ctx: Context): Entry | undefined {
  return (ctx as unknown as Record<symbol, Entry | undefined>)[BOOTSTRAP_INCLUDE]
}

/**
 * Load an optional patch-list file: a top-level YAML array of loader patch
 * entries (the Include plugin's `PatchOptions`): id-targeted config overrides
 * and `insert` lists, with `!!js` expressions allowed. A missing file means
 * "no layer"; an unreadable, unparsable, or non-array file throws — a present
 * patch file that cannot apply is a misconfiguration and must fail loud at
 * boot, never be silently skipped.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param file - absolute path of the patch file.
 * @returns the parsed patches, or `undefined` when the file does not exist.
 */
export function loadOptionalPatches(binName: string, file: string): PatchOptions[] | undefined {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
    throw new Error(`${binName}: failed to read patches ${file}: ${String(error)}`)
  }
  return parsePatchList(binName, file, content, 'patches')
}

/**
 * Load a required overlay patch list: a bundle's `cordis.patch.yml` or a
 * `--patch <path>` overlay. Same file format as {@link loadOptionalPatches},
 * but a missing file throws, because the caller named this file — its absence
 * is a misconfiguration, not "no overlay".
 * @param binName - the diagnostic prefix on the thrown error.
 * @param file - absolute path of the overlay file.
 * @returns the parsed patch list.
 */
export function loadOverlayPatches(binName: string, file: string): PatchOptions[] {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read overlay ${file}: ${String(error)}`)
  }
  return parsePatchList(binName, file, content, 'overlay')
}

/** Convert inserted filesystem paths to file URLs, anchoring relative paths beside the patch; keep assertion names literal. */
function anchorInsertedPluginNames(patches: PatchOptions[], file: string): PatchOptions[] {
  const base = dirname(resolve(file))
  const visit = (entry: EntryOptions): void => {
    if (typeof entry.name === 'string' && (isAbsolute(entry.name) || entry.name.startsWith('./') || entry.name.startsWith('../'))) {
      entry.name = pathToFileURL(resolve(base, entry.name)).href
    }
    if (entry.group && Array.isArray(entry.config)) entry.config.forEach(visit)
  }
  for (const patch of patches) patch.insert?.forEach(visit)
  return patches
}

/**
 * Parse one loader patch list: a top-level YAML array of the Include plugin's
 * `PatchOptions`. Every invalid field or value throws, because a patch file
 * that cannot be applied at all is a misconfiguration; a single patch whose
 * target row is absent stays a per-entry Loader warning, so one overlay shared
 * across surfaces does not have to match every tree.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param file - the source path, quoted in errors.
 * @param content - the file's text.
 * @param label - what to call this list in errors (`patches`, `overlay`).
 * @returns the parsed patch list.
 */
function parsePatchList(
  binName: string, file: string, content: string, label: string,
): PatchOptions[] {
  let parsed: unknown
  try {
    parsed = parseEntryYaml(content)
  } catch (error) {
    throw new Error(`${binName}: failed to parse ${label} ${file}: ${String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${binName}: ${label} ${file} must be a top-level YAML array of loader patch entries`)
  }
  parsed.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${binName}: ${label} entry ${index + 1} in ${file} must be a mapping (a loader patch entry)`)
    }
  })
  return anchorInsertedPluginNames(parsed as PatchOptions[], file)
}

/** One overlay patch list with the source label printed in dump comments. */
export interface ConfigDumpLayer {
  /** Source name shown in dump comments (a file basename or path). */
  label: string
  /** The layer's patches, from {@link loadOverlayPatches} / {@link loadOptionalPatches}. */
  patches: PatchOptions[]
}

/**
 * Compose the configured entry list and render it as YAML in the include's
 * dialect (`!!js` expressions print verbatim, unevaluated). Every run of rows
 * from the same layer is preceded by a `# ==` comment naming the layer, so the
 * output stays a loadable document while showing where each section came from.
 * @param binName - the diagnostic prefix on read/parse errors.
 * @param absoluteConfigPath - the base config file {@link boot} would include.
 * @param layers - overlay layers in application order (later wins).
 * @param warn - sink for skipped-patch diagnostics; defaults to stderr.
 * @returns the composed entry list rendered as a YAML document with source comment separators.
 */
export function renderConfigDump(
  binName: string,
  absoluteConfigPath: string,
  layers: ConfigDumpLayer[],
  warn: (line: string) => void = line => void process.stderr.write(`${line}\n`),
): string {
  let content: string
  try {
    content = readFileSync(absoluteConfigPath, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read config ${absoluteConfigPath}: ${String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = parseEntryYaml(content)
  } catch (error) {
    throw new Error(`${binName}: failed to parse config ${absoluteConfigPath}: ${String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${binName}: config ${absoluteConfigPath} must be a top-level YAML array of entries`)
  }
  const baseLabel = basename(absoluteConfigPath)
  const base = parsed as Parameters<typeof applyEntryPatches>[0]
  const patches = structuredClone(layers.flatMap(layer => layer.patches))
  applyEntryPatches(base, patches.map(patch => Array.isArray(patch.config) ? { ...patch, config: patch.config.slice() } : patch))
  const ends: number[] = []
  for (const layer of layers) ends.push((ends.at(-1) ?? 0) + layer.patches.length)
  const snapshot = (count: number, warnings: string[]): ReturnType<typeof applyEntryPatches>['data'] => {
    return applyEntryPatches(base, structuredClone(patches.slice(0, ends[count - 1])), (message: string, ...args: unknown[]) => {
      let index = 0
      warnings.push(message.replace(/%C/g, () => JSON.stringify(args[index++])))
    }).data
  }
  let previous = base
  let previousWarnings: string[] = []
  const entryOrigins: { origin: string; patchedBy: string[] }[] = base.map(() => ({ origin: baseLabel, patchedBy: [] }))
  let composed = base
  for (let count = 1; count <= layers.length; count += 1) {
    const layer = layers[count - 1]
    /* v8 ignore next -- count iterates 1..length, so the slot exists */
    if (layer === undefined) continue
    const warnings: string[] = []
    composed = snapshot(count, warnings)
    for (const line of warnings.slice(previousWarnings.length)) {
      warn(`${binName}: [${layer.label}] ${line}`)
    }
    const before = previous.map(entry => JSON.stringify(entry))
    for (let index = 0; index < composed.length; index += 1) {
      if (index >= before.length) entryOrigins.push({ origin: layer.label, patchedBy: [] })
      else if (JSON.stringify(composed[index]) !== before[index]) entryOrigins[index]?.patchedBy.push(layer.label)
    }
    previous = composed
    previousWarnings = warnings
  }
  return groupedDump(composed, entryOrigins)
}

/** Render the composed rows grouped under one source-and-patches comment per contiguous run. */
function groupedDump(
  composed: readonly unknown[],
  entryOrigins: readonly { origin: string; patchedBy: string[] }[],
): string {
  const lines: string[] = []
  let currentLabel: string | undefined
  let group: unknown[] = []
  const flush = (): void => {
    if (currentLabel === undefined || group.length === 0) return
    lines.push(`# == ${currentLabel}`)
    lines.push(stringifyEntryYaml(group).trimEnd())
    group = []
  }
  for (let index = 0; index < composed.length; index += 1) {
    const record = entryOrigins[index]
    /* v8 ignore next -- this array is index-aligned with composed by construction */
    if (record === undefined) continue
    const label = record.patchedBy.length === 0
      ? record.origin
      : `${record.origin}, patched by ${record.patchedBy.join(', ')}`
    if (label !== currentLabel) {
      flush()
      currentLabel = label
    }
    group.push(composed[index])
  }
  flush()
  return lines.join('\n') + '\n'
}

/**
 * Mount and remember the exact root Include entry used by app boot and user
 * patch-layer HMR.
 * @param ctx - context carrying an initialized Loader service.
 * @param absoluteConfigPath - absolute YAML or JSON configuration path.
 * @param patches - initial app and user patches, applied in order.
 * @param bareModuleBaseUrl - optional installed-host base for bare package
 * names; relative names continue to resolve beside the configuration file.
 * @param binName - diagnostic prefix for a profile plugin denied by compatibility policy; defaults to `tzs`.
 * @returns the created root Include entry, or `undefined` when a surface
 * disposed the whole tree (taking the Loader service with it) while the
 * entry creation was in flight.
 */
export async function mountRootInclude(
  ctx: Context,
  absoluteConfigPath: string,
  patches: readonly PatchOptions[] = [],
  bareModuleBaseUrl?: string,
  binName = 'tzs',
): Promise<Entry | undefined> {
  ctx.loader.builtins.include = bareModuleBaseUrl === undefined
    ? Include
    : class HostResolvedRootInclude extends Include {
      override import(name: string, getOuterStack?: () => string[]): unknown {
        const specifier = isAbsolute(name) ? pathToFileURL(name).href : name
        if (name.startsWith('.') || name.startsWith('cordis:')) return super.import(specifier, getOuterStack)
        const internal = this.ctx.loader.internal
        if (internal === undefined) return super.import(specifier, getOuterStack)
        return internal.import(specifier, bareModuleBaseUrl, {})
      }
    }
  // `cordis:group` alongside it: a group row is how a composition gives one
  // `isolate` realm to a provider and its consumers together, and a preset
  // living outside this workspace cannot resolve `@tzs/cordis-plugin-group`
  // by name. Both builtins load through the ambient module pipeline.
  ctx.loader.builtins.group = Group
  // Pinned id: the bootstrap include is app glue, not a config row, and its
  // id appears in Loader failure chains — a random id would make startup
  // diagnostics unstable across runs (and snapshot fixtures).
  const prepared = prepareProfilePatches(ctx, [...patches], pathToFileURL(dirname(absoluteConfigPath)).href + '/', binName)
  const includeConfig: Include.Config = {
    path: pathToFileURL(absoluteConfigPath).href,
    ...prepared.length > 0 ? { patches: prepared } : {},
  }
  const rootInclude: EntryOptions = {
    id: 'include',
    name: 'cordis:include',
    config: includeConfig,
  }
  const includeId = await ctx.loader.create(rootInclude)
  const loader = ctx.get('loader')
  if (loader === undefined) return undefined
  const entry = loader.resolve(includeId)
  rememberRootInclude(ctx, entry)
  return entry
}

/** The two process events {@link installFailLoud} turns into a fatal exit. */
export type FailLoudEvent = 'unhandledRejection' | 'uncaughtException'

/**
 * The slice of `process` {@link installFailLoud} needs — injectable so tests
 * exercise the handler without registering on (or exiting) the real process.
 */
export interface FailLoudProcess {
  on(event: FailLoudEvent, handler: (err: unknown) => void): unknown
  off(event: FailLoudEvent, handler: (err: unknown) => void): unknown
  stderr: { write(chunk: string): unknown }
  /**
   * Terminate the process. Callers treat this as the end of the run, as
   * `process.exit` is; a fake that returns lets the caller continue, which only
   * a test observes.
   */
  exit(code: number): void
}

// An activation rejection already folded into the boot diagnostic can also
// reach the process rejection handler. Keep exact reasons visible through the
// next process rejection checkpoint so the process guard can coalesce them.
const assembledActivationRejections = new Map<unknown, number>()

function retainAssembledRejection(reason: unknown): void {
  assembledActivationRejections.set(reason, (assembledActivationRejections.get(reason) ?? 0) + 1)
}

function releaseAssembledRejection(reason: unknown): void {
  const count = assembledActivationRejections.get(reason)
  if (count === undefined || count === 1) {
    assembledActivationRejections.delete(reason)
  } else {
    assembledActivationRejections.set(reason, count - 1)
  }
}

async function observeLoaderRejectionCheckpoint(reasons: readonly unknown[]): Promise<void> {
  for (const reason of reasons) retainAssembledRejection(reason)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
  } finally {
    for (const reason of reasons) releaseAssembledRejection(reason)
  }
}

/**
 * How long {@link installFailLoud} waits for its `release` hook before exiting
 * anyway. A wedged disposer must delay the fatal exit, never cancel it.
 */
export const FAIL_LOUD_RELEASE_TIMEOUT_MS = 2_000

/**
 * Install before boot to turn an unhandled rejection or an uncaught exception,
 * at any point in the process lifetime, into one labelled stderr diagnostic and
 * `exit(1)`. A rejection already included by {@link auditStartupEntries} is
 * ignored during its process checkpoint; every other rejection and every
 * uncaught exception remains fatal. Control never returns to the failed
 * operation after either: only the throw site knows which state is intact.
 * Stdout remains untouched for machine transports; the returned function
 * removes both handlers.
 *
 * The diagnostic is `util.inspect(err)`, not `err.stack`: a `node:fs` error's
 * `code`, `syscall`, and `path` and any `cause` chain are enumerable properties
 * that the stack line omits, and they are what a crash report needs.
 *
 * `release` is the host's chance to hand back any resource it owns (a desktop
 * host's window, tray, or terminal); it is awaited under
 * {@link FAIL_LOUD_RELEASE_TIMEOUT_MS}, whose timer stays referenced so a
 * never-settling disposer cannot let Node reach an empty event loop and exit 0
 * instead of failing. The diagnostic is written before the release so a
 * hanging or failing disposer cannot swallow the reason, and a latch keeps the
 * first rejection the reported one.
 * @param binName - the diagnostic prefix on the fatal-failure line.
 * @param proc - the process slice to register on; tests inject a fake.
 * @param release - optional teardown awaited before exit.
 * @returns the uninstaller that removes both handlers.
 */
export function installFailLoud(
  binName: string,
  proc: FailLoudProcess = process,
  release?: () => Promise<void> | void,
): () => void {
  let exiting = false
  const report = (err: unknown, label: string): void => {
    // A release in flight already owns the exit. Swallow later failures
    // (teardown's own included) rather than reporting a second failure over the
    // real one or letting Node kill the process before the host is restored.
    if (exiting) return
    exiting = true
    proc.stderr.write(`${binName}: ${label}: ${inspect(err, { depth: 4, maxArrayLength: 50 })}\n`)
    if (release === undefined) {
      proc.exit(1)
      return
    }
    void (async () => {
      // Definitely assigned: the timeout promise's executor runs synchronously
      // while the race is being constructed, before the first await.
      let timer!: ReturnType<typeof setTimeout>
      try {
        await Promise.race([
          (async () => release())(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, FAIL_LOUD_RELEASE_TIMEOUT_MS)
          }),
        ])
      } catch (_releaseFailed) {
        // The host release failed; the fatal exit below is the outcome that
        // matters, and no reporter runs after it.
      }
      clearTimeout(timer)
      proc.exit(1)
    })()
  }
  const onRejection = (err: unknown): void => {
    if (assembledActivationRejections.has(err)) return
    report(err, 'fatal load failure')
  }
  const onException = (err: unknown): void => { report(err, 'fatal uncaught exception') }
  const uninstall = (): void => {
    proc.off('unhandledRejection', onRejection)
    proc.off('uncaughtException', onException)
  }
  proc.on('unhandledRejection', onRejection)
  proc.on('uncaughtException', onException)
  return uninstall
}

/**
 * Value mirrors used because Cordis's const enum has no runtime object to import.
 * Keep aligned with the client's loader-status mapping.
 */
const FIBER_PENDING = 0 as FiberState.PENDING
const FIBER_ACTIVE = 2 as FiberState.ACTIVE
const FIBER_FAILED = 3 as FiberState.FAILED
const FIBER_DISPOSED = 4 as FiberState.DISPOSED

/**
 * Entry ids whose presence defines a usable Tzs application. Missing or
 * disabled ids do not affect startup; an enabled listed entry must activate.
 * M0 ships no member of this list, so the set stays empty until the agent
 * runtime and its endpoints land; keeping the hook here means the audit rule
 * never changes shape when they do.
 */
const requiredStartupEntryIds = new Set<string>([])

/** Render plugin stacks, nested causes, and aggregate member failures once per error. */
function formatActivationError(error: unknown, stacks = true): string {
  const details: string[] = []
  const seen = new Set<Error>()
  function visit(value: unknown): void {
    if (!(value instanceof Error)) {
      details.push(String(value))
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    details.push(stacks ? value.stack ?? value.message : String(value))
    if (value.cause !== undefined) visit(value.cause)
    if (value instanceof AggregateError) value.errors.forEach(visit)
  }
  visit(error)
  return details.join('\n')
}

interface InactiveEntry {
  /** Loader entry used to identify the bootstrap Include; absent for options their group rejected before creating one. */
  entry: Entry | undefined
  /** Entry id used for required ids, or `(no id)` for rejected options without a string id. */
  id: string
  /** Module specifier; for rejected options, a non-string `name` rendered as JSON. */
  name: string
  /** The options the group lists for this entry. */
  options: unknown
  /** Activation errors and missing services remain distinct for presentation. */
  outcome: { kind: 'failed'; error: unknown; phase?: string }
    | { kind: 'pending'; missing: string[] }
}

/** Inactive plugin metadata without retaining its Context or Fiber. */
interface StartupEntryDiagnostic {
  id: string
  module: string
  required: boolean
  fiberState: FiberState | undefined
  outcome: InactiveEntry['outcome']
}

/** Startup warning or error arguments, including import errors with no Fiber. */
interface StartupLogRecord {
  ts: number
  name: string
  type: string
  args: readonly unknown[]
}

/** Startup audit failure with non-enumerable metadata and original failures as its cause. */
export class StartupError extends Error {
  /** Plugin states captured before disposal, excluding configuration values. */
  composition?: StartupCompositionDiagnostic
  /** Root configuration and startup logs, attached by boot after disposal. */
  startup?: { configurationPath: string; messages: readonly StartupLogRecord[] }

  /**
   * @param message - concise terminal diagnostic.
   * @param entries - inactive plugin metadata and original failure values.
   */
  constructor(message: string, readonly entries: readonly StartupEntryDiagnostic[]) {
    const failures = entries.flatMap(({ outcome }) => outcome.kind === 'failed' ? [outcome.error] : [])
    super(message, failures.length > 0 ? { cause: new AggregateError(failures, 'Plugin activation failures') } : undefined)
    Object.defineProperties(this, {
      entries: { enumerable: false },
      startup: { enumerable: false },
      composition: { enumerable: false },
    })
  }
}

/** The error importing an entry's module raises now, which Node returns from its cache for a module that failed before. */
async function importFailure(entry: Entry): Promise<unknown> {
  try {
    await entry.parent.tree.import(entry.options.name)
    return undefined
  } catch (error) {
    return error
  }
}

/** Identity fields of an inactive Loader entry. */
function identify(entry: Entry): Pick<InactiveEntry, 'entry' | 'id' | 'name' | 'options'> {
  return { entry, id: entry.options.id, name: entry.options.name, options: entry.options }
}

/** Groups whose option lists the Loader reconciled: the root group and those of active group and Include entries. */
function activeGroups(ctx: Context): EntryGroup[] {
  const groups = [ctx.loader.root]
  for (const entry of ctx.loader.entries()) {
    if (entry.subgroup !== undefined && entry.fiber?.state === FIBER_ACTIVE) groups.push(entry.subgroup)
  }
  return groups
}

/**
 * Options that a group lists but rejected before creating an entry, checked with the Loader's own rule.
 * The group only logs such a rejection, so each one is reported here with its source position when its tree has one.
 */
function rejectedOptions(ctx: Context): InactiveEntry[] {
  return activeGroups(ctx).flatMap(group => group.data.flatMap((options: unknown): InactiveEntry[] => {
    const issues = validateOptions(options, EntryTree.sep)
    if (issues.length === 0) return []
    const row: { id?: unknown; name?: unknown } = typeof options === 'object' && options !== null ? options : {}
    const id = typeof row.id === 'string' ? row.id : undefined
    const error = new EntryValidationError(issues)
    // Source positions are found by id, so options without one keep the plain message.
    if (id !== undefined) {
      const frames = group.getOuterStack(id)
      if (frames.length > 0) relocate(error, formatIssues('invalid entry options', issues, path => group.tree.getLocation(id, path)), frames)
    }
    return [{
      entry: undefined, id: id ?? '(no id)', name: typeof row.name === 'string' ? row.name : row.name === undefined ? 'undefined' : JSON.stringify(row.name),
      options, outcome: { kind: 'failed', error, phase: 'invalid entry options' },
    }]
  }))
}

/**
 * Collect Loader activation failures, disabled-expression errors and options
 * their group rejected. Failed fibers are awaited to recover their recorded
 * rejection reason and coalesce duplicate Loader notifications through the
 * next process rejection checkpoint. An entry whose import failed reports the
 * error importing it raises now; without `importNow` nothing is imported and
 * the entry reports a failed import without the import error.
 * @param ctx - the settled context to inspect.
 * @param importNow - whether to retry imports to recover their error.
 * @returns every inactive entry, with failures and pending services kept distinct.
 */
async function inactiveEntries(ctx: Context, importNow = true): Promise<InactiveEntry[]> {
  const failures: InactiveEntry[] = []
  const rejectionReasons: unknown[] = []
  for (const entry of ctx.loader.entries()) {
    try {
      if (entry.disabled) continue
    } catch (error) {
      failures.push({ ...identify(entry), outcome: { kind: 'failed', error, phase: 'disabled expression failed' } })
      continue
    }
    const fiber = entry.fiber
    // An entry whose import failed has no fiber, or keeps the disposed fiber of its previous activation.
    if (fiber === undefined || fiber.state === FIBER_DISPOSED) {
      const error = importNow ? await importFailure(entry) : undefined
      failures.push({ ...identify(entry), outcome: error === undefined
        ? { kind: 'failed', error: fiber === undefined ? 'failed to import' : `fiber state ${String(fiber.state)}` }
        : { kind: 'failed', error, phase: 'failed to import' } })
      continue
    }
    const state = fiber.state
    if (state === FIBER_ACTIVE) continue
    if (state === FIBER_FAILED) {
      try {
        await fiber.await()
      } catch (error) {
        rejectionReasons.push(error)
        failures.push({ ...identify(entry), outcome: { kind: 'failed', error } })
      }
      continue
    }
    if (state === FIBER_PENDING) {
      const missing = Object.keys(fiber.inject).filter(service => fiber.ctx.get(service) === undefined)
      failures.push({
        ...identify(entry),
        outcome: { kind: 'pending', missing },
      })
    } else {
      failures.push({ ...identify(entry), outcome: { kind: 'failed', error: `fiber state ${String(state)}` } })
    }
  }
  failures.push(...rejectedOptions(ctx))
  if (rejectionReasons.length > 0) await observeLoaderRejectionCheckpoint(rejectionReasons)
  return failures
}

/** Render one failed plugin's original error and activation phase. */
function failureDetail(outcome: Extract<InactiveEntry['outcome'], { kind: 'failed' }>, stacks = true): string {
  return `${outcome.phase === undefined ? '' : `${outcome.phase}: `}${formatActivationError(outcome.error, stacks)}`
}

/** Render optional-only warnings without changing startup policy. */
function activationDiagnostic(
  binName: string,
  failures: readonly InactiveEntry[],
  stacks = true,
): string {
  const noun = failures.length === 1 ? 'entry' : 'entries'
  return `${binName}: warning: ${String(failures.length)} ${noun} did not activate\n${failures.map(failure => inactiveDiagnostic(failure, stacks)).join('\n')}\n`
}

/** Stable per-entry text for reload comparisons and optional warnings. */
function inactiveDiagnostic({ id, name, outcome }: InactiveEntry, stacks = true): string {
  const detail = outcome.kind === 'failed' ? failureDetail(outcome, stacks)
    : `pending (waiting for ${outcome.missing.length === 1 ? 'service' : 'services'}: ${outcome.missing.join(', ') || 'unknown'})`
  return `${id} (${name}): ${detail}`
}

/** Group startup failures and pending services, marking every required entry. */
function startupDiagnostic(binName: string, failures: readonly InactiveEntry[], required: ReadonlySet<InactiveEntry>): string {
  const lines = [`${binName}: startup failed: ${String(required.size)} required ${required.size === 1 ? 'plugin' : 'plugins'} did not activate`]
  const failed = failures.flatMap(failure => failure.outcome.kind === 'failed' ? [{ failure, outcome: failure.outcome }] : [])
  const pending = failures.flatMap(failure => failure.outcome.kind === 'pending' ? [{ failure, outcome: failure.outcome }] : [])
  pending.sort((left, right) => Number(required.has(right.failure)) - Number(required.has(left.failure)))
  const label = (failure: InactiveEntry): string => `${failure.id}${required.has(failure) ? ' (required)' : ''}`
  if (failed.length > 0) {
    lines.push('', `Failed plugins (${String(failed.length)}):`)
    for (const { failure, outcome } of failed) {
      lines.push(`  ${label(failure)}`, `    Package: ${failure.name}`)
      lines.push(...failureDetail(outcome).split('\n').map(line => `    ${line}`))
    }
  }
  if (pending.length > 0) {
    const width = Math.max('Plugin'.length, ...pending.map(({ failure }) => label(failure).length)) + 2
    lines.push('', `Plugins waiting for services (${String(pending.length)}):`, `  ${'Plugin'.padEnd(width)}Missing services`)
    for (const { failure, outcome } of pending) {
      lines.push(`  ${label(failure).padEnd(width)}${outcome.missing.join(', ') || 'unknown'}`)
    }
  }
  return lines.join('\n')
}

/**
 * Apply Tzs startup policy to a settled Loader tree.
 *
 * Inactive entries from the required list reject startup, including options
 * that their group rejected before creating an entry. Other inactive entries
 * join that failure diagnostic, or produce one warning when no required entry
 * failed and leave successful siblings running. Required ids absent from the
 * tree, and disabled required entries, are ignored. A throwing disabled
 * expression is an entry failure, not a disabled entry. The bootstrap Include
 * must activate so unreadable or invalid root config is fatal.
 * @param ctx - the settled context whose Loader entries to audit.
 * @param binName - the prefix on startup diagnostics.
 * @param warn - sink for optional-entry warnings.
 * @returns after optional warnings if required startup checks pass.
 * @throws {@link StartupError} when the bootstrap Include or a required entry is inactive or its disabled expression throws;
 * its message includes optional failures too.
 */
export async function auditStartupEntries(
  ctx: Context,
  binName: string,
  warn: (line: string) => void = line => void process.stderr.write(line),
): Promise<void> {
  const failures = await inactiveEntries(ctx)
  const required = new Set(failures.filter(failure => (failure.entry !== undefined && failure.entry === rootIncludeOf(ctx))
    || requiredStartupEntryIds.has(failure.id)))
  if (required.size > 0) {
    throw new StartupError(startupDiagnostic(binName, failures, required), failures.map(failure => ({
      id: failure.id, module: failure.name, required: required.has(failure),
      fiberState: failure.entry?.fiber?.state, outcome: failure.outcome,
    })))
  }
  if (failures.length > 0) warn(activationDiagnostic(binName, failures))
}

/** Options controlling profile recomposition after config or bundle changes. */
export interface ProfileRecompositionOptions {
  /** Entry ids whose inactive state rejects recomposition. */
  readonly requiredIds?: readonly string[]
  /** Previously running Loader entries used to judge newly broken plugins. */
  readonly running?: readonly Entry[]
}

/** Result returned by {@link recomposeProfile}. */
export interface ProfileRecomposition {
  /** Diagnostics for unchanged pre-existing inactive entries. */
  warnings: string[]
  /** Present when package layout changed and requires a host restart. */
  restartReason?: 'package-moved'
}

/** Recompose the profile from its complete patch list on the root Include entry. */
export async function recomposeProfile(
  ctx: Context,
  patches: PatchOptions[],
  binName: string,
  options: ProfileRecompositionOptions = {},
): Promise<ProfileRecomposition> {
  const { requiredIds = [], running = [] } = options
  const entry = rootIncludeOf(ctx)
  if (entry === undefined) throw new Error(`${binName}: profile reload requires the root Include entry`)
  const previousFailures = await inactiveEntries(ctx, false)
  const previousKeys = new Set(previousFailures.map(f => `${f.id}:${f.name}:${JSON.stringify(f.options)}`))
  const previousFibers = [...ctx.loader.entries()].flatMap(row => row.fiber === undefined ? [] : [row.fiber])
  const { patches: _prev, ...includeConfig } = entry.options.config as Include.Config
  const parentURL = new URL('.', new URL(includeConfig.path, entry.parent.tree.ctx.baseUrl)).href
  const prepared = prepareProfilePatches(ctx, patches, parentURL, binName)
  await entry.update({ config: { ...includeConfig, patches: prepared } })
  await Promise.allSettled(previousFibers.map(fiber => fiber.await()))
  await ctx.loader.await()
  const failures = await inactiveEntries(ctx)
  const introduced = failures.filter((failure) => {
    if (requiredIds.includes(failure.id)) return true
    if (failure.outcome.kind === 'pending') return false
    if (failure.entry !== undefined && running.includes(failure.entry)) return true
    return !previousKeys.has(`${failure.id}:${failure.name}:${JSON.stringify(failure.options)}`)
  })
  if (introduced.length > 0) throw new Error(activationDiagnostic(binName, introduced, false).trimEnd())
  ctx.emit('app-boot/config-reload')
  return {
    warnings: failures.map(f => {
      const detail = f.outcome.kind === 'failed'
        ? failureDetail(f.outcome, false)
        : `pending (${f.outcome.missing.join(', ') || 'unknown'})`
      return `${f.id} (${f.name}): ${detail}`
    }),
  }
}

/** Apply a complete patch list to the root Include entry and return non-fatal diagnostics. */
export async function reconcileProfilePatches(
  ctx: Context,
  patches: PatchOptions[],
  binName: string,
  requiredIds: readonly string[] = [],
): Promise<string[]> {
  return (await recomposeProfile(ctx, patches, binName, { requiredIds })).warnings
}

/**
 * Boot the Loader against `absoluteConfigPath` and return only after the whole
 * tree settles. Relative entry names resolve against the config directory;
 * bare package names resolve there by default or against an explicit
 * `bareModuleBaseUrl` for closed packaged runtimes. The bootstrap include is
 * statically imported and mounted as the `cordis:include` builtin, loading
 * through the ambient module pipeline. Loader settlement drains entry work
 * without rejecting the whole tree. The final {@link auditStartupEntries} call
 * rejects failures in the required list and warns about other failed, missing,
 * and pending entries while successful siblings remain active. Later unhandled
 * rejections remain covered by {@link installFailLoud}.
 * @param binName - the diagnostic prefix for load-failure errors.
 * @param absoluteConfigPath - the config to include; must already be absolute
 * (see {@link resolveConfigPath}).
 * @param patches - optional overlay patches applied over the included tree
 * (see {@link loadOptionalPatches}); an empty list mounts none.
 * @param prepare - optional host setup run after Loader installation and before any config-tree entry mounts.
 * @param bareModuleBaseUrl - optional installed-host base for bare package
 * names; use it when the host, rather than the configuration project, owns the
 * complete plugin set.
 * @returns the root context after the initial startup audit, or as soon as a
 * surface disposed the tree while startup was still in flight.
 * @throws {@link StartupError} for an inactive required entry, including all inactive plugins in its message;
 * otherwise a labelled error after disposing the partial context — `host
 * preparation failed` when `prepare` threw before any config-tree entry
 * mounted, `plugin tree failed to load` afterwards. Cyclic causes terminate
 * diagnostic traversal without replacing the original cause.
 */
export async function boot(
  binName: string,
  absoluteConfigPath: string,
  patches?: PatchOptions[],
  prepare?: (ctx: Context) => Promise<void> | void,
  bareModuleBaseUrl?: string,
): Promise<Context> {
  const ctx = new Context()
  const startupLogs: StartupLogRecord[] = []
  // The collector must outlive root disposal to retain asynchronous cleanup errors.
  const diagnostics = new Context()
  diagnostics.logger = ctx.logger
  diagnostics.logger.exporter({
    levels: { default: 2 },
    export: ({ ts, name, type, args }) => {
      if (type === 'warn' || type === 'error') startupLogs.push({ ts, name, type, args })
    },
  })
  // Two failure labels: `prepare` runs before any config-tree entry mounts,
  // so its failure is host setup, not the plugin tree.
  let stage = 'host preparation failed'
  try {
    ctx.baseUrl = pathToFileURL(dirname(absoluteConfigPath)).href + '/'
    ctx.provide('tzsHomePath', tzsHomePath)
    ctx.provide('tzsPath', tzsPath)
    await ctx.plugin(Loader)
    await prepare?.(ctx)
    stage = 'plugin tree failed to load'
    await mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName)
    // A surface can finish and dispose the whole tree while startup is still
    // in flight, before the last entry settles. The Loader service goes with
    // it, and the activation audit describes a live tree — reading `ctx.loader`
    // past this point would throw a TypeError over an app that exited exactly
    // as asked. Re-check after settlement before auditing the tree.
    await ctx.get('loader')?.await()
    if (ctx.get('loader') === undefined) return ctx
    await auditStartupEntries(ctx, binName)
    return ctx
  } catch (cause) {
    if (cause instanceof StartupError) {
      try { cause.composition = captureStartupComposition(ctx) } catch (error) {
        ctx.logger.warn('Startup composition diagnostic unavailable', error)
      }
    }
    // Root-fiber disposal contains cleanup failures per observer (Cordis
    // fiber.ts hardening) and a repeated call returns the settled single-shot
    // result, so this await cannot reject and replace `cause`.
    await ctx.fiber.dispose()
    if (cause instanceof StartupError) {
      cause.startup = { configurationPath: absoluteConfigPath, messages: startupLogs }
      throw cause
    }
    const detail = cause instanceof Error ? cause.message : String(cause)
    // A wrapper can carry an activation error whose original stack names the failed plugin.
    let deepest: unknown = cause
    const seen = new Set<Error>()
    while (deepest instanceof Error && !seen.has(deepest) && deepest.cause !== undefined) {
      seen.add(deepest)
      deepest = deepest.cause
    }
    const stack = deepest instanceof AggregateError
      ? `\n${deepest.stack ?? deepest.message}\n${deepest.errors.map(error => formatActivationError(error)).join('\n')}`
      : deepest instanceof Error && deepest !== cause ? `\n${deepest.stack ?? deepest.message}` : ''
    throw new Error(`${binName}: ${stage}: ${detail}${stack}`, { cause })
  } finally {
    await diagnostics.fiber.dispose()
  }
}
