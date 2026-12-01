/**
 * Drops `references` rows whose target is absent from this tree.
 *
 * The porter keeps a reference row only when it can map the upstream package
 * onto a directory here, so a freshly ported package never carries one of
 * these. Rows land later, from `sync-references`, from a package ported before
 * the mapping existed, or from an upstream dependency this tree deliberately
 * leaves out (`@tzs/test-support/client-runtime`). `tsc -b` refuses to read any
 * of them, so each one blocks the whole aggregate until it goes.
 *
 * A row is kept when it names a config file that exists, or a directory that
 * holds one. Everything else is reported and removed.
 *
 * Usage: tsx tools/port/prune-dangling-references.mts [--dry]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const dry = process.argv.includes('--dry')

/** A reference row resolves to a config file, or to a directory holding one. */
function resolves(row: string, from: string): boolean {
  const target = resolve(from, row)
  if (!existsSync(target)) return false
  return statSync(target).isFile() ? target.endsWith('.json') : existsSync(join(target, 'tsconfig.json'))
}

/** Every `tsconfig*.json` under a package group, skipping build output. */
function* configs(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'src' || entry.name === 'tests') continue
      yield* configs(join(dir, entry.name))
      continue
    }
    if (/^tsconfig(\..+)?\.json$/.test(entry.name)) yield join(dir, entry.name)
  }
}

let changed = 0
let dropped = 0
for (const base of ['packages', 'apps', 'vendor']) {
  for (const file of configs(join(ROOT, base))) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('"references"')) continue
    let json: { references?: { path: string }[] }
    try {
      json = JSON.parse(text)
    } catch {
      continue
    }
    const rows = json.references
    if (!Array.isArray(rows)) continue
    const here = dirname(file)
    const kept = rows.filter((row) => {
      if (resolves(row.path, here)) return true
      console.log(`${relative(ROOT, file).replaceAll('\\', '/')}: drop ${row.path}`)
      dropped += 1
      return false
    })
    if (kept.length === rows.length) continue
    json.references = kept
    changed += 1
    if (!dry) writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
  }
}
console.log(`prune-dangling-references: ${changed} config(s) rewritten, ${dropped} row(s) dropped${dry ? ' (dry run)' : ''}`)
