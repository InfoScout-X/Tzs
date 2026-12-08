#!/usr/bin/env node
/**
 * Standalone Tzs desktop Host process (`§2.1 #4`, `§8.13`, `§11.3`).
 *
 * Opens the AME memory store, wires `§8.9` memory search and `§8.10` plugin installation
 * preflight, binds the loopback management HTTP API via `startHost` (`@tzs/api`), conducts the
 * `§8.13` Shell IPC secret handshake, and shuts down strictly in `§8.13` order on Shell
 * `'shutdown'` IPC message, `SIGTERM`, or `SIGINT`.
 * @module @tzs/desktop-host
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  AmeMemoryStore,
  createConsolidateEffectHandler,
  createMemorySearchHandler,
} from '@tzs/ame-memory'
import { startHost, type NonApiFallbackHandler, type RunningHost, type TaskRuntimePort } from '@tzs/api'
import { initProfile } from '@tzs/app-boot'
import {
  BundleInstaller,
  PluginInstaller,
  assertCompatible,
  buildCompatCandidate,
  createPluginInstallHandler,
  type ModEntry,
  type ModRegistrar,
} from '@tzs/compat'
import { ApiError, type OsSealBackend, type OsSealPolicyMode } from '@tzs/contracts'
import type { DesktopUiaDriver } from '@tzs/desktop-cua'
import { WorkerSlots } from '@tzs/core'
import {
  readLaunchSecret,
  type HostSpeakChannel,
  type HostToShell,
} from '@tzs/desktop-ipc'
import type { CanonicalEffort } from '@tzs/llm'
import { TurnCheckpointRecorder } from '@tzs/turn-checkpoint'
import { DirectoryLockedError, lockHeldBySomeone } from '@tzs/orchestration-store'
import {
  AgentRunStore,
  CODING_TOOL_NAMES,
  DEFAULT_WORKER_MAX_STEPS,
  ProcessStallDetector,
  ReactLoopWorkerAdapter,
  WatchdogScanner,
  WorkspaceGuard,
  WorkerInterventionExecutor,
  WorkerProcessRegistry,
  WorkerRuntime,
  bindSuperAgentTicketModel,
  buildSanitizedChildEnv,
  inspectWorkspaceGit,
  resolveExactModel,
  resolvePreferredModel,
  type BackgroundResourcePort,
} from '@tzs/worker-runtime'
import { startDesktopLlmRuntime, type DesktopLlmRuntime } from './llm-runtime.ts'
import { officialModelSettings } from './official-model-plugins.ts'
import { createModelPluginSettings } from './model-plugin-settings.ts'
import { ContextRuntime } from './context-runtime.ts'
import {
  DirectChatService,
  createPonytailPort,
  createPonytailWiring,
  type PonytailPort,
} from './direct-chat.ts'
import { desktopSchedulePort } from './schedule-http.ts'
import { DesktopPluginHost, resolveDesktopBundle } from './plugin-host.ts'
import { capabilityHealth, capabilityPayload } from './capability-manifest.ts'
import { LocalManifestResolver } from './plugin-resolver.ts'
import { createWebFrontendHandler, resolveDefaultWebDistDir } from './web-frontend.ts'
import { createDesktopWorkbench } from './workbench.ts'
import { resolveProjectSkillDirs, selectProjectRoot } from './skill-resources.ts'
import { createAutoloopSettings, type LarkCliApproval } from './autoloop-settings.ts'
import { readCuaAllowlist, startCua, type CuaRuntime } from './cua-runtime.ts'
import { loadTaintRuntime, mountWorkerTaint } from './taint-runtime.ts'
import { diagnosticsManagement, memoryManagement } from './v03-management.ts'

/** Program name used in usage and stderr diagnostics. */
export const HOST_PROGRAM_NAME = 'tzs-desktop-host'

/** Checkout root — `src/` and `lib/` both sit three directories below it. */
const CHECKOUT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** The working-style mod entry id. */
const PONYTAIL_MOD_ID = 'tzs-ponytail'

/**
 * Root holding the shipped `presets/` tree: `resources/` one level above a packaged `index.mjs`,
 * the checkout root for a source run.
 */
const ASSET_ROOT = [resolve(import.meta.dirname, '..'), CHECKOUT_ROOT]
  .find(base => existsSync(join(base, 'presets'))) ?? CHECKOUT_ROOT

/**
 * Directory holding the shipped `mods/` tree. The installer drops it beside the bundle inside
 * `resources/primary-runtime/`, so a mod's own `@tzs/*` imports resolve against that runtime's
 * `node_modules`; a checkout keeps it at the repository root.
 */
const MODS_ROOT = [join(import.meta.dirname, 'mods'), join(CHECKOUT_ROOT, 'mods')]
  .find(dir => existsSync(dir)) ?? join(CHECKOUT_ROOT, 'mods')

/**
 * Load `mods/tzs-ponytail/hooks/register.ts` as a mod entry (§S19.2), plus the mod's own
 * rules loader so the Host never re-implements frontmatter stripping or the size ceiling.
 *
 * Mod sources use extensionless relative imports that only a bundler resolves, so a resolve
 * hook adds `.ts` for the duration of the import and is dropped again afterwards. A build that
 * ships no `mods/` — or a mod that fails to parse — yields `undefined` instead of refusing to
 * start, but the system prompt then loses the rules section it would otherwise carry.
 * @param root - mod directory; defaults to the shipped `mods/tzs-ponytail`.
 * @returns the mod entry and rules reader, or `undefined` when the mod is absent or unusable.
 */
