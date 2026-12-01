/**
 * Registers freshly ported workspace packages in the three aggregate programs.
 *
 * A package that nothing references is invisible to `tsc -b`, so a broken port
 * would sit green until something imports it. Registration is therefore part of
 * the port, and driving it from the package.json on disk keeps the three lists
 * from drifting apart by hand.
 *
 *   node tools/port/register-packages.mts <group/name> [...]
 *   node tools/port/register-packages.mts --all-new    # every packages/* / * with a tzs.client half
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PKGS = join(ROOT, 'packages')

interface Pkg {
  dir: string
  name: string
  hasClient: boolean
  isClientGroup: boolean
}

function readPkg(rel: string): Pkg | undefined {
  const dir = join(PKGS, rel)
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) return undefined
  const json = JSON.parse(readFileSync(manifest, 'utf8'))
  return {
    dir,
    name: json.name,
    hasClient: Boolean(json.tzs?.client),
    isClientGroup: rel.startsWith('client/'),
  }
}

function allDirs() {
  const out: string[] = []
  for (const group of readdirSync(PKGS, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const leaf of readdirSync(join(PKGS, group.name), { withFileTypes: true })) {
      if (!leaf.isDirectory()) continue
      if (existsSync(join(PKGS, group.name, leaf.name, 'package.json'))) out.push(`${group.name}/${leaf.name}`)
    }
  }
  return out
}

const args = process.argv.slice(2)
const rels = args.includes('--all-new') ? allDirs() : args.filter((a) => !a.startsWith('--'))

const packages = rels.map(readPkg).filter((p): p is Pkg => p !== undefined)

/**
 * Inserts `lines` into the JSONC file right before `anchor` (a line that must
 * stay last). Returns whether the file changed.
 */
function insertBefore(file: string, anchor: string, lines: string[]) {
  const text = readFileSync(file, 'utf8')
  const idx = text.lastIndexOf(anchor)
  if (idx < 0) throw new Error(`${file}: anchor not found: ${anchor}`)
  const lineStart = text.lastIndexOf('\n', idx) + 1
  const block = lines.map((l) => `    ${l}\n`).join('')
  const next = text.slice(0, lineStart) + block + text.slice(lineStart)
  if (next === text) return false
  writeFileSync(file, next)
  return true
}

const pathsFile = join(ROOT, 'tsconfig.base.json')
const baseText = readFileSync(pathsFile, 'utf8')
const missingPaths = packages
  .filter((p) => !baseText.includes(`"${p.name}": [`))
  .map((p) => `"${p.name}": ["./${p.dir.slice(ROOT.length + 1).replaceAll('\\', '/')}/src"],`)

if (missingPaths.length) {
  // The paths map ends with `@tzs/client-web`, which stays last so the client
  // block keeps its position.
  insertBefore(pathsFile, '"@tzs/client-web": ["./packages/client/web/src"]', missingPaths)
  console.log(`tsconfig.base.json: +${missingPaths.length} path(s)`)
}

/**
 * Inserts `lines` immediately before the closing `]` of the `references` array.
 * Anchoring on the array itself keeps this working for every aggregate program
 * regardless of which row happens to be last.
 */
function appendReferences(file: string, rows: string[]) {
  const text = readFileSync(file, 'utf8')
  const open = text.indexOf('"references"')
  if (open < 0) throw new Error(`${file}: no references array`)
  const close = text.indexOf('\n  ]', open)
  if (close < 0) throw new Error(`${file}: unterminated references array`)
  // The previous row already ends with a comma or not; normalise first.
  const head = text.slice(0, close).replace(/,\s*$/, '')
  const block = rows.map((r) => `,\n    { "path": "./${r}" }`).join('')
  const next = head + block + text.slice(close)
  writeFileSync(file, next)
  return rows.length
}

/**
 * The reference target for one repo-relative directory in one aggregate program.
 *
 * A split package's `tsconfig.json` only lists its two inner programs, so
 * referencing the directory hands `tsc -b` — and the Typert analyzer — a config
 * with an empty `fileNames` list. The face config has to be named explicitly.
 */
function referenceTarget(rel: string, face: 'host' | 'client') {
  return existsSync(join(ROOT, rel, `tsconfig.${face}.json`)) ? `${rel}/tsconfig.${face}.json` : rel
}

/** Adds `{ "path": "./packages/<rel>" }` rows to a referenced aggregate. */
function addReferences(file: string, relsToAdd: string[], face: 'host' | 'client') {
  const text = readFileSync(file, 'utf8')
  const json = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''))
  const rows = relsToAdd
    .map((r) => referenceTarget(r, face))
    .filter((r) => !text.includes(`"path": "./${r}"`))
    .sort()
  if (!rows.length) return 0
  return appendReferences(file, rows)
}

const REFERENCE_ROW = /^( *)\{ "path": "\.\/([^"]+)" \}(,?)$/

/**
 * Rewrites directory rows that name a split package into their face config, and
 * drops the second row when both forms are present.
 *
 * The rewrite is line-local on purpose: an earlier version collected the rows
 * into an array and re-emitted the whole `references` block, which silently
 * dropped every row whose shape did not match its regex.
 */
function normaliseReferences(file: string, face: 'host' | 'client') {
  const lines = readFileSync(file, 'utf8').split('\n')
  const seen = new Set<string>()
  const out: string[] = []
  let changed = false
  for (const line of lines) {
    const row = REFERENCE_ROW.exec(line)
    if (row === null) {
      out.push(line)
      continue
    }
    const rel = row[2]!
    const target = rel.endsWith('.json') ? rel : referenceTarget(rel, face)
    if (seen.has(target)) {
      changed = true
      continue
    }
    seen.add(target)
    if (target !== rel) {
      changed = true
      out.push(`    { "path": "./${target}" }${row[3]!}`)
      continue
    }
    out.push(line)
  }
  if (!changed) return 0
  writeFileSync(file, out.join('\n').replace(/,(\s*\n\s*\])/g, '$1'))
  return 1
}

/**
 * Which aggregate programs a package belongs to.
 *
 * The aggregate lists follow the package's own programs, not its directory
 * name: a split package that ships a `tsconfig.host.json` compiles in the host
 * aggregate even when it lives under `packages/client/`. Guessing from the
 * group is how `client/product-analytics` ended up invisible to the host
 * program it publishes a Typert surface from.
 */
function facesOf(p: Pkg): ('host' | 'client')[] {
  const has = (face: 'host' | 'client') => existsSync(join(p.dir, `tsconfig.${face}.json`))
  if (has('host')) return has('client') ? ['host', 'client'] : ['host']
  if (has('client')) return ['client']
  return p.isClientGroup || p.hasClient ? ['client'] : ['host']
}

const aggregates = {
  host: { file: join(ROOT, 'tsconfig.host.json'), rels: [] as string[] },
  client: { file: join(ROOT, 'tsconfig.client.json'), rels: [] as string[] },
}
for (const p of packages) {
  const rel = p.dir.slice(ROOT.length + 1).replaceAll('\\', '/')
  for (const face of facesOf(p)) aggregates[face].rels.push(rel)
}

for (const face of ['host', 'client'] as const) {
  const { file, rels: faceRels } = aggregates[face]
  if (normaliseReferences(file, face)) console.log(`tsconfig.${face}.json: split references rewritten to face configs`)
  if (faceRels.length) {
    const added = addReferences(file, faceRels, face)
    if (added) console.log(`tsconfig.${face}.json: +${added} reference(s)`)
  }
}

for (const p of packages) console.log(`registered: ${p.name} (${facesOf(p).join('+')})`)
