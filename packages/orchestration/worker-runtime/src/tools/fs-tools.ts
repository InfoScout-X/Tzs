/**
 * Workspace-confined filesystem engineering tools: `read_file`, `write_file`, `edit_file`,
 * `list_dir`, and `search_text`.
 *
 * Every path is validated through {@link WorkspaceGuard}; all writes use atomic replacement
 * via `@tzs/atomic-write`; outputs are bounded in bytes/lines/matches so huge files never
 * blow up the LLM context window.
 * @module @tzs/worker-runtime/tools/fs-tools
 */

import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { writeFileAtomic } from '@tzs/atomic-write'
import type { LlmToolDefinition } from '@tzs/llm'
import { WorkspaceGuard, WorkspacePathError } from './guard.ts'

const MAX_READ_LINES = 400
const MAX_READ_BYTES = 48_000
const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_FILE_BYTES = 512 * 1024
const DEFAULT_MAX_SEARCH_MATCHES = 80
const MAX_SEARCH_MATCHES = 200
const DEFAULT_LIST_MAX_ENTRIES = 200
const DEFAULT_LIST_MAX_DEPTH = 3

const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'target',
  'build',
  '.gradle',
  'dist',
  '.next',
  '.nuxt',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
])

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4_096)
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

function asOptionalPositiveInt(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) return fallback
  return Math.min(n, max)
}

function requireStringArg(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') {
    throw new Error(`Argument "${key}" must be a string`)
  }
  return value
}

/** Tool definitions for all five filesystem tools. */
export const FS_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the workspace with 1-based line numbers. Supports optional startLine and endLine.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace.' },
        startLine: { type: 'integer', minimum: 1, description: '1-based inclusive start line (default 1).' },
        endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line (capped at 400 lines per call).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: 'Atomically create or overwrite a UTF-8 text file inside the workspace, creating parent directories as needed.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace.' },
        content: { type: 'string', description: 'Complete UTF-8 file contents.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact contiguous text block in an existing workspace file. Fails if target is not found or matches multiple locations unless replaceAll is true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace.' },
        target: { type: 'string', description: 'Exact existing text to replace (including whitespace).' },
        replacement: { type: 'string', description: 'Replacement text (may be empty to delete target).' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_dir',
    description: 'List files and subdirectories inside the workspace (ignores .git, node_modules, target, build, dist by default).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative directory path (defaults to workspace root).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 6, description: 'Maximum recursion depth (default 3).' },
        maxEntries: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum entries returned (default 200).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_text',
    description: 'Search text files in the workspace for a substring or regular expression.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring or regex pattern to search for.' },
        path: { type: 'string', description: 'Optional relative subdirectory or file to restrict the search.' },
        isRegex: { type: 'boolean', description: 'Interpret query as a JavaScript regular expression (default false).' },
        extension: { type: 'string', description: 'Optional file extension filter such as ".java", ".ts", ".xml".' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matching lines returned (default 80).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
]

/** Execute `read_file` inside `guard`. */
export async function runReadFileTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const pathArg = requireStringArg(args, 'path')
  const absPath = await guard.resolvePath(pathArg, { mustExist: true, allowRoot: false })
  const stat = await lstat(absPath)
  if (!stat.isFile()) {
    throw new WorkspacePathError(`Not a regular file: ${pathArg}`)
  }
  const buf = await readFile(absPath)
  if (isBinaryBuffer(buf)) {
    throw new WorkspacePathError(`Refusing to read binary file as UTF-8 text: ${pathArg}`)
  }

  const text = buf.toString('utf8')
  const lines = text.split(/\r?\n/u)
  const totalLines = lines.length
  const startLine = asOptionalPositiveInt(args['startLine'], 1, Math.max(1, totalLines))
  const requestedEnd = asOptionalPositiveInt(
    args['endLine'],
    Math.min(totalLines, startLine + MAX_READ_LINES - 1),
    totalLines,
  )
  const endLine = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1)))

  const outLines: string[] = []
  let bytes = 0
  let truncatedByBytes = false
  let actualEnd = startLine - 1

  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    const formatted = `${String(lineNo)}: ${lines[lineNo - 1] ?? ''}`
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1
    if (bytes + lineBytes > MAX_READ_BYTES && outLines.length > 0) {
      truncatedByBytes = true
      break
    }
    outLines.push(formatted)
    bytes += lineBytes
    actualEnd = lineNo
  }

  const relPath = await guard.toRelative(absPath)
  const header = `File: ${relPath} (lines ${String(startLine)}-${String(actualEnd)} of ${String(totalLines)}${truncatedByBytes || actualEnd < totalLines ? ', truncated' : ''})`
  return `${header}\n${outLines.join('\n')}`
}

