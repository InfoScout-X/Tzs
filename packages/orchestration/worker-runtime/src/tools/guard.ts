/**
 * Workspace filesystem sandbox guard and sanitized local toolchain environment builder.
 *
 * Enforces strict path containment within a designated workspace root (defending against
 * `..` traversal, prefix collision, Windows reserved device names, and symlink escapes)
 * and builds child-process environments that strip host secrets while appending operator-supplied
 * developer toolchains (Java/Maven/Gradle/Node/Git) to `PATH`.
 * @module @tzs/worker-runtime/tools/guard
 */

import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { TzsError } from '@tzs/error'

/** Error thrown when a tool path escapes or violates the configured workspace boundary. */
export class WorkspacePathError extends TzsError {
  override readonly code: 'workspace-path-denied'

  constructor(
    message: string,
    readonly ruleId?: string,
    readonly missing = false,
  ) {
    super(message, 'workspace-path-denied')
    this.name = 'WorkspacePathError'
    this.code = 'workspace-path-denied'
  }
}

const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu

const SENSITIVE_ENV_KEY_RE = /(?:^TZS_(?:SECRET|TOKEN)|(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|API_KEY|COOKIE|CREDENTIAL|AUTH_HEADER)$)/iu

/**
 * Well-known local toolchain bin directories probed on Windows when absent from PATH.
 * Empty by default: nothing outside the operator's own PATH is scanned unless the caller
 * passes candidates explicitly (see {@link detectLocalToolchainPaths}).
 */
export const DEFAULT_WINDOWS_TOOLCHAIN_DIRS: readonly string[] = []

function normalizeForComparison(filePath: string): string {
  const normalized = normalize(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeForComparison(rootPath)
  const normCandidate = normalizeForComparison(candidatePath)
  if (normCandidate === normRoot) return true
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate.startsWith(prefix)
}

function assertSafeSegments(rawPath: string): void {
  if (rawPath.includes('\0')) {
    throw new WorkspacePathError('Path must not contain NUL bytes', 'safe-path-segments')
  }
  const segments = rawPath.split(/[/\\]+/u).filter((s) => s.length > 0)
  for (const segment of segments) {
    if (process.platform === 'win32' && WINDOWS_RESERVED_BASENAME_RE.test(segment)) {
      throw new WorkspacePathError(`Path segment ${JSON.stringify(segment)} is a reserved Windows device name`, 'safe-path-segments')
    }
  }
}

async function resolveExistingAncestorRealpath(targetPath: string): Promise<{
  readonly existingReal: string
  readonly remainder: string
}> {
  let cursor = targetPath
  const trailing: string[] = []
  for (;;) {
    try {
      const existingReal = await realpath(cursor)
      return {
        existingReal,
        remainder: trailing.length === 0 ? '' : trailing.reverse().join(sep),
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        throw error
      }
      const parent = dirname(cursor)
      if (parent === cursor) {
        throw new WorkspacePathError(`Cannot resolve ancestor directory for ${targetPath}`)
      }
      trailing.push(cursor.slice(parent.length).replace(/^[/\\]+/u, ''))
      cursor = parent
    }
  }
}

/** Options accepted by {@link WorkspaceGuard.resolvePath}. */
export interface ResolveWorkspacePathOptions {
  /** Require the target path to already exist on disk. */
  readonly mustExist?: boolean
  /** Allow resolving to the workspace root directory itself (defaults to `true`). */
  readonly allowRoot?: boolean
}

/**
 * Enforces strict filesystem containment inside a single project workspace root.
 */
export class WorkspaceGuard {
  readonly root: string
  private resolvedRoot: string | undefined

  constructor(workspaceRoot: string) {
    const trimmed = workspaceRoot.trim()
    if (trimmed.length === 0) {
      throw new WorkspacePathError('Workspace root must be a non-empty path')
    }
    this.root = resolve(trimmed)
  }

  /** Verify the workspace root exists as a directory and cache its canonical realpath. */
  async ensureRoot(): Promise<string> {
    if (this.resolvedRoot !== undefined) return this.resolvedRoot
    let stat
    try {
      stat = await lstat(this.root)
    } catch {
      throw new WorkspacePathError(`Workspace root does not exist: ${this.root}`)
    }
    const real = await realpath(this.root)
    const realStat = stat.isSymbolicLink() ? await lstat(real) : stat
    if (!realStat.isDirectory()) {
      throw new WorkspacePathError(`Workspace root is not a directory: ${this.root}`)
    }
    this.resolvedRoot = real
    return real
  }

  /**
   * Resolve a relative or workspace-contained absolute path, verifying both lexical and
   * symlink-resolved containment inside the workspace root.
   * @param inputPath - relative path (e.g. `src/Main.java`) or absolute path inside root.
   * @param options - existence and root-path constraints.
   * @returns canonical absolute path inside the workspace.
   */
  async resolvePath(inputPath: string, options: ResolveWorkspacePathOptions = {}): Promise<string> {
    const rootReal = await this.ensureRoot()
    const trimmed = inputPath.trim()
    if (trimmed.length === 0) {
      if (options.allowRoot === false) {
        throw new WorkspacePathError('Path must not be empty')
      }
      return rootReal
    }
    assertSafeSegments(trimmed)

    const lexicalTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed)
    if (!isWithinRoot(rootReal, lexicalTarget)) {
      throw new WorkspacePathError(`Path escapes workspace root: ${inputPath}`, 'workspace-containment')
    }

    if (options.mustExist === true) {
      let realTarget: string
      try {
        realTarget = await realpath(lexicalTarget)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT') {
          throw new WorkspacePathError(`Path does not exist in workspace: ${inputPath}`, undefined, true)
        }
        throw error
      }
      if (!isWithinRoot(rootReal, realTarget)) {
        throw new WorkspacePathError(`Symlink target escapes workspace root: ${inputPath}`, 'workspace-containment')
      }
      if (options.allowRoot === false && normalizeForComparison(realTarget) === normalizeForComparison(rootReal)) {
        throw new WorkspacePathError('Operation cannot target the workspace root itself', 'disallow-workspace-root')
      }
      return realTarget
    }

    const { existingReal, remainder } = await resolveExistingAncestorRealpath(lexicalTarget)
    if (!isWithinRoot(rootReal, existingReal)) {
      throw new WorkspacePathError(`Symlink ancestor escapes workspace root: ${inputPath}`, 'workspace-containment')
    }
    const finalPath = remainder.length === 0 ? existingReal : resolve(existingReal, remainder)
    if (!isWithinRoot(rootReal, finalPath)) {
      throw new WorkspacePathError(`Resolved path escapes workspace root: ${inputPath}`, 'workspace-containment')
    }
    if (options.allowRoot === false && normalizeForComparison(finalPath) === normalizeForComparison(rootReal)) {
      throw new WorkspacePathError('Operation cannot target the workspace root itself', 'disallow-workspace-root')
    }
    return finalPath
  }

  /** Format an absolute workspace path as a POSIX-style relative path for tool outputs. */
  async toRelative(absPath: string): Promise<string> {
    const rootReal = await this.ensureRoot()
    const rel = relative(rootReal, absPath).replaceAll('\\', '/')
    return rel.length === 0 ? '.' : rel
  }
}

