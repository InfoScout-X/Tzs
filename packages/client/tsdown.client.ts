/**
 * tsdown preset for Tzs client packages (`staticLinked`).
 *
 * A package that declares `src/client/index.ts` gets two artifacts from one build:
 *
 * - `lib/index.js` — the Node-side ESM library every consumer imports directly
 *   (and the Vite web shell bundles statically).
 * - `lib/client.js` — the browser factory bundle `@tzs/client-modules` executes via
 *   `window.__ModuleLoader__.load({ id, factory, meta })`. Cross-package value
 *   imports stay `require(...)` calls answered by the loader's module table;
 *   everything else is inlined. Stylesheets are compiled by `lightningcss` and
 *   exposed lazily through the registration's `meta()` factory so
 *   `ui-renderer`'s `DocumentStyles` can install them per plugin.
 *
 * `src/client/assets/` images and relative `url()` references inside the package's
 * own stylesheets are emitted to `lib/assets/` under a content-revisioned name and
 * rewritten to the module-table asset route (`plugins/<pkg>/assets/<file>`).
 *
 * @module @tzs/client/tsdown
 */
import { createRequire } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  utimesSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import type { CustomAtRules, Url, Visitor } from 'lightningcss'
import { Rolldown } from 'tsdown'
import type { TsdownPlugin, UserConfig } from 'tsdown'
import {
  PACKAGE_ASSET_EXPORT,
  PACKAGE_ASSET_EXPORT_TARGET,
  PACKAGE_ASSET_FILES_ENTRY,
  packageAssetMediaType,
  packageAssetReference,
  packageAssetRevisionedPath,
} from './modules/src/assets.ts'
import { optionalStringArray } from './modules/src/client/manifest.ts'
import { PLATFORM_MODULES, PRELOADED_CLIENT_EXTERNALS } from './web/src/platform.ts'

/** Repository root, used to spell source-map paths as browser URLs. */
const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Directory under `lib` that serves browser-fetched package assets. */
const ASSET_OUTPUT_DIR = relative('lib', PACKAGE_ASSET_FILES_ENTRY).split(sep).join('/')

/** Virtual module prefixes; the suffix keeps tsdown's `.css` guard from matching them. */
const CSS_VIRTUAL_PREFIX = '\0tzs-css:'
const GLOBAL_CSS_VIRTUAL_PREFIX = '\0tzs-global-css:'
const INLINE_CSS_VIRTUAL_PREFIX = '\0tzs-inline-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'
const INLINE_CSS_QUERY = '?inline'
const RAW_QUERY = '?raw'
const RAW_VIRTUAL_PREFIX = '\0tzs-raw:'

/** Marker the client face leaves in the footer for the style factory to replace. */
const STYLE_MARKER_TEMPLATE = '/*__tzsChunkStyles_'

/** Relative-position marker of a tsc-emitted file, mapped back to `src`. */
const TYPES_MARKER = `${sep}lib${sep}types${sep}`

/** Trailing `//# sourceMappingURL=` comment tsc appends to emitted JavaScript. */
const SOURCEMAP_COMMENT = /\n\/\/# sourceMappingURL=.*\s*$/

