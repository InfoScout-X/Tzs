/**
 * Build the fully self-contained desktop Host bundle (`apps/desktop/dist-runtime/primary-runtime/index.mjs`)
 * so the Electron Shell can spawn it via `ELECTRON_RUN_AS_NODE=1` without any external `node_modules`.
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DSH_TO_TZS_PACKAGE_ALIASES } from '@tzs/compat'
import { build } from 'esbuild'
import { SHIPPED_MODEL_PLUGINS, stageModelPluginPayload } from './model-plugin-payload.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ENTRY = resolve(REPO_ROOT, 'apps/desktop-host/src/index.ts')
const OUT_DIR = resolve(REPO_ROOT, 'apps/desktop/dist-runtime/primary-runtime')
const OUT_FILE = resolve(OUT_DIR, 'index.mjs')

function copyKoffiNativeAddon(): void {
  const pnpmDir = resolve(REPO_ROOT, 'node_modules/.pnpm')
  if (!existsSync(pnpmDir)) return
  const pkgEntry = readdirSync(pnpmDir, { withFileTypes: true }).find(
    (d) => d.isDirectory() && d.name.startsWith('@koromix+koffi-win32-x64@'),
  )
  if (pkgEntry === undefined) return
  const srcDir = join(pnpmDir, pkgEntry.name, 'node_modules/@koromix/koffi-win32-x64')
  if (!existsSync(srcDir)) return
  const destDir = join(OUT_DIR, 'node_modules/@koromix/koffi-win32-x64')
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(join(OUT_DIR, 'node_modules/@koromix'), { recursive: true })
  cpSync(srcDir, destDir, { recursive: true })
}

/**
 * `@tzs/*` manifests indexed by package name. pnpm links only the subset each importer declares,
 * and `vendor/*` packages are never linked into the root, so `findPackageJSON` cannot see every
 * workspace package. Plugin-side peers (`@tzs/launch-environment`, `@tzs/credentials`, ...) are
 * exactly the names no single importer resolves.
 */
const workspaceManifests = new Map<string, string>()

function indexWorkspacePackages(dir: string, depth = 0): void {
  if (depth > 4) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    const manifest = join(full, 'package.json')
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { readonly name?: unknown }
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@tzs/') && !workspaceManifests.has(pkg.name)) {
          workspaceManifests.set(pkg.name, manifest)
        }
      } catch {}
    }
    indexWorkspacePackages(full, depth + 1)
  }
}

indexWorkspacePackages(join(REPO_ROOT, 'packages'))
indexWorkspacePackages(join(REPO_ROOT, 'vendor'))

const copiedPackages = new Set<string>()

/**
 * Copy a package and its dependency closure into one flat `node_modules`, mirroring pnpm's hoisted
 * layout. Flattening matters twice: workspace packages depend on each other in cycles
 * (`@tzs/cordis` <-> `@tzs/cordis-plugin-include`), and the same package reached through two
 * dependents must not be copied twice. Node finds the flat copies by walking up from
 * `OUT_DIR/node_modules/@tzs/x/lib` to `OUT_DIR/node_modules`.
 */
function copyRuntimePackage(
  name: string,
  importer: string | readonly string[],
  modulesDir: string,
  optional = false,
): void {
  if (copiedPackages.has(name)) return
  const importers = typeof importer === 'string' ? [importer] : importer
  let locatedManifest: string | undefined = workspaceManifests.get(name)
  for (const candidate of importers) {
    if (locatedManifest !== undefined) break
    try {
      locatedManifest = findPackageJSON(name, pathToFileURL(candidate))
    } catch {
      continue
    }
  }
  if (locatedManifest === undefined) {
    if (optional) return
    throw new Error(`Missing desktop runtime package: ${name}`)
  }
  // Resolve through pnpm's link so the copied package's dependencies are found
  // from its installed location, then keep their lookup local to the runtime.
  const manifest = realpathSync(locatedManifest)
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
    readonly dependencies?: Readonly<Record<string, string>>
    readonly optionalDependencies?: Readonly<Record<string, string>>
  }
  copiedPackages.add(name)
  const destination = join(modulesDir, name)
  mkdirSync(dirname(destination), { recursive: true })
  // `dereference: true` follows pnpm's links, so copying a package's own `node_modules` would
  // dereference the whole workspace closure into the runtime. Dependencies are re-copied below.
  // Declarations and source maps are never loaded by Node; skipping them keeps the runtime small.
  cpSync(dirname(manifest), destination, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const base = basename(source)
      return base !== 'node_modules' && !base.endsWith('.d.ts') && !base.endsWith('.d.mts') && !base.endsWith('.map')
    },
  })
  for (const dependency of Object.keys(pkg.dependencies ?? {})) copyRuntimePackage(dependency, manifest, modulesDir)
  for (const dependency of Object.keys(pkg.optionalDependencies ?? {})) copyRuntimePackage(dependency, manifest, modulesDir, true)
}

