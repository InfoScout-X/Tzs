// Fill in the workspace edges the porter could not see.
//
// The porter records an edge only when a `@deepseek-ai/*` specifier appears in the
// copied `src`. That misses every dependency the upstream package only names in its
// manifest — most importantly the Client-face Remote sources it reaches through a
// Cordis injection, which upstream keeps in `devDependencies` for exactly that
// reason. Missing an edge is not cosmetic: pnpm links only declared dependencies, so
// `@tzs/api-job-controller/remote` stops resolving even though the artifact is on
// disk.
//
// Additions only. An existing bucket is never moved, because the porter's choice may
// be deliberate here (this tree builds some packages differently) and a downgrade
// from `dependencies` to `devDependencies` would change what ships.
//
// Usage: tsx tools/port/sync-dependencies.mts [--dry]

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const UPSTREAM = resolve(ROOT, '..', 'deepseek-harness-master')
const BUCKETS = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'] as const
type Bucket = (typeof BUCKETS)[number]

interface Entry {
  readonly dir: string
  readonly name: string
  readonly rel: string
}

const dry = process.argv.includes('--dry')

/** Every package under `<base>/<group>/<leaf>`, or `<base>/<name>` when flat. */
function scan(base: string, flat: boolean): Entry[] {
  if (!existsSync(base)) return []
  const found: Entry[] = []
  for (const group of readdirSync(base, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupDir = join(base, group.name)
    const leaves = flat
      ? [{ dir: groupDir }]
      : readdirSync(groupDir, { withFileTypes: true })
          .filter((leaf) => leaf.isDirectory())
          .map((leaf) => ({ dir: join(groupDir, leaf.name) }))
    for (const leaf of leaves) {
      const manifestPath = join(leaf.dir, 'package.json')
      if (!existsSync(manifestPath)) continue
      const name = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }).name
      if (name === undefined) continue
      found.push({ dir: leaf.dir, name, rel: relative(ROOT, leaf.dir).replaceAll('\\', '/') })
    }
  }
  return found
}

const local = [...scan(join(ROOT, 'vendor'), true), ...scan(join(ROOT, 'packages'), false)]
const byName = new Map(local.map((entry) => [entry.name, entry]))
const upstream = [...scan(join(UPSTREAM, 'vendor'), true), ...scan(join(UPSTREAM, 'packages'), false)]

/** `@deepseek-ai/dsh-x` -> `@tzs/y` rows from the compat alias table, where names diverged on the way in. */
const aliases = new Map<string, string>()
const aliasFile = join(ROOT, 'packages', 'platform', 'compat', 'src', 'module-aliases.ts')
if (existsSync(aliasFile)) {
  for (const match of readFileSync(aliasFile, 'utf8').matchAll(/^\s*'(@deepseek-ai\/[^']+)':\s*'(@tzs\/[^']+)',$/gm)) {
    aliases.set(match[1], match[2])
  }
}

/** The Tzs package that carries an upstream one, when this tree has it at all. */
function localName(dshName: string): string | undefined {
  const aliased = aliases.get(dshName)
  if (aliased !== undefined) return byName.has(aliased) ? aliased : undefined
  if (!dshName.startsWith('@deepseek-ai/')) return undefined
  const guess = `@tzs/${dshName.slice('@deepseek-ai/'.length).replace(/^dsh-/, '')}`
  return byName.has(guess) ? guess : undefined
}

/** Upstream manifest by the Tzs name its port would carry, so the join is on identity, not on path. */
const upstreamManifest = new Map<string, Record<string, unknown>>()
for (const entry of upstream) {
  const name = localName(entry.name)
  if (name === undefined) continue
  upstreamManifest.set(name, JSON.parse(readFileSync(join(entry.dir, 'package.json'), 'utf8')) as Record<string, unknown>)
}

const report: string[] = []
let touched = 0
let added = 0

for (const entry of local) {
  const manifestPath = join(entry.dir, 'package.json')
  const mine = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  // A package with no upstream counterpart is authored here, so its manifest is the
  // authority and there is nothing to inherit.
  const source = upstreamManifest.get(entry.name)
  if (source === undefined) continue

  const known = new Set<string>()
  for (const bucket of BUCKETS) {
    const table = mine[bucket]
    if (table === null || typeof table !== 'object') continue
    for (const name of Object.keys(table as Record<string, string>)) known.add(name)
  }

  const rows: string[] = []
  const next: Record<string, unknown> = { ...mine }
  for (const bucket of BUCKETS) {
    const table = source[bucket]
    if (table === null || typeof table !== 'object') continue
    for (const dshName of Object.keys(table as Record<string, string>)) {
      const name = localName(dshName)
      if (name === undefined || known.has(name)) continue
      known.add(name)
      const target = next[bucket]
      next[bucket] = {
        ...(target !== null && typeof target === 'object' ? (target as Record<string, string>) : {}),
        [name]: 'workspace:*',
      }
      rows.push(`${name}: added to ${bucket} (upstream declares ${dshName})`)
      added += 1
    }
  }
  if (rows.length === 0) continue

  touched += 1
  report.push(entry.rel, ...rows.map((row) => `  ${row}`))
  if (dry) continue
  // Buckets get sorted so a re-run reads as a diff of edges, not of key order.
  const ordered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(next)) {
    ordered[key] = (BUCKETS as readonly string[]).includes(key) && value !== null && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value as Record<string, string>).sort(([a], [b]) => a.localeCompare(b)))
      : value
  }
  writeFileSync(manifestPath, `${JSON.stringify(ordered, null, 2)}\n`)
}

process.stdout.write(report.join('\n'))
process.stdout.write(`\nsync-dependencies: ${touched} package(s) rewritten${dry ? ' (dry run)' : ''} (${added} edge(s) added)\n`)
