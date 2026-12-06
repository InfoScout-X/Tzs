// 复用形态: F2 | 来源: packages/lsp/lsp-stdio/src/host.ts:36
/**
 * Cross-file alias follow for `goToDefinition`. tsserver reports the local import binding as the
 * definition of an imported symbol, so a definition query from a call site (or from the import
 * specifier) stops at `app.ts:1:10` instead of the exported declaration. This module resolves the
 * binding's module specifier inside the workspace and returns the declaration's own position.
 *
 * It is deliberately fail-open: anything it cannot resolve (non-relative specifier, unusual
 * syntax, unreadable file, non-`file:` URI) leaves the server's answer untouched, so the operation
 * never gets worse than the raw language-server result.
 * @module @tzs/lsp-stdio/alias
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FileSystem } from '@tzs/fs'
import type { LspLocation, LspQueryResult, LspRange } from '@tzs/lsp'
import { readHostSource } from './host.ts'
import type { HostWorkspace } from './host.ts'

const ALIAS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs']
const MAX_FOLLOWED_LOCATIONS = 3
const MAX_REEXPORT_DEPTH = 2

/**
 * Replace definition locations that land on an import/export binding with the declaration the
 * binding names.
 * @param fs - filesystem provider sharing the language server's execution world.
 * @param workspace - already-canonical workspace (contains the request source).
 * @param result - the server's normalized definition result.
 * @param maxDocumentBytes - largest document this follow may read.
 * @param signal - optional cancellation.
 * @returns the original result when nothing was followed, else the declaration-first set.
 */
export async function followDefinitionAlias(
  fs: FileSystem,
  workspace: HostWorkspace,
  result: LspQueryResult,
  maxDocumentBytes: number,
  signal?: AbortSignal,
): Promise<LspQueryResult> {
  if (result.kind !== 'locations' || result.locations.length === 0) return result
  const followed: LspLocation[] = []
  const kept: LspLocation[] = []
  for (const [index, location] of result.locations.entries()) {
    if (index >= MAX_FOLLOWED_LOCATIONS) {
      kept.push(location)
      continue
    }
    const target = await resolveAlias(fs, workspace, location, maxDocumentBytes, signal).catch(() => undefined)
    if (target === undefined || sameRange(target, location)) kept.push(location)
    else followed.push(target)
  }
  if (followed.length === 0) return result
  return {
    kind: 'locations',
    locations: [...followed, ...kept.filter(location => !followed.some(target => sameRange(target, location)))],
    resolvedWorkspaceUri: result.resolvedWorkspaceUri,
  }
}

function sameRange(left: LspLocation, right: LspLocation): boolean {
  return left.uri === right.uri
    && left.range.start.line === right.range.start.line
    && left.range.start.character === right.range.start.character
}

async function resolveAlias(
  fs: FileSystem,
  workspace: HostWorkspace,
  location: LspLocation,
  maxDocumentBytes: number,
  signal?: AbortSignal,
): Promise<LspLocation | undefined> {
  if (!location.uri.startsWith('file:')) return undefined
  let path: string
  try {
    path = fileURLToPath(location.uri)
  } catch {
    return undefined
  }
  if (!ALIAS_EXTENSIONS.has(extensionOf(path))) return undefined
  const source = await readHostSource(fs, path, workspace, maxDocumentBytes, signal)
  const offset = offsetOf(source.text, location.range.start)
  const binding = findBinding(source.text, offset)
  if (binding === undefined) return undefined
  const modulePath = await resolveModule(fs, dirname(path), binding.specifier, workspace, signal)
  if (modulePath === undefined) return undefined
  return findDeclaration(fs, workspace, modulePath, binding.exportedName, maxDocumentBytes, MAX_REEXPORT_DEPTH, signal)
}

interface Binding {
  readonly exportedName: string
  readonly specifier: string
}

