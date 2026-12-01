/**
 * Copies the upstream `files` array into packages that were ported before the
 * porter started carrying it over.
 *
 * `files` decides what a consumer can reach through a published subpath, so it
 * belongs to the package that authors the subpaths, not to the port. Packages
 * ported earlier got a hand-rolled six-entry list that dropped `lib/types/*.js`,
 * `lib/typert.*` and `lib/styles`, so this one-shot brings them back in step.
 *
 *   node tools/port/sync-files.mts [--dry]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PKGS = join(ROOT, 'packages')
const UPSTREAM = resolve(ROOT, '..', 'deepseek-harness-master', 'packages')
const dry = process.argv.includes('--dry')

const changed: string[] = []
const orphan: string[] = []

for (const group of readdirSyncSafe(PKGS)) {
  for (const leaf of readdirSyncSafe(join(PKGS, group))) {
    const dir = join(PKGS, group, leaf)
    const here = join(dir, 'package.json')
    const there = join(UPSTREAM, group, leaf, 'package.json')
    if (!existsSync(here)) continue
    if (!existsSync(there)) {
      orphan.push(`${group}/${leaf}`)
      continue
    }
    const mine = JSON.parse(readFileSync(here, 'utf8'))
    // A private package never reaches a registry, so `files` cannot influence
    // what a consumer resolves and there is nothing to keep in step.
    if (mine.private === true) continue
    const upstreamFiles: string[] | undefined = JSON.parse(readFileSync(there, 'utf8')).files
    if (!Array.isArray(upstreamFiles) || upstreamFiles.length === 0) continue
    if (JSON.stringify(mine.files) === JSON.stringify(upstreamFiles)) continue
    mine.files = [...upstreamFiles]
    changed.push(`${group}/${leaf}`)
    if (!dry) writeFileSync(here, JSON.stringify(mine, null, 2) + '\n')
  }
}

function readdirSyncSafe(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
}

console.log(`${dry ? 'would update' : 'updated'} ${changed.length} package(s)`)
for (const c of changed) console.log(`  ${c}`)
if (orphan.length) console.log(`skipped, no upstream counterpart: ${orphan.join(', ')}`)
