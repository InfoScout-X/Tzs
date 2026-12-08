/**
 * Unified coding-tool registry and executor bridging `@tzs/worker-runtime` tool surface
 * trimming with the 7 workspace-confined engineering tools.
 * @module @tzs/worker-runtime/tools/registry
 */

import type { WorkerPermissionPreset } from '../preset.ts'
import { dirname } from 'node:path'
import type { ToolReceipt } from '@tzs/contracts'
import type { LlmToolDefinition } from '@tzs/llm'
import { redactSecrets } from '@tzs/outbound-guard'
import {
  FS_TOOL_DEFINITIONS,
  runEditFileTool,
  runListDirTool,
  runReadFileTool,
  runSearchTextTool,
  runWriteFileTool,
} from './fs-tools.ts'
import { GIT_TOOL_DEFINITION, runGitStatusDiffTool } from './git-tool.ts'
import { WorkspaceGuard, WorkspacePathError } from './guard.ts'
import { SHELL_TOOL_DEFINITION, runShellCommandTool } from './shell-tool.ts'

/** Canonical names of all built-in coding engineering tools. */
export const CODING_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'search_text',
  'run_command',
  'git_status_diff',
] as const

/** One built-in coding tool name. */
export type CodingToolName = (typeof CODING_TOOL_NAMES)[number]

/** All built-in coding tool definitions in deterministic order. */
export const CODING_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  ...FS_TOOL_DEFINITIONS,
  SHELL_TOOL_DEFINITION,
  GIT_TOOL_DEFINITION,
]

/** Outcome returned by {@link CodingToolExecutor.execute}. Never leaks uncaught throws. */
export interface CodingToolExecutionResult {
  readonly ok: boolean
  readonly toolName: string
  readonly output: string
  readonly durationMs: number
  readonly error?: string
  readonly status: ToolReceipt['status']
  readonly errorCode?: string
  readonly policyId?: string
  readonly ruleId?: string
}

/** Options accepted by {@link CodingToolExecutor.execute}. */
export interface CodingToolExecuteOptions {
  readonly signal?: AbortSignal
  /** Physical allowlist produced by `buildWorkerToolSurface()`. */
  readonly allowedTools?: ReadonlySet<string>
  /** Tools requiring approval by an existing permission layer. Workers cannot approve them. */
  readonly approvalRequiredTools?: ReadonlySet<string>
  readonly onCommandOutput?: (stream: 'stdout' | 'stderr', text: string) => void
}

/** Options accepted by {@link CodingToolExecutor}. */
export interface CodingToolExecutorOptions {
  readonly extraToolchainDirs?: readonly string[]
  readonly permissionPreset?: WorkerPermissionPreset
  /** Permit a read-only lookup of spill locators bound to the current session. */
  readonly resolveSpillReadPath?: (locator: string) => Promise<string | undefined> | undefined
}