/** A `url()` the asset rewrite could not serve: the route takes no fragment or query. */
const UNSERVABLE_ASSET_SEGMENT = /[%#?\\\0]/

/** absolute URLs (`data:`, `https:`) pass through the `url()` rewrite untouched. */
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i

/**
 * Packages whose value imports are inlined rather than requested from the module
 * table: type/wire layers with no client bundle of their own. Crossing this line
 * with a plugin-identity import is a build error, not a silent duplicate instance.
 */
const INLINE_SAFE = /^(?:@tzs\/(?:file-reference|fs-patch|session|llm|tools|brand|error|official-bundles|deque|output-retention|typert-protocol|util-crypto|util-text-search|util-time|util-values|util-workspace-path)(?:\/|$)|@tzs\/util-file-drag$|@tzs\/token-meter\/client$|@tzs\/commands\/builtin$|@tzs\/native-command\/types$|@tzs\/host-open-in-app\/shared$|@tzs\/plugin-manager\/registry$|@tzs\/plugin-market-index\/source$|@tzs\/agent-preset-registry\/display$|@tzs\/api-workspace-controller\/default-workspace$|@tzs\/api-session-controller\/client\/directories$|@tzs\/spill-policy\/notice$)/

/** Another bundle's browser entry, answered by the module table as `<owner>/client`. */
const CLIENT_SUBPATH = /^@tzs\/[^/]+\/client$/

/** Generated `/remote` contribution of a bundle-internal package: inlining is the point. */
const GENERATED_REMOTE = /^@tzs\/[a-z0-9]+(?:-[a-z0-9]+)*\/remote$/

/** Vendored libraries keep no shared identity with the shell, so they always inline. */
const VENDORED_LIBRARY = /^@tzs\/(?:cordis(?:-plugin-[a-z-]+)?|cosmokit|schemastery)(?:\/|$)/

/** Public build values baked into every client artifact. */
const CLIENT_BUILD_ENV_PREFIXES = ['TZS_CLIENT_'] as const

interface PackageManifest {
  readonly name: string
  readonly exports?: Record<string, unknown>
  readonly files?: readonly string[]
  readonly dependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
  readonly tzs?: { readonly client?: { readonly external?: unknown } }
  readonly dsh?: { readonly client?: { readonly external?: unknown } }
}

/** One compiled stylesheet, keyed by its path within the importing package. */
interface CompiledClientStyle {
  readonly path: string
  readonly expression: string
}

/** One stylesheet's `url()` rewrite: the lightningcss options and the references they insert. */
interface StylesheetAssets {
  readonly options: { readonly visitor?: Visitor<CustomAtRules> }
  readonly references: ReadonlyMap<string, string>
}

/** Browser-face package assets: the import plugin and the `url()` rewrite share one emission record. */
interface PackageAssets {
  readonly plugin: TsdownPlugin
  urlRewrite(context: { emitFile(file: { type: 'asset'; fileName: string; source: Buffer; originalFileName: string }): string; addWatchFile(id: string): void }, stylesheet: string): StylesheetAssets
}

/**
 * Read a package manifest, keeping the `tzs` / legacy `dsh` client declaration.
 * @param packageDir - The package's own directory (`import.meta.dirname` of its config).
 * @returns The parsed manifest.
 * @throws If the manifest is unreadable or declares no string package name.
 */
function readPackageManifest(packageDir: string): PackageManifest {
  const manifestPath = resolve(packageDir, 'package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new Error(`tsdown: cannot read ${manifestPath}; pass the package directory (the import.meta.dirname of its tsdown.config.ts)`)
  }
  if (parsed === null || typeof parsed !== 'object' || !('name' in parsed) || typeof parsed.name !== 'string') {
    throw new Error(`tsdown: ${manifestPath} declares no string package name`)
  }
  return parsed as PackageManifest
}

/** Escape a specifier so it can be embedded in a RegExp source. */
function escapeSpecifier(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** One platform module, a requested module-table row, or a declared package external. */
function clientExternals(manifest: PackageManifest): ReadonlySet<string> {
  const declared = optionalStringArray(manifest.name, 'tzs.client.external', (manifest.tzs ?? manifest.dsh)?.client?.external) ?? []
  return new Set<string>([...PLATFORM_MODULES, ...PRELOADED_CLIENT_EXTERNALS, ...declared])
}

/** Whether a specifier is an inlined wire/type layer rather than a module-table row. */
function isInlineSafe(specifier: string): boolean {
  return INLINE_SAFE.test(specifier)
}

/** Whether a specifier names an experimental package input. */
function isExperimentalReference(reference: string): boolean {
  const normalized = reference.replaceAll('\\', '/')
  return normalized.includes('/packages/experimental/') || /@tzs\/[^/]*experimental/.test(normalized)
}

/**
 * Spell a source-map source as a URL that resolves from `/plugins/<pkg>/client.js.map`
 * back to the repository's `packages` tree; `sourcesContent` keeps the tree unserved.
 */
function browserSourcePath(source: string, sourcemapPath: string): string {
  if (!source.startsWith('.')) return source
  const physical = resolve(dirname(sourcemapPath), source)
  const repositoryPath = relative(REPOSITORY_ROOT, physical).split(sep).join('/')
  return repositoryPath.startsWith('packages/') ? `../../../${repositoryPath}` : source
}

/** Map a `lib/types/...` path back to the `src/...` file tsc compiled it from. */
function sourceAssetPath(source: string, importer: string): string {
  if (!source.startsWith('.') && !isAbsolute(source)) return createRequire(importer).resolve(source)
  const emitted = resolve(dirname(importer), source)
  if (existsSync(emitted)) return emitted
  const boundary = emitted.indexOf(TYPES_MARKER)
  if (boundary < 0) return emitted
  return resolve(emitted.slice(0, boundary), 'src', emitted.slice(boundary + TYPES_MARKER.length))
}

/** Resolve a directory to its real path, or undefined when it does not exist. */
function realDirectory(directory: string): string | undefined {
  return existsSync(directory) ? realpathSync(directory) : undefined
}

/** Repository-relative path of `file` below `root`, or undefined when it lies outside. */
function pathBelow(root: string | undefined, file: string): string | undefined {
  if (root === undefined) return undefined
  const path = relative(root, file)
  if (path === '' || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined
  return path
}

/**
 * Delete emitted assets no longer referenced by the bundle.
 * @param directory - Asset output directory.
 * @param keep - Whether a file name (relative to the output root) is still referenced.
 * @returns Whether the directory itself was removed.
 */
function pruneDirectory(directory: string, keep: (file: string) => boolean): boolean {
  if (!existsSync(directory)) return false
  let remaining = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      if (!pruneDirectory(target, keep)) remaining += 1
      continue
    }
    if (keep(target)) remaining += 1
    else rmSync(target, { force: true })
  }
  if (remaining > 0) return false
  rmSync(directory, { recursive: false, force: true })
  return true
}

/**
 * Name a compiled stylesheet by its path within the importing package: the package's
 * own files by their `src`-relative path, a dependency's file as `node_modules/<pkg>/<path>`.
 */
function compiledClientStyle(
  id: string,
  packageDir: string,
  fileId: string,
  expression: string,
): CompiledClientStyle {
  const file = realpathSync(fileId)
  const local = pathBelow(realpathSync(packageDir), file)
  if (local !== undefined) {
    return { path: local.split(sep).join('/').replace(/^lib\/types\//, 'src/'), expression }
  }
  let owner = dirname(file)
  for (;;) {
    const manifestPath = resolve(owner, 'package.json')
    if (existsSync(manifestPath)) {
      const { name } = readPackageManifest(owner)
      return { path: `node_modules/${name}/${relative(owner, file).split(sep).join('/')}`, expression }
    }
    const parent = dirname(owner)
    if (parent === owner) break
    owner = parent
  }
  throw new Error(`tsdown: ${id}: stylesheet ${fileId} has no package owner`)
}

/** Substitute `process.env` build values so a browser artifact carries them literally. */
function clientBuildEnvironmentDefines(environment: NodeJS.ProcessEnv): Record<string, string> {
  const defines: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment)
    .filter(([name, value]) => CLIENT_BUILD_ENV_PREFIXES.some(prefix => name.startsWith(prefix)) && value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))) {
    defines[`process.env.${name}`] = JSON.stringify(value)
  }
  return defines
}

