// 复用形态: F2 | 来源: packages/lsp/lsp-stdio/src/host.ts:82
/**
 * Bounded TypeScript project warm-up for the generic stdio provider. tsserver answers
 * cross-file reference and definition queries only for files it has loaded, while this host's
 * transparent didOpen→request→didClose lifecycle loads just the queried document. Opening the
 * tsconfig project's own files once per instance makes the FIRST query see the whole project.
 * The walk is bounded so a large repository cannot stall the first query.
 * @module @tzs/lsp-stdio/warmup
 */
import { Buffer } from 'node:buffer'
import type { FileSystem, FsDirEntry, FsTarget } from '@tzs/fs'
import type { HostSource, HostWorkspace } from './host.ts'

/** One warmed document: the exact URI/text opened on the server plus its language id. */
export interface WarmDocument extends HostSource {
  /** LSP language id derived from the provider's extension mapping. */
  readonly languageId: string
}

const MAX_WARM_FILES = 40
const MAX_WARM_BYTES = 2_000_000
const MAX_WARM_DEPTH = 4
const WARM_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'lib',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
])

/**
 * Read the workspace's `tsconfig.json` project files as bounded `didOpen` candidates.
 * Returns no documents when the workspace has no parseable tsconfig (so non-TypeScript
 * workspaces and opt-out projects keep the plain transient-open behaviour), when the walk finds
 * nothing, or when any bound is hit. Failures are swallowed: warm-up is an optimisation.
 * @param fs - filesystem provider sharing the language server's execution world.
 * @param workspace - already-canonical workspace.
 * @param extensionToLanguage - the provider's extension→language-id mapping.
 * @param maxDocumentBytes - largest single warmed document.
 * @param signal - optional cancellation.
 * @returns the documents to open, at most `MAX_WARM_FILES` and `MAX_WARM_BYTES` total.
 */
export async function collectWarmupDocuments(
  fs: FileSystem,
  workspace: HostWorkspace,
  extensionToLanguage: Readonly<Record<string, string>>,
  maxDocumentBytes: number,
  signal?: AbortSignal,
): Promise<readonly WarmDocument[]> {
  if (!('.ts' in extensionToLanguage)) return []
  const project = await readTsconfig(fs, workspace, signal)
  if (project === undefined) return []
  const candidates = await walkProject(fs, workspace, project, maxDocumentBytes, signal)
  const documents: WarmDocument[] = []
  let bytes = 0
  for (const candidate of candidates) {
    if (documents.length >= MAX_WARM_FILES || bytes >= MAX_WARM_BYTES) break
    if (signal?.aborted === true) break
    try {
      const text = await fs.readText(candidate, signal)
      bytes += Buffer.byteLength(text)
      if (bytes > MAX_WARM_BYTES) break
      const extension = extensionOf(fs.processPath(candidate))
      documents.push({
        fileUrl: fs.fileUrl(candidate),
        text,
        languageId: extensionToLanguage[extension] ?? 'typescript',
      })
    } catch {
      // A single unreadable or oversized file must not sink the warm-up.
    }
  }
  return documents
}

interface TsconfigProject {
  readonly patterns: readonly string[]
  readonly files: readonly string[]
}

async function readTsconfig(
  fs: FileSystem,
  workspace: HostWorkspace,
  signal?: AbortSignal,
): Promise<TsconfigProject | undefined> {
  let target: FsTarget
  try {
    target = await fs.resolve('tsconfig.json', { cwd: workspace.canonicalPath, ...signal === undefined ? {} : { signal } })
    const info = await fs.stat(target, signal)
    if (info === undefined || info.type !== 'file') return undefined
    const text = await fs.readText(target, signal)
    const parsed = JSON.parse(stripJsonc(text)) as { include?: unknown; files?: unknown }
    const files = Array.isArray(parsed.files) ? parsed.files.filter((entry): entry is string => typeof entry === 'string') : []
    const include = Array.isArray(parsed.include) ? parsed.include.filter((entry): entry is string => typeof entry === 'string') : []
    const patterns = [...include, ...files]
    return { patterns: patterns.length === 0 ? ['**/*'] : patterns, files }
  } catch {
    return undefined
  }
}

/** Strip `//`/`/* *\/` comments and trailing commas outside string literals so tsconfig content parses. */
function stripJsonc(text: string): string {
  const out: string[] = []
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let inString = false
  while (index < text.length) {
    const char = text[index]!
    if (inString) {
      out.push(char)
      if (char === '\\') {
        index += 1
        if (index < text.length) out.push(text[index]!)
      } else if (char === '"') {
        inString = false
      }
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out.push(char)
      index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (char === '}' || char === ']') {
      // A comma directly before a closer is the one tolerated JSONC extension; drop it.
      for (let scan = out.length - 1; scan >= 0; scan -= 1) {
        const previous = out[scan]!
        if (/\s/u.test(previous)) continue
        if (previous === ',') out.splice(scan, 1)
        break
      }
    }
    out.push(char)
    index += 1
  }
  return out.join('')
}

async function walkProject(
  fs: FileSystem,
  workspace: HostWorkspace,
  project: TsconfigProject,
  maxDocumentBytes: number,
  signal?: AbortSignal,
): Promise<readonly FsTarget[]> {
  const matchers = project.patterns.map(pattern => globMatcher(pattern))
  const found: FsTarget[] = []
  const queue: Array<{ target: FsTarget; prefix: string; depth: number }> = [{ target: workspace.target, prefix: '', depth: 0 }]
  while (queue.length > 0 && found.length < MAX_WARM_FILES * 2) {
    if (signal?.aborted === true) break
    const current = queue.shift()!
    let entries: readonly FsDirEntry[]
    try {
      entries = await fs.listDir(current.target, signal)
    } catch {
      continue
    }
    for (const entry of entries) {
      const relative = current.prefix === '' ? entry.name : `${current.prefix}/${entry.name}`
      if (entry.type === 'directory') {
        if (current.depth >= MAX_WARM_DEPTH) continue
        if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue
        queue.push({ target: entry.target, prefix: relative, depth: current.depth + 1 })
        continue
      }
      if (entry.type !== 'file') continue
      if (!WARM_EXTENSIONS.has(extensionOf(entry.name))) continue
      if (project.files.includes(relative) || matchers.some(match => match.test(relative))) {
        if (entry.size !== undefined && entry.size > maxDocumentBytes) continue
        found.push(entry.target)
      }
      if (found.length >= MAX_WARM_FILES * 2) break
    }
  }
  return found
}

/** A relative path's lowercase extension, including the dot. */
function extensionOf(path: string): string {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

/** Compile one tsconfig include/files entry (or a bare directory) into a relative-path matcher. */
function globMatcher(pattern: string): RegExp {
  let normalized = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (!/[*?]/u.test(normalized) && !/\.[a-z0-9]+$/iu.test(normalized)) normalized = `${normalized.replace(/\/$/u, '')}/**/*`
  else if (!/[*?]/u.test(normalized)) normalized = `**/${normalized}`
  let source = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1
        if (normalized[index + 1] === '/') {
          index += 1
          source += '(?:[^/]+/)*'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += char.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`^${source}$`, 'u')
}
