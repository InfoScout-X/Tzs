#!/usr/bin/env node
/**
 * Port one upstream DSH package into the Tzs workspace.
 *
 * The transformation is deliberately mechanical and reviewable:
 *   - copy `src/`, `locale/`, `assets/` and `README*` verbatim
 *   - rewrite every `@deepseek-ai/<name>` specifier through the Tzs alias table
 *   - rewrite `package.json` into the Tzs shape (keeping host/client half exports)
 *   - synthesize `tsconfig.json` from the package's real reference needs
 *   - drop upstream `tests/` (Tzs re-verifies behaviour with its own specs)
 *
 * Anything the script cannot rewrite mechanically is reported, never guessed.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const DSH = resolve(ROOT, '..', 'deepseek-harness-master', 'packages')
const TZS_PACKAGES = join(ROOT, 'packages')

const args = process.argv.slice(2)
const get = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const upstreamRel = get('--from', '')
if (!upstreamRel) {
  console.error('usage: node tools/port/port-package.mts --from <group/name> [--dry] [--force]')
  process.exit(2)
}
const dry = args.includes('--dry')
const force = args.includes('--force')

const srcDir = join(DSH, upstreamRel)
if (!existsSync(join(srcDir, 'package.json'))) {
  console.error(`no package.json at ${srcDir}`)
  process.exit(2)
}
const upstreamPkg = JSON.parse(readFileSync(join(srcDir, 'package.json'), 'utf8'))

// ── alias table (single source of truth: the compat module) ────────────────
const aliasSrc = readFileSync(join(TZS_PACKAGES, 'platform/compat/src/module-aliases.ts'), 'utf8')
const ALIAS = new Map()
for (const m of aliasSrc.matchAll(/'(?<from>@deepseek-ai\/[^']+)':\s*'(?<to>[^']+)'/g)) ALIAS.set(m.groups.from, m.groups.to)

// Workspace package names → directory, so references can be synthesized.
const tzsDirs = new Map()
for (const base of ['packages', 'vendor']) {
  const bp = join(ROOT, base)
  for (const group of readdirSync(bp)) {
    const gp = join(bp, group)
    if (!statSync(gp).isDirectory()) continue
    const own = join(gp, 'package.json')
    if (existsSync(own)) { tzsDirs.set(JSON.parse(readFileSync(own, 'utf8')).name, gp); continue }
    for (const leaf of readdirSync(gp)) {
      const dir = join(gp, leaf)
      if (!statSync(dir).isDirectory()) continue
      const pj = join(dir, 'package.json')
      if (existsSync(pj)) tzsDirs.set(JSON.parse(readFileSync(pj, 'utf8')).name, dir)
    }
  }
}

// The DSH workspace already mirrors the Tzs `packages/<group>/<name>` layout.
const targetName = '@tzs/' + upstreamPkg.name.replace(/^@deepseek-ai\//, '').replace(/^dsh-/, '')
const targetDir = join(TZS_PACKAGES, upstreamRel)
if (existsSync(targetDir) && !dry && !force) {
  console.error(`refusing to overwrite existing ${relative(ROOT, targetDir)} (pass --force)`)
  process.exit(2)
}

// ── 1. copy sources ────────────────────────────────────────────────────────
const COPY = ['src', 'locale', 'assets', 'README.md', 'README.zh.md', 'README.i18n.yaml', 'LICENSE', 'NOTICE']
const copied = []
if (!dry) {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of COPY) {
    const from = join(srcDir, entry)
    if (!existsSync(from)) continue
    cpSync(from, join(targetDir, entry), { recursive: true })
    copied.push(entry)
  }
}

// ── 2. rewrite specifiers in every copied text file ────────────────────────
// Two kinds of occurrence share one spelling:
//   import position  — must reach a package that will exist in the workspace
//   data literal     — a bundle/plugin name a catalog prints; rewritten for the
//                      identity gate, but its target need not be ported yet
// Only the first kind is a port failure.
const rewrites = new Map() // bareName -> count
const unresolved = new Set()
const dataOnly = new Set()
const renamed = new Map() // symbols renamed -> count
const IMPORT_CONTEXT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)$/

/** Mechanical target for a name the alias table does not carry. */
function mechanical(spec) {
  const parts = spec.split('/')
  const base = parts[0] + '/' + parts[1]
  const mapped = ALIAS.get(base)
  if (mapped) return [mapped, ...parts.slice(2)].join('/')
  const rest = base.replace('@deepseek-ai/', '').replace(/^dsh-/, '')
  return ['@tzs/' + rest, ...parts.slice(2)].join('/')
}

