// Measure which @tzs/* alias targets resolve from the desktop-host importer and how big they are.
import { findPackageJSON } from 'node:module'
import { readFileSync, readdirSync, statSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const src = readFileSync(resolve(ROOT, 'packages/platform/compat/src/module-aliases.ts'), 'utf8')
const targets = [...new Set([...src.matchAll(/'(?:@deepseek-ai\/[\w.-]+|[\w.-]+)':\s*'(@tzs\/[\w.-]+)'/g)].map((m) => m[1]))].sort()

const importers = [
  resolve(ROOT, 'apps/desktop-host/package.json'),
  resolve(ROOT, 'packages/agent/llm/package.json'),
]

function dirSize(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'src' || entry.name === 'tests') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

console.log('ALIAS TARGETS', targets.length)
let resolvedCount = 0
let totalBytes = 0
for (const name of targets) {
  let found
  for (const importer of importers) {
    try {
      found = findPackageJSON(name, pathToFileURL(importer))
      if (found !== undefined) break
    } catch {}
  }
  if (found === undefined) {
    console.log('MISS', name)
    continue
  }
  const manifest = realpathSync(found)
  const bytes = dirSize(dirname(manifest))
  resolvedCount += 1
  totalBytes += bytes
  console.log('OK', name, Math.round(bytes / 1024) + 'KiB', dirname(manifest).replace(ROOT, '.'))
}
console.log('RESOLVED', resolvedCount, 'of', targets.length, 'TOTAL', Math.round(totalBytes / 1024) + 'KiB')
