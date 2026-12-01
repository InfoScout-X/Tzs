// How much of the host-side `@tzs/*` alias surface is actually executable? Type declarations and
// source maps dominate `lib/` and are never loaded by Node at runtime.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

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
          repo.set(pkg.name, { dir: full, pkg })
        }
      } catch {}
    }
    walk(full, depth + 1)
  }
}

const repo = new Map()
walk(join(ROOT, 'packages'))
walk(join(ROOT, 'vendor'))

function sum(dir, predicate) {
  let total = 0
  let files = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    try {
      const stat = statSync(full)
      if (stat.isDirectory()) {
        const nested = sum(full, predicate)
        total += nested.bytes
        files += nested.files
      } else if (predicate(full)) {
        total += stat.size
        files += 1
      }
    } catch {}
  }
  return { bytes: total, files }
}

const aliasSrc = readFileSync(join(ROOT, 'packages/platform/compat/src/module-aliases.ts'), 'utf8')
const targets = new Set()
for (const m of aliasSrc.matchAll(/'(?:@[\w-]+\/[\w.-]+|[\w.-]+)':\s*'(@tzs\/[\w.-]+)'/g)) targets.add(m[1])
const hostSide = [...targets].filter((n) => !/^@tzs\/client-/.test(n) && repo.has(n))

const runtime = (path) => /\.(js|mjs|cjs|wasm|node)$/.test(path)
let manifestBytes = 0
let libBytes = 0
let libRuntimeBytes = 0
let libRuntimeFiles = 0
for (const name of hostSide) {
  const { dir } = repo.get(name)
  const manifest = join(dir, 'package.json')
  manifestBytes += statSync(manifest).size
  const lib = join(dir, 'lib')
  if (!existsSync(lib)) continue
  libBytes += sum(lib, () => true).bytes
  const rt = sum(lib, runtime)
  libRuntimeBytes += rt.bytes
  libRuntimeFiles += rt.files
}

console.log('aligned targets in repo', hostSide.length)
console.log('manifests KiB', (manifestBytes / 1024).toFixed(0))
console.log('lib total MiB', (libBytes / 1024 / 1024).toFixed(1))
console.log('lib runtime-only MiB', (libRuntimeBytes / 1024 / 1024).toFixed(1), 'files', libRuntimeFiles)
