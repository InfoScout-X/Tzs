/**
 * Public surface of `@tzs/worker-runtime`: worker tool surface trimming, cross-platform
 * process-tree CPU stall detection, concurrent background resource reaping, and `WorkerRuntime`.
 * @module @tzs/worker-runtime
 */

export {
  WORKER_FORBIDDEN_TOOLS,
  buildWorkerToolSurface,
  isWorkerToolForbidden,
  type WorkerForbiddenTool,
  type WorkerToolSurfaceOptions,
  type WorkerToolSurfaceResult,
} from './preset.ts'

export {
  DEFAULT_CPU_SAMPLE_INTERVAL_MS,
  DEFAULT_MIN_CPU_DELTA_MS,
  DEFAULT_SAMPLER_TIMEOUT_MS,
  DEFAULT_SILENCE_THRESHOLD_MS,
  ProcessStallDetector,
  buildTreeCpuSampleFromWindows,
  evaluateCpuDelta,
  parseCpuTimeMs,
  parseProcStatCpuMs,
  parseWindowsProcessSamples,
  sampleProcessTreeCpu,
  type CpuDeltaEvaluation,
  type EvaluateCpuDeltaOptions,
  type MonitoredWorkerProcess,
  type ProcessInspectionResult,
  type ProcessStallDetectorOptions,
  type SampleProcessTreeOptions,
  type TreeCpuSample,
  type TreeMember,
  type WindowsProcessEntry,
} from './process-monitor.ts'

export {
  filetimeBufferToTicks,
  filetimeTicksToMs,
  filetimeToIsoUtc,
  readWin32ProcessTimes,
  sampleWindowsProcessTreeKoffi,
  type Win32KoffiTreeSampleResult,
  type Win32ProcessTimesSample,
} from './win32-process-times.ts'

export {
  BACKGROUND_STOP_TIMEOUT_MS,
  STOP_WINDOW_MS,
  listResiduals,
  persistResiduals,
  stopBackground,
  type BackgroundArm,
  type BackgroundArmError,
  type BackgroundResourcePort,
  type BackgroundWatchdogContext,
  type StopBackgroundOptions,
  type StopBackgroundResult,
} from './background.ts'

export {
  WorkerCapacityError,
  WorkerRuntime,
  defaultWorkerCommandFactory,
  type CommandFactory,
  type LaunchTurnContext,
  type RecoveryOutcome,
  type SteerContext,
  type SteerReceipt,
  type WorkerCommandAction,
  type WorkerCommandRequest,
  type WorkerInputItem,
  type WorkerRuntimeOptions,
  type WorkerSessionAdapter,
  type WorkerStatusContext,
  type WorkerTurnResult,
} from './runtime.ts'

export {
  WorkerProcessRegistry,
  type WorkerProcessAttachment,
  type WorkerProcessCandidate,
  type WorkerProcessMode,
} from './worker-process-registry.ts'

export {
  WatchdogScanner,
  type WatchdogAssignmentClass,
  type WatchdogAssignmentObservation,
  type WatchdogScannerOptions,
  type WatchdogScannerPort,
  type WatchdogScanReportWithObservations,
  type WorkerStallProbe,
} from './watchdog-scanner.ts'

export {
  WorkerInterventionExecutor,
  type WorkerControlPort,
  type WorkerInterventionExecutorOptions,
} from './intervention-executor.ts'

export {
  AGENT_RUNS_SCHEMA_VERSION,
  AGENT_RUN_EVENT_KINDS,
  AgentRunStore,
  type AgentRunEvent,
  type AgentRunEventKind,
  type AgentRunEventListener,
  type AppendAgentRunEventInput,
  type DefaultLlmConfig,
  type SetTicketExecutionConfigInput,
  type TicketExecutionConfig,
  type WorkspaceEntry,
} from './run-store.ts'

export {
  SYSTEM_FALLBACK_MODEL,
  bindSuperAgentTicketModel,
  type BindSuperAgentTicketModelInput,
  type BindSuperAgentTicketModelResult,
  type ModelBindingSource,
  type ModelSelection,
  type SuperAgentModelDefault,
  type TicketModelBindingStore,
  type TicketModelBindingView,
  type TicketModelSnapshot,
} from './model-binding.ts'

export {
  CodingAgentSessionAdapter,
  resolveExactModel,
  resolvePreferredModel,
  type CodingAgentLlmPort,
  type CodingAgentSessionAdapterOptions,
  type ResolvedLlmSelection,
} from './coding-agent.ts'

export {
  DEFAULT_DIRECT_CHAT_MAX_STEPS,
  DEFAULT_WORKER_MAX_STEPS,
  ReactLoopWorkerAdapter,
  type ReactLoopWorkerAdapterOptions,
} from './react-loop-adapter.ts'

export {
  CODING_TOOL_DEFINITIONS,
  CODING_TOOL_NAMES,
  CodingToolExecutor,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_WINDOWS_TOOLCHAIN_DIRS,
  FS_TOOL_DEFINITIONS,
  GIT_TOOL_DEFINITION,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_COMMAND_TIMEOUT_MS,
  SHELL_TOOL_DEFINITION,
  WorkspaceGuard,
  WorkspacePathError,
  buildSanitizedChildEnv,
  detectLocalToolchainPaths,
  executeWorkspaceCommand,
  inspectWorkspaceGit,
  killProcessTree,
  runEditFileTool,
  runGitStatusDiffTool,
  runListDirTool,
  runReadFileTool,
  runSearchTextTool,
  runShellCommandTool,
  runWriteFileTool,
  type CodingToolExecuteOptions,
  type CodingToolExecutionResult,
  type CodingToolExecutorOptions,
  type CodingToolName,
  type ExecuteWorkspaceCommandOptions,
  type ResolveWorkspacePathOptions,
  type SanitizedChildEnvOptions,
  type WorkspaceCommandResult,
  type WorkspaceGitSnapshot,
} from './tools/index.ts'
