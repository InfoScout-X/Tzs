#!/usr/bin/env node
/**
 * Scan the upstream client tree for the slot contract table and emit the Tzs
 * `SlotMap` declaration fragment plus a JSON inventory.
 *
 * The upstream contract lives in two disjoint places, and a declaration-only
 * scan loses slots that are rendered but never typed:
 *   - `declare module '<slots-pkg>' { interface SlotMap { ... } }` — the typed
 *     table (kind/scope/inline/owner);
 *   - `renderSlot(...)` and `renderSlotChain(...)` — literal and dynamic calls.
 *   - `SlotFactoryMap` declarations — reusable component factory keys.
 *
 * Usage:
 *   node tools/slots/scan-slot-map.mjs --upstream <dir> --out <dir> [--scope <dir> ...]
 *
 * `--scope` narrows the scan to specific package directories (repeatable).
 * Outputs `slot-map.generated.ts` and `slot-inventory.json`.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

const SKIP_DIR = new Set(['node_modules', 'lib', 'dist', 'coverage', 'out', '.git', 'tests', '__tests__'])
const SKIP_FILE = /\.(spec|test)\.(ts|tsx)$/
const SOURCE_EXT = /\.(ts|tsx)$/

function parseArgs(argv) {
  const args = { upstream: '', out: '', scope: [] }
  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i]
    if (raw === undefined) break
    if (!raw.startsWith('--')) throw new Error(`bad argument ${raw}`)
    const key = raw.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`option --${key} needs a value`)
    i += 1
    if (key === 'scope') args.scope.push(value)
    else if (key === 'upstream' || key === 'out') args[key] = value
    else throw new Error(`unknown option --${key}`)
  }
  if (args.upstream === '') throw new Error('--upstream is required')
  if (args.out === '') throw new Error('--out is required')
  return { upstream: resolve(args.upstream), out: resolve(args.out), scope: args.scope.map((dir) => resolve(dir)) }
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (SOURCE_EXT.test(name) && !SKIP_FILE.test(name)) out.push(path)
  }
  return out
}

/** Strip block and line comments so prose mentioning a slot name never counts as a site. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/**
 * Extract `interface SlotMap { ... }` bodies from the given source. The body is
 * brace-balanced so nested object literals in entry types do not truncate it.
 */
function extractSlotMapBodies(source) {
  const bodies = []
  const marker = /interface\s+SlotMap\s*\{/g
  let match
  while ((match = marker.exec(source)) !== null) {
    let depth = 1
    let i = match.index + match[0].length
    const start = i
    while (i < source.length && depth > 0) {
      const ch = source[i]
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      i += 1
    }
    if (depth !== 0) continue
    bodies.push(source.slice(start, i - 1))
  }
  return bodies
}

/**
 * Read one entry-level property out of a `'name': { ... }` member. Only the
 * entry's own top-level keys are considered, so `owner: { a: 1 }` nested props
 * cannot be mistaken for `kind`.
 */
function entryFields(body) {
  const entries = []
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      let j = i + 1
      let name = ''
      while (j < body.length && body[j] !== quote) {
        if (body[j] === '\\') { name += body[j + 1] ?? ''; j += 2; continue }
        name += body[j]
        j += 1
      }
      // Skip to the object literal that follows the property colon.
      let k = j + 1
      while (k < body.length && body[k] !== ':' && body[k] !== '\n' && body[k] !== '}') k += 1
      if (body[k] !== ':') { i = j + 1; continue }
      k += 1
      while (k < body.length && /\s/.test(body[k])) k += 1
      if (body[k] !== '{') { i = j + 1; continue }
      let depth = 1
      const start = k + 1
      k += 1
      while (k < body.length && depth > 0) {
        if (body[k] === '{') depth += 1
        else if (body[k] === '}') depth -= 1
        k += 1
      }
      entries.push({ name, body: body.slice(start, k - 1) })
      i = k
      continue
    }
    i += 1
  }
  return entries
}

/** Top-level scalar member of one entry body (`kind: 'list'` → `list`). */
function topLevelMember(body, key) {
  const re = new RegExp(`(?:^|[;,\\s])${key}\\s*:\\s*([^,;\\n]+)`)
  const hit = re.exec(body)
  return hit === null ? undefined : hit[1].trim()
}

const { upstream, out, scope } = parseArgs(process.argv)
const files = (scope.length > 0 ? scope : [upstream]).flatMap((dir) => walk(dir))

/** name → { kind, scope, inline, owner, sources[] } */
const declared = new Map()
/** name → Set<string> of files rendering it */
const rendered = new Map()
let literalRenderPointCount = 0
const dynamicRenderPoints = []
const chainRenderPoints = []
const factories = new Map()
/** name → Set<string> of files registering it */
const registered = new Map()