/** Execute `write_file` inside `guard`. */
export async function runWriteFileTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const pathArg = requireStringArg(args, 'path')
  const content = requireStringArg(args, 'content')
  const contentBytes = Buffer.byteLength(content, 'utf8')
  if (contentBytes > MAX_WRITE_BYTES) {
    throw new Error(`Content exceeds maximum allowed write size (${String(MAX_WRITE_BYTES)} bytes)`)
  }

  const absPath = await guard.resolvePath(pathArg, { mustExist: false, allowRoot: false })
  await mkdir(dirname(absPath), { recursive: true })
  // Re-validate parent realpath after mkdir to defeat symlink races.
  const verifiedParent = await realpath(dirname(absPath))
  await guard.resolvePath(verifiedParent, { mustExist: true, allowRoot: true })
  await writeFileAtomic(absPath, content, { mode: 0o644 })

  const relPath = await guard.toRelative(absPath)
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/u).length
  return `Wrote ${relPath} (${String(contentBytes)} bytes, ${String(lineCount)} lines)`
}

/** Execute `edit_file` inside `guard`. */
export async function runEditFileTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const pathArg = requireStringArg(args, 'path')
  const target = requireStringArg(args, 'target')
  const replacement = requireStringArg(args, 'replacement')
  const replaceAll = args['replaceAll'] === true

  if (target.length === 0) {
    throw new Error('Argument "target" must not be empty')
  }

  const absPath = await guard.resolvePath(pathArg, { mustExist: true, allowRoot: false })
  const buf = await readFile(absPath)
  if (isBinaryBuffer(buf)) {
    throw new WorkspacePathError(`Refusing to edit binary file: ${pathArg}`)
  }
  const original = buf.toString('utf8')

  let occurrences = 0
  let searchFrom = 0
  for (;;) {
    const idx = original.indexOf(target, searchFrom)
    if (idx === -1) break
    occurrences += 1
    searchFrom = idx + target.length
  }

  if (occurrences === 0) {
    throw new Error(`Target text not found in ${pathArg}`)
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(
      `Target text matched ${String(occurrences)} times in ${pathArg}; provide more surrounding context or pass replaceAll: true`,
    )
  }

  const updated = replaceAll ? original.replaceAll(target, replacement) : original.replace(target, replacement)
  await writeFileAtomic(absPath, updated, { mode: 0o644 })

  const relPath = await guard.toRelative(absPath)
  return `Edited ${relPath} (replaced ${String(replaceAll ? occurrences : 1)} occurrence(s))`
}

