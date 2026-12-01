/**
 * Workspace-confined shell command runner (`run_command`) for builds, tests, and linters
 * (e.g. `mvn test`, `gradle build`, `npm run build`, `java -version`).
 *
 * Enforces workspace CWD containment, secret-stripped child environment with local toolchain
 * PATH enrichment, bounded head+tail output capture with outbound secret redaction, and
 * full process-tree termination on timeout or AbortSignal cancellation.
 * @module @tzs/worker-runtime/tools/shell-tool
 */

import { execFile, spawn } from 'node:child_process'
import type { LlmToolDefinition } from '@tzs/llm'
import { redactSecrets } from '@tzs/outbound-guard'
import { WorkspaceGuard, buildSanitizedChildEnv } from './guard.ts'

/** Default command timeout in milliseconds (2 minutes). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Hard upper cap for command timeout in milliseconds (10 minutes). */
export const MAX_COMMAND_TIMEOUT_MS = 600_000

/** Maximum captured bytes per output stream before head+tail truncation. */
export const MAX_COMMAND_OUTPUT_BYTES = 32_768

/** Result returned by {@link executeWorkspaceCommand}. */
export interface WorkspaceCommandResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

/** Tool definition for `run_command`. */
export const SHELL_TOOL_DEFINITION: LlmToolDefinition = {
  name: 'run_command',
  description: 'Run a shell command inside the workspace (for example mvn test, gradle build, npm run build, git status). Enforces timeout, output size cap, and full process-tree cleanup.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command string to execute.' },
      cwd: { type: 'string', description: 'Optional relative working directory inside the workspace.' },
      timeoutMs: {
        type: 'integer',
        minimum: 100,
        maximum: MAX_COMMAND_TIMEOUT_MS,
        description: `Timeout in milliseconds (default ${String(DEFAULT_COMMAND_TIMEOUT_MS)}, max ${String(MAX_COMMAND_TIMEOUT_MS)}).`,
      },
    },
    required: ['command'],
    additionalProperties: false,
  },
}

/** Kill a child process and its entire descendant tree on Windows or POSIX. */
export function killProcessTree(pid: number | undefined): Promise<void> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve()
  }
  if (process.platform === 'win32') {
    return new Promise((resolveKill) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
        resolveKill()
      })
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Process already exited.
    }
  }
  return Promise.resolve()
}

class BoundedStreamCollector {
  private readonly headChunks: Buffer[] = []
  private headBytes = 0
  private readonly tailChunks: Buffer[] = []
  private tailBytes = 0
  private truncatedFlag = false
  private readonly halfLimit: number

  constructor(maxBytes: number) {
    this.halfLimit = Math.max(512, Math.floor(maxBytes / 2))
  }

  push(chunk: Buffer): void {
    if (!this.truncatedFlag && this.headBytes + chunk.length <= this.halfLimit) {
      this.headChunks.push(chunk)
      this.headBytes += chunk.length
      return
    }
    if (!this.truncatedFlag) {
      const remaining = this.halfLimit - this.headBytes
      if (remaining > 0) {
        this.headChunks.push(chunk.subarray(0, remaining))
        this.headBytes += remaining
        const overflow = chunk.subarray(remaining)
        this.truncatedFlag = true
        this.appendTail(overflow)
        return
      }
      this.truncatedFlag = true
    }
    this.appendTail(chunk)
  }

  private appendTail(chunk: Buffer): void {
    this.tailChunks.push(chunk)
    this.tailBytes += chunk.length
    while (this.tailBytes > this.halfLimit && this.tailChunks.length > 1) {
      const removed = this.tailChunks.shift()
      if (removed !== undefined) this.tailBytes -= removed.length
    }
    if (this.tailBytes > this.halfLimit && this.tailChunks.length === 1) {
      const single = this.tailChunks[0]
      if (single !== undefined) {
        this.tailChunks[0] = single.subarray(single.length - this.halfLimit)
        this.tailBytes = this.tailChunks[0].length
      }
    }
  }

  get truncated(): boolean {
    return this.truncatedFlag
  }

  toString(): string {
    const head = Buffer.concat(this.headChunks).toString('utf8')
    if (!this.truncatedFlag) return head
    const tail = Buffer.concat(this.tailChunks).toString('utf8')
    return `${head}\n... [output truncated] ...\n${tail}`
  }
}

/** Options for {@link executeWorkspaceCommand}. */
export interface ExecuteWorkspaceCommandOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly maxOutputBytes?: number
  readonly extraToolchainDirs?: readonly string[]
  readonly onOutputChunk?: (stream: 'stdout' | 'stderr', text: string) => void
}