export async function bundleDesktopHost(): Promise<string> {
  mkdirSync(OUT_DIR, { recursive: true })
  await build({
    entryPoints: [ENTRY],
    outfile: OUT_FILE,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    minify: false,
    // Koffi locates its native binary relative to its own entry file. Do not inline its loader.
    packages: 'bundle',
    external: ['node:*', 'koffi', '@koromix/koffi-*'],
    banner: {
      js: [
        "import { createRequire as __tzsCreateRequire } from 'node:module';",
        "import { fileURLToPath as __tzsFileURLToPath } from 'node:url';",
        "import { dirname as __tzsDirname } from 'node:path';",
        'const require = __tzsCreateRequire(import.meta.url);',
        'const __filename = __tzsFileURLToPath(import.meta.url);',
        'const __dirname = __tzsDirname(__filename);',
      ].join('\n'),
    },
    logLevel: 'info',
  })
  // The executable bundle flattens module URLs to its entry directory. Ship an adjacent
  // anchor for both compatibility version checks and loader lookup in its own node_modules.
  copyFileSync(resolve(REPO_ROOT, 'packages/platform/app-boot/package.json'), join(OUT_DIR, 'tzs-desktop-runtime.json'))
  const baseBundle = join(OUT_DIR, 'packages/util/tzs-base')
  mkdirSync(baseBundle, { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml']) {
    copyFileSync(resolve(REPO_ROOT, 'packages/util/tzs-base', file), join(baseBundle, file))
  }
  copyKoffiNativeAddon()
  const runtimeModules = join(OUT_DIR, 'node_modules')
  // `cordis.patch.yml` mounts these by name at boot, after the executable bundle has already
  // loaded. Nothing inlines them, so a clean build must copy the whole base dependency closure;
  // otherwise the first boot starts with half its rows unimportable.
  const baseManifest = resolve(REPO_ROOT, 'packages/util/tzs-base/package.json')
  for (const dependency of Object.keys(
    (JSON.parse(readFileSync(baseManifest, 'utf8')) as { readonly dependencies?: Readonly<Record<string, string>> }).dependencies ?? {},
  ).sort()) {
    copyRuntimePackage(dependency, baseManifest, runtimeModules)
  }
  copyRuntimePackage('koffi', resolve(REPO_ROOT, 'packages/fs/fs-local/package.json'), runtimeModules)
  copyRuntimePackage('sharp', resolve(REPO_ROOT, 'packages/execution/attachment-local/package.json'), runtimeModules)
  // `mods/tzs-taint-guard` imports this by value, so it has to exist on disk next to the runtime
  // bundle; the recursive copy also brings its own `@tzs/*` dependencies.
  copyRuntimePackage('@tzs/taint-guard', resolve(REPO_ROOT, 'packages/security/taint-guard/package.json'), runtimeModules)
  // External plugins written against the legacy foreign scope import those names; the compat alias hook rewrites
  // them to `@tzs/*` and resolves from disk, so the runtime needs real `@tzs/*` packages beside index.mjs.
  // esbuild inlines the Host's own copy, but nothing on disk satisfies the alias for plugin code.
  // Copy every host-side alias target, not just the ones this plugin imports: the alias table is the
  // published plugin surface and an unknown plugin may reach any entry of it.
  const pluginImporters = [
    resolve(REPO_ROOT, 'packages/agent/llm/package.json'),
    resolve(REPO_ROOT, 'apps/desktop-host/package.json'),
  ]
  // The alias table has a null prototype, so use `Object.values` rather than `Map`-style accessors.
  for (const name of [...new Set(Object.values(DSH_TO_TZS_PACKAGE_ALIASES))].sort()) {
    if (name.startsWith('@tzs/client-')) continue
    copyRuntimePackage(name, pluginImporters, runtimeModules, true)
  }
  // These entries execute from the read-only runtime, not from a user's plug-in/profile folder.
  // Keep their compiled chunks and separate manifests distributable beside the Host bundle.
  const modelPluginSource = join(REPO_ROOT, 'packages/agent')
  stageModelPluginPayload(modelPluginSource, OUT_DIR)
  for (const id of SHIPPED_MODEL_PLUGINS) {
    const manifest = join(modelPluginSource, id, 'package.json')
    const data = JSON.parse(readFileSync(manifest, 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>
      readonly optionalDependencies?: Readonly<Record<string, string>>
    }
    // Browser halves and their UI dependencies resolve from the packaged Web module table.
    for (const dependency of Object.keys(data.dependencies ?? {})) {
      if (!dependency.startsWith('@tzs/client-')) copyRuntimePackage(dependency, manifest, runtimeModules)
    }
    for (const dependency of Object.keys(data.optionalDependencies ?? {})) {
      if (!dependency.startsWith('@tzs/client-')) copyRuntimePackage(dependency, manifest, runtimeModules, true)
    }
  }
  const sizeKb = Math.round(statSync(OUT_FILE).size / 1024)
  console.log(`bundle-desktop-host: wrote ${OUT_FILE} (${String(sizeKb)} KiB)`)
  return OUT_FILE
}

if (import.meta.main) {
  await bundleDesktopHost()
}