/** Compile one asset reference into the resolver call the factory rewrites to `require.asset`. */
function packageAssetCall(reference: string): string {
  return `${PACKAGE_ASSET_CALL}(${JSON.stringify(reference)})`
}

/** Build-time placeholder the assets plugin rewrites into `require.asset(...)`. */
const PACKAGE_ASSET_CALL = '__tzsPackageAsset_6a1d3f0c8e2b'

/**
 * Compile stylesheet text into an expression that pipes each rewritten `url()` through
 * the resolver. The rewrite inserts a per-stylesheet random placeholder that lightningcss
 * never escapes, so minification may copy or drop occurrences freely.
 */
function stylesheetSource(css: string, references: ReadonlyMap<string, string>, resolver = PACKAGE_ASSET_CALL): string {
  if (references.size === 0) return JSON.stringify(css)
  const parts: string[] = []
  let last = 0
  for (const match of css.matchAll(new RegExp([...references.keys()].join('|'), 'gu'))) {
    parts.push(
      JSON.stringify(css.slice(last, match.index)),
      `${resolver}(${JSON.stringify(references.get(match[0]) as string)})`,
    )
    last = match.index + match[0].length
  }
  parts.push(JSON.stringify(css.slice(last)))
  return parts.join(' + ')
}

/**
 * Emit `src/client/assets/` files to `lib/assets/` under a content revision, and rewrite
 * relative `url()` references in the package's own stylesheets to the asset route.
 */
