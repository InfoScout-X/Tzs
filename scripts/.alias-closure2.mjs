// Full closure cost: every host-side `@tzs/*` alias target plus everything it imports, resolved
// through the repo index (pnpm links only cover a subset, so `findPackageJSON` is not enough).
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DSH_TO_TZS_PACKAGE_ALIASES } from '@tzs/compat'

const ROOT = resolve(import.meta.dirname, '..')
const IMPORTERS = [
  resolve(ROOT, 'packages/agent/llm/package.json'),
  resolve(ROOT, 'apps/desktop-host/package.json'),
]

const repo = new Map()
function walk(dir, depth = 0) {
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
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@tzs/') && !repo.has(pkg.name)) {
          repo.set(pkg.name, { dir: full, manifest, pkg })
        }
      } catch {}
    }
    walk(full, depth + 1)
  }
}
walk(join(ROOT, 'packages'))
walk(join(ROOT, 'vendor'))

function locate(name) {
  const local = repo.get(name)
  if (local !== undefined) return local.manifest
  for (const candidate of IMPORTERS) {
    try {
      const found = findPackageJSON(name, pathToFileURL(candidate))
      if (found !== undefined) return realpathSync(found)
    } catch {}
  }
  return undefined
}

function measure(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    try {
      const stat = statSync(full)
      total += stat.isDirectory() ? measure(full) : stat.size
    } catch {}
  }
  return total
}

const visited = new Set()
const unresolved = new Set()
let bytes = 0

function visit(name) {
  if (visited.has(name)) return
  visited.add(name)
  const manifest = locate(name)
  if (manifest === undefined) {
    unresolved.add(name)
    return
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  } catch {
    return
  }
  bytes += measure(dirname(manifest))
  for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep)
  for (const dep of Object.keys(pkg.optionalDependencies ?? {})) visit(dep)
}

const targets = new Set(Object.values(DSH_TO_TZS_PACKAGE_ALIASES))
const hostSide = [...targets].filter((n) => !/^@tzs\/client-/.test(n))
for (const name of hostSide) visit(name)

console.log('ALIAS TARGETS', targets.size, 'host-side', hostSide.length)
console.log('CLOSURE PACKAGES', visited.size, 'unresolved', unresolved.size)
console.log('TOTAL MiB', (bytes / 1024 / 1024).toFixed(1))
console.log('UNRESOLVED', [...unresolved].sort().join(' ') || '(none)')