/** Locate the import/export statement covering `offset` and read the name it imports. */
function findBinding(text: string, offset: number): Binding | undefined {
  const patterns: Array<{ regex: RegExp; named: boolean }> = [
    { regex: /(?:^|\n)[ \t]*(import|export)\b([\s\S]*?)\bfrom\s*(['"])([^'"]+)\3/gu, named: true },
    { regex: /(?:^|\n)[ \t]*import\s+(?:type\s+)?([\w$]+)\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)/gu, named: false },
  ]
  for (const { regex, named } of patterns) {
    for (const match of text.matchAll(regex)) {
      const start = match.index + (match[0].startsWith('\n') ? 1 : 0)
      const end = start + match[0].length
      if (offset < start || offset > end) continue
      const localName = identifierAt(text, offset)
      if (localName === undefined) continue
      if (!named) return { exportedName: localName, specifier: match.at(-1) ?? '' }
      const clause = match[2] ?? ''
      // Namespace imports bind a module object, not a declaration this follow can name.
      if (/^\s*\*/u.test(clause)) continue
      const aliased = new RegExp(`([\\w$]+)\\s+as\\s+${escapeRegExp(localName)}\\b`, 'u').exec(clause)
      const exportedName = aliased?.[1] ?? localName
      // A default import names the module's default export; no declaration name to look for.
      if (!/[{*]/u.test(clause) && exportedName === localName) continue
      return { exportedName, specifier: match[4] ?? '' }
    }
  }
  return undefined
}

/** The identifier around a UTF-16 offset, when the offset lands on one. */
function identifierAt(text: string, offset: number): string | undefined {
  const isWord = (char: string | undefined): boolean => char !== undefined && /[\w$]/u.test(char)
  if (!isWord(text[offset])) return undefined
  let start = offset
  let end = offset
  while (start > 0 && isWord(text[start - 1])) start -= 1
  while (end + 1 < text.length && isWord(text[end + 1])) end += 1
  return text.slice(start, end + 1)
}

async function resolveModule(
  fs: FileSystem,
  directory: string,
  specifier: string,
  workspace: HostWorkspace,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined
  const base = join(directory, specifier)
  for (const candidate of [base, ...MODULE_EXTENSIONS.map(extension => `${base}${extension}`), ...MODULE_EXTENSIONS.map(extension => join(base, `index${extension}`))]) {
    try {
      const target = await fs.resolve(candidate, signal === undefined ? {} : { signal })
      if (!fs.contains(workspace.target, target)) continue
      const info = await fs.stat(target, signal)
      if (info?.type === 'file') return candidate
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

async function findDeclaration(
  fs: FileSystem,
  workspace: HostWorkspace,
  path: string,
  name: string,
  maxDocumentBytes: number,
  depth: number,
  signal?: AbortSignal,
): Promise<LspLocation | undefined> {
  const source = await readHostSource(fs, path, workspace, maxDocumentBytes, signal)
  const escaped = escapeRegExp(name)
  const declaration = new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|let|var|enum)\\s+${escaped}\\b`, 'u').exec(source.text)
  if (declaration !== null) {
    const nameOffset = declaration.index + declaration[0].lastIndexOf(name)
    return locationAt(source.fileUrl, source.text, nameOffset, name.length)
  }
  if (depth <= 0) return undefined
  // `export { name }` / `export { name } from './other'`: follow the re-export one level.
  const reexport = new RegExp(`\\bexport\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*(?:from\\s*(['"])([^'"]+)\\1)?`, 'u').exec(source.text)
  if (reexport === null) return undefined
  if (reexport[2] === undefined) return undefined
  const next = await resolveModule(fs, dirname(path), reexport[2], workspace, signal)
  if (next === undefined) return undefined
  return findDeclaration(fs, workspace, next, name, maxDocumentBytes, depth - 1, signal)
}

function locationAt(uri: string, text: string, offset: number, length: number): LspLocation {
  return { uri, range: rangeAt(text, offset, length) }
}

function rangeAt(text: string, offset: number, length: number): LspRange {
  const start = positionOf(text, offset)
  const end = positionOf(text, offset + length)
  return { start, end }
}

function offsetOf(text: string, position: { line: number; character: number }): number {
  let offset = 0
  let line = 0
  while (line < position.line) {
    const next = text.indexOf('\n', offset)
    if (next < 0) return text.length
    offset = next + 1
    line += 1
  }
  return Math.min(offset + position.character, text.length)
}

function positionOf(text: string, offset: number): { line: number; character: number } {
  const before = text.slice(0, offset)
  const line = before.split('\n').length - 1
  const character = offset - (before.lastIndexOf('\n') + 1)
  return { line, character }
}

function extensionOf(path: string): string {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}
