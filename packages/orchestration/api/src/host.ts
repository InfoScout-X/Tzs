/**
 * The Host program's composition: everything `§8.0` and `§8.13` need, in the order they are
 * needed.
 *
 * The listener exists before the URL is announced, the URL is announced before anything else can
 * use it, stale effects and outbox rows are reclaimed before periodic passes begin, and on
 * shutdown the passes stop first, then the listener closes, then the state directory and lock are
 * released, and only last is `shutdown-complete` announced to the Shell.
 * @module @tzs/api/host
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { Server } from 'node:http'
import { resolve } from 'node:path'
import { utcNow } from '@tzs/contracts'
import {
  EffectQueue,
  Engine,
  HealthBoard,
  OutboxService,
  Passes,
  Queries,
  WatchdogService,
  type EffectHandlers,
  type InterventionDecideOptions,
  type OutboxTransport,
  type WorkerSlots,
} from '@tzs/core'
import { openStateDirectory, type OpenedState, type Store } from '@tzs/orchestration-store'
import type { HostSpeakChannel } from '@tzs/desktop-ipc'
import { HostSpeaker } from '@tzs/desktop-ipc'
import type {
  ApiDeps,
  LlmManagementPort,
  MemorySearchHandler,
  BundleManagementPort,
  ContextHealthPort,
  PluginInstallHandler,
  RateLimitOptions,
  ScheduleManagementPort,
  TaskRuntimePort,
  WorkbenchManagementPort,
} from './routes.ts'
import type { DirectChatPort } from './direct-chat-types.ts'
import type { V03ManagementPort } from './v03-routes.ts'
import { listen, type Bound, type ListenOptions } from './server.ts'
import type { Principal } from './transport.ts'

/** The clock the Host reads. Everything the API reports comes from one function so a test can move it. */
export type Clock = () => number

/** Core Host services exposed to {@link HostOptions.configureRuntime} before passes start. */
export interface HostRuntimeContext {
  readonly store: Store
  readonly engine: Engine
  readonly healthBoard: HealthBoard
  readonly watchdog: WatchdogService
  readonly effects: EffectQueue
}

/** Optional runtime wiring returned by {@link HostOptions.configureRuntime}. */
export interface HostRuntimeWiring {
  readonly effectHandlers?: EffectHandlers
  readonly workerSlotUsage?: () => ReturnType<WorkerSlots['usage']>
  readonly onTicketStopped?: (ticketId: string) => Promise<void> | void
  /** Optional periodic Watchdog scan; the Host owns its start and strictly-ordered stop. */
  readonly watchdogScanner?: {
    start(): void
    stop(): Promise<void>
  }
}

/** What a Host needs before it can serve. */
export interface HostOptions {
  /** Directory holding `orchestrator.sqlite`; created when absent. */
  readonly stateDirectory: string
  /** Parent channel. Absent for a Host started by hand, which then announces nothing. */
  readonly channel?: HostSpeakChannel
  /** The secret this process was launched with, when it was launched by a Shell. */
  readonly secret?: string
  /** Where to bind; the default lets the kernel pick a loopback port. */
  readonly listen?: ListenOptions
  /** Version reported by `/state`. */
  readonly version?: string
  /** Build identity reported by `/state`. */
  readonly build?: string
  /** Called once the listener is up, whether or not a Shell is listening. */
  readonly onReady?: (ready: HostReady) => void
  /** Called when the Shell's secret does not check out, or a message does not fit. */
  readonly onRefused?: (reason: string) => void
  /** Optional handlers registered on the durable {@link EffectQueue}. */
  readonly effectHandlers?: EffectHandlers
  readonly workerSlotUsage?: () => ReturnType<WorkerSlots['usage']>
  /** Optional delivery transport enabling the durable {@link OutboxService}. */
  readonly outboxTransport?: OutboxTransport
  /** Optional directory where oversized HTTP bodies (`>1 MiB`) are spilled (`§11.1`). */
  readonly spillDirectory?: string
  /** Optional sliding-window rate limit for HTTP requests (`§8.0`). */
  readonly rateLimit?: RateLimitOptions
  /** Optional server processing timeout in milliseconds (`§8.0`, default 30 s). */
  readonly requestTimeoutMs?: number
  /** Optional `§8.9 GET /memory/search` backend port. */
  readonly memorySearch?: MemorySearchHandler
  /** Number of sessions with running or queued work for `GET /state`. */
  readonly activeSessions?: () => number
  /** Optional `§8.10 POST /plugins/install` backend port. */
  readonly pluginInstaller?: PluginInstallHandler
  /** Optional `§6.1` bundle transaction port; absent means the bundle routes answer `503`. */
  readonly pluginBundles?: BundleManagementPort
  /** Optional `§S18.6` shared context-runtime health port; absent means `/health` omits `context`. */
  readonly contextHealth?: ContextHealthPort
  /** Optional LLM registry and account-pool inspection/management port. */
  readonly llm?: LlmManagementPort
  /** Optional task workspace binding, run-log, and SSE streaming port. */
  readonly taskRuntime?: TaskRuntimePort
  /** Optional workbench plugin, skills, and MCP preset port. */
  readonly workbench?: WorkbenchManagementPort
  /** Optional §6.2 Direct Chat, Attachment, PTY, Browser, LSP, and Schedule port. */
  readonly directChat?: DirectChatPort
  readonly schedule?: ScheduleManagementPort
  readonly v03?: V03ManagementPort
  /** Optional `§14.2/G1` readiness report served by `GET /capabilities`. */
  readonly capabilities?: () => unknown
  /** Optional supplier of `§8.8` intervention decision guards and execution callback. */
  readonly interventionOptions?: () => InterventionDecideOptions
  /** Optional cadence override for {@link Passes} in milliseconds (default 2,000 ms). */
  readonly passIntervalMs?: number
  /** Optional clock override returning epoch milliseconds. */
  readonly now?: Clock
  /**
   * Optional async setup hook invoked after `engine`, `watchdog`, `healthBoard`, and `effects`
   * are constructed and strictly before stale-effect reclaim and periodic passes begin.
   * Allows hosts such as `@tzs/desktop-host` to wire `WorkerRuntime` and `memory-consolidate`
   * handlers without circular construction.
   */
  readonly configureRuntime?: (
    context: HostRuntimeContext,
  ) => Promise<HostRuntimeWiring | void> | HostRuntimeWiring | void
  /**
   * Optional async cleanup hook executed strictly after `state.close()` and before
   * `speaker.shutdownComplete()` (`§8.13`), so auxiliary resources (such as LLM runtimes
   * and memory databases) finish closing before the parent Shell is notified.
   */
  readonly onBeforeShutdownComplete?: () => Promise<void> | void
}

