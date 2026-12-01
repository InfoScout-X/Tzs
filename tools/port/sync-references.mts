/**
 * Rebuilds each package's project references from its upstream counterpart.
 *
 * The porter maps the upstream reference list when it runs, so a package ported
 * before its dependency existed silently lost that row — and one ported after a
 * later hand edit silently gained rows the face never needed, which is how a
 * whole-`src` scan turned `client/shortcuts` into a reference cycle. Upstream's
 * same-face config is the authority for which references a program has; this
 * re-derives them by package name so the directory layout does not matter.
 *
 *   node tools/port/sync-references.mts [--dry] [group/name ...]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const TZS_PKGS = join(ROOT, 'packages')
const DSH = resolve(ROOT, '..', 'deepseek-harness-master')
const DSH_PKGS = join(DSH, 'packages')
const dry = process.argv.includes('--dry')
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'))

interface Dir {
  dir: string
  name: string
}

function scan(packagesDir: string): Map<string, Dir> {
  const byRel = new Map<string, Dir>()
  for (const group of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const leaf of readdirSync(join(packagesDir, group.name), { withFileTypes: true })) {
      if (!leaf.isDirectory()) continue
      const dir = join(packagesDir, group.name, leaf.name)
      const manifest = join(dir, 'package.json')
      if (!existsSync(manifest)) continue
      byRel.set(`${group.name}/${leaf.name}`, { dir, name: JSON.parse(readFileSync(manifest, 'utf8')).name })
    }
  }
  return byRel
}

function scanFlat(vendorDir: string): Map<string, Dir> {
  const byDir = new Map<string, Dir>()
  if (!existsSync(vendorDir)) return byDir
  for (const entry of readdirSync(vendorDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(vendorDir, entry.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    byDir.set(dir.replaceAll('\\', '/'), { dir, name: JSON.parse(readFileSync(manifest, 'utf8')).name })
  }
  return byDir
}

const tzsByRel = scan(TZS_PKGS)
const tzsByName = new Map([...tzsByRel.values()].map((d) => [d.name, d]))
const dshByRel = scan(DSH_PKGS)
const tzsVendor = scanFlat(join(ROOT, 'vendor'))
const tzsVendorByName = new Map([...tzsVendor.values()].map((d) => [d.name, d]))
const dshVendor = scanFlat(join(DSH, 'vendor'))

// Upstream configs are split between one-line rows and pretty multi-line ones,
// so match the property, not the surrounding braces.
const REFERENCE_ROW = /"path":\s*"([^"]+)"/g

const dshDirToName = new Map([...dshByRel.values()].map((d) => [d.dir.replaceAll('\\', '/'), d.name]))
const dshVendorToName = new Map([...dshVendor.values()].map((d) => [d.dir.replaceAll('\\', '/'), d.name]))

/** Upstream package name -> Tzs package name, so renames like `dsh-skill` -> `@tzs/skills` survive. */
const renamed = new Map<string, string>()
for (const line of readFileSync(join(ROOT, 'packages', 'platform', 'compat', 'src', 'module-aliases.ts'), 'utf8').split('\n')) {
  const hit = /^\s*'(@deepseek-ai\/[^']+)':\s*'(@tzs\/[^']+)',$/.exec(line)
  if (hit !== null) renamed.set(hit[1]!, hit[2]!)
}

function tzsNameOf(upstreamName: string): string {
  return renamed.get(upstreamName) ?? `@tzs/${upstreamName.replace(/^@deepseek-ai\//, '').replace(/^dsh-/, '')}`
}

/**
 * Translate one upstream reference row into the Tzs directory it names.
 *
 * Both halves of the mapping go through the package name: the two trees share
 * a group/leaf layout today, but the references are about which package the
 * program needs, not where that package happens to sit. Vendor entries are
 * relative in both trees, so they resolve by directory.
 */
function resolveUpstreamRow(upstreamDir: string, target: string): string | undefined {
  const resolved = resolve(upstreamDir, target).replaceAll('\\', '/')
  const base = resolved.replace(/\/tsconfig\.(?:host|client)\.json$/, '')
  const vendorName = dshVendorToName.get(resolved) ?? dshVendorToName.get(base)
  if (vendorName !== undefined) return tzsVendorByName.get(tzsNameOf(vendorName))?.dir
  const name = dshDirToName.get(base)
  if (name === undefined) return undefined
  return tzsByName.get(tzsNameOf(name))?.dir
}

function relativeRef(fromDir: string, toDir: string) {
  const rel = relative(fromDir, toDir).replaceAll('\\', '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

let changed = 0
let rows = 0
for (const [rel, upstream] of dshByRel) {
  if (only.length && !only.includes(rel)) continue
  const tzs = tzsByRel.get(rel)
  if (tzs === undefined) continue
  for (const face of ['host', 'client'] as const) {
    const configName = `tsconfig.${face}.json`
    const tzsConfig = join(tzs.dir, configName)
    const upstreamConfig = join(upstream.dir, configName)
    if (!existsSync(tzsConfig) || !existsSync(upstreamConfig)) continue
    const upstreamText = readFileSync(upstreamConfig, 'utf8')
    const wanted: string[] = []
    const missing: string[] = []
    let match: RegExpExecArray | null
    REFERENCE_ROW.lastIndex = 0
    while ((match = REFERENCE_ROW.exec(upstreamText)) !== null) {
      const target = resolveUpstreamRow(upstream.dir, match[1]!)
      if (target === undefined) {
        missing.push(match[1]!)
        continue
      }
      // The dependency must name the config of the face being built.
      const faceConfig = join(target, configName)
      wanted.push(relativeRef(tzs.dir, existsSync(faceConfig) ? faceConfig : target))
    }
    const text = readFileSync(tzsConfig, 'utf8')
    const open = text.indexOf('"references"')
    const bracket = text.indexOf('[', open)
    const close = text.indexOf(']', bracket)
    if (open < 0 || bracket < 0 || close < 0) continue
    const existing: string[] = []
    REFERENCE_ROW.lastIndex = 0
    while ((match = REFERENCE_ROW.exec(text.slice(bracket, close))) !== null) existing.push(match[1]!)
    const want = [...new Set(wanted)]
    if (existing.length === want.length && existing.every((row, at) => row === want[at])) continue
    // Pretty multi-line rows: the tree's configs are formatted that way, and the
    // reference lists are long enough that one row per line stays readable.
    const body = want.map((row) => `    {\n      "path": "${row}"\n    }`).join(',\n')
    const next = `${text.slice(0, bracket + 1)}\n${body}\n  ${text.slice(close)}`
    changed += 1
    rows += Math.abs(want.length - existing.length)
    console.log(`${rel}/${configName}: ${existing.length} -> ${want.length}${missing.length ? ` (no counterpart: ${missing.join(', ')})` : ''}`)
    if (!dry) writeFileSync(tzsConfig, next)
  }
}
console.log(`sync-references: ${changed} config(s) rewritten${dry ? ' (dry run)' : ''} (${rows} row delta)`)