export async function loadPonytailMod(
  root: string = join(MODS_ROOT, PONYTAIL_MOD_ID),
): Promise<{ readonly entry: ModEntry; readonly readRules: () => Promise<string> } | undefined> {
  const registerPath = join(root, 'hooks', 'register.ts')
  const rulesPath = join(root, 'hooks', 'rules.ts')
  if (!existsSync(registerPath) || !existsSync(rulesPath)) return undefined
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) => {
      if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`]) {
          try {
            return nextResolve(candidate, context)
          } catch {
            // Try the next candidate; the original specifier is the last resort.
          }
        }
      }
      return nextResolve(specifier, context)
    },
  })
  try {
    const loaded = (await import(pathToFileURL(registerPath).href)) as {
      register?: (on: ModRegistrar, options: Record<string, unknown>) => void
    }
    const rules = (await import(pathToFileURL(rulesPath).href)) as {
      loadPonytailRules?: (read: (path: string) => Promise<string>) => Promise<string>
    }
    if (typeof loaded.register !== 'function' || typeof rules.loadPonytailRules !== 'function') {
      return undefined
    }
    const register = loaded.register.bind(loaded)
    const loadPonytailRules = rules.loadPonytailRules
    return {
      entry: { id: PONYTAIL_MOD_ID, root, register: on => register(on, {}) },
      readRules: async () =>
        await loadPonytailRules(async path => await readFile(join(ASSET_ROOT, path), 'utf8')),
    }
  } catch (error) {
    process.stderr.write(
      `${HOST_PROGRAM_NAME}: ponytail mod unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return undefined
  } finally {
    hooks.deregister()
  }
}

/** Parsed command-line configuration for the desktop Host process. */
export interface DesktopHostArguments {
  readonly stateDir: string
  readonly memoryDir: string
  readonly spillDir: string
  readonly pluginManifestsDir: string
  readonly webDistDir: string | undefined
  readonly port: number
  readonly version: string
  readonly build: string
  readonly secret: string | undefined
  readonly sealPolicyMode?: OsSealPolicyMode
  readonly autoloopConfig?: string
  readonly cuaAllowlist?: string
  readonly cuaArm?: boolean
  /** System Documents directory reported by the embedding shell. */
  readonly documentsDir?: string
  /**
   * Explicit project root supplying the middle skill tier. Absent means the most
   * recently used bound workspace is used when it carries `presets/skills`.
   */
  readonly projectRoot?: string
}

/** Trusted integrations owned by the embedding shell. */
export interface DesktopHostWiring {
  readonly sealer?: OsSealBackend
  readonly cuaDriver?: DesktopUiaDriver
  readonly registerCuaKill?: (kill: () => void) => () => void
}

/** Return the CLI usage line in English. */
function usage(): string {
  return (
    `usage: ${HOST_PROGRAM_NAME} [--state-dir <path>] [--memory-dir <path>] `
    + `[--spill-dir <path>] [--plugin-manifests-dir <path>] [--web-dist <path>] [--port <n>] `
    + `[--version <v>] [--build <b>] [--tzs-secret=<secret>] [--os-seal-policy <mode>] `
    + `[--autoloop-config <path>] [--cua-allowlist <path>] [--cua-arm] [--documents-dir <path>] `
    + `[--project-root <path>]`
  )
}

/**
 * Parse desktop Host CLI arguments.
 * @param argv - process arguments after the script path.
 * @returns resolved directories, bind port, build metadata, and optional launch secret.
 * @throws Error when an unknown flag or invalid port is supplied.
 */
export function parseHostArguments(argv: readonly string[]): DesktopHostArguments {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      'state-dir': { type: 'string', multiple: false },
      'memory-dir': { type: 'string', multiple: false },
      'spill-dir': { type: 'string', multiple: false },
      'plugin-manifests-dir': { type: 'string', multiple: false },
      'web-dist': { type: 'string', multiple: false },
      port: { type: 'string', multiple: false },
      version: { type: 'string', multiple: false },
      build: { type: 'string', multiple: false },
      'tzs-secret': { type: 'string', multiple: false },
      'os-seal-policy': { type: 'string', multiple: false },
      'autoloop-config': { type: 'string', multiple: false },
      'cua-allowlist': { type: 'string', multiple: false },
      'cua-arm': { type: 'boolean', multiple: false },
      'documents-dir': { type: 'string', multiple: false },
      'project-root': { type: 'string', multiple: false },
    },
  })

  const stateDir = resolve(values['state-dir'] ?? join(homedir(), '.tzs', 'state'))
  const memoryDir = resolve(values['memory-dir'] ?? join(stateDir, 'memory'))
  const spillDir = resolve(values['spill-dir'] ?? join(stateDir, 'spill'))
  const pluginManifestsDir = resolve(
    values['plugin-manifests-dir'] ?? join(stateDir, 'plugin-manifests'),
  )
  const webDistDir =
    values['web-dist'] !== undefined
      ? resolve(values['web-dist'])
      : resolveDefaultWebDistDir(import.meta.dirname)
  const port = parsePort(values.port)
  const secret = readLaunchSecret(argv)
  const sealPolicyMode = values['os-seal-policy']
  if (sealPolicyMode !== undefined && sealPolicyMode !== 'strict' && sealPolicyMode !== 'warn-plaintext') {
    throw new Error('Expected --os-seal-policy strict or warn-plaintext')
  }
  if (values['cua-arm'] === true && values['cua-allowlist'] === undefined) {
    throw new Error('Desktop CUA arming requires --cua-allowlist')
  }

  return {
    stateDir,
    memoryDir,
    spillDir,
    pluginManifestsDir,
    webDistDir,
    port,
    version: values.version ?? '0.0.0',
    build: values.build ?? 'desktop',
    secret,
    ...(sealPolicyMode === undefined ? {} : { sealPolicyMode }),
    ...(values['autoloop-config'] === undefined ? {} : { autoloopConfig: resolve(values['autoloop-config']) }),
    ...(values['cua-allowlist'] === undefined ? {} : { cuaAllowlist: resolve(values['cua-allowlist']) }),
    ...(values['cua-arm'] === true ? { cuaArm: true } : {}),
    ...(values['documents-dir'] === undefined ? {} : { documentsDir: resolve(values['documents-dir']) }),
    ...(values['project-root'] === undefined ? {} : { projectRoot: resolve(values['project-root']) }),
  }
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 0
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`--port must be an integer between 0 and 65535; got ${JSON.stringify(raw)}`)
  }
  return parsed
}