/** What a running Host hands back. */
export interface HostReady {
  /** Loopback origin the API answers on. */
  readonly origin: string
  /** Bearer token the panel must send. Never logged, never written to disk. */
  readonly token: string
  /** The open state directory, for a caller that wants to inspect what this Host owns. */
  readonly state: OpenedState
}

/** A Host that is serving, plus its composed runtime services and the one way to stop it. */
export interface RunningHost {
  readonly ready: HostReady
  /** Underlying loopback HTTP server (used by desktop-host to attach WS terminal upgrades). */
  readonly server: Server
  readonly engine: Engine
  readonly queries: Queries
  readonly healthBoard: HealthBoard
  readonly watchdog: WatchdogService
  readonly effects: EffectQueue
  readonly outbox?: OutboxService
  readonly passes: Passes
  /**
   * Stop strictly in `§8.13` order: stop periodic passes, close the HTTP listener so no new
   * request arrives, close SQLite and release the directory lock, and only then announce
   * `shutdown-complete` to the Shell.
   */
  shutdown(): Promise<void>
}

/**
 * A bearer token for this process.
 *
 * `~11n` rather than a fixed-width slice: the value only has to be unguessable to another process
 * on the same machine, and 128 bits of randomness is the point at which guessing stops being the
 * cheapest attack. It lives in memory and in the Shell's message, never on disk.
 * @returns 32 lower-case hex characters.
 */
export function mintToken(): string {
  return randomBytes(16).toString('hex')
}

/**
 * Start a Host: open the state directory, wire core services, reclaim stale work, bind the API,
 * do the handshake, announce, and start periodic passes.
 *
 * The handshake runs *after* the socket is bound and *before* the URL is announced. Binding first
 * means the Shell's 30s startup timer cannot expire while a slow disk is opening a migrated
 * database; announcing last means a Host whose parent is not the Shell never hands a token to
 * anyone. On refusal the listener is closed again before the error is thrown, so a refused start
 * leaves no port open behind it.
 * @param options - where state lives, who to talk to, and what to report about the build.
 * @returns the running Host, or a rejection after releasing everything it had opened.
 * @throws DirectoryLockedError when another live Host holds `stateDirectory`.
 * @throws when the Shell's secret does not match, or the protocol is violated.
 */