/**
 * Discover existing local toolchain directories (Java, Maven, Gradle, Node, Git) that
 * can be appended to child-process `PATH` without overriding already-configured entries.
 * Only the candidates the caller passes are probed: no directory is assumed by default.
 * @param extraCandidates - optional additional directories to probe.
 * @returns list of existing directory paths.
 */
export function detectLocalToolchainPaths(extraCandidates: readonly string[] = []): string[] {
  const candidates = extraCandidates
  const found: string[] = []
  const seen = new Set<string>()
  for (const dir of candidates) {
    const key = normalizeForComparison(dir)
    if (seen.has(key)) continue
    seen.add(key)
    if (existsSync(dir)) {
      found.push(dir)
    }
  }
  return found
}

/** Options for {@link buildSanitizedChildEnv}. */
export interface SanitizedChildEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly extraToolchainDirs?: readonly string[]
}

/**
 * Build a child-process environment that strips host secrets (tokens, API keys, passwords)
 * while preserving developer build tools and UTF-8 encoding for Java/Maven/Gradle runs.
 * @param options - optional base environment, extra variables, and toolchain directories.
 * @returns sanitized environment record ready for `child_process.spawn`.
 */
export function buildSanitizedChildEnv(
  options: SanitizedChildEnvOptions = {},
): Record<string, string> {
  const source = options.baseEnv ?? process.env
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue
    env[key] = value
  }

  // Merge discovered toolchain paths at the tail of PATH so explicit user PATH always wins.
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const existingEntries = (env[pathKey] ?? '').split(delimiter).filter((entry) => entry.length > 0)
  const existingSet = new Set(existingEntries.map((entry) => normalizeForComparison(entry)))
  const toolchainDirs = detectLocalToolchainPaths(options.extraToolchainDirs)
  for (const dir of toolchainDirs) {
    if (!existingSet.has(normalizeForComparison(dir))) {
      existingEntries.push(dir)
      existingSet.add(normalizeForComparison(dir))
    }
  }
  env[pathKey] = existingEntries.join(delimiter)

  // Force UTF-8 for Java/Maven/Gradle child processes on Windows to avoid GBK mojibake.
  const javaToolOpts = env['JAVA_TOOL_OPTIONS'] ?? ''
  if (!javaToolOpts.includes('-Dfile.encoding=')) {
    env['JAVA_TOOL_OPTIONS'] = javaToolOpts.length === 0
      ? '-Dfile.encoding=UTF-8'
      : `${javaToolOpts} -Dfile.encoding=UTF-8`
  }
  env['NO_COLOR'] = '1'
  env['CI'] = 'true'

  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      env[key] = value
    }
  }
  return env
}
