/**
 * Read-only Git inspection tool (`git_status_diff`) for workspace review and diff snapshots.
 *
 * Uses `execFile('git', ...)` without shell interpolation to eliminate command injection,
 * enforces workspace path confinement, redacts secrets, and gracefully handles non-git directories.
 * @module @tzs/worker-runtime/tools/git-tool
 */

import { execFile } from 'node:child_process'
import type { LlmToolDefinition } from '@tzs/llm'
import { redactSecrets } from '@tzs/outbound-guard'
import { WorkspaceGuard, buildSanitizedChildEnv } from './guard.ts'

const DEFAULT_GIT_DIFF_MAX_BYTES = 32_768
const GIT_TIMEOUT_MS = 15_000

/** Structured result returned by {@link inspectWorkspaceGit}. */
export interface WorkspaceGitSnapshot {
  readonly isGitRepo: boolean
  readonly status: string
  readonly diff: string
  readonly truncated: boolean
}

/** Tool definition for `git_status_diff`. */
export const GIT_TOOL_DEFINITION: LlmToolDefinition = {
  name: 'git_status_diff',
  description: 'Inspect git status and unified diff inside the workspace (read-only).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Optional relative path inside the workspace to scope the diff.' },
      staged: { type: 'boolean', description: 'Inspect staged (--cached) diff instead of unstaged working tree diff.' },
      maxBytes: { type: 'integer', minimum: 1024, maximum: 131_072, description: 'Maximum diff bytes returned (default 32768).' },
    },
    additionalProperties: false,
  },
}

function runGit(
  cwd: string,
  gitArgs: readonly string[],
  env: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveGit) => {
    execFile(
      'git',
      [...gitArgs],
      {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolveGit({
          ok: error === null,
          stdout: typeof stdout === 'string' ? stdout : String(stdout),
          stderr: typeof stderr === 'string' ? stderr : String(stderr),
        })
      },
    )
  })
}

/**
 * Capture a read-only `git status` + `git diff` snapshot of `guard`'s workspace.
 * @param guard - workspace containment guard.
 * @param options - optional relative path scope, staged flag, and byte cap.
 * @returns structured git status/diff snapshot.
 */
export async function inspectWorkspaceGit(
  guard: WorkspaceGuard,
  options: {
    readonly path?: string
    readonly staged?: boolean
    readonly maxBytes?: number
  } = {},
): Promise<WorkspaceGitSnapshot> {
  const root = await guard.ensureRoot()
  const env = buildSanitizedChildEnv()

  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree'], env)
  if (!probe.ok || probe.stdout.trim() !== 'true') {
    return {
      isGitRepo: false,
      status: '',
      diff: '',
      truncated: false,
    }
  }

  let scopedRel: string | undefined
  if (options.path !== undefined && options.path.trim().length > 0) {
    const absTarget = await guard.resolvePath(options.path, { mustExist: false, allowRoot: true })
    const rel = await guard.toRelative(absTarget)
    scopedRel = rel === '.' ? undefined : rel
  }

  const statusArgs = scopedRel === undefined
    ? ['status', '--short', '--branch']
    : ['status', '--short', '--branch', '--', scopedRel]
  const diffArgs = ['diff', '--no-color']
  if (options.staged === true) diffArgs.push('--cached')
  if (scopedRel !== undefined) diffArgs.push('--', scopedRel)

  const [statusRes, diffRes] = await Promise.all([
    runGit(root, statusArgs, env),
    runGit(root, diffArgs, env),
  ])

  const maxBytes = Math.min(131_072, Math.max(1_024, options.maxBytes ?? DEFAULT_GIT_DIFF_MAX_BYTES))
  const rawDiff = redactSecrets(diffRes.stdout)
  const truncated = Buffer.byteLength(rawDiff, 'utf8') > maxBytes
  const diff = truncated ? `${rawDiff.slice(0, maxBytes)}\n... [diff truncated]` : rawDiff

  return {
    isGitRepo: true,
    status: redactSecrets(statusRes.stdout.trimEnd()),
    diff: diff.trimEnd(),
    truncated,
  }
}

/** Execute `git_status_diff` tool and return a compact textual summary. */
export async function runGitStatusDiffTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const pathArg = typeof args['path'] === 'string' ? args['path'] : undefined
  const staged = args['staged'] === true
  const rawMax = args['maxBytes']
  const maxBytes = typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : undefined

  const snapshot = await inspectWorkspaceGit(guard, {
    ...(pathArg === undefined ? {} : { path: pathArg }),
    staged,
    ...(maxBytes === undefined ? {} : { maxBytes }),
  })

  if (!snapshot.isGitRepo) {
    return 'Workspace is not a git repository.'
  }

  const parts: string[] = [
    '--- git status ---',
    snapshot.status.length > 0 ? snapshot.status : '(clean)',
  ]
  if (snapshot.diff.length > 0) {
    parts.push('--- git diff ---', snapshot.diff)
  } else {
    parts.push('--- git diff ---', '(no diff)')
  }
  return parts.join('\n')
}