export async function startHost(options: HostOptions): Promise<RunningHost> {
  const directory = resolve(options.stateDirectory)
  mkdirSync(directory, { recursive: true })
  const clock: Clock = options.now ?? (() => Date.parse(nowIso()))
  const startedAt = new Date(clock()).toISOString()
  const state = await openStateDirectory({ directory })
  let bound: Bound | undefined
  let speaker: HostSpeaker | undefined
  let passes: Passes | undefined
  let watchdog: WatchdogService | undefined
  let watchdogScanner: HostRuntimeWiring['watchdogScanner']
  try {
    const healthBoard = new HealthBoard({ now: clock })
    watchdog = new WatchdogService(state.store, { now: clock, healthBoard })
    const outbox =
      options.outboxTransport === undefined
        ? undefined
        : new OutboxService(state.store, options.outboxTransport, { now: clock, healthBoard })
    const effectHandlers: EffectHandlers = { ...options.effectHandlers }
    const effects = new EffectQueue(state.store, effectHandlers, {
      now: clock,
      onChange: () => {
        passes?.poke()
      },
    })

    // Reclaim any rows left `running`/`sending` by a crashed process before passes are created/started.
    effects.reclaimStale()
    outbox?.reclaimStale()

    passes = new Passes(
      async () => {
        if (Object.keys(effectHandlers).length > 0) {
          await effects.drain()
        }
        if (outbox !== undefined) {
          await outbox.drain()
          await outbox.reconcileUnknown()
        }
      },
      {
        ...(options.passIntervalMs === undefined ? {} : { intervalMs: options.passIntervalMs }),
        onError: (error) => {
          const detail = error instanceof Error ? error.message : String(error)
          healthBoard.report('passes', 'degraded', detail)
        },
      },
    )

    const engine = new Engine(state.store, {
      now: clock,
      wake: () => {
        passes?.poke()
      },
    })

    const runtimeWiring = await options.configureRuntime?.({
      store: state.store,
      engine,
      healthBoard,
      watchdog,
      effects,
    })
    if (runtimeWiring?.effectHandlers !== undefined) {
      Object.assign(effectHandlers, runtimeWiring.effectHandlers)
    }
    watchdogScanner = runtimeWiring?.watchdogScanner

    const queries = new Queries(state.store, {
      version: options.version ?? '0.0.0',
      build: options.build ?? 'dev',
      startedAt,
      healthBoard,
      ...(options.activeSessions === undefined ? {} : { activeSessions: options.activeSessions }),
      watchdogHeartbeat: () => watchdog?.heartbeat() ?? { status: 'healthy', at: new Date(clock()).toISOString() },
      ...(runtimeWiring?.workerSlotUsage === undefined ? {} : { workerSlotUsage: runtimeWiring.workerSlotUsage }),
    })
    const token = mintToken()
    const tokens: ReadonlyMap<string, Principal> = new Map([[token, 'root_user']])
    const apiDeps: ApiDeps = {
      engine,
      queries,
      tokens,
      ...(options.spillDirectory === undefined ? {} : { spillDirectory: options.spillDirectory }),
      ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
      ...(options.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.memorySearch === undefined ? {} : { memorySearch: options.memorySearch }),
      ...(options.pluginInstaller === undefined
        ? {}
        : { pluginInstaller: options.pluginInstaller }),
      ...(options.pluginBundles === undefined
        ? {}
        : { pluginBundles: options.pluginBundles }),
      ...(options.contextHealth === undefined
        ? {}
        : { contextHealth: options.contextHealth }),
      ...(options.llm === undefined ? {} : { llm: options.llm }),
      ...(options.taskRuntime === undefined ? {} : { taskRuntime: options.taskRuntime }),
      ...(options.workbench === undefined ? {} : { workbench: options.workbench }),
      ...(options.directChat === undefined ? {} : { directChat: options.directChat }),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      ...(options.v03 === undefined ? {} : { v03: options.v03 }),
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.interventionOptions === undefined
        ? {}
        : { interventionOptions: options.interventionOptions }),
      ...(runtimeWiring?.onTicketStopped === undefined
        ? {}
        : { onTicketStopped: runtimeWiring.onTicketStopped }),
    }
    bound = await listen(apiDeps, options.listen ?? {})
    if (options.channel !== undefined) {
      // A channel with no secret would mean serving without checking who asked. The Shell
      // always passes one (`§8.13`), so its absence is a wiring mistake worth stopping for
      // rather than a Host that quietly trusts its parent.
      if (options.secret === undefined) {
        throw new Error('a Host with a parent channel must be launched with a secret (see §8.13)')
      }
      speaker = new HostSpeaker({
        channel: options.channel,
        secret: options.secret,
        ...(options.onRefused === undefined ? {} : { hooks: { onRefused: options.onRefused } }),
      })
      speaker.starting()
      const accepted = await speaker.handshake()
      if (!accepted) throw new Error('the host refused this launch: the handshake did not complete')
      speaker.announce(bound.origin, token)
    }

    passes.start()
    watchdogScanner?.start()

    const ready: HostReady = { origin: bound.origin, token, state }
    options.onReady?.(ready)

    const activePasses = passes
    const activeWatchdog = watchdog
    let stopping: Promise<void> | undefined
    return {
      ready,
      server: bound.server,
      engine,
      queries,
      healthBoard,
      watchdog: activeWatchdog,
      effects,
      ...(outbox === undefined ? {} : { outbox }),
      passes: activePasses,
      shutdown(): Promise<void> {
        // Strictly ordered per `§8.13` and idempotent when called more than once.
        stopping ??= (async () => {
          await watchdogScanner?.stop()
          activeWatchdog.stop('Host shutting down')
          await activePasses.stop()
          await bound?.close()
          await state.close()
          await options.onBeforeShutdownComplete?.()
          speaker?.shutdownComplete()
        })()
        return stopping
      },
    }
  } catch (error) {
    // Every branch above opened something; a refused start must not leave a port or a lock behind.
    await watchdogScanner?.stop().catch(() => undefined)
    watchdog?.stop('Host startup aborted')
    await passes?.stop()
    speaker?.detach()
    await bound?.close()
    await state.close()
    throw error
  }
}

/** The `startHost` clock, kept separate so a test can replace it without reaching into the Engine. */
function nowIso(): string {
  return utcNow()
}
