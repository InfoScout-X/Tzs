#!/usr/bin/env node
/**
 * Port one upstream DSH client package into the Tzs workspace.
 *
 * The transformation is deliberately mechanical and reviewable:
 *   - copy `src/`, `locale/` and `README*` verbatim
 *   - rewrite every `@deepseek-ai/<name>` specifier through the Tzs alias table
 *   - rewrite `package.json` into the Tzs client-package shape
 *   - synthesize `tsconfig.json` from the package's real reference needs
 *   - drop upstream `tests/` (Tzs re-verifies behaviour with its own specs)
 *
 * Anything the script cannot rewrite mechanically is reported, never guessed.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, cpSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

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
  console.error('usage: node tools/port/port-client-package.mts --from <group/name> [--group client] [--dry]')
  process.exit(2)
}
const dry = args.includes('--dry')
const group = get('--group', upstreamRel.startsWith('extensions/') ? 'extensions' : upstreamRel.split('/')[0])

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
for (const a of readdirSync(TZS_PACKAGES)) {
  const ap = join(TZS_PACKAGES, a)
  if (!statSync(ap).isDirectory()) continue
  for (const b of readdirSync(ap)) {
    const bp = join(TZS_PACKAGES, a, b)
    if (!statSync(bp).isDirectory()) continue
    const pj = join(bp, 'package.json')
    if (!existsSync(pj)) continue
    tzsDirs.set(JSON.parse(readFileSync(pj, 'utf8')).name, bp)
  }
}

const targetName = '@tzs/' + upstreamPkg.name.replace(/^@deepseek-ai\//, '').replace(/^dsh-/, '')
const targetDir = join(TZS_PACKAGES, group, upstreamPkg.name.replace(/^@deepseek-ai\/dsh-/, '').replace(/^@deepseek-ai\//, ''))
if (existsSync(targetDir) && !dry) {
  console.error(`refusing to overwrite existing ${relative(ROOT, targetDir)}`)
  process.exit(2)
}

// ── 1. copy sources ────────────────────────────────────────────────────────
const COPY = ['src', 'locale', 'README.md', 'README.zh.md', 'README.i18n.yaml', 'LICENSE', 'NOTICE']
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

// ── 2. rewrite specifiers in every copied .ts/.tsx ─────────────────────────
const rewrites = new Map() // bareName -> count
const unresolved = new Set()
function rewriteFile(file) {
  const before = readFileSync(file, 'utf8')
  const after = before.replace(/(['"])(@deepseek-ai\/[^'"]+)\1/g, (match, quote, spec) => {
    const direct = ALIAS.get(spec)
    if (direct) { rewrites.set(spec, (rewrites.get(spec) ?? 0) + 1); return quote + direct + quote }
    const parts = spec.split('/')
    const base = parts.slice(0, 2).join('/')
    const mapped = ALIAS.get(base)
    if (!mapped) { unresolved.add(base); return match }
    const out = [mapped, ...parts.slice(2)].join('/')
    rewrites.set(base, (rewrites.get(base) ?? 0) + 1)
    return quote + out + quote
  })
  if (after !== before && !dry) writeFileSync(file, after)
}
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name)
    if (e.isDirectory()) { if (!['node_modules', 'lib', 'dist', 'tests'].includes(e.name)) walk(f) }
    else if (/\.(ts|tsx|css|json|md)$/.test(e.name) && !f.endsWith('package.json')) rewriteFile(f)
  }
}
if (!dry) walk(targetDir)

// ── 3. package.json ────────────────────────────────────────────────────────
const upstreamClient = upstreamPkg.dsh?.client
const hasClientHalf = existsSync(join(srcDir, 'src/client'))
const hasHostHalf = existsSync(join(srcDir, 'src/index.ts')) || existsSync(join(srcDir, 'src/index.tsx'))
const deps = {}
const devDeps = {}
const peerDeps = { '@tzs/cordis': 'workspace:~' }
for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
  for (const [d, v] of Object.entries(upstreamPkg[field] ?? {})) {
    if (d.startsWith('@deepseek-ai/')) {
      if (d === '@deepseek-ai/cordis') continue
      const mapped = ALIAS.get(d)
      if (!mapped) { unresolved.add(d); continue }
      deps[mapped] = 'workspace:*'
      continue
    }
    if (!v.startsWith('workspace:')) deps[d] = v
  }
}
devDeps['@tzs/cordis'] = 'workspace:~'
for (const [k] of Object.entries(deps)) if (k.startsWith('@tzs/')) devDeps[k] = deps[k]

const exportsMap = {
  '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
}
if (hasClientHalf) exportsMap['./client'] = { types: './lib/types/client/index.d.ts', default: './lib/client.js' }
exportsMap['./src/*'] = './src/*'
exportsMap['./package.json'] = './package.json'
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
outPkg.peerDependencies = peerDeps
outPkg.devDependencies = devDeps
if (upstreamClient) {
  outPkg.tzs = {
    client: {
      platform: upstreamClient.platform ?? 'web',
      inject: (upstreamClient.inject ?? []).map((d) => ALIAS.get(d) ?? d),
      ...(upstreamClient.immediately ? { immediately: true } : {}),
    },
  }
}
outPkg.files = ['locale/*.json', 'lib/index.js', 'lib/client.js', 'lib/types/**/*.d.ts', 'lib/types/**/*.d.ts.map', 'lib/**/*.js.map', 'src'].filter((f) => f !== 'lib/client.js' || hasClientHalf)
if (!dry) writeFileSync(join(targetDir, 'package.json'), JSON.stringify(outPkg, null, 2) + '\n')

// ── 4. tsconfig.json with synthesized references ───────────────────────────
const refPaths = new Set([resolve(ROOT, 'vendor/cordis')])
for (const dep of Object.keys(deps)) {
  const dir = tzsDirs.get(dep)
  if (dir) refPaths.add(dir)
}
const references = [...refPaths].map((p) => ({ path: relative(targetDir, p).replace(/\\/g, '/') }))
const tsconfig = {
  extends: relative(targetDir, join(ROOT, 'tsconfig.base.client.json')).replace(/\\/g, '/'),
  compilerOptions: { rootDir: 'src', outDir: 'lib/types' },
  include: ['src'],
  references,
}
if (!dry) writeFileSync(join(targetDir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n')

// ── 5. tsdown.config.ts ────────────────────────────────────────────────────
const tsdownDepth = relative(targetDir, join(ROOT, 'packages/client/tsdown.client.ts')).replace(/\\/g, '/')
const tsdown = `import { staticLinked } from '${tsdownDepth}'\n\nexport default staticLinked(import.meta.dirname, [${hasClientHalf ? "'lib/types/client/index.js', " : ''}'lib/types/index.js'])\n`
if (!dry) writeFileSync(join(targetDir, 'tsdown.config.ts'), tsdown)

// ── 6. report ──────────────────────────────────────────────────────────────
const rel = relative(ROOT, targetDir).replace(/\\/g, '/')
console.log(`port ${upstreamRel} -> ${rel}  (${targetName})`)
console.log(`  copied: ${copied.join(', ') || '(dry)'}`)
console.log(`  deps: ${Object.keys(deps).length}  peer: 1  dev: ${Object.keys(devDeps).length}`)
console.log(`  references: ${references.length}`)
if (rewrites.size) console.log(`  rewrote: ${[...rewrites.entries()].map(([k, v]) => `${k}(${v})`).join(', ')}`)
if (unresolved.size) {
  console.log(`  UNRESOLVED (needs a decision): ${[...unresolved].sort().join(', ')}`)
  process.exitCode = 1
}