function packageAssets(manifest: PackageManifest, packageDir: string): PackageAssets {
  const name = manifest.name
  const sourceDir = resolve(packageDir, 'src')
  const assetsDir = resolve(sourceDir, 'client', 'assets')
  const references = new Map<string, string>()

  const reference = (context: Parameters<PackageAssets['urlRewrite']>[0], file: string): string => {
    let realPath: string
    try {
      realPath = realpathSync(file)
    } catch {
      throw new Error(`tsdown: ${name}: cannot resolve asset ${file}`)
    }
    const assetPath = pathBelow(realDirectory(assetsDir), realPath)
    if (assetPath === undefined) {
      throw new Error(`tsdown: ${name}: ${file} is outside src/client/assets; move the asset there`)
    }
    if (UNSERVABLE_ASSET_SEGMENT.test(assetPath) || assetPath.split('/').includes('node_modules')) {
      throw new Error(`tsdown: ${name}: ${file} has a node_modules path segment or one containing %, #, ?, \\ or NUL, which the asset route cannot serve; rename it`)
    }
    if (assetPath !== assetPath.toLowerCase()) {
      throw new Error(`tsdown: ${name}: ${file} has an uppercase extension; asset imports are typed by lowercase extensions, so rename it`)
    }
    if (manifest.exports?.[PACKAGE_ASSET_EXPORT] !== PACKAGE_ASSET_EXPORT_TARGET) {
      throw new Error(`tsdown: ${name}: ${file} needs package.json exports {"${PACKAGE_ASSET_EXPORT}":"${PACKAGE_ASSET_EXPORT_TARGET}"} and "${PACKAGE_ASSET_FILES_ENTRY}" in files`)
    }
    if (packageAssetMediaType(assetPath) === undefined) {
      throw new Error(`tsdown: ${name}: ${file} is not a supported asset; supported extensions: .svg, .png, .webp, .jpg, .jpeg`)
    }
    const known = references.get(realPath)
    if (known !== undefined) return known
    const bytes = readFileSync(realPath)
    const emittedPath = packageAssetRevisionedPath(assetPath, packageAssetRevision(bytes))
    context.emitFile({
      type: 'asset',
      fileName: `${ASSET_OUTPUT_DIR}/${emittedPath}`,
      source: bytes,
      originalFileName: realPath,
    })
    context.addWatchFile(realPath)
    const url = packageAssetReference(name, emittedPath)
    references.set(realPath, url)
    return url
  }

  return {
    plugin: {
      name: 'tzs-package-assets',
      buildStart() {
        references.clear()
      },
      resolveId(source, importer) {
        if (importer === undefined || packageAssetMediaType(source) === undefined) return null
        return sourceAssetPath(source, importer)
      },
      load(id) {
        if (!isAbsolute(id) || packageAssetMediaType(id) === undefined) return null
        return `export default ${packageAssetCall(reference(this, id))};`
      },
      renderChunk(code, _chunk, outputOptions) {
        if (outputOptions.format !== 'cjs' || !code.includes(PACKAGE_ASSET_CALL)) return null
        const output = new Rolldown.RolldownMagicString(code)
        for (const match of code.matchAll(new RegExp(`\\b${PACKAGE_ASSET_CALL}\\(`, 'g'))) {
          output.overwrite(match.index, match.index + PACKAGE_ASSET_CALL.length, 'require.asset')
        }
        return output
      },
      writeBundle(options, bundle) {
        // Only the client face emits package assets, so "not in this bundle" is authoritative
        // for staleness; pruning is idempotent and safe to repeat on every watch rebuild.
        if (options.dir === undefined) return
        pruneDirectory(resolve(options.dir, ASSET_OUTPUT_DIR), file =>
          relative(options.dir as string, file).split(sep).join('/') in bundle)
      },
    },
    urlRewrite(context, stylesheet) {
      const inserted = new Map<string, string>()
      if (pathBelow(realDirectory(sourceDir), existsSync(stylesheet) ? realpathSync(stylesheet) : stylesheet) === undefined) {
        return { options: {}, references: inserted }
      }
      const nonce = randomBytes(6).toString('hex')
      const base = dirname(stylesheet)
      const rewrite = (url: Url): Url | undefined => {
        if (url.url === '' || url.url.startsWith('#') || url.url.startsWith('/') || URL_SCHEME.test(url.url)) return undefined
        if (inserted.has(url.url)) return undefined
        if (/[#?]/u.test(url.url)) {
          throw new Error(`tsdown: ${name}: ${stylesheet} references ${JSON.stringify(url.url)}; a package asset url() takes no fragment or query`)
        }
        const placeholder = `__tzsPackageAsset_${nonce}_${inserted.size}__`
        inserted.set(placeholder, reference(context, resolve(base, url.url)))
        // lightningcss validates the returned node structurally: dropping `loc` fails the visit.
        return { ...url, url: placeholder }
      }
      const visitor: Visitor<CustomAtRules> = {
        Url: url => rewrite(url),
        Image(image) {
          // lightningcss does not visit url() inside image-set(), so rewrite them here.
          if (image.type !== 'image-set') return undefined
          return {
            ...image,
            options: image.options.map(option => {
              const rewritten = rewrite(option.url)
              return rewritten === undefined ? option : { ...option, url: rewritten }
            }),
          }
        },
      }
      return { options: { visitor }, references: inserted }
    },
  }
}

/** Hash of one asset's bytes, truncated to the revision length the asset route serves. */
function packageAssetRevision(bytes: Buffer): string {
  return createHash('sha1').update(bytes).digest('hex').slice(0, 12)
}

/** Reject asset imports on the Node-side library: they exist only inside client bundles. */
function browserOnlyAssets(id: string): TsdownPlugin {
  return {
    name: 'tzs-package-asset-browser-only',
    resolveId(source) {
      if (packageAssetMediaType(source) === undefined) return null
      throw new Error(`tsdown: ${id}: asset imports are browser-only (${source})`)
    },
  }
}

/**
 * Replay tsc's emitted source maps so the bundle maps back to `src`, not to `lib/types`.
 * tsc appends `//# sourceMappingURL=` comments that would otherwise chain a second hop.
 */
function tscSourceMapPlugin(): TsdownPlugin {
  return {
    name: 'tzs-tsc-source-map',
    load(id) {
      if (!id.includes(TYPES_MARKER) || !id.endsWith('.js')) return null
      const mapPath = `${id}.map`
      if (!existsSync(mapPath)) return null
      const code = readFileSync(id, 'utf8')
      const map = JSON.parse(readFileSync(mapPath, 'utf8')) as {
        sourceRoot?: string
        sources: unknown
        sourcesContent?: unknown
      }
      if (!Array.isArray(map.sources) || map.sources.some(entry => typeof entry !== 'string')) {
        throw new Error(`client sourcemap: ${mapPath} has invalid sources`)
      }
      const root = map.sourceRoot ?? ''
      const sources = map.sources as string[]
      const contents: unknown = map.sourcesContent
      const complete = Array.isArray(contents)
        && contents.length === sources.length
        && contents.every(entry => typeof entry === 'string')
      if (!complete) {
        map.sourcesContent = sources.map((source) => {
          const file = resolve(dirname(mapPath), root, source)
          return existsSync(file) ? readFileSync(file, 'utf8') : null
        })
      }
      return { code: code.replace(SOURCEMAP_COMMENT, ''), map }
    },
  }
}

/**
 * Turn each dynamic `import('./client.<name>.js')` into `require.async(...)` so the loader
 * serves the split chunk through the module table instead of a bare `require` the factory
 * cannot answer. Also nudges the entry mtime so HMR's artifact hash observes the rebuild.
 */
function asyncChunkRequirePlugin(): TsdownPlugin {
  const chunkPattern = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
  return {
    name: 'tzs-async-chunk-require',
    renderChunk(code, chunk, outputOptions) {
      if (outputOptions.format !== 'cjs') return null
      const edits: { start: number; end: number; text: string }[] = []
      for (const specifier of chunk.dynamicImports) {
        const fileName = specifier.replace(/^\.\//, '')
        if (!chunkPattern.test(fileName)) continue
        const expression = new RegExp(
          `Promise\\.resolve\\(\\)\\.then\\(\\(\\)\\s*=>\\s*require\\((['"])(?:\\./)?${escapeSpecifier(fileName)}\\1\\)\\)`,
          'g',
        )
        const matches = [...code.matchAll(expression)]
        if (matches.length === 0) {
          throw new Error(`client bundle compiler: dynamic chunk ${JSON.stringify(specifier)} has no generated import expression`)
        }
        for (const match of matches) {
          edits.push({
            start: match.index,
            end: match.index + match[0].length,
            // The loader only routes package-local chunks through `./`; keep the prefix
            // whatever rolldown recorded in `dynamicImports`.
            text: `require.async(${JSON.stringify(`./${fileName}`)})`,
          })
        }
      }
      if (edits.length === 0) return null
      // RolldownMagicString keeps the upstream sourcemap aligned: the replacement is longer
      // than the original expression, so a plain string replace would shift every later mapping.
      const chunkText = new Rolldown.RolldownMagicString(code)
      for (const edit of edits) chunkText.overwrite(edit.start, edit.end, edit.text)
      // rolldown takes a plain sourcemap object (not the magic-string wrapper class).
      return { code: chunkText.toString(), map: JSON.parse(chunkText.generateMap({ hires: true }).toString()) }
    },
    writeBundle(options, bundle) {
      // HMR derives the artifact revision from the file mtime; two rebuilds inside the
      // same millisecond would otherwise serve a stale bundle to a refreshing browser.
      if (options.dir === undefined) return
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.isEntry) continue
        const path = resolve(options.dir, output.fileName)
        try {
          const stats = statSync(path)
          const nudged = Math.max(Date.now(), stats.mtimeMs + 1)
          utimesSync(path, stats.atime, new Date(nudged))
        } catch (error) {
          throw new Error(`client bundle compiler: cannot touch ${path}: ${String(error)}`)
        }
      }
    },
  }
}