/**
 * Exported symbols a Tzs package renamed relative to its upstream source.
 *
 * A package rename alone is not enough when the target also renamed its own
 * exports: `@tzs/home-paths` publishes `resolveTzsHome`, not `resolveDshHome`.
 * Word-boundary replacement keeps string literals and comments coherent with
 * the identifiers those files already use.
 */
const SYMBOL_RENAMES = [
  // Tzs publishes the `Tzs*` spelling of every upstream `Dsh*` brand type:
  // DshBundleManifest → TzsBundleManifest, DshManifest → TzsManifest, and so
  // on for the whole family.
  [/\bDsh(?=[A-Z])/g, 'Tzs'],
  [/\bresolveDshHome\b/g, 'resolveTzsHome'],
  [/\bdefaultDshHome\b/g, 'defaultTzsHome'],
  [/\bdshHomePath\b/g, 'tzsHomePath'],
  [/\bdshCachePath\b/g, 'tzsCachePath'],
  [/\bdshHomeDisplay\b/g, 'tzsHomeDisplay'],
  [/\bDSH_HOME_DIR_NAME\b/g, 'TZS_HOME_DIR_NAME'],
  [/\bDEFAULT_DSH_HOME_DISPLAY\b/g, 'DEFAULT_TZS_HOME_DISPLAY'],
  [/\bDSH_HOME_ENV\b/g, 'TZS_HOME_ENV'],
  // `@tzs/llm` re-exports the shared base error under the Tzs spelling, and
  // `@tzs/error` publishes the same class, so upstream `HarnessError` imports
  // and `isHarnessError` guards both have one Tzs counterpart.
  [/\bHarnessError\b/g, 'TzsError'],
  [/\bisHarnessError\b/g, 'isTzsError'],
]

function rewriteFile(file) {
  const before = readFileSync(file, 'utf8')
  let after = before.replace(/(['"])(@deepseek-ai\/[^'"]+)\1/g, (match, quote, spec, offset, whole) => {
    const parts = spec.split('/')
    const base = parts.slice(0, 2).join('/')
    const known = ALIAS.has(spec) || ALIAS.has(base)
    const out = mechanical(spec)
    rewrites.set(base, (rewrites.get(base) ?? 0) + 1)
    if (!known) {
      const importPosition = IMPORT_CONTEXT.test(whole.slice(Math.max(0, offset - 40), offset))
      if (importPosition) unresolved.add(base)
      else dataOnly.add(base)
    }
    return quote + out + quote
  })
  for (const [pattern, to] of SYMBOL_RENAMES) {
    if (pattern.test(after)) {
      renamed.set(to, (renamed.get(to) ?? 0) + 1)
      after = after.replace(pattern, to)
    }
    pattern.lastIndex = 0
  }
  if (after !== before && !dry) writeFileSync(file, after)
}
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name)
    if (e.isDirectory()) { if (!['node_modules', 'lib', 'dist', 'tests'].includes(e.name)) walk(f) }
    else if (/\.(ts|tsx|css|json|md)$/.test(e.name) && !f.endsWith('package.json')) rewriteFile(f)
  }
}
if (!dry && existsSync(targetDir)) {
  for (const entry of copied) {
    const p = join(targetDir, entry)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.(ts|tsx|css|json|md)$/.test(p)) rewriteFile(p)
  }
}

// ── 3. package.json ────────────────────────────────────────────────────────
const hasClientHalf = existsSync(join(srcDir, 'src/client'))
const deps = {}
const devDeps = {}
const pendingDeps = new Set()
for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
  for (const [d, v] of Object.entries(upstreamPkg[field] ?? {})) {
    if (d.startsWith('@deepseek-ai/')) {
      if (d === '@deepseek-ai/cordis') continue
      const mapped = mechanical(d)
      // A `workspace:*` specifier to a package that is not in the tree yet makes
      // the whole install fail, so a not-yet-ported dependency is reported and
      // left out until its own port announces it.
      if (!tzsDirs.has(mapped)) { pendingDeps.add(mapped); continue }
      deps[mapped] = 'workspace:*'
      continue
    }
    if (!v.startsWith('workspace:')) deps[d] = v
  }
}
devDeps['@tzs/cordis'] = 'workspace:~'
for (const [k] of Object.entries(deps)) if (k.startsWith('@tzs/')) devDeps[k] = deps[k]