/**
 * Execute a shell command confined to `guard`'s workspace root.
 * @param guard - workspace containment guard.
 * @param command - shell command string.
 * @param options - working directory, timeout, abort signal, and streaming callback.
 * @returns structured command outcome with secret-redacted stdout/stderr.
 */
export async function executeWorkspaceCommand(
  guard: WorkspaceGuard,
  command: string,
  options: ExecuteWorkspaceCommandOptions = {},
): Promise<WorkspaceCommandResult> {
  const trimmedCmd = command.trim()
  if (trimmedCmd.length === 0) {
    throw new Error('Argument "command" must not be empty')
  }
  const cwd = await guard.resolvePath(options.cwd ?? '', { mustExist: true, allowRoot: true })
  const timeoutMs = Math.min(
    MAX_COMMAND_TIMEOUT_MS,
    Math.max(100, options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
  )
  const maxBytes = options.maxOutputBytes ?? MAX_COMMAND_OUTPUT_BYTES

  if (options.signal?.aborted) {
    return {
      exitCode: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: '',
      stderr: 'Command aborted before start',
      truncated: false,
    }
  }

  const env = buildSanitizedChildEnv({
    ...(options.extraToolchainDirs === undefined ? {} : { extraToolchainDirs: options.extraToolchainDirs }),
  })
  const startedAt = Date.now()
  const stdoutCollector = new BoundedStreamCollector(maxBytes)
  const stderrCollector = new BoundedStreamCollector(maxBytes)

  return await new Promise<WorkspaceCommandResult>((resolveResult) => {
    const child = spawn(trimmedCmd, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let timedOut = false
    let aborted = false
    let settled = false

    const finalize = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolveResult({
        exitCode,
        timedOut,
        aborted,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout: redactSecrets(stdoutCollector.toString()),
        stderr: redactSecrets(stderrCollector.toString()),
        truncated: stdoutCollector.truncated || stderrCollector.truncated,
      })
    }

    const terminate = (): void => {
      void killProcessTree(child.pid)
    }

    const onAbort = (): void => {
      aborted = true
      terminate()
    }

    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    timer.unref?.()

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutCollector.push(chunk)
      if (options.onOutputChunk !== undefined) {
        options.onOutputChunk('stdout', redactSecrets(chunk.toString('utf8')))
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCollector.push(chunk)
      if (options.onOutputChunk !== undefined) {
        options.onOutputChunk('stderr', redactSecrets(chunk.toString('utf8')))
      }
    })

    child.on('error', (error) => {
      stderrCollector.push(Buffer.from(error.message, 'utf8'))
      finalize(null)
    })
    child.on('close', (code) => {
      finalize(code)
    })
  })
}

/** Run the `run_command` tool and format a compact text response for the LLM. */
export async function runShellCommandTool(
  guard: WorkspaceGuard,
  args: Readonly<Record<string, unknown>>,
  options: {
    readonly signal?: AbortSignal
    readonly extraToolchainDirs?: readonly string[]
    readonly onOutputChunk?: (stream: 'stdout' | 'stderr', text: string) => void
  } = {},
): Promise<{ readonly ok: boolean; readonly output: string; readonly result: WorkspaceCommandResult }> {
  const command = args['command']
  if (typeof command !== 'string') {
    throw new Error('Argument "command" must be a string')
  }
  const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined
  const rawTimeout = args['timeoutMs']
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) ? rawTimeout : undefined

  const result = await executeWorkspaceCommand(guard, command, {
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.extraToolchainDirs === undefined ? {} : { extraToolchainDirs: options.extraToolchainDirs }),
    ...(options.onOutputChunk === undefined ? {} : { onOutputChunk: options.onOutputChunk }),
  })

  const statusLine = result.aborted
    ? 'Status: aborted'
    : result.timedOut
      ? `Status: timed out after ${String(result.durationMs)}ms`
      : `Exit code: ${String(result.exitCode ?? -1)} (${String(result.durationMs)}ms)`

  const sections: string[] = [statusLine]
  if (result.stdout.trim().length > 0) {
    sections.push(`--- stdout ---\n${result.stdout.trimEnd()}`)
  }
  if (result.stderr.trim().length > 0) {
    sections.push(`--- stderr ---\n${result.stderr.trimEnd()}`)
  }
  if (result.stdout.trim().length === 0 && result.stderr.trim().length === 0) {
    sections.push('(no output)')
  }

  const ok = !result.timedOut && !result.aborted && result.exitCode === 0
  return { ok, output: sections.join('\n'), result }
}
