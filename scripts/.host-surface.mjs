// Measure the host-side `@tzs/*` surface: every repo package with built output that a Node host
// plugin could import (client-* packages are browser-only and never resolved through Node).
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
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@tzs/')) out.push({ dir: full, pkg })
      } catch {}
    }
    walk(full, out, depth + 1)
  }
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

const found = []
walk(join(ROOT, 'packages'), found)
walk(join(ROOT, 'vendor'), found)

const rows = found.map(({ dir, pkg }) => {
  const main = pkg.exports?.['.']?.default ?? pkg.exports?.['.']?.import ?? pkg.main ?? 'index.js'
  const entry = typeof main === 'string' ? join(dir, main) : join(dir, main.default ?? main.import ?? 'index.js')
  return { name: pkg.name, built: existsSync(entry), bytes: measure(dir) }
})

const hostSide = rows.filter((r) => !/^@tzs\/client-/.test(r.name))
const built = hostSide.filter((r) => r.built)
const sum = (list) => list.reduce((acc, r) => acc + r.bytes, 0)

console.log('ALL @tzs', rows.length, 'MiB', (sum(rows) / 1024 / 1024).toFixed(1))
console.log('HOST-SIDE (no client-*)', hostSide.length, 'MiB', (sum(hostSide) / 1024 / 1024).toFixed(1))
console.log('HOST-SIDE BUILT', built.length, 'MiB', (sum(built) / 1024 / 1024).toFixed(1))
console.log('HOST-SIDE NOT BUILT', hostSide.filter((r) => !r.built).length)
console.log('largest:', built.sort((a, b) => b.bytes - a.bytes).slice(0, 8).map((r) => `${r.name} ${(r.bytes / 1024).toFixed(0)}K`).join(', '))