/** Return true when an incoming IPC payload is a Shell shutdown command. */
function isShutdownMessage(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  return (raw as { readonly type?: unknown }).type === 'shutdown'
}

/**
 * Node IPC channel bridging `process.send` / `process.on('message')` to `HostSpeakChannel` (`§8.13`).
 *
 * Buffers messages that arrive before `HostSpeaker.handshake()` subscribes so an eager Shell
 * sending `{ type: 'secret', secret }` immediately after spawn never races database startup.
 * After the handshake finishes, forwards `{ type: 'shutdown' }` to the shutdown hook and tracks
 * `process.send` completion callbacks so `shutdown-complete` flushes before disconnect.
 */
export class ProcessIpcChannel implements HostSpeakChannel {
  private receiveHandler: ((raw: unknown) => void) | undefined
  private shutdownHandler: (() => void) | undefined
  private handshakeCompleted = false
  private cliApproval: LarkCliApproval | undefined
  private cliApprovalListener: (() => void) | undefined
  private readonly earlyMessages: unknown[] = []
  private readonly pendingSends: Promise<void>[] = []
  private readonly onBeforeShutdownComplete: (() => void) | undefined
  private readonly boundMessageListener: (raw: unknown) => void

  constructor(onBeforeShutdownComplete?: () => void) {
    this.onBeforeShutdownComplete = onBeforeShutdownComplete
    this.boundMessageListener = (raw: unknown): void => {
      this.handleMessage(raw)
    }
    process.on('message', this.boundMessageListener)
  }

  /** Send one `§8.13` message to the parent Shell and track flush completion. */
  send(message: HostToShell): void {
    if (message.type === 'shutdown-complete') {
      this.onBeforeShutdownComplete?.()
    }
    if (typeof process.send !== 'function' || !process.connected) return
    const delivery = new Promise<void>((resolveSend) => {
      process.send?.(message, (error: Error | null) => {
        // Ignore teardown pipe errors if the parent disconnected first.
        void error
        resolveSend()
      })
    })
    this.pendingSends.push(delivery)
  }

  /** Subscribe the `HostSpeaker` handshake handler and flush any buffered early messages. */
  receive(handler: (raw: unknown) => void): () => void {
    this.receiveHandler = handler
    for (const raw of this.earlyMessages.splice(0)) {
      if (this.receiveHandler !== handler) break
      handler(raw)
    }
    return (): void => {
      if (this.receiveHandler === handler) {
        this.receiveHandler = undefined
        this.handshakeCompleted = true
      }
    }
  }

  /** Register the post-handshake Shell `'shutdown'` message callback. */
  onShutdown(handler: () => void): void {
    this.shutdownHandler = handler
    for (const raw of this.earlyMessages.splice(0)) {
      if (isShutdownMessage(raw)) {
        handler()
        return
      }
    }
  }

  get autoloopCliApproval(): LarkCliApproval | undefined { return this.cliApproval }

  onAutoloopCliApproval(listener: () => void): void { this.cliApprovalListener = listener }

  /** Await completion of all queued `process.send` writes. */
  async flush(): Promise<void> {
    await Promise.all(this.pendingSends.splice(0))
  }

  /** Detach the `process` message listener. */
  detach(): void {
    this.receiveHandler = undefined
    this.shutdownHandler = undefined
    this.cliApproval = undefined
    this.cliApprovalListener = undefined
    process.off('message', this.boundMessageListener)
  }

  private handleMessage(raw: unknown): void {
    // Only the parent process can write this node IPC pipe; never accept this approval over HTTP.
    if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'autoloop-cli-approval') {
      if ('path' in raw && typeof raw.path === 'string' && raw.path.length <= 4096
        && 'sha256' in raw && typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(raw.sha256)) {
        this.cliApproval = { path: raw.path, sha256: raw.sha256 }
        if (typeof process.send === 'function' && process.connected) {
          process.send({ type: 'autoloop-cli-approved', ...this.cliApproval }, () => {})
        }
        this.cliApprovalListener?.()
      }
      return
    }
    if (this.receiveHandler !== undefined) {
      this.receiveHandler(raw)
      return
    }
    if (this.handshakeCompleted && isShutdownMessage(raw)) {
      if (this.shutdownHandler !== undefined) {
        this.shutdownHandler()
      } else {
        this.earlyMessages.push(raw)
      }
      return
    }
    this.earlyMessages.push(raw)
  }
}

