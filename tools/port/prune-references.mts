/**
 * Removes project references that the upstream face config does not have.
 *
 * `fix-package-references.mts` appended rows from a whole-`src` scan, so a
 * split package's host config gained client-only dependencies and the graph
 * became circular. The porter mirrored upstream's reference list, so any row
 * upstream's same-face config lacks is one this tooling added, not one the
 * package needs.
 *
 *   node tools/port/prune-references.mts [--dry]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const DSH = resolve(ROOT, '..', 'deepseek-harness-master', 'packages')
const dry = process.argv.includes('--dry')

/** package name → Tzs package dir, and upstream relative path → package name. */
const tzsDirByName = new Map<string, string>()
const upstreamNameByRel = new Map<string, string>()

for (const group of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const leaf of readdirSync(join(ROOT, 'packages', group.name), { withFileTypes: true })) {
    if (!leaf.isDirectory()) continue
    const dir = join(ROOT, 'packages', group.name, leaf.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    tzsDirByName.set(JSON.parse(readFileSync(manifest, 'utf8')).name, dir)
  }
}
for (const group of readdirSync(DSH, { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const leaf of readdirSync(join(DSH, group.name), { withFileTypes: true })) {
    if (!leaf.isDirectory()) continue
    const manifest = join(DSH, group.name, leaf.name, 'package.json')
    if (!existsSync(manifest)) continue
    upstreamNameByRel.set(`${group.name}/${leaf.name}`, JSON.parse(readFileSync(manifest, 'utf8')).name)
  }
}

const REFERENCE_ROW = /^( *)\{ "path": "([^"]+)" \}(,?)$/

/** Upstream's sibling path (relative to its own package dir) → Tzs specifier. */
function upstreamSiblingToTzs(upstreamRel: string): string | undefined {
  return tzsDirByName.get(upstreamNameByRel.get(upstreamRel) ?? '')
}

let prunedRows = 0
let prunedConfigs = 0

for (const [name, dir] of tzsDirByName) {
  const rel = dir.slice(join(ROOT, 'packages').length + 1).replaceAll('\\', '/')
  const upstreamDir = join(DSH, rel)
  if (!existsSync(join(upstreamDir, 'package.json'))) continue
  for (const face of ['host', 'client'] as const) {
    const configName = `tsconfig.${face}.json`
    const configPath = join(dir, configName)
    if (!existsSync(configPath)) continue
    const upstreamConfig = join(upstreamDir, configName)
    if (!existsSync(upstreamConfig)) continue
    // Upstream's own sibling names, as package names.
    const upstreamText = readFileSync(upstreamConfig, 'utf8')
    const allowed = new Set<string>()
    for (const line of upstreamText.split('\n')) {
      const row = REFERENCE_ROW.exec(line)
      if (row === null) continue
      const target = row[2]!
      if (!target.startsWith('.')) continue
      const resolved = join(upstreamDir, target).replaceAll('\\', '/')
      // A split sibling is named by its face config; the row still belongs to the package.
      const upstreamRel = resolved.slice(join(DSH).length + 1).replace(/\/tsconfig\.(?:host|client)\.json$/, '')
      const upstreamName = upstreamNameByRel.get(upstreamRel)
      if (upstreamName === undefined) continue
      const tzsName = upstreamSiblingToTzs(upstreamRel)
      if (tzsName !== undefined) allowed.add(tzsName)
    }
    const text = readFileSync(configPath, 'utf8')
    const lines = text.split('\n')
    const kept: string[] = []
    let removed = 0
    for (const line of lines) {
      const row = REFERENCE_ROW.exec(line)
      if (row === null) {
        kept.push(line)
        continue
      }
      const target = row[2]!
      if (!target.startsWith('.')) {
        kept.push(line)
        continue
      }
      const resolved = join(dir, target).replaceAll('\\', '/')
      const workspaceRel = resolved.slice(join(ROOT, 'packages').length + 1)
      const targetName = tzsDirByName.size > 0 ? [...tzsDirByName].find(([, d]) => d.replaceAll('\\', '/') === resolved)?.[0] : undefined
      void workspaceRel
      // Only workspace rows are candidates; vendor and app references never change.
      if (targetName === undefined) {
        kept.push(line)
        continue
      }
      if (allowed.has(targetName)) {
        kept.push(line)
        continue
      }
      removed += 1
    }
    if (!removed) continue
    prunedRows += removed
    prunedConfigs += 1
    console.log(`${rel}/${configName}: -${removed} row(s)`)
    if (!dry) writeFileSync(configPath, kept.join('\n').replace(/,(\s*\n\s*\])/g, '$1'))
  }
}

console.log(`prune-references: ${prunedRows} row(s) across ${prunedConfigs} config(s)${dry ? ' (dry run)' : ''}`)
void upstreamSiblingToTzs