// Host half = `src/index.ts`; client half = `src/client/index.ts`. Dual-half
// packages publish `.` and `./client`; client-only packages publish both too
// (upstream does the same: `.` resolves to the host re-export shim).
const exportsMap = {
  '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
}
if (hasClientHalf) exportsMap['./client'] = { types: './lib/types/client/index.d.ts', default: './lib/client.js' }
exportsMap['./src/*'] = './src/*'
exportsMap['./package.json'] = './package.json'
for (const [sub, target] of Object.entries(upstreamPkg.exports ?? {})) {
  if (sub === '.' || sub === './src/*' || sub === './package.json' || sub === './client') continue
  if (typeof target !== 'object') { exportsMap[sub] = target; continue }
  const entry = {}
  if (target.types) entry.types = String(target.types).replace('./lib/types/', './lib/types/')
  entry.default = String(target.default ?? target.import ?? '')
  exportsMap[sub] = entry
}
if (existsSync(join(srcDir, 'locale'))) exportsMap['./locale/*.json'] = './locale/*.json'

const outPkg = {
  name: targetName,
  description: upstreamPkg.description ?? '',
  version: upstreamPkg.version ?? '0.2.2-rc.5',
  publishConfig: { access: 'public' },
  repository: { type: 'git', url: 'git+https://example.invalid/tzs.git', directory: relative(ROOT, targetDir).replace(/\\/g, '/') },
  type: 'module',
  main: 'lib/index.js',
  types: 'lib/types/index.d.ts',
  exports: exportsMap,
  license: 'MIT',
}
if (Object.keys(deps).length) outPkg.dependencies = deps
outPkg.peerDependencies = { '@tzs/cordis': 'workspace:~' }
outPkg.devDependencies = devDeps
const upstreamClient = upstreamPkg.dsh?.client
if (upstreamClient) {
  // Service keys are plain identifiers, not package names; only package-shaped
  // entries are rewritten.
  outPkg.tzs = {
    client: {
      platform: upstreamClient.platform ?? 'web',
      inject: (upstreamClient.inject ?? []).map((d) => (d.startsWith('@deepseek-ai/') ? mechanical(d) : d)),
      ...(upstreamClient.immediately ? { immediately: true } : {}),
    },
  }
}
// `files` is copied verbatim from upstream. Which globs a package publishes is
// authored knowledge: a package that emits Typert artifacts must list them
// (`WorkspaceTypertGenerator.validateExport` rejects a manifest that does not),
// and one that splits its client half into browser/node entries must list both.
// Deriving the list from `exports` would guess at that; carrying it over costs
// nothing, because a glob that matches no file is simply ignored by `npm pack`.
const DEFAULT_FILES = ['lib/index.js', 'lib/types/**/*.d.ts', 'lib/types/**/*.d.ts.map', 'lib/**/*.js.map', 'src']
outPkg.files =
  Array.isArray(upstreamPkg.files) && upstreamPkg.files.length > 0
    ? [...upstreamPkg.files]
    : [...DEFAULT_FILES, ...(hasClientHalf ? ['lib/client.js'] : [])]
if (!dry) writeFileSync(join(targetDir, 'package.json'), JSON.stringify(outPkg, null, 2) + '\n')

// ── 4. tsconfig programs ───────────────────────────────────────────────────
// The DSH workspace mirrors the Tzs `packages/<group>/<name>` layout, so every
// `extends: "../../../tsconfig.base*.json"` stays correct verbatim, and the
// single-vs-split program choice (a host half needs `@types/node`, a client
// half must not see it) is upstream knowledge worth keeping. Only `references`
// rows can drift, because a package keeps its name when its path moves; they
// are remapped by package NAME.
const refMissing = new Set()

