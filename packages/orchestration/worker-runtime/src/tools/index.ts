/**
 * Built-in workspace-confined coding engineering tools for `@tzs/worker-runtime`.
 * @module @tzs/worker-runtime/tools
 */

export {
  DEFAULT_WINDOWS_TOOLCHAIN_DIRS,
  WorkspaceGuard,
  WorkspacePathError,
  buildSanitizedChildEnv,
  detectLocalToolchainPaths,
  type ResolveWorkspacePathOptions,
  type SanitizedChildEnvOptions,
} from './guard.ts'

export {
  FS_TOOL_DEFINITIONS,
  runEditFileTool,
  runListDirTool,
  runReadFileTool,
  runSearchTextTool,
  runWriteFileTool,
} from './fs-tools.ts'

export {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_COMMAND_TIMEOUT_MS,
  SHELL_TOOL_DEFINITION,
  executeWorkspaceCommand,
  killProcessTree,
  runShellCommandTool,
  type ExecuteWorkspaceCommandOptions,
  type WorkspaceCommandResult,
} from './shell-tool.ts'

export {
  GIT_TOOL_DEFINITION,
  inspectWorkspaceGit,
  runGitStatusDiffTool,
  type WorkspaceGitSnapshot,
} from './git-tool.ts'

export {
  CODING_TOOL_DEFINITIONS,
  CODING_TOOL_NAMES,
  CodingToolExecutor,
  type CodingToolExecuteOptions,
  type CodingToolExecutionResult,
  type CodingToolExecutorOptions,
  type CodingToolName,
} from './registry.ts'
