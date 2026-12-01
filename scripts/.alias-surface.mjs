// Which `@tzs/*` packages does the alias table actually point at, and are they host-side?
// A self-contained Host must satisfy every alias an external plugin can trigger, so the answer
// bounds the runtime `node_modules/@tzs` payload.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

function walk(dir, out, depth = 0) {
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
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@tzs/')) out.set(pkg.name, { dir: full, pkg })
      } catch {}
    }
    walk(full, out, depth + 1)
  }
}

function measure(dir, skipNodeModules = true) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipNodeModules && entry.name === 'node_modules') continue
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    try {
      const stat = statSync(full)
      total += stat.isDirectory() ? measure(full, skipNodeModules) : stat.size
    } catch {}
  }
  return total
}

/** Payload after keeping only what a Node resolution needs: manifest, `lib/`, `locale/`. */
function measureRuntime(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!['package.json', 'lib', 'locale'].includes(entry.name)) continue
    const full = join(dir, entry.name)
    try {
      const stat = statSync(full)
      total += stat.isDirectory() ? measure(full) : stat.size
    } catch {}
  }
  return total
}

const repo = new Map()
walk(join(ROOT, 'packages'), repo)
walk(join(ROOT, 'vendor'), repo)

const aliasSrc = readFileSync(join(ROOT, 'packages/platform/compat/src/module-aliases.ts'), 'utf8')
const targets = new Set()
for (const m of aliasSrc.matchAll(/'(?:@[\w-]+\/[\w.-]+|[\w.-]+)':\s*'(@tzs\/[\w.-]+)'/g)) targets.add(m[1])

const hostAliases = [...targets].filter((n) => !/^@tzs\/client-/.test(n))
const missing = hostAliases.filter((n) => !repo.has(n))
const present = hostAliases.filter((n) => repo.has(n))
let bytes = 0
let runtimeBytes = 0
for (const name of present) {
  bytes += measure(repo.get(name).dir)
  runtimeBytes += measureRuntime(repo.get(name).dir)
}

console.log('ALIAS TARGETS', targets.size)
console.log('HOST-SIDE ALIAS TARGETS', hostAliases.length, 'in repo', present.length, 'missing', missing.length)
console.log('FULL PAYLOAD MiB', (bytes / 1024 / 1024).toFixed(1))
console.log('RUNTIME PAYLOAD MiB', (runtimeBytes / 1024 / 1024).toFixed(1))
console.log('MISSING', missing.sort().join(' ') || '(none)')