/** Execute `list_dir` inside `guard`. */
export async function runListDirTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const pathArg = typeof args['path'] === 'string' ? args['path'] : ''
  const maxDepth = asOptionalPositiveInt(args['maxDepth'], DEFAULT_LIST_MAX_DEPTH, 6)
  const maxEntries = asOptionalPositiveInt(args['maxEntries'], DEFAULT_LIST_MAX_ENTRIES, 500)

  const absDir = await guard.resolvePath(pathArg, { mustExist: true, allowRoot: true })
  const rootStat = await lstat(absDir)
  if (!rootStat.isDirectory()) {
    throw new WorkspacePathError(`Not a directory: ${pathArg || '.'}`)
  }

  const results: string[] = []
  let truncated = false

  async function walk(dirPath: string, depth: number): Promise<void> {
    if (depth > maxDepth || truncated) return
    const entries = await readdir(dirPath, { withFileTypes: true })
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    for (const entry of entries) {
      if (results.length >= maxEntries) {
        truncated = true
        return
      }
      if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) continue
      const fullPath = join(dirPath, entry.name)
      const rel = await guard.toRelative(fullPath)
      if (entry.isSymbolicLink()) {
        results.push(`${rel} (symlink)`)
        continue
      }
      if (entry.isDirectory()) {
        results.push(`${rel}/`)
        if (depth < maxDepth) {
          await walk(fullPath, depth + 1)
        }
      } else {
        results.push(rel)
      }
    }
  }

  await walk(absDir, 1)
  const relRoot = await guard.toRelative(absDir)
  if (results.length === 0) {
    return `Directory ${relRoot} is empty`
  }
  const suffix = truncated ? `\n... (truncated at ${String(maxEntries)} entries)` : ''
  return `Directory ${relRoot} (${String(results.length)} entries):\n${results.join('\n')}${suffix}`
}

/** Execute `search_text` inside `guard`. */
export async function runSearchTextTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const query = requireStringArg(args, 'query')
  if (query.trim().length === 0) {
    throw new Error('Argument "query" must not be empty')
  }
  const pathArg = typeof args['path'] === 'string' ? args['path'] : ''
  const isRegex = args['isRegex'] === true
  const extFilter = typeof args['extension'] === 'string' && args['extension'].trim().length > 0
    ? (args['extension'].trim().startsWith('.') ? args['extension'].trim().toLowerCase() : `.${args['extension'].trim().toLowerCase()}`)
    : undefined
  const maxMatches = asOptionalPositiveInt(args['maxMatches'], DEFAULT_MAX_SEARCH_MATCHES, MAX_SEARCH_MATCHES)

  let matcher: (line: string) => boolean
  if (isRegex) {
    let re: RegExp
    try {
      re = new RegExp(query, 'iu')
    } catch (error) {
      throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    matcher = (line: string): boolean => re.test(line)
  } else {
    const needle = query.toLowerCase()
    matcher = (line: string): boolean => line.toLowerCase().includes(needle)
  }

  const startPath = await guard.resolvePath(pathArg, { mustExist: true, allowRoot: true })
  const matches: string[] = []
  let filesScanned = 0
  let truncated = false

  async function scanFile(filePath: string): Promise<void> {
    if (truncated) return
    if (extFilter !== undefined && extname(filePath).toLowerCase() !== extFilter) return
    const stat = await lstat(filePath)
    if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return
    const buf = await readFile(filePath)
    if (isBinaryBuffer(buf)) return
    filesScanned += 1

    const rel = await guard.toRelative(filePath)
    const lines = buf.toString('utf8').split(/\r?\n/u)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (matcher(line)) {
        const snippet = line.length > 240 ? `${line.slice(0, 240)}...` : line
        matches.push(`${rel}:${String(i + 1)}: ${snippet}`)
        if (matches.length >= maxMatches) {
          truncated = true
          return
        }
      }
    }
  }

  async function walk(targetPath: string): Promise<void> {
    if (truncated) return
    const stat = await lstat(targetPath)
    if (stat.isSymbolicLink()) return
    if (stat.isFile()) {
      await scanFile(targetPath)
      return
    }
    if (!stat.isDirectory()) return
    const entries = await readdir(targetPath, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) return
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue
        await walk(join(targetPath, entry.name))
      } else if (entry.isFile()) {
        await scanFile(join(targetPath, entry.name))
      }
    }
  }

  await walk(startPath)
  if (matches.length === 0) {
    return `No matches for ${JSON.stringify(query)} (scanned ${String(filesScanned)} files)`
  }
  const suffix = truncated ? `\n... (truncated at ${String(maxMatches)} matches)` : ''
  return `Found ${String(matches.length)} match(es) across ${String(filesScanned)} scanned files:\n${matches.join('\n')}${suffix}`
}