/** Reject experimental package inputs before their original identity is folded into an artifact. */
function clientInputIsolation(id: string): TsdownPlugin {
  return {
    name: 'tzs-client-input-isolation',
    generateBundle(_options, bundle) {
      const assert = (reference: string): void => {
        if (isExperimentalReference(reference)) {
          throw new Error(`client bundle isolation (${id}): experimental input ${reference}`)
        }
      }
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') {
          for (const moduleId of Object.keys(output.modules)) assert(moduleId)
          for (const specifier of [...output.imports, ...output.dynamicImports]) assert(specifier)
          continue
        }
        for (const original of output.originalFileNames) assert(original)
      }
    },
  }
}

/**
 * Browser factory bundle: one `client.js` registration plus package-local split chunks.
 * @param manifest - Package manifest supplying the registration id and externals.
 * @param packageDir - Package directory holding `src/client/assets`.
 * @param entry - Compiled client entry (`lib/types/client/index.js`).
 * @param isolation - Input guard shared with the Node-side config.
 */
function clientConfig(manifest: PackageManifest, packageDir: string, entry: string): UserConfig {
  const id = manifest.name
  let requested: ReadonlySet<string> | undefined
  // `<bundle>/client` is answered by the module table: the loader's `stripClientSuffix`
  // maps it onto the owning bundle's row, so the artifact must stay a `require(...)`.
  // An inline-safe layer owns no bundle row: `@tzs/token-meter/client` matches
  // CLIENT_SUBPATH yet has no client.js to publish, so keeping a require for it makes
  // the row unloadable. The inline-safe verdict wins, matching the purity gate below.
  const isRequested = (specifier: string): boolean =>
    !isInlineSafe(specifier)
    && (CLIENT_SUBPATH.test(specifier) || (requested ??= clientExternals(manifest)).has(specifier))
  const assets = packageAssets(manifest, packageDir)
  const styles = new Map<string, CompiledClientStyle>()
  const packageRequire = createRequire(resolve(packageDir, 'package.json'))
  const resolveStylesheet = (source: string, importer: string | undefined): string => {
    if (isAbsolute(source)) return source
    if (source.startsWith('.')) return importer === undefined ? source : sourceAssetPath(source, importer)
    return packageRequire.resolve(source)
  }
  const styleMarker = `${STYLE_MARKER_TEMPLATE}${randomBytes(16).toString('hex')}__*/`

  return {
    name: `${id}/client`,
    entry: { client: entry },
    // The browser artifact lands beside the Node library. clean must stay off: cleaning
    // this invocation would wipe the independently emitted `lib/index.js`.
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    // Spec §12.4 counts decoded bytes before the composer is usable, and the `/plugins`
    // combo route serves these artifacts verbatim: an unminified factory bundle spends
    // that budget on whitespace and local names.
    minify: true,
    // Types ship from lib/types (tsc); dts here would wrap the banner/footer into
    // .d.cts and break the loader's parse of `window.__ModuleLoader__.load`.
    dts: false,
    sourcemap: true,
    clean: false,
    /**
     * Requested specifiers stay `require(...)` calls the module table answers; everything
     * else is inlined, because a require the table cannot answer is a guaranteed throw.
     */
    deps: {
      neverBundle: isRequested,
      alwaysBundle: (specifier: string) => !isRequested(specifier),
    },
    // Dual-mode dependencies pick their flavor from the NODE_ENV baked in below.
    inputOptions: {
      resolve: {
        conditionNames: [
          (process.env.NODE_ENV ?? 'production') === 'development' ? 'development' : 'production',
          'browser', 'import', 'module', 'default',
        ],
      },
    },
    // Inlined browser deps read `process.env.NODE_ENV` and probe `import.meta.env.MODE`
    // (zustand); a CJS output cannot carry a real `import.meta`, so both are baked in.
    // The bare `process.env` fallback makes an unset value read as undefined instead of
    // forcing a browser `process` global; exact substitutions win as longer matches.
    define: {
      'process.env': '{}',
      ...clientBuildEnvironmentDefines(process.env),
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    plugins: [{
      // Build-time mirror of the module-edge rule: a `@tzs` value import is either a
      // module-table row, an inlined wire layer, or a generated /remote contribution.
      // Anything else would duplicate a plugin instance or require a specifier the
      // table cannot answer, so it is a build error rather than a silent drift.
      name: 'tzs-client-bundle-purity',
      resolveId(source: string) {
        if (!source.startsWith('@tzs/')) return null
        if (isRequested(source)) return null
        if (VENDORED_LIBRARY.test(source)) return null
        if (isInlineSafe(source) || GENERATED_REMOTE.test(source)) return null
        throw new Error(
          `client bundle purity: "${source}" is not in the platform externals or ${id}'s tzs.client.external, `
          + 'an inline-safe wire layer, or a generated /remote contribution — cross-plugin value imports are forbidden; '
          + 'declare a non-default module request or collaborate through cordis services '
          + '(type-only imports are erased and never reach this gate)',
        )
      },
    }, tscSourceMapPlugin(), asyncChunkRequirePlugin(), clientInputIsolation(id), {
      // `?raw` inlines a file's text as a string constant. Worker sources ship this way
      // (pdf.js worker, the excel worker bootstrap) because the loader serves no static
      // file route for arbitrary bundle sources.
      name: 'tzs-raw-text',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith(RAW_QUERY) || importer === undefined) return null
        return `${RAW_VIRTUAL_PREFIX}${sourceAssetPath(source.slice(0, -RAW_QUERY.length), importer)}`
      },
      load(moduleId: string) {
        if (!moduleId.startsWith(RAW_VIRTUAL_PREFIX)) return null
        const file = moduleId.slice(RAW_VIRTUAL_PREFIX.length)
        this.addWatchFile(file)
        return `export default ${JSON.stringify(readFileSync(file, 'utf8'))};`
      },
    }, {
      name: 'tzs-client-style-factory',
      renderChunk(code, chunk) {
        const marker = code.indexOf(styleMarker)
        if (marker < 0 || code.indexOf(styleMarker, marker + styleMarker.length) !== -1) {
          throw new Error(`tsdown: ${id}: missing or repeated style factory marker in ${chunk.fileName}`)
        }
        const resources = new Map<string, CompiledClientStyle>()
        for (const moduleId of Object.keys(chunk.modules)) {
          const style = styles.get(moduleId)
          if (style !== undefined) resources.set(style.path, style)
        }
        const expression = [...resources.values()]
          .map(style => `${JSON.stringify(style.path)}: { text: (context) => ${style.expression} }`)
          .join(',')
        const output = new Rolldown.RolldownMagicString(code)
        output.overwrite(marker, marker + styleMarker.length,
          resources.size === 0 ? '' : `, meta: () => ({ stylesheets: {${expression}} })`)
        return output
      },
    }, {
      name: 'tzs-css-modules-inline',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith('.module.css')) return null
        return CSS_VIRTUAL_PREFIX + resolveStylesheet(source, importer) + CSS_VIRTUAL_SUFFIX
      },
      async load(virtualId: string) {
        if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
        const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        // A virtual id otherwise hides the physical stylesheet from the watch graph.
        this.addWatchFile(fileId)
        const stylesheetAssets = assets.urlRewrite(this, fileId)
        const { code, exports: cssExports } = transform({
          filename: fileId,
          code: readFileSync(fileId),
          cssModules: { pattern: '[hash]_[local]' },
          minify: true,
          ...stylesheetAssets.options,
        })
        const classMap: Record<string, string> = {}
        for (const [local, exported] of Object.entries(cssExports ?? {})
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
          classMap[local] = exported.name
        }
        styles.set(virtualId, compiledClientStyle(id, packageDir, fileId,
          stylesheetSource(code.toString(), stylesheetAssets.references, 'context.asset')))
        return { code: `export default ${JSON.stringify(classMap)};`, moduleSideEffects: 'no-treeshake' }
      },
    }, {
      name: 'tzs-css-text-inline',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith(`.css${INLINE_CSS_QUERY}`)) return null
        const stylesheet = source.slice(0, -INLINE_CSS_QUERY.length)
        return INLINE_CSS_VIRTUAL_PREFIX + resolveStylesheet(stylesheet, importer) + CSS_VIRTUAL_SUFFIX
      },
      load(virtualId: string) {
        if (!virtualId.startsWith(INLINE_CSS_VIRTUAL_PREFIX)) return null
        const fileId = virtualId.slice(INLINE_CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        this.addWatchFile(fileId)
        const stylesheetAssets = assets.urlRewrite(this, fileId)
        const { code } = transform({
          filename: fileId,
          code: readFileSync(fileId),
          minify: true,
          ...stylesheetAssets.options,
        })
        return `export default ${stylesheetSource(code.toString(), stylesheetAssets.references)};`
      },
    }, {
      name: 'tzs-css-global-inline',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith('.css') || source.endsWith('.module.css')) return null
        return GLOBAL_CSS_VIRTUAL_PREFIX + resolveStylesheet(source, importer) + CSS_VIRTUAL_SUFFIX
      },
      load(virtualId: string) {
        if (!virtualId.startsWith(GLOBAL_CSS_VIRTUAL_PREFIX)) return null
        const fileId = virtualId.slice(GLOBAL_CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        this.addWatchFile(fileId)
        const stylesheetAssets = assets.urlRewrite(this, fileId)
        const { code } = transform({
          filename: fileId,
          code: readFileSync(fileId),
          minify: true,
          ...stylesheetAssets.options,
        })
        styles.set(virtualId, compiledClientStyle(id, packageDir, fileId,
          stylesheetSource(code.toString(), stylesheetAssets.references, 'context.asset')))
        return { code: 'export {};', moduleSideEffects: 'no-treeshake' }
      },
    }, assets.plugin],
    outputOptions: {
      entryFileNames: 'client.js',
      chunkFileNames: 'client.[name].js',
      sourcemapExcludeSources: false,
      sourcemapPathTransform(source, mapPath) {
        return browserSourcePath(source, mapPath)
      },
      banner: chunk => `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, ${chunk.isEntry ? '' : `chunk: ${JSON.stringify(chunk.fileName)}, `}factory: (require) => {`,
      footer: `return module.exports; }${styleMarker} });`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  }
}

