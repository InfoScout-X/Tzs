/**
 * Mirrors the upstream subpath `paths` entries for packages already present in
 * this workspace.
 *
 * `register-packages.mts` only writes the bare package name, which is enough for
 * `import ... from '@tzs/pkg'` but not for the subpath imports the upstream
 * sources use (`'@tzs/client-config/types'`, `'@tzs/plugin-detail/types'`, …).
 * Without those rows TypeScript falls back to `node_modules` and resolves the
 * package's published `lib/` output, so the Host program would analyze build
 * artifacts instead of source.
 *
 * Upstream targets are repo-relative, so they only transfer verbatim when the
 * port kept the same `<group>/<leaf>` location. Some packages were relocated on
 * the way in (`llm/token-meter` → `agent/token-meter`), so a target is first
 * re-anchored: find the upstream package whose directory prefixes it, swap in
 * that package's directory here. A row whose source this workspace does not
 * carry yet stays skipped, and a later run picks it up once it lands.
 *
 *   node tools/port/register-subpaths.mts [--dry]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const UPSTREAM = resolve(ROOT, '..', 'deepseek-harness-master')
const BASE = join(ROOT, 'tsconfig.base.json')
const dry = process.argv.includes('--dry')

function readJsonc(file: string) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''))
}

/** `@deepseek-ai/dsh-client-config/types` → `@tzs/client-config/types`. */
function mapSpecifier(spec: string) {
  const rest = spec.slice('@deepseek-ai/'.length)
  return `@tzs/${rest.replace(/^dsh-/, '')}`
}

interface Dir {
  readonly dir: string
  readonly name: string
}

/** `<base>/<group>/<leaf>` (or `<base>/<leaf>` when flat), keyed by package name. */
function scan(base: string, flat: boolean): Map<string, Dir> {
  const found = new Map<string, Dir>()
  if (!existsSync(base)) return found
  for (const group of readdirSync(base, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupDir = join(base, group.name)
    const leaves = flat
      ? [groupDir]
      : readdirSync(groupDir, { withFileTypes: true })
          .filter((leaf) => leaf.isDirectory())
          .map((leaf) => join(groupDir, leaf.name))
    for (const dir of leaves) {
      const manifest = join(dir, 'package.json')
      if (!existsSync(manifest)) continue
      const name = JSON.parse(readFileSync(manifest, 'utf8')).name as string | undefined
      if (name !== undefined) found.set(name, { dir, name })
    }
  }
  return found
}

const local = new Map([...scan(join(ROOT, 'vendor'), true), ...scan(join(ROOT, 'packages'), false)])
const upstream = [...scan(join(UPSTREAM, 'vendor'), true).values(), ...scan(join(UPSTREAM, 'packages'), false).values()]

/** Upstream name → local name, for the handful of packages renamed on the way in (`dsh-skill` → `@tzs/skills`). */
const renamed = new Map<string, string>()
const aliasFile = join(ROOT, 'packages', 'platform', 'compat', 'src', 'module-aliases.ts')
if (existsSync(aliasFile)) {
  for (const match of readFileSync(aliasFile, 'utf8').matchAll(/^\s*'(@deepseek-ai\/[^']+)':\s*'(@tzs\/[^']+)',$/gm)) {
    renamed.set(match[1], match[2])
  }
}

/** Upstream directories longest-first, so a nested package wins over its group sibling. */
const upstreamDirs = [...upstream].sort((a, b) => b.dir.length - a.dir.length)

/**
 * Translate an upstream repo-relative target into this workspace.
 *
 * A target usually points inside a package (`./packages/llm/token-meter/src/client.ts`).
 * When that package lives somewhere else here, the prefix is swapped; anything else
 * (a top-level file, an already-correct path) passes through untouched.
 */
function reanchor(target: string): string {
  const normalized = target.replaceAll('\\', '/')
  const absolute = resolve(UPSTREAM, normalized)
  for (const entry of upstreamDirs) {
    const prefix = `${entry.dir.replaceAll('\\', '/')}/`
    if (!absolute.replaceAll('\\', '/').startsWith(prefix)) continue
    const rest = absolute.replaceAll('\\', '/').slice(prefix.length)
    const here = local.get(entry.name) ?? local.get(renamed.get(entry.name) ?? '@tzs/\u0000')
    if (here === undefined) return normalized
    return `./${relative(ROOT, here.dir).replaceAll('\\', '/')}/${rest}`
  }
  return normalized
}

const upstreamPaths: Record<string, string[]> = readJsonc(join(UPSTREAM, 'tsconfig.base.json')).compilerOptions.paths
const baseText = readFileSync(BASE, 'utf8')

const rows: string[] = []
const skipped: string[] = []
for (const [spec, targets] of Object.entries(upstreamPaths)) {
  if (!spec.startsWith('@deepseek-ai/')) continue
  // Bare names are register-packages' job; only subpaths need mirroring.
  if (spec.slice('@deepseek-ai/'.length).indexOf('/') < 0) continue
  const tzs = mapSpecifier(spec)
  if (baseText.includes(`"${tzs}": [`)) continue
  // Every target must exist here, otherwise the row would break resolution for
  // a subpath whose source this workspace does not carry yet.
  const mapped = targets.map(reanchor)
  // A wildcard row's target ends in `/*`; the directory is what must exist.
  const probe = (t: string) => join(ROOT, t.endsWith('/*') ? t.slice(0, -2) : t)
  if (!mapped.every((t) => existsSync(probe(t)))) {
    skipped.push(tzs)
    continue
  }
  rows.push(`"${tzs}": [${mapped.map((t) => `"${t}"`).join(', ')}],`)
}

if (!rows.length) {
  console.log('tsconfig.base.json: subpath paths already in step')
  process.exit(0)
}

rows.sort()
console.log(`${dry ? 'would add' : 'adding'} ${rows.length} subpath path(s)`)
for (const row of rows) console.log(`  ${row}`)
if (skipped.length) console.log(`skipped (target missing here): ${skipped.join(', ')}`)

if (dry) process.exit(0)

const anchor = '      "@tzs/client-web": ["./packages/client/web/src"]\n'
if (!baseText.includes(anchor)) throw new Error('tsconfig.base.json: client-web anchor drifted')
const block = rows.map((r) => `      ${r}\n`).join('')
writeFileSync(BASE, baseText.replace(anchor, block + anchor))
console.log('tsconfig.base.json: written')