/**
 * Create a {@link ProcessIpcChannel} when launched with a Node IPC parent channel.
 * @param onBeforeShutdownComplete - callback invoked immediately before `shutdown-complete` is sent.
 * @returns the channel when `process.send` is present, otherwise `undefined`.
 */
export function createProcessIpcChannel(
  onBeforeShutdownComplete?: () => void,
): ProcessIpcChannel | undefined {
  if (typeof process.send !== 'function') return undefined
  return new ProcessIpcChannel(onBeforeShutdownComplete)
}

/**
 * Boot the desktop Host, run until shutdown is requested, and exit cleanly.
 * @param argv - CLI arguments excluding the Node executable and script path.
 * @returns process exit code (`0` on graceful shutdown, non-zero on startup failure or lock contention).
 */
export async function main(argv: readonly string[], wiring: DesktopHostWiring = {}): Promise<number> {
  let args: DesktopHostArguments
  try {
    args = parseHostArguments(argv)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${HOST_PROGRAM_NAME}: ${detail}\n${usage()}\n`)
    return 2
  }

  // `§11.3`: fail fast when another live Host already holds the state directory lock.
  if (await lockHeldBySomeone(args.stateDir)) {
    const lockedError = new DirectoryLockedError(
      `Another Tzs host holds the state directory ${JSON.stringify(args.stateDir)}.`,
    )
    process.stderr.write(`${HOST_PROGRAM_NAME}: ${lockedError.message}\n`)
    if (process.connected) process.disconnect()
    return 1
  }

  let memory: AmeMemoryStore | undefined
  let memoryClosed = false
  let runStore: AgentRunStore | undefined
  let runStoreClosed = false
  let workerAdapter: ReactLoopWorkerAdapter | undefined
  let workerInterventions: WorkerInterventionExecutor | undefined
  let activeDirectChat: DirectChatService | undefined
  let detachTerminalWs: (() => void) | undefined
  let detachRemoteStreams: (() => Promise<void>) | undefined
  let llmRuntime: DesktopLlmRuntime | undefined
  let contextRuntime: ContextRuntime | undefined
  let pluginHost: DesktopPluginHost | undefined
  let activeWorkbench: ReturnType<typeof createDesktopWorkbench> | undefined
  let autoloop: Awaited<ReturnType<typeof createAutoloopSettings>> | undefined
  let cua: CuaRuntime | undefined
  let llmStartupError: string | undefined
  const closeMemory = (): void => {
    if (memory === undefined || memoryClosed) return
    memoryClosed = true
    memory.close()
  }
  const closeRunStore = (): void => {
    if (runStore === undefined || runStoreClosed) return
    runStoreClosed = true
    runStore.close()
  }
  const closeAuxiliaryResources = async (): Promise<void> => {
    try {
      detachTerminalWs?.()
      detachTerminalWs = undefined
      await detachRemoteStreams?.()
      detachRemoteStreams = undefined
      cua?.close()
      await autoloop?.close()
      await pluginHost?.stopSchedule()
    } finally {
      try {
        await activeDirectChat?.dispose()
      } finally {
        try {
          await workerAdapter?.dispose()
        } finally {
          contextRuntime?.close()
          try {
            try { await pluginHost?.dispose() }
            finally { activeWorkbench?.closePluginLifecycle() }
          } finally {
            try {
              await llmRuntime?.dispose()
            } finally {
              try {
                closeRunStore()
              } finally {
                closeMemory()
              }
            }
          }
        }
      }
    }
  }

  const ipcChannel = createProcessIpcChannel()

  let host: RunningHost | undefined
  try {
    const memoryPath = join(args.memoryDir, 'ame.sqlite')
    memory = new AmeMemoryStore(memoryPath)
    runStore = new AgentRunStore(join(args.stateDir, 'agent-runs.sqlite'))
    // Finish the legacy migration before a live Direct Chat can change its own setting.
    runStore.initializeSuperAgentDefaultLlmConfig()
    const modelSettings = createModelPluginSettings(args.stateDir)
    try {
      llmRuntime = await startDesktopLlmRuntime({
        stateDir: args.stateDir, spillDir: args.spillDir, runStore,
        readModelPluginSettings: modelSettings.read,
        ...(wiring.sealer === undefined ? {} : { sealer: wiring.sealer }),
        ...(args.sealPolicyMode === undefined ? {} : { sealPolicyMode: args.sealPolicyMode }),
      })
    } catch (error) {
      llmStartupError = error instanceof Error ? error.message : String(error)
      process.stderr.write(`${HOST_PROGRAM_NAME}: LLM subsystem degraded on startup: ${llmStartupError}\n`)
    }

    const resolver = new LocalManifestResolver([
      args.pluginManifestsDir,
      join(args.stateDir, 'plugins'),
    ])
    const installer = new PluginInstaller({ resolver })
    const activeMemory = memory
    const activeRunStore = runStore
    const activeLlm = llmRuntime
    if (activeLlm !== undefined) modelSettings.watchCredentials(activeLlm.ctx, activeLlm.modelPlugins.reconfigure)
    contextRuntime = new ContextRuntime({ stateDir: args.stateDir, spillDir: args.spillDir })
    const activeContextRuntime = contextRuntime
    const noOpBackgroundPort: BackgroundResourcePort = {
      killJobs: async () => [],
      drainDescendants: async () => [],
    }

    const automationSources = new Set((process.env['TZS_WORKER_AUTOMATION_SOURCES'] ?? '').split(',').map(value => value.trim()).filter(Boolean))
    const taskRuntime: TaskRuntimePort = {
      allowsAutomationSource: source => automationSources.has(source),
      async validateWorkspaceDir(workspaceDir: string): Promise<string> {
        try {
          const guard = new WorkspaceGuard(workspaceDir)
          return await guard.ensureRoot()
        } catch (error) {
          throw new ApiError(
            'invalid-params',
            error instanceof Error ? error.message : 'Invalid workspace directory',
            { field: 'workspaceDir' },
          )
        }
      },
      async resolveWorkspaceRepo(workspaceDir) {
        // No shell; resolve only an ancestor of the validated workspace. Use
        // the directory itself when Git isn't available or the folder isn't a repo.
        const normalizeKey = (path: string): string => {
          const directory = normalize(path)
          return process.platform === 'win32' ? directory.toLowerCase() : directory
        }
        return await new Promise<string>(done => {
          execFile('git', ['rev-parse', '--show-toplevel'], {
            cwd: workspaceDir, env: buildSanitizedChildEnv(), timeout: 2_000, maxBuffer: 16_384, windowsHide: true,
          }, (error, stdout) => {
            const candidate = stdout.trim()
            const path = error === null && isAbsolute(candidate) ? candidate : workspaceDir
            const offset = relative(path, workspaceDir)
            const inside = offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset)
            done(normalizeKey(inside ? path : workspaceDir))
          })
        })
      },
      bindTicketExecution(input) {
        // Precedence (`§8.4`): single-ticket override > SuperAgent default > migrated legacy
        // default > system fallback. The shared `default_llm` is read only for the one-time
        // migration, never followed afterwards, so Direct Chat model changes stay isolated.
        const explicit = input.provider !== undefined && input.modelId !== undefined
          ? {
              provider: input.provider,
              modelId: input.modelId,
              ...(input.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: input.reasoningEffort as CanonicalEffort }),
            }
          : undefined
        const preferred = activeLlm === undefined ? undefined : resolvePreferredModel(activeLlm.llm)
        const bound = bindSuperAgentTicketModel(activeRunStore, {
          ticketId: input.ticketId,
          workspaceDir: input.workspaceDir,
          ...(explicit === undefined ? {} : { override: explicit }),
          ...(preferred === undefined ? {} : {
            systemDefault: { provider: preferred.provider, modelId: preferred.model.id },
          }),
          ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
          ...(input.permissionPreset === undefined ? {} : { permissionPreset: input.permissionPreset }),
          resolveExact: (selection) => {
            const exact = activeLlm === undefined ? undefined : resolveExactModel(activeLlm.llm, selection)
            return exact === undefined ? undefined : { provider: exact.provider, modelId: exact.model.id }
          },
        })
        // An explicit model that does not exist is a creation error; a configured default that
        // went stale is bound as-is and fails the Worker with `MODEL_ROUTE_INVALID`.
        if (explicit !== undefined && bound.available === false && activeLlm !== undefined) {
          throw new ApiError(
            'not-found',
            `LLM model "${explicit.modelId}" was not found on provider "${explicit.provider}"`,
          )
        }
        return bound.ticket
      },
      getTicketModelSnapshot(ticketId) {
        const snapshot = activeRunStore.getTicketModelSnapshot(ticketId)
        if (snapshot === undefined) return undefined
        return {
          provider: snapshot.provider,
          modelId: snapshot.modelId,
          ...(snapshot.reasoningEffort === undefined ? {} : { reasoningEffort: snapshot.reasoningEffort }),
          source: snapshot.source,
          boundAt: snapshot.boundAt,
        }
      },
      async getTicketRunLog(ticketId, options) {
        const config = activeRunStore.getTicketConfig(ticketId)
        const events = activeRunStore.listEvents(ticketId, options)
        let git: Readonly<Record<string, unknown>> | undefined
        if (config !== undefined && config.permissionPreset === undefined) {
          try {
            const snap = await inspectWorkspaceGit(new WorkspaceGuard(config.workspaceDir))
            git = {
              isGitRepo: snap.isGitRepo,
              status: snap.status,
              diff: snap.diff,
              truncated: snap.truncated,
            }
          } catch {
            // Workspace may have been moved or removed after completion.
          }
        }
        return {
          ...(config === undefined
            ? {}
            : {
                config: {
                  ticketId: config.ticketId,
                  workspaceDir: config.workspaceDir,
                  provider: config.provider,
                  modelId: config.modelId,
                  ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
                  maxSteps: config.maxSteps,
                  ...(config.permissionPreset === undefined ? {} : { permissionPreset: config.permissionPreset }),
                },
              }),
          events,
          ...(git === undefined ? {} : { git }),
        }
      },
      subscribeTicketEvents(ticketId, listener) {
        return activeRunStore.subscribe(ticketId, listener)
      },
      listTicketBindings() {
        return activeRunStore.listTicketConfigs().map((cfg) => ({
          ticketId: cfg.ticketId,
          workspaceDir: cfg.workspaceDir,
          provider: cfg.provider,
          modelId: cfg.modelId,
          ...(cfg.reasoningEffort === undefined ? {} : { reasoningEffort: cfg.reasoningEffort }),
          maxSteps: cfg.maxSteps,
        }))
      },
      listWorkspaces() {
        return activeRunStore.listWorkspaces()
      },
      async addWorkspace(workspaceDir, name) {
        let canonicalRoot: string
        try {
          canonicalRoot = await new WorkspaceGuard(workspaceDir).ensureRoot()
        } catch (error) {
          throw new ApiError(
            'invalid-params',
            error instanceof Error ? error.message : 'Invalid workspace directory',
            { field: 'path' },
          )
        }
        return activeRunStore.addWorkspace(canonicalRoot, name)
      },
      removeWorkspace(workspacePath) {
        return activeRunStore.removeWorkspace(workspacePath)
      },
      async listWorkspaceFiles(workspaceDir, relPath = '') {
        let rootDir: string
        let targetDir: string
        try {
          const guard = new WorkspaceGuard(workspaceDir)
          rootDir = await guard.ensureRoot()
          targetDir = await guard.resolvePath(relPath || '.')
        } catch (error) {
          throw new ApiError(
            'invalid-params',
            error instanceof Error ? error.message : 'Workspace path escapes sandbox',
            { field: 'path' },
          )
        }
        const entries = await readdir(targetDir, { withFileTypes: true })
        const results: Array<{ name: string; path: string; kind: 'file' | 'dir'; size?: number }> = []
        for (const entry of entries) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue
          const abs = join(targetDir, entry.name)
          const rel = relative(rootDir, abs).replaceAll('\\', '/')
          if (entry.isDirectory()) {
            results.push({ name: entry.name, path: rel, kind: 'dir' })
          } else if (entry.isFile()) {
            let size: number | undefined
            try {
              size = (await stat(abs)).size
            } catch {
              size = undefined
            }
            results.push({
              name: entry.name,
              path: rel,
              kind: 'file',
              ...(size === undefined ? {} : { size }),
            })
          }
        }
        results.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        return results
      },
      async readWorkspaceFile(workspaceDir, relPath) {
        let absPath: string
        try {
          const guard = new WorkspaceGuard(workspaceDir)
          await guard.ensureRoot()
          absPath = await guard.resolvePath(relPath)
        } catch (error) {
          throw new ApiError(
            'invalid-params',
            error instanceof Error ? error.message : 'Workspace path escapes sandbox',
            { field: 'path' },
          )
        }
        const info = await stat(absPath).catch(() => undefined)
        if (info === undefined || !info.isFile()) {
          throw new ApiError('not-found', `Workspace file not found: ${relPath}`)
        }
        const MAX_PREVIEW_BYTES = 512 * 1024
        const buf = await readFile(absPath)
        const truncated = buf.byteLength > MAX_PREVIEW_BYTES
        const content = (truncated ? buf.subarray(0, MAX_PREVIEW_BYTES) : buf).toString('utf8')
        return {
          path: relPath.replaceAll('\\', '/'),
          content,
          truncated,
          size: info.size,
        }
      },
    }

    const activePluginHost = new DesktopPluginHost(
      args.stateDir,
      activeLlm?.llm,
      activeLlm?.ctx.credentials,
      activeLlm === undefined ? undefined : {
        mount: ctx => modelSettings.mount(ctx, officialModelSettings, activeLlm.modelPlugins.reconfigure),
      },
    )
    pluginHost = activePluginHost

    // §8.1 row 1: reconcile before the first write is accepted, so a crash mid-install is
    // compensated (or reported as `recovery_required`) rather than stacked under a new one.
    const profileDir = join(args.stateDir, 'profiles', 'desktop')
    // `initProfile` is idempotent and only fills in what is missing, so a cold state directory gets
    // a manifest before `recover()` takes the profile lock — `recover()` asserts the manifest first
    // and would otherwise abort the whole host start with `not-found`.
    initProfile(profileDir, [])
    // One list, two readers: the transaction layer's compatibility gate and the legacy installer
    // must agree on what this Host offers, or a package could pass one and fail the other.
    const hostServices = [
      'commands',
      'agents',
      'tools',
      'llm',
      'webServer',
      'typert',
      'remoteAccess',
      'typertGateway',
      'settings',
    ] as const
    const bundles = new BundleInstaller({
      profileDir,
      availableServices: hostServices,
      // The shipped base bundle lives in this checkout, not in the profile's `node_modules`:
      // without this the installer would report it as `not-bundle` and POST would try the registry.
      resolveBundle: resolveDesktopBundle,
      // §8.10: a staged manifest that already fails preflight is refused before the child runs.
      // A package that is not staged locally has no manifest to judge, so it reaches `pnpm`
      // untouched — staying silent there is what keeps registry-only installs working.
      preflight: async (name, version) => {
        const spec = version === undefined ? name : `${name}@${version}`
        const staged = await resolver.resolve(spec).catch((error: unknown) => {
          if (error instanceof ApiError && error.code === 'not-found') return undefined
          throw error
        })
        if (staged !== undefined) assertCompatible(buildCompatCandidate(staged, hostServices))
      },
      onDiagnostic: event => {
        process.stderr.write(`${HOST_PROGRAM_NAME}: bundle ${JSON.stringify(event)}\n`)
      },
    })
    await bundles.recover()

    // §4.1 middle tier: `--project-root` pins it, otherwise the workspace the user
    // most recently bound supplies `<workspace>/presets/skills` when it has one.
    // Resolved per read, so binding a workspace later needs no Host restart.
    const projectSkillRoot = (): string | undefined =>
      selectProjectRoot({
        explicit: args.projectRoot,
        boundWorkspace: activeRunStore.listWorkspaces()[0]?.path,
      })

    const workbench = createDesktopWorkbench({
      stateDir: args.stateDir,
      runStore: activeRunStore,
      pluginHost: activePluginHost,
      ...(activeLlm === undefined ? {} : { modelPlugins: activeLlm.modelPlugins }),
      repoRoot: projectSkillRoot,
    })

    activeWorkbench = workbench

    const webFallback =
      args.webDistDir === undefined
        ? undefined
        : createWebFrontendHandler({
            webDistDir: args.webDistDir,
            version: args.version,
            build: args.build,
            getClientModules: () => workbench.getClientModules(),
          })

    const combinedFallback: NonApiFallbackHandler = async (request, response, authenticate) => {
      if (await activePluginHost.handleRpc(request, response, authenticate)) return true
      if (await activePluginHost.handleHttp(request, response)) return true
      if (webFallback !== undefined) return webFallback(request, response)
      return false
    }

    // §S19.2: the Ponytail mod is mounted onto every direct-chat session through
    // `DirectChatService`. The mod directory ships beside the runtime bundle, so the rules
    // section and the `/ponytail` command both come from it; a build that ships no `mods/`
    // loses the section entirely.
    const ponytailMod = await loadPonytailMod()
    const ponytail: PonytailPort = createPonytailPort(
      activeRunStore,
      async () => await (ponytailMod?.readRules() ?? ''),
      ponytailMod === undefined
        ? undefined
        : createPonytailWiring(activeRunStore, [ponytailMod.entry]),
    )

    const note = (message: string): void => { process.stderr.write(`${HOST_PROGRAM_NAME}: ${message}\n`) }
    const taint = await loadTaintRuntime(join(MODS_ROOT, 'tzs-taint-guard'), note)
    if (args.cuaAllowlist !== undefined) {
      cua = await startCua(await readCuaAllowlist(args.cuaAllowlist), args.cuaArm === true, wiring.cuaDriver, wiring.registerCuaKill)
    }
    const checkpoints = new TurnCheckpointRecorder({ stateDir: args.stateDir })
    const directChat = new DirectChatService({
      stateDir: args.stateDir,
      spillDir: args.spillDir,
      runStore: activeRunStore,
      ...(activeLlm === undefined ? {} : { llm: activeLlm.llm, llmService: activeLlm.llm }),
      memory: activeMemory,
      contextForge: activeContextRuntime.forge,
      configureContext: activeContextRuntime.configure('direct'),
      defaultPermissionPreset: () => activePluginHost.getDefaultDirectPermissionPreset(),
      ponytail,
      checkpoints,
      taint,
      ...(activeLlm === undefined ? {} : { byok: activeLlm.byok }),
      ...(cua === undefined ? {} : { cua }),
      ...(args.documentsDir === undefined ? {} : { documentsDirectory: args.documentsDir }),
      projectSkillDirs: () => resolveProjectSkillDirs(projectSkillRoot()),
    })
    activeDirectChat = directChat
    autoloop = await createAutoloopSettings(
      args.stateDir, join(ASSET_ROOT, 'presets', 'recipes', 'feishu-brief'), args.autoloopConfig,
      workspace => directChat.autoloopDispatch(workspace), note, () => ipcChannel?.autoloopCliApproval,
    )
    ipcChannel?.onAutoloopCliApproval(autoloop.refreshCliApproval)

    host = await startHost({
      stateDirectory: args.stateDir,
      spillDirectory: args.spillDir,
      activeSessions: () => directChat.countActiveSessions(),
      memorySearch: createMemorySearchHandler(activeMemory),
      pluginInstaller: createPluginInstallHandler(installer),
      pluginBundles: {
        listBundles: async () => await bundles.list(),
        installBundle: async (request, context) =>
          await bundles.install(request, {
            principal: context.principal,
            traceId: context.traceId,
            ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
            ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
          }),
        removeBundle: async (name, context) =>
          await bundles.remove(name, {
            principal: context.principal,
            traceId: context.traceId,
            ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
            ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
          }),
        bundleHealth: async () => await bundles.summary(),
      },
      contextHealth: activeContextRuntime,
      ...(activeLlm === undefined ? {} : { llm: activeLlm.port }),
      taskRuntime,
      workbench,
      directChat: directChat.port,
      schedule: desktopSchedulePort(() => activePluginHost.schedule, () => directChat.port.listSchedules()),
      v03: {
        checkpoints: directChat.v03Checkpoints(checkpoints),
        history: directChat.v03History(),
        ...(activeLlm === undefined ? {} : { llm: activeLlm.byok }),
        autoloop,
        memory: memoryManagement(activeMemory),
        diagnostics: diagnosticsManagement(args.stateDir, activeLlm?.byok),
        killCua: () => {
          if (cua === undefined) throw new ApiError('browser-driver-unavailable', 'Desktop CUA is not configured')
          cua.kill()
        },
      },
      capabilities: () => capabilityPayload(activePluginHost.capabilityReport()),
      listen: {
        port: args.port,
        fallbackHandler: combinedFallback,
      },
      version: args.version,
      build: args.build,
      ...(ipcChannel === undefined ? {} : { channel: ipcChannel }),
      ...(args.secret === undefined ? {} : { secret: args.secret }),
      interventionOptions: () => ({
        execute: request => {
          if (workerInterventions === undefined) {
            throw new ApiError('watchdog-action-failed', 'No live Worker runtime for this intervention')
          }
          workerInterventions.execute(request)
        },
      }),
      configureRuntime: async ({ store, engine, healthBoard, watchdog, effects }) => {
        await activePluginHost.start(directChat)
        await workbench.bootstrapEnabledExternalPlugins()
        const memoryHandler = createConsolidateEffectHandler(activeMemory)
        if (activeLlm === undefined) {
          return {
            effectHandlers: {
              'memory-consolidate': memoryHandler,
            },
          }
        }
        const processes = new WorkerProcessRegistry()
        const stallDetector = new ProcessStallDetector({ watchdog })
        workerAdapter = new ReactLoopWorkerAdapter({
          llm: activeLlm.llm,
          llmService: activeLlm.llm,
          runStore: activeRunStore,
          memory: activeMemory,
          stateDir: args.stateDir,
          contextForge: activeContextRuntime.forge,
          configureContext: async (context) => {
            await activeContextRuntime.configure('worker')(context)
            mountWorkerTaint(context, taint)
          },
          defaultMaxSteps: DEFAULT_WORKER_MAX_STEPS,
          resolveOriginPrompt: (triggerId) => {
            const row = store.one<{ value: string }>('SELECT value FROM trigger WHERE id = ?', triggerId)
            if (row === undefined) return undefined
            try {
              const parsed = JSON.parse(row.value) as { readonly text?: unknown }
              return typeof parsed.text === 'string' ? parsed.text : undefined
            } catch {
              return undefined
            }
          },
          enqueueMemoryConsolidate: (episodeId, scope) => {
            effects.enqueue('memory-consolidate', `memory-consolidate:${episodeId}`, {
              episodeId,
              scope,
            })
          },
        })
        const slots = new WorkerSlots()
        const workerRuntime = new WorkerRuntime({
          engine,
          store,
          slots,
          healthBoard,
          watchdog,
          background: noOpBackgroundPort,
          adapter: workerAdapter,
          effects,
          processes,
          availableTools: [...CODING_TOOL_NAMES],
        })
        workerInterventions = new WorkerInterventionExecutor({ store, watchdog, processes, runtime: workerRuntime })
        const watchdogScanner = new WatchdogScanner({ store, watchdog, processes, detector: stallDetector })
        return {
          watchdogScanner,
          workerSlotUsage: () => slots.usage(),
          effectHandlers: {
            ...workerRuntime.createEffectHandlers(),
            'memory-consolidate': memoryHandler,
          },
          onTicketStopped: async (ticketId) => {
            stallDetector.forget(ticketId)
            await workerRuntime.stop(ticketId)
          },
        }
      },
      onBeforeShutdownComplete: closeAuxiliaryResources,
      onRefused: (reason) => {
        process.stderr.write(`${HOST_PROGRAM_NAME}: launch refused: ${reason}\n`)
      },
    })
    detachRemoteStreams = activePluginHost.attachRemoteStreams(host.server, host.ready.token)
    detachTerminalWs = directChat.attachWebSocketServer(host.server, host.ready.token)
    // `§14.2/G1`: the health board carries readiness, so a failed capability set is visible
    // in `/health` instead of the Shell assuming everything is normal.
    const readiness = capabilityHealth(activePluginHost.capabilityReport())
    host.healthBoard.report(readiness.name, readiness.status, readiness.detail)
  } catch (error) {
    await closeAuxiliaryResources().catch(() => {})
    await host?.shutdown().catch(() => {})
    ipcChannel?.detach()
    if (process.connected) process.disconnect()
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${HOST_PROGRAM_NAME}: startup failed: ${detail}\n`)
    return 1
  }

  const runningHost = host
  if (llmStartupError !== undefined) {
    runningHost.healthBoard.report('llm', 'down', `LLM runtime degraded on startup: ${llmStartupError}`)
  }
  if (workerInterventions === undefined) {
    // No Worker runtime: keep the legacy boot heartbeat. A live scanner owns its own heartbeat.
    runningHost.watchdog.observe({
      ticketId: 'watchdog:boot',
      assignmentId: 'watchdog:boot',
      leaseEpoch: 0,
    })
  }
  return await new Promise<number>((resolveExit) => {
    let stopping = false
    const triggerShutdown = (): void => {
      if (stopping) return
      stopping = true
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
      ipcChannel?.detach()

      void (async () => {
        try {
          // Strict `§8.13` order: watchdog.stop -> passes.stop -> bound.close -> state.close
          // -> onBeforeShutdownComplete (dispose LLM runtime -> closeMemory()) -> speaker.shutdownComplete().
          await detachRemoteStreams?.()
          detachRemoteStreams = undefined
          await runningHost.shutdown()
          await ipcChannel?.flush()
          if (process.connected) process.disconnect()
          resolveExit(0)
        } catch (error) {
          await closeAuxiliaryResources().catch(() => {})
          if (process.connected) process.disconnect()
          const detail = error instanceof Error ? error.message : String(error)
          process.stderr.write(`${HOST_PROGRAM_NAME}: shutdown failed: ${detail}\n`)
          resolveExit(1)
        }
      })()
    }

    const onSignal = (): void => {
      triggerShutdown()
    }

    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
    ipcChannel?.onShutdown(triggerShutdown)
  })
}

export { LocalManifestResolver, parsePluginSpecifier, type ParsedPluginSpec } from './plugin-resolver.ts'
export { DirectChatService, type DirectChatServiceOptions } from './direct-chat.ts'
export {
  startDesktopLlmRuntime,
  type DesktopLlmRuntime,
  type DesktopLlmRuntimeOptions,
} from './llm-runtime.ts'

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
