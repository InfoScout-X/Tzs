/**
 * `§8.13` Host↔Shell IPC and the `§11.6` desktop residency policy.
 * @module @tzs/desktop-ipc
 */

export {
  IpcProtocolError,
  MAX_RESTARTS,
  SHUTDOWN_TIMEOUT_MS,
  STARTUP_TIMEOUT_MS,
  isLoopbackOrigin,
  parseHostMessage,
  parseShellMessage,
  type HostToShell,
  type ShellToHost,
} from './protocol.ts'
export {
  mayRestart,
  residencyOnWindowClose,
  restartDelayMs,
  type Residency,
  type ResidencyFacts,
  type RestartBudget,
} from './residency.ts'
export {
  HostSpeaker,
  SECRET_FLAG,
  launchSecretArgument,
  readLaunchSecret,
  type HostSpeakChannel,
  type HostSpeakerHooks,
  type HostSpeakerOptions,
} from './host.ts'
export {
  HostSupervisor,
  type HostChannel,
  type HostReady,
  type SupervisorHooks,
  type SupervisorOptions,
  type SupervisorState,
  type TimerApi,
} from './supervisor.ts'
