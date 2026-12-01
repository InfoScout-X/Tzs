// Walk the external plugin's host-side module graph through legacy-scope -> `@tzs/*` alias semantics
// and report every package the packaged runtime must have on disk.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
// The plugin directory is operator input, never a repository default: pass it as argv[2] or TZS_PLUGIN_DIR.
const PLUGIN = process.argv[2] ?? process.env['TZS_PLUGIN_DIR']
if (PLUGIN === undefined) {
  console.error('usage: node scripts/.plugin-runtime-graph.mjs <plugin-dir>  (or set TZS_PLUGIN_DIR)')
  process.exit(2)
}
const ENTRY = join(PLUGIN, 'lib', 'index.js')

const aliasSrc = readFileSync(resolve(ROOT, 'packages/platform/compat/src/module-aliases.ts'), 'utf8')
const ALIASES = new Map()
for (const m of aliasSrc.matchAll(/'(@[\w-]+\/[\w.-]+|[\w.-]+)':\s*'(@tzs\/[\w.-]+)'/g)) ALIASES.set(m[1], m[2])

const IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\(\s*)['"]([^'"]+)['"]/g
const seenPkgs = new Set()
const needed = new Map() // pkgName -> Set of specifiers
const resolvedUrls = new Set()
const misses = []

function bareSpecifier(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) return undefined
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const repoIndex = buildRepoIndex()

function buildRepoIndex() {
  const index = new Map()
  const visit = (dir, depth) => {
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
          const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
          if (typeof parsed.name === 'string' && parsed.name.startsWith('@tzs/') && !index.has(parsed.name)) index.set(parsed.name, full)
        } catch {}
      }
      visit(full, depth + 1)
    }
  }
  visit(join(ROOT, 'packages'), 0)
  visit(join(ROOT, 'vendor'), 0)
  return index
}

function resolveFrom(spec, fromFile) {
  const pkgName = bareSpecifier(spec)
  // The compat hook resolves `@tzs/*` against the Host's own package tree, not the plugin's
  // node_modules, so mirror that: anchor inside the repo copy of the package.
  if (pkgName !== undefined && pkgName.startsWith('@tzs/')) {
    const dir = repoIndex.get(pkgName)
    if (dir === undefined) return undefined
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const subpath = spec.slice(pkgName.length).replace(/^\//, '')
      const entry =
        subpath === ''
          ? (manifest.module ?? manifest.main ?? 'index.js')
          : (manifest.exports?.[`./${subpath}`]?.import ?? manifest.exports?.[`./${subpath}`]?.default ?? `./${subpath}`)
      return resolve(dir, typeof entry === 'string' ? entry : (entry.default ?? entry.import))
    } catch {
      return undefined
    }
  }
  const req = createRequire(fromFile)
  try {
    // Resolve the real entry file: walking `package.json` would show no imports and silently
    // truncate the graph at the first hop.
    return req.resolve(spec)
  } catch {
    return undefined
  }
}

function walk(file) {
  if (resolvedUrls.has(file)) return
  resolvedUrls.add(file)
  if (!existsSync(file)) return
  const source = readFileSync(file, 'utf8')
  if (source.length > 4_000_000) return
  for (const m of source.matchAll(IMPORT_RE)) {
    const spec = m[1]
    const pkgName = bareSpecifier(spec)
    if (pkgName === undefined) continue
    if (pkgName === 'the') continue
    const mapped = ALIASES.get(pkgName) ?? spec
    const mappedPkg = bareSpecifier(mapped)
    if (!needed.has(mappedPkg)) needed.set(mappedPkg, new Set())
    needed.get(mappedPkg).add(mapped)
    const located = resolveFrom(mapped, file)
    if (located === undefined) {
      misses.push(`${mappedPkg}  (from ${file.replace(PLUGIN, '<plugin>')})`)
      continue
    }
    seenPkgs.add(mappedPkg)
    walk(located)
  }
}

walk(ENTRY)

const tzs = [...needed.keys()].filter((n) => n.startsWith('@tzs/')).sort()
console.log('@tzs NEEDED', tzs.length)
for (const name of tzs) console.log(' ', name, needed.get(name).size > 0 ? [...needed.get(name)].join(',') : '')
console.log('OTHER NEEDED', [...needed.keys()].filter((n) => !n.startsWith('@tzs/')).sort().join(' '))
console.log('MISSES', misses.length)
for (const miss of [...new Set(misses)]) console.log('  MISS', miss)
