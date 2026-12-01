// Measure what it costs to ship every `@tzs/*` target the compat alias table can produce.
// The alias hook rewrites legacy foreign-scope package names to `@tzs/*` for external plugin code, so those targets
// are the resolution surface a packaged Host must satisfy on disk. Dry-run only.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const IMPORTERS = [
  resolve(ROOT, 'packages/agent/llm/package.json'),
  resolve(ROOT, 'apps/desktop-host/package.json'),
]

const aliasSrc = readFileSync(resolve(ROOT, 'packages/platform/compat/src/module-aliases.ts'), 'utf8')
const targets = new Set()
for (const m of aliasSrc.matchAll(/'(@[\w-]+\/[\w.-]+|[\w.-]+)':\s*'(?:@tzs\/[\w.-]+)'/g)) {
  // group 1 is the legacy name; read the value separately below
}
for (const m of aliasSrc.matchAll(/'(@[\w-]+\/[\w.-]+|[\w.-]+)':\s*'(@tzs\/[\w.-]+)'/g)) targets.add(m[2])

const copied = new Set()
const unresolved = new Set()
let bytes = 0

function locate(name) {
  for (const candidate of IMPORTERS) {
    try {
      const found = findPackageJSON(name, pathToFileURL(candidate))
      if (found !== undefined) return found
    } catch {}
  }
  return undefined
}

function measure(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    const stat = entry.isSymbolicLink() ? statSync(realpathSync(full)) : statSync(full)
    if (entry.isDirectory() || entry.isSymbolicLink()) total += stat.isDirectory() ? measure(full) : stat.size
    else total += stat.size
  }
  return total
}

function visit(name) {
  if (copied.has(name)) return
  const found = locate(name)
  if (found === undefined) {
    unresolved.add(name)
    return
  }
  const manifest = realpathSync(found)
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  copied.add(name)
  bytes += measure(dirname(manifest))
  for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep)
  for (const dep of Object.keys(pkg.optionalDependencies ?? {})) visit(dep)
}

for (const target of [...targets].sort()) visit(target)

console.log('ALIAS TARGETS', targets.size)
console.log('COPIED PACKAGES', copied.size)
console.log('TOTAL MiB', (bytes / 1024 / 1024).toFixed(1))
console.log('UNRESOLVED', unresolved.size)
console.log([...unresolved].sort().join(' '))