function parseToolArguments(rawArgs: string | Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (typeof rawArgs !== 'string') {
    return { ...rawArgs }
  }
  const trimmed = rawArgs.trim()
  if (trimmed.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`Invalid JSON tool arguments: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Tool arguments must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/**
 * Workspace-scoped executor for all built-in coding tools.
 */
export class CodingToolExecutor {
  readonly guard: WorkspaceGuard
  private readonly permissionPreset: WorkerPermissionPreset | undefined
  private readonly extraToolchainDirs: readonly string[] | undefined
  private readonly resolveSpillReadPath: CodingToolExecutorOptions['resolveSpillReadPath']

  constructor(workspaceRoot: string, options: CodingToolExecutorOptions = {}) {
    this.guard = new WorkspaceGuard(workspaceRoot)
    this.permissionPreset = options.permissionPreset
    this.extraToolchainDirs = options.extraToolchainDirs
    this.resolveSpillReadPath = options.resolveSpillReadPath
  }

  /**
   * Return the tool definitions permitted by `allowedToolNames` (if supplied).
   * @param allowedToolNames - trimmed tool surface from `buildWorkerToolSurface`.
   * @returns filtered {@link LlmToolDefinition} list.
   */
  definitions(allowedToolNames?: readonly string[]): readonly LlmToolDefinition[] {
    if (allowedToolNames === undefined) return CODING_TOOL_DEFINITIONS
    const allowSet = new Set(allowedToolNames)
    return CODING_TOOL_DEFINITIONS.filter((def) => allowSet.has(def.name))
  }

  /**
   * Reject out-of-scope filesystem arguments before any approval can be requested.
   * The actual tool still rechecks the path at execution time.
   */
  async preflightWorkspacePath(toolName: string, args: Readonly<Record<string, unknown>>): Promise<{
    readonly reason: string
    readonly info: { readonly name: string; readonly code: string }
  } | undefined> {
    const allowRoot = toolName === 'list_dir' || toolName === 'search_text'
    if (!allowRoot && toolName !== 'read_file' && toolName !== 'write_file' && toolName !== 'edit_file') return
    const path = typeof args['path'] === 'string' ? args['path'] : ''
    if (toolName === 'read_file') {
      try {
        if (await this.resolveSpillReadPath?.(path) !== undefined) return
      } catch (error) {
        // Preserve the local spill backend's fixed diagnostics only, never resolver-supplied paths.
        const notOwned = error instanceof Error && error.message === 'Spill is not owned by this session'
        const ownedUnavailable = error instanceof Error && error.message === 'Owned spill is unavailable'
        return {
          reason: notOwned ? 'Spill is not owned by this session'
            : ownedUnavailable ? 'Owned spill is unavailable' : 'Spill is unavailable',
          info: { name: 'SpillStore', code: notOwned ? 'spill/not-owned' : 'spill/unavailable' },
        }
      }
    }
    try {
      // Resolve the closest existing ancestor too, so missing children of a junction are checked.
      await this.guard.resolvePath(path, { mustExist: false, allowRoot })
    } catch {
      return { reason: 'File tool path is not permitted in this workspace',
        info: { name: 'WorkspaceGuard', code: 'workspace-file/outside-workspace' } }
    }
  }

  /**
   * Execute one tool call safely inside the workspace boundary.
   * @param toolName - requested tool name.
   * @param rawArgs - JSON string or object arguments emitted by the LLM.
   * @param options - abort signal, allowed surface enforcement, and streaming callback.
   * @returns structured execution result with secret-redacted output.
   */
  async execute(
    toolName: string,
    rawArgs: string | Readonly<Record<string, unknown>>,
    options: CodingToolExecuteOptions = {},
  ): Promise<CodingToolExecutionResult> {
    const startedAt = Date.now()
    if (options.signal?.aborted === true) {
      return { ok: false, toolName, output: 'Tool cancelled', durationMs: 0, status: 'cancelled', errorCode: 'TOOL_CANCELLED' }
    }

    if (options.allowedTools !== undefined && !options.allowedTools.has(toolName)) {
      const msg = `Tool "${toolName}" is not permitted on this worker tool surface`
      return {
        ok: false,
        toolName,
        output: `Error: ${msg}`,
        durationMs: 0,
        error: msg,
        status: 'denied',
        errorCode: 'TOOL_SURFACE_DENIED',
        policyId: 'worker-tool-surface',
        ruleId: 'allowed-tools',
      }
    }

    const readOnlyDenied = this.permissionPreset === 'read-only'
      && toolName !== 'read_file' && toolName !== 'list_dir' && toolName !== 'search_text'
    // A CWD check does not confine shell commands or Git's repository-configured helpers.
    const approvalRequired = options.approvalRequiredTools?.has(toolName) === true
      || (this.permissionPreset === 'workspace-write' && (toolName === 'run_command' || toolName === 'git_status_diff'))
    if (readOnlyDenied || approvalRequired) {
      const error = readOnlyDenied
        ? 'SuperAgent read-only allows only built-in file inspection.'
        : 'This tool requires approval, which is unavailable for unattended SuperAgent workers.'
      return {
        ok: false, toolName, output: `Error: ${error}`, durationMs: 0, error, status: 'denied',
        errorCode: readOnlyDenied ? 'WORKER_READ_ONLY' : 'WORKER_APPROVAL_REQUIRED',
        policyId: readOnlyDenied ? 'worker-permission-preset' : 'worker-approval',
        ruleId: readOnlyDenied ? 'read-only' : 'approval-required',
      }
    }

    try {
      const args = parseToolArguments(rawArgs)
      switch (toolName) {
        case 'read_file': {
          const path = typeof args['path'] === 'string' ? await this.resolveSpillReadPath?.(args['path']) : undefined
          const output = redactSecrets(await (path === undefined
            ? runReadFileTool(this.guard, args)
            : runReadFileTool(new WorkspaceGuard(dirname(path)), { ...args, path })))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        case 'write_file': {
          const output = redactSecrets(await runWriteFileTool(this.guard, args))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        case 'edit_file': {
          const output = redactSecrets(await runEditFileTool(this.guard, args))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        case 'list_dir': {
          const output = redactSecrets(await runListDirTool(this.guard, args))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        case 'search_text': {
          const output = redactSecrets(await runSearchTextTool(this.guard, args))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        case 'run_command': {
          const outcome = await runShellCommandTool(this.guard, args, {
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(this.extraToolchainDirs === undefined ? {} : { extraToolchainDirs: this.extraToolchainDirs }),
            ...(options.onCommandOutput === undefined ? {} : { onOutputChunk: options.onCommandOutput }),
          })
          return {
            ok: outcome.ok,
            toolName,
            output: outcome.output,
            durationMs: Date.now() - startedAt,
            status: outcome.ok ? 'succeeded' : outcome.result.aborted ? 'cancelled' : 'failed',
            ...(outcome.ok ? {} : {
              error: `Command exited with status ${String(outcome.result.exitCode ?? -1)}`,
              errorCode: outcome.result.aborted ? 'TOOL_CANCELLED' : outcome.result.timedOut ? 'TOOL_TIMEOUT' : 'TOOL_COMMAND_FAILED',
            }),
          }
        }
        case 'git_status_diff': {
          const output = redactSecrets(await runGitStatusDiffTool(this.guard, args))
          return { ok: true, toolName, output, durationMs: Date.now() - startedAt, status: 'succeeded' }
        }
        default: {
          const msg = `Unknown coding tool "${toolName}"`
          return {
            ok: false,
            toolName,
            output: `Error: ${msg}`,
            durationMs: Date.now() - startedAt,
            error: msg,
            status: 'unknown',
            errorCode: 'TOOL_UNKNOWN',
          }
        }
      }
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error))
      return {
        ok: false,
        toolName,
        output: `Error: ${detail}`,
        durationMs: Date.now() - startedAt,
        error: detail,
        ...(error instanceof WorkspacePathError && error.ruleId !== undefined
          ? { status: 'denied', errorCode: 'SANDBOX_PATH_DENIED', policyId: 'workspace-fs', ruleId: error.ruleId }
          : { status: 'failed', errorCode: error instanceof WorkspacePathError && error.missing ? 'TOOL_PATH_MISSING' : 'TOOL_EXECUTION_FAILED' }),
      }
    }
  }
}