/**
 * Node-side ESM library: every non-client entry, exactly as the root workspace default
 * would emit it, so a package-level config does not narrow the published surface.
 */
function nodeLibraryConfig(
  manifest: PackageManifest,
  entries: readonly string[],
  externalizeBare: TsdownPlugin,
  cssPlugin: TsdownPlugin,
): UserConfig {
  const entry: Record<string, string> = {}
  for (const file of entries) {
    const outputName = basename(file, '.js')
    if (entry[outputName] !== undefined && entry[outputName] !== file) {
      throw new Error(`tsdown: ${manifest.name} entries collide on an output name: ${entries.join(', ')}`)
    }
    entry[outputName] = file
  }
  return {
    name: manifest.name,
    entry,
    outDir: 'lib',
    format: ['esm'],
    // Matches the root workspace default this config replaces: the Node half is imported
    // by host code, and every bare specifier stays external for the consumer to resolve.
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    plugins: [externalizeBare, cssPlugin],
  }
}

/**
 * Emit a browser-safe ESM library, plus the `lib/client.js` factory bundle when the
 * package declares a `src/client` entry.
 */
export function staticLinked(packageDir: string, libEntry: readonly string[]): (inlineConfig: { env?: Record<string, string | undefined> }) => UserConfig[] {
  const manifest = readPackageManifest(packageDir)
  const clientEntries = libEntry.filter(file => file.replaceAll('\\', '/').startsWith('lib/types/client/'))
  const nodeEntries = libEntry.filter(file => !clientEntries.includes(file))
  if (clientEntries.length > 1) {
    throw new Error(`tsdown: ${manifest.name} declares ${String(clientEntries.length)} client entries; one browser factory per package`)
  }
  if (nodeEntries.length === 0 && clientEntries.length === 0) {
    throw new Error(`tsdown: staticLinked(${packageDir}) requires at least one entry`)
  }

  const externalizeBare: TsdownPlugin = {
    name: 'tzs-static-externalize',
    resolveId: {
      order: 'pre',
      handler(source, importer) {
        if (importer === undefined) return null
        if (source.endsWith('.css') && !isBareSpecifier(source)) return null
        return isBareSpecifier(source) ? { id: source, external: true } : null
      },
    },
  }

  const cssPlugin: TsdownPlugin = {
    name: 'tzs-static-css',
    resolveId: {
      order: 'pre',
      handler(source, importer) {
        if (importer === undefined || isBareSpecifier(source)) return null
        const clean = source.endsWith(INLINE_CSS_QUERY) ? source.slice(0, -INLINE_CSS_QUERY.length) : source
        if (!clean.endsWith('.css')) return null
        return `${CSS_VIRTUAL_PREFIX}${source.endsWith(INLINE_CSS_QUERY) ? 'inline:' : ''}${sourceCssPath(clean, importer)}${CSS_VIRTUAL_SUFFIX}`
      },
    },
    async load(virtualId) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const rest = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      const inline = rest.startsWith('inline:')
      const file = inline ? rest.slice('inline:'.length) : rest
      const isModule = file.endsWith('.module.css')
      const result = transform({
        filename: file,
        code: readFileSync(file),
        minify: true,
        ...(isModule ? { cssModules: { pattern: '[hash]_[local]' } } : {}),
      })
      const cssText = result.code.toString()
      if (inline) return `export default ${JSON.stringify(cssText)};`
      const classMap = Object.fromEntries(
        Object.entries(result.exports ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, v.name]),
      )
      return {
        code: [
          'if (typeof document !== \'undefined\') {',
          `  const id = ${JSON.stringify(`tzs-style:${file}`)};`,
          '  if (!document.getElementById(id)) {',
          '    const el = document.createElement(\'style\');',
          '    el.id = id;',
          `    el.textContent = ${JSON.stringify(cssText)};`,
          '    document.head.appendChild(el);',
          '  }',
          '}',
          `export default ${JSON.stringify(classMap)};`,
        ].join('\n'),
        moduleSideEffects: 'no-treeshake',
      }
    },
  }

  const configs: UserConfig[] = []
  if (nodeEntries.length > 0) configs.push(nodeLibraryConfig(manifest, nodeEntries, externalizeBare, cssPlugin))
  const [clientEntry] = clientEntries
  if (clientEntry !== undefined) configs.push(clientConfig(manifest, packageDir, clientEntry))

  return ({ env }) => {
    const face = env?.TZS_BUILD_FACE
    if (face === undefined) return configs
    if (face === 'host') return configs.filter(config => !config.name?.endsWith('/client'))
    if (face === 'client') return configs.filter(config => config.name?.endsWith('/client'))
    throw new Error(`tsdown: --env.TZS_BUILD_FACE must be host or client, received ${String(face)}`)
  }
}

/** Whether a specifier is a bare module id rather than a relative or absolute path. */
function isBareSpecifier(specifier: string): boolean {
  return !specifier.startsWith('.') && !specifier.startsWith('\0') && !isAbsolute(specifier)
}

/** Map a `lib/types/...` specifier back to the `src/...` stylesheet it was compiled from. */
function sourceCssPath(specifier: string, importer: string): string {
  const normalizedImporter = importer.replaceAll('\\', '/')
  const srcImporter = normalizedImporter.replace('/lib/types/', '/src/')
  return resolve(dirname(srcImporter), specifier)
}