/** Maps one upstream reference path to the Tzs-relative equivalent. */
function mapReference(relPath) {
  const suffix = relPath.endsWith('.json') ? '/' + relPath.split('/').pop() : ''
  const dirPart = suffix ? relPath.slice(0, -suffix.length) : relPath
  const manifest = join(resolve(srcDir, dirPart), 'package.json')
  if (!existsSync(manifest)) {
    // Vendor references are layout-identical in both trees.
    const mapped = resolve(targetDir, dirPart) + suffix
    if (existsSync(mapped) || existsSync(resolve(targetDir, dirPart))) return relPath
    refMissing.add(relPath)
    return relPath
  }
  const name = JSON.parse(readFileSync(manifest, 'utf8')).name
  const tzsDir = tzsDirs.get(mechanical(name))
  if (!tzsDir) { refMissing.add(`${name} (${relPath})`); return relPath }
  return relative(targetDir, tzsDir).replaceAll('\\', '/') + suffix
}

/** Rewrites the `references` rows of one ported tsconfig file. */
function rewriteTsconfig(file) {
  const json = JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''))
  if (!Array.isArray(json.references)) return
  // A row naming a package this tree does not have yet cannot stay: `tsc -b`
  // refuses to read a reference whose directory is absent. Dropping it costs
  // nothing, because `tools/port/sync-references.mts` re-derives every row from
  // the upstream config once the dependency lands.
  const kept = []
  for (const row of json.references) {
    // Sibling-program references (`./tsconfig.client.json`) stay as written.
    if (row.path.startsWith('./tsconfig.')) { kept.push(row); continue }
    const before = refMissing.size
    const mapped = mapReference(row.path)
    if (refMissing.size === before) kept.push({ path: mapped })
  }
  json.references = kept
  writeFileSync(file, JSON.stringify(json, null, 2) + '\n')
}

const tsconfigNames = ['tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json']
  .filter((n) => existsSync(join(srcDir, n)))
if (!dry) {
  for (const name of tsconfigNames) {
    cpSync(join(srcDir, name), join(targetDir, name))
    rewriteTsconfig(join(targetDir, name))
  }
}
if (refMissing.size) console.log(`  references not remapped: ${[...refMissing].sort().join(', ')}`)

// ── 5. tsdown.config.ts ────────────────────────────────────────────────────
const tsdownDepth = relative(targetDir, join(ROOT, 'packages/client/tsdown.client.ts')).replace(/\\/g, '/')
const entries = [hasClientHalf ? "'lib/types/client/index.js'" : null, "'lib/types/index.js'"].filter(Boolean).join(', ')
const assetCopy = existsSync(join(srcDir, 'assets'))
  ? `\n\n// Upstream ships binary assets under \`assets/\`; tsdown copies them next to the bundle.\nexport const assetDirs = ['assets'] as const\n`
  : ''
const tsdown = `import { staticLinked } from '${tsdownDepth}'\n\nexport default staticLinked(import.meta.dirname, [${entries}])${assetCopy}`
if (!dry) writeFileSync(join(targetDir, 'tsdown.config.ts'), tsdown)

// ── 6. report ──────────────────────────────────────────────────────────────
const rel = relative(ROOT, targetDir).replace(/\\/g, '/')
console.log(`port ${upstreamRel} -> ${rel}  (${targetName})`)
console.log(`  copied: ${copied.join(', ') || '(dry)'}   halves: host+${hasClientHalf ? 'client' : '(none)'}`)
console.log(`  deps: ${Object.keys(deps).length}  dev: ${Object.keys(devDeps).length}  tsconfig: ${tsconfigNames.join('+') || '(none)'}`)
if (rewrites.size) console.log(`  rewrote: ${[...rewrites.entries()].map(([k, v]) => `${k}(${v})`).join(', ')}`)
if (renamed.size) console.log(`  renamed symbols: ${[...renamed.keys()].sort().join(', ')}`)
if (dataOnly.size) console.log(`  data-only names (rewritten, target not ported yet): ${[...dataOnly].sort().join(', ')}`)
if (pendingDeps.size) console.log(`  dependencies left out until ported: ${[...pendingDeps].sort().join(', ')}`)
if (unresolved.size) {
  console.log(`  UNRESOLVED imports (needs a decision): ${[...unresolved].sort().join(', ')}`)
  process.exitCode = 1
}