for (const file of files) {
  const raw = readFileSync(file, 'utf8')
  const source = stripComments(raw)
  const rel = relative(upstream, file).replaceAll('\\', '/')

  for (const body of extractSlotMapBodies(source)) {
    for (const entry of entryFields(body)) {
      const kind = topLevelMember(entry.body, 'kind')?.replace(/['"]/g, '')
      const scope = topLevelMember(entry.body, 'scope')?.replace(/['"]/g, '')
      if (kind === undefined || scope === undefined) continue
      const inline = /(?:^|[;,\s])inline\s*:\s*true/.test(entry.body)
      const hasOwner = /(?:^|[;,\s])owner\s*:/.test(entry.body)
      const hasKeyProps = /(?:^|[;,\s])keyProps\s*:/.test(entry.body)
      const existing = declared.get(entry.name)
      const record = { kind, scope, inline, owner: hasOwner, keyed: hasKeyProps, sources: [rel] }
      if (existing === undefined) declared.set(entry.name, record)
      else {
        // First declaration wins; later ones in other packages are re-declarations
        // of the same slot and may only add sources.
        if (existing.kind !== kind || existing.scope !== scope) {
          throw new Error(
            `conflicting SlotMap declaration for '${entry.name}': `
            + `${existing.kind}/${existing.scope} in ${existing.sources[0]} vs ${kind}/${scope} in ${rel}`,
          )
        }
        existing.sources.push(rel)
        existing.inline ||= inline
        existing.owner ||= hasOwner
        existing.keyed ||= hasKeyProps
      }
    }
  }

  const sourceFile = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true)
  function visit(node) {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'SlotFactoryMap') {
      for (const { name } of node.members) {
        if (name === undefined || !ts.isStringLiteral(name)) continue
        const files = factories.get(name.text) ?? new Set()
        files.add(rel)
        factories.set(name.text, files)
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee
      if (ts.isIdentifier(name) && (name.text === 'renderSlot' || name.text === 'renderSlotChain')) {
        const slot = node.arguments[0]
        if (name.text === 'renderSlotChain') {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          chainRenderPoints.push({
            file: rel,
            line: line + 1,
            name: slot !== undefined && ts.isStringLiteralLike(slot) ? slot.text : null,
          })
        } else if (slot !== undefined && ts.isStringLiteralLike(slot)) {
          const sites = rendered.get(slot.text) ?? new Set()
          sites.add(rel)
          rendered.set(slot.text, sites)
          literalRenderPointCount += 1
        } else {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          dynamicRenderPoints.push({ file: rel, line: line + 1 })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  for (const m of source.matchAll(/slots\.register\(\s*\{\s*name:\s*['"]([a-zA-Z0-9_.\-]+)['"]/g)) {
    const set = registered.get(m[1]) ?? new Set()
    set.add(rel)
    registered.set(m[1], set)
  }
}

const allNames = new Set([...declared.keys(), ...rendered.keys(), ...registered.keys()])
const rows = [...allNames].sort().map((name) => {
  const decl = declared.get(name)
  return {
    name,
    kind: decl?.kind ?? 'single',
    scope: decl?.scope ?? 'root',
    inline: decl?.inline ?? false,
    owner: decl?.owner ?? false,
    keyed: decl?.keyed ?? false,
    declaredIn: decl?.sources ?? [],
    renderedIn: [...(rendered.get(name) ?? [])].sort(),
    registeredIn: [...(registered.get(name) ?? [])].sort(),
  }
})

const undeclared = rows.filter((r) => r.declaredIn.length === 0)
const unrendered = rows.filter((r) => r.renderedIn.length === 0)

mkdirSync(out, { recursive: true })
writeFileSync(
  join(out, 'slot-inventory.json'),
  `${JSON.stringify({
    scannedFiles: files.length,
    slotCount: rows.length,
    declaredCount: rows.filter((r) => r.declaredIn.length > 0).length,
    registeredSlotCount: registered.size,
    renderedSlotCount: rendered.size,
    renderPointCount: literalRenderPointCount + dynamicRenderPoints.length,
    dynamicRenderPoints,
    chainRenderPoints,
    factories: [...factories.keys()].sort().map((name) => ({
      name,
      declaredIn: [...factories.get(name)].sort(),
    })),
    slots: rows,
  }, null, 2)}\n`,
)

const lines = rows.map((r) => {
  const extras = [
    r.inline ? 'inline: true' : '',
    // `owner: object` keeps the entry permissive: the generator reads only the
    // presence of the member, and the concrete props table lives with the
    // package that owns the slot (declaration merging adds it where needed).
    r.owner ? 'owner: object' : '',
    r.keyed ? 'keyProps: Record<string, object>' : '',
  ]
    .filter((part) => part !== '')
    .join('; ')
  const body = [`kind: '${r.kind}'`, `scope: '${r.scope}'`, extras].filter((part) => part !== '').join('; ')
  return `  '${r.name}': { ${body} }`
})

writeFileSync(
  join(out, 'slot-map.generated.ts'),
  [
    '/**',
    ' * Slot contract table generated from the upstream client tree.',
    ' *',
    ' * Do not edit by hand: regenerate with `node tools/slots/scan-slot-map.mjs`.',
    ' * Every entry carries the upstream kind/scope axes; the untagged tail',
    ' * (`declaredIn` empty) is rendered somewhere but never typed upstream, so it',
    ' * takes the conservative single/root defaults and still must be renderable.',
    ' */',
    '/* oxlint-disable typescript/no-redundant-type-constituents -- see index.ts */',
    'export interface GeneratedSlotMap {',
    ...lines,
    '}',
    '',
  ].join('\n'),
)

console.log(`scanned ${files.length} files`)
console.log(`slots: ${rows.length} (declared ${rows.length - undeclared.length}, undeclared ${undeclared.length})`)
console.log(`registered names: ${registered.size}, literal render names: ${rendered.size}`)
console.log(`render calls: ${literalRenderPointCount} literal, ${dynamicRenderPoints.length} dynamic`)
console.log(`chain render calls: ${chainRenderPoints.length}, factory names: ${factories.size}`)
console.log(`names without literal render sites: ${unrendered.length}`)
if (undeclared.length > 0) {
  console.log('\nundeclared slots (defaulted to single/root):')
  for (const r of undeclared) console.log(`  ${r.name}`)
}
