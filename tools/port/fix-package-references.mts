/**
 * Adds the missing project references inside each package's own tsconfig.
 *
 * `port-package.mts` maps the upstream references it can see, but a package
 * ported early cannot name a package that is ported later, so the row is
 * dropped and the importer only fails once its dependency's source shows up in
 * the program — as `TS6307 ... is not listed within the file list`. This walks
 * the real imports and fills the gap, which is the only ordering-independent
 * way to keep the reference graph honest.
 *
 *   node tools/port/fix-package-references.mts [--dry] [group/name ...]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PKGS = join(ROOT, 'packages')
const dry = process.argv.includes('--dry')
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'))

interface Pkg {
  dir: string
  name: string
}

const byName = new Map<string, Pkg>()
const all: Pkg[] = []
for (const group of readdirSync(PKGS, { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const leaf of readdirSync(join(PKGS, group.name), { withFileTypes: true })) {
    if (!leaf.isDirectory()) continue
    const dir = join(PKGS, group.name, leaf.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    const name: string = JSON.parse(readFileSync(manifest, 'utf8')).name
    const pkg = { dir, name }
    byName.set(name, pkg)
    all.push(pkg)
  }
}
const vendor = new Map<string, string>()
for (const entry of readdirSync(join(ROOT, 'vendor'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const manifest = join(ROOT, 'vendor', entry.name, 'package.json')
  if (existsSync(manifest)) vendor.set(JSON.parse(readFileSync(manifest, 'utf8')).name, join(ROOT, 'vendor', entry.name))
}

const SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](@tzs\/[^'"]+)['"]/g

function sourcesOf(dir: string): string[] {
  const out: string[] = []
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
    }
  }
  const src = join(dir, 'src')
  if (existsSync(src)) walk(src)
  return out
}

/** A split package must be named by the config of the face the importer compiles in. */
function referenceFor(from: Pkg, to: Pkg, face: 'host' | 'client'): string | undefined {
  const target = existsSync(join(to.dir, `tsconfig.${face}.json`)) ? join(to.dir, `tsconfig.${face}.json`) : to.dir
  const rel = relative(from.dir, target).replaceAll('\\', '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

const REFERENCE_ROW = /^( *)("path": "([^"]+)")(,?)$/

function mergeReferences(file: string, wanted: Map<string, string>): number {
  const text = readFileSync(file, 'utf8')
  const open = text.indexOf('"references"')
  if (open < 0) return 0
  const bracket = text.indexOf('[', open)
  const close = text.indexOf(']', bracket)
  if (bracket < 0 || close < 0) return 0
  const body = text.slice(bracket + 1, close)
  const present = new Set<string>()
  for (const line of body.split('\n')) {
    const row = REFERENCE_ROW.exec(line.trim() === line ? line : line)
    if (row !== null) present.add(row[3]!)
  }
  const missing = [...wanted].filter(([, path]) => !present.has(path))
  if (!missing.length) return 0
  const rows = missing.map(([, path]) => `    { "path": "${path}" }`).join(',\n')
  const head = body.replace(/\s*$/, '').replace(/,$/, '')
  const next = `${text.slice(0, bracket + 1)}\n${head}${head ? ',' : ''}\n${rows}\n  ${text.slice(close)}`
  if (!dry) writeFileSync(file, next)
  return missing.length
}

let changedPackages = 0
let changedRows = 0
for (const pkg of all) {
  if (only.length && !only.some((rel) => pkg.dir.endsWith(rel.replaceAll('/', '\\')))) continue
  for (const face of ['host', 'client'] as const) {
    const configName = existsSync(join(pkg.dir, `tsconfig.${face}.json`)) ? `tsconfig.${face}.json` : 'tsconfig.json'
    const configPath = join(pkg.dir, configName)
    if (!existsSync(configPath)) continue
    if (configName === 'tsconfig.json' && face === 'client') continue
    const wanted = new Map<string, string>()
    for (const file of sourcesOf(pkg.dir)) {
      const text = readFileSync(file, 'utf8')
      let match: RegExpExecArray | null
      SPECIFIER.lastIndex = 0
      while ((match = SPECIFIER.exec(text)) !== null) {
        // `@tzs/<name>` optionally followed by subpath segments.
        const name = match[1]!.split('/').slice(0, 2).join('/')
        const target = byName.get(name)
        if (target === undefined || target.dir === pkg.dir) continue
        const ref = referenceFor(pkg, target, face)
        if (ref !== undefined) wanted.set(name, ref)
      }
    }
    const added = mergeReferences(configPath, wanted)
    if (added) {
      changedPackages += 1
      changedRows += added
      console.log(`${relative(ROOT, configPath).replaceAll('\\', '/')}: +${added} reference(s)`)
    }
  }
}
console.log(`fix-package-references: ${changedRows} row(s) across ${changedPackages} config(s)${dry ? ' (dry run)' : ''}`)
