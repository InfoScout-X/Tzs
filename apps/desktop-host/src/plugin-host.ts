/**
 * Cordis Plugin Host container for external DSH-compatible plugins in `@tzs/desktop-host`.
 *
 * Lazily boots a dedicated Cordis `Context` providing the baseline DSH Host services
 * (`sessions`, `sessionProjections`, `llm`, `systemPrompt`, `tools`, `tokenMeter`,
 * `agents`, `commands`, `webServer`), runs {@link ExternalPluginHostLoader}, and routes
 * dynamic plugin HTTP endpoints (`/api/<plugin>/*`, `/bili/*`, etc.) into the Host's
 * loopback HTTP server.
 * @module @tzs/desktop-host/plugin-host
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { Context, symbols } from '@tzs/cordis'
import { AgentRegistry } from '@tzs/agent'
import { AgentLoop } from '@tzs/agent-loop'
import TypertGatewayService, { REMOTE_STREAM_MUX_PATH } from '@tzs/api-gateway'
import RemoteAccessService from '@tzs/api-remote-access'
import { TYPERT as remoteAccessDescriptors } from '@tzs/api-remote-access/typert'
import { TYPERT as workspaceFilesDescriptors } from '@tzs/api-workspace-files/typert'
import WorkspaceFiles from '@tzs/api-workspace-files'
import { LocalFileSystem } from '@tzs/fs-local'
import * as apiRemotes from '@tzs/api-remotes'
import SettingsController from '@tzs/api-settings-controller'
import { TYPERT as settingsDescriptors } from '@tzs/api-settings-controller/typert'
import SessionStatusService from '@tzs/client-ui-session-status'
import { TYPERT as sessionStatusDescriptors } from '@tzs/client-ui-session-status/typert'
import { MAX_BODY_BYTES, requireToken, writeFailure, writeTimeout, type Principal } from '@tzs/api'
import {
  boot,
  initProfile,
  loadProfileDirectory,
  PROFILE_PATCH_FILENAME,
  readProfilePatches,
  reportSkippedBundles,
  seedDefaultBundles,
  type ProfileContext,
} from '@tzs/app-boot'
import { bridge, DEFAULT_MAX_REQUEST_BODY_BYTES, isTrustedApiRequest, Peer } from '@tzs/client-connection'
import { FILE_UPLOAD_PATH } from '@tzs/client-file-upload'
import CommandRuntime from '@tzs/commands'
import {
  ExternalPluginHostLoader,
  PluginWebServerService,
  type LoadExternalPluginOptions,
  type LoadedExternalPluginRecord,
} from '@tzs/compat'
import { LlmService } from '@tzs/llm'
import { TYPERT as llmDescriptors } from '@tzs/llm/typert'
import { TYPERT as agentPresetDescriptors } from '@tzs/agent-preset-registry/typert'
import ConfigEditor from '@tzs/config-editor'
import SandboxBashExecutor from '@tzs/bash-sandbox'
import PermissionPresetService from '@tzs/permission-presets'
import { TYPERT as permissionPresetsDescriptors } from '@tzs/permission-presets/typert'
import SandboxPwshExecutor from '@tzs/pwsh-sandbox'
import LocalSandboxProvider from '@tzs/sandbox-local'
import SandboxPolicyService from '@tzs/sandbox-policy'
import LocalSubprocessRuntime from '@tzs/subprocess-local'
import ApprovalService from '@tzs/user-approval'
import { ApiError } from '@tzs/contracts'
import type { CredentialProvider } from '@tzs/credentials'
import { SessionStore } from '@tzs/session'
import * as sessionPersistenceSqlite from '@tzs/session-persistence-sqlite'
import { SessionProjectionRegistry } from '@tzs/session-projection'
import SettingsForms, { PluginsNamespace, PLUGINS_NAMESPACE } from '@tzs/settings'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import * as nativeToolExecutor from '@tzs/tool-executor-native'
import { ToolsService } from '@tzs/tools'
import { validateTypertManifest } from '@tzs/typert-loader'
import { TypertRegistry } from '@tzs/typert-registry'
import ScheduleService from '@tzs/schedule'
import { TYPERT as scheduleDescriptors } from '@tzs/schedule/typert'
import Storage from '@tzs/storage'
import * as storageJson from '@tzs/storage-json'
import * as storageDomain from '@tzs/storage-domain'
import { mountDesktopSessionRpc } from './session-rpc.ts'
import { readCapabilities, type CapabilityReport } from './capability-manifest.ts'
import type { DirectChatService } from './direct-chat.ts'

/**
 * Strip the Cordis traceable Proxy a Service wears when read through `ctx`.
 *
 * `Service` registers itself through `ctx.reflect.provide(name, self)`, and every read
 * routes back through `getTraceable`, which wraps the instance in a Proxy whose
 * `symbols.original` getter returns the raw instance. Publishing that Proxy into another
 * root (`ctx.reflect.provide('llm', sharedLlm)`) hands dependents the wrapper, while the
 * `typertRemote` binding still points at the raw instance: the Gateway's `readBinding`
 * compares `binding.service !== originalOf(receiver)` and refuses every Remote call on
 * the service with `has an inconsistent typertRemote binding`. Publishing the raw
 * instance keeps the identity intact and `ctx.llm` still resolves to a traced Proxy,
 * because reads go through `getTraceable` regardless of the stored value.
 * @param service - Service instance as read from another Context.
 * @returns the underlying instance when wrapped, otherwise the input.
 */
function unwrapTraceable<T extends object>(service: T): T {
  const original: unknown = Reflect.get(service, symbols.original)
  return (typeof original === 'object' && original !== null) || typeof original === 'function'
    ? original as T
    : service
}

/**
 * Bundle that owns the desktop service stack (§5.8, M2).
 *
 * Literal on purpose: `apps/desktop-host` cannot depend on `@tzs/official-bundles` (that
 * package only ships `@tzs/base`, a name no workspace project publishes), and the installer
 * writes whatever the loader can resolve. `packages/util/tzs-base` is that project.
 */
const DESKTOP_BUNDLE = 'tzs-base'

/** What a cold desktop profile starts with — the base bundle and nothing else. */
const DESKTOP_PROFILE_BUNDLES = [DESKTOP_BUNDLE] as const

/** Row inside `tzs-base/cordis.patch.yml` that owns session persistence. */
const DESKTOP_SESSION_PERSISTENCE_ROW = 'tzs-base:session-persistence'

/**
 * The bundle project `tzs-base` names: staged beside the runtime bundle inside the installer's
 * `resources/primary-runtime/packages/util/`, or at the checkout root for a source run.
 */
const BUNDLE_CHECKOUT_DIR = resolve(import.meta.dirname, '../../../packages/util/tzs-base')

/**
 * Directory holding the shipped `tzs-base` bundle, resolved once at startup.
 *
 * A desktop install has no registry dependency on `tzs-base` — it ships the project next to the
 * app — so the profile's ordinary dependency walk would report it missing and E11 would skip the
 * base layer. Both the loader and the installer ask this first.
 */
const BUNDLE_DIR = [
  resolve(import.meta.dirname, 'packages/util/tzs-base'),
  resolve(import.meta.dirname, '../packages/util/tzs-base'),
  BUNDLE_CHECKOUT_DIR,
].find(dir => existsSync(join(dir, 'package.json'))) ?? BUNDLE_CHECKOUT_DIR

/**
 * Answer for the bundle this host ships itself (§5.8).
 * @param packageName - bundle name exactly as the profile manifest spells it.
 * @returns the shipped package directory, or `undefined` to fall through to normal resolution.
 */
export function resolveDesktopBundle(packageName: string): string | undefined {
  return packageName === DESKTOP_BUNDLE ? BUNDLE_DIR : undefined
}

/**
 * Manages the runtime Cordis host environment and lifecycle for dynamically
 * loaded external plugins on `@tzs/desktop-host`.
 */
export class DesktopPluginHost {
  private ctx: Context | undefined
  private webServer: PluginWebServerService | undefined
  private loader: ExternalPluginHostLoader | undefined
  private rpcGateway: TypertGatewayService | undefined
  private rpcPeer: Peer | undefined
  private sessions: DirectChatService | undefined
  private bootPromise: Promise<ExternalPluginHostLoader> | undefined
  private disposed = false
  private stopScheduleFiber: (() => Promise<void>) | undefined

  /**
   * @param stateDir Host state directory.
   * @param sharedLlm LlmService owned by `startDesktopLlmRuntime` — the same instance the
   *   management API (`/api/v1/llm/*`) reads. When omitted (tests, embedding) the host
   *   boots a private one instead.
   */
  constructor(
    private readonly stateDir: string,
    private readonly sharedLlm?: LlmService,
    private readonly sharedCredentials?: CredentialProvider,
    private readonly modelPluginSettings?: { mount(ctx: Context): Promise<void> },
  ) {}

  /** Start the Host services before serving the desktop. */
  async start(sessions: DirectChatService): Promise<void> {
    await this.ensureLoader()
    if (this.ctx === undefined) throw new Error('Desktop RPC is not started')
    // The file panel resolves a Session's workspace root from whoever owns the Session. Direct
    // Chat sessions live in this Host's index, not the Session store, so `workspaceFiles` needs
    // this resolver to answer at all; without it every panel call is `lookup-not-found`.
    this.ctx.provide('workspaceFileScopes', { resolve: sessionId => sessions.workspaceFileScopeOf(sessionId) })
    await sessions.recoverRpcForks()
    await mountDesktopSessionRpc(this.ctx, sessions)
    this.sessions = sessions
    if (this.ctx.get('schedule') === undefined) {
      const stateDir = resolve(this.stateDir)
      await this.ctx.plugin(Storage)
      await this.ctx.plugin(storageJson, { root: join(stateDir, 'domains') })
      await this.ctx.plugin(storageDomain, { backend: 'json' })
      await this.ctx.plugin({
        name: 'desktop-schedule-activation',
        apply(ctx) {
          ctx.on('schedule/resolve-agent', sessionId => sessions.resolveRpcAgent(sessionId))
          ctx.on('schedule/enqueue', (agent, message) => sessions.enqueueScheduleMessage(agent, message))
          ctx.on('schedule/create-session', async (sessionId, spec) => {
            await sessions.createRpcSession({
              sessionId,
              cwd: spec.cwd ?? stateDir,
              ...(spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset }),
            })
          })
        },
      })
      const schedule = await this.ctx.plugin(ScheduleService, { embeddedSessionCreation: true })
      this.stopScheduleFiber = async () => { await schedule.dispose() }
      this.ctx.typert.register(validateTypertManifest('@tzs/schedule', scheduleDescriptors))
    }
  }

  /** Stop admission and timers before disposing the Direct Chat Sessions they target. */
  async stopSchedule(): Promise<void> {
    const stop = this.stopScheduleFiber
    this.stopScheduleFiber = undefined
    await stop?.()
  }

  /** Durable Schedule service shared by native Remote and desktop HTTP. */
  get schedule(): ScheduleService {
    const schedule = this.ctx?.get('schedule')
    if (schedule === undefined) throw new ApiError('internal', 'Desktop Schedule is not started')
    return schedule
  }

  /**
   * Live readiness report (`§14.2/G1`). Recomputed on every call so a Service
   * mounted or disposed after startup is reflected in the next answer.
   * @throws Error before {@link start} has created the Host context.
   */
  capabilityReport(): CapabilityReport {
    if (this.ctx === undefined) throw new Error('Desktop RPC is not started')
    return readCapabilities(this.ctx)
  }

  /** Load, preflight-check, and mount an external plugin directory onto the Cordis Host context. */
  async load(
    dirPath: string,
    options?: LoadExternalPluginOptions,
  ): Promise<LoadedExternalPluginRecord> {
    const loader = await this.ensureLoader()
    return loader.load(dirPath, options)
  }

  /** Report browser client mount outcome (`§8`); auto-rolls back Host fiber if `ok === false`. */
  async reportClientMount(
    id: string,
    ok: boolean,
    error?: string,
    generation?: string,
  ): Promise<LoadedExternalPluginRecord> {
    const loader = await this.ensureLoader()
    return loader.reportClientMount(id, ok, error, generation)
  }

  /** Unload one loaded external plugin's Cordis fiber and HTTP routes cleanly. */
  async unload(id: string): Promise<LoadedExternalPluginRecord | undefined> {
    if (this.loader === undefined) return undefined
    return this.loader.unload(id)
  }

  /** Translate the live setting to the existing Direct Chat policy, without loosening unknown bundles. */
  getDefaultDirectPermissionPreset(): 'read-only' | 'workspace-write' | 'full-access' {
    const permission = this.ctx?.get('permissionPresets')
    if (permission === undefined) return 'workspace-write'
    const preset = permission.resolve(permission.defaultPreset)
    if (preset.sandbox === 'workspace-write' && preset.approval === 'ask') return 'workspace-write'
    if (preset.sandbox === 'danger-full-access' && preset.approval === 'never') return 'full-access'
    return 'read-only'
  }

  /** Inspect live state of one plugin by id. */
  getStatus(id: string): LoadedExternalPluginRecord | undefined {
    return this.loader?.getStatus(id)
  }

  /** List live states for all tracked external plugins. */
  listStatuses(): readonly LoadedExternalPluginRecord[] {
    return this.loader?.listStatuses() ?? []
  }

  /**
   * Dispatch an incoming loopback HTTP request to plugin-registered `ctx.webServer` routes.
   * Returns `false` immediately (without booting the plugin host) when unbooted or unmatched.
   */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (this.webServer === undefined || this.disposed) return false
    return this.webServer.handleHttp(req, res)
  }

  /** Serve a claimed Remote endpoint or the Session upload on the management listener. */
  async handleRpc(req: IncomingMessage, res: ServerResponse, admit: (traceId: string) => Principal | undefined): Promise<boolean> {
    const gateway = this.rpcGateway
    const peer = this.rpcPeer
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const endpoint = /^\/api\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/.exec(url.pathname)?.[1]
    const upload = req.method === 'POST' && url.pathname === FILE_UPLOAD_PATH ? this.sessions : undefined
    if (gateway === undefined || peer === undefined || endpoint === undefined
      || (upload === undefined && this.ctx?.typert.local.get(endpoint) === undefined)) {
      return false
    }
    const traceId = randomUUID()
    res.setHeader('x-tzs-trace-id', traceId)
    const deadline = new AbortController()
    const startedAt = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!isTrustedApiRequest({ headers: req.headers, url: url.href, method: req.method, socket: req.socket }, [])) {
        throw new ApiError('unauthorized')
      }
      const principal = admit(traceId)
      if (principal === undefined) return true
      if (principal !== 'root_user') throw new ApiError('unauthorized')
      timer = setTimeout(() => {
        deadline.abort()
        if (res.destroyed || res.writableEnded) return
        if (res.headersSent) res.destroy()
        else {
          res.setHeader('connection', 'close')
          writeTimeout(res, traceId)
        }
      }, 30_000)
      timer.unref()
      const handler = upload === undefined ? gateway.unaryFetchHandler() : await upload.rpcFileUploadHandler()
      const bodyLimit = endpoint === 'session/prompt' || endpoint === 'fileUploads/upload'
        ? DEFAULT_MAX_REQUEST_BODY_BYTES
        : MAX_BODY_BYTES
      await bridge(req, res, handler, peer, bodyLimit, deadline.signal)
    } catch (error) {
      if (!res.headersSent && !res.destroyed) writeFailure(res, error, traceId)
      else if (!res.writableEnded) res.destroy()
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.ctx?.logger.debug('desktop RPC %s %s status=%s elapsedMs=%s',
        traceId, endpoint, res.statusCode, Math.round(performance.now() - startedAt))
    }
    return true
  }

  /** Serve authenticated Remote streams on the same loopback listener. */
  attachRemoteStreams(server: Server, token: string): () => Promise<void> {
    const gateway = this.rpcGateway
    const peer = this.rpcPeer
    if (gateway === undefined || peer === undefined) throw new Error('Desktop RPC is not started')
    const mux = gateway.createStreamMux()
    const tokens = new Map<string, Principal>([[token, 'root_user']])
    const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== REMOTE_STREAM_MUX_PATH) return
      try {
        // A browser `WebSocket` sets no headers, so the kernel page's socket factory
        // carries the token as `?token=` instead (`apps/web/src/api/host-transport.ts`).
        // The terminal upgrade handler accepts the same shape (`direct-chat.ts:501-503`).
        const queryToken = url.searchParams.get('token')?.trim() ?? ''
        const authorized = isTrustedApiRequest({ headers: req.headers, url: req.url, method: req.method, socket: req.socket }, [])
          && (queryToken.length > 0 ? tokens.get(queryToken) === 'root_user' : requireToken(req, tokens) === 'root_user')
        if (!authorized) throw new ApiError('unauthorized')
      } catch {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n')
        return
      }
      const onError = (): void => { socket.destroy() }
      socket.on('error', onError)
      socket.once('close', () => { socket.off('error', onError) })
      try {
        mux.handleUpgrade(req, socket, head, peer)
      } catch {
        socket.destroy()
      }
    }
    server.on('upgrade', upgrade)
    let closing: Promise<void> | undefined
    return () => {
      server.off('upgrade', upgrade)
      return closing ??= mux.close()
    }
  }

  /** Unload all mounted external plugins and dispose the Cordis plugin host context cleanly. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      await this.loader?.dispose()
    } finally {
      this.loader = undefined
      this.rpcGateway = undefined
      this.rpcPeer = undefined
      this.sessions = undefined
      this.webServer = undefined
      if (this.ctx !== undefined) {
        try {
          await this.ctx.fiber.dispose()
        } finally {
          this.ctx = undefined
        }
      }
    }
  }

  private async ensureLoader(): Promise<ExternalPluginHostLoader> {
    if (this.disposed) {
      throw new Error('DesktopPluginHost has been disposed')
    }
    if (this.loader !== undefined) return this.loader
    if (this.bootPromise !== undefined) return this.bootPromise

    this.bootPromise = (async () => {
      const home = join(this.stateDir, 'profiles')
      const dir = join(home, 'desktop')
      initProfile(dir, [])
      // §5.8: a profile nobody has touched yet gets the installation's base bundle. A profile
      // that already carries a selection, or any selection history at all, keeps exactly what
      // it has — the seeding helper refuses to write in both cases.
      // A source checkout has two module graphs: this file imports `src`, while a bundle row
      // resolving through the install anchor imports `lib`. Cordis identity is object identity
      // (`vitest.config.ts`), so a bundle-authored stack and the host's own would each provide
      // `sessions` and abort the boot. Only a built host composes the desktop from the bundle;
      // from source the bundle stays unselected and the imperative stack below owns it (§R1).
      // shortcut: an operator profile created by a built host, then booted from source, still
      // selects the bundle and its rows collide on the first settings write; upgrade when the
      // embedding path can share one module graph with the bundle.
      const builtHost = !import.meta.url.endsWith('.ts')
      seedDefaultBundles(dir, builtHost ? DESKTOP_PROFILE_BUNDLES : [])
      const configPath = join(dir, 'cordis.yml')
      try {
        await writeFile(configPath, '[]\n', { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const runtimeManifest = fileURLToPath(new URL('./tzs-desktop-runtime.json', import.meta.url))
      const installAnchor = existsSync(runtimeManifest)
        ? runtimeManifest
        : fileURLToPath(new URL('../package.json', import.meta.url))
      // Loaded before the context exists: the layer roster decides who owns the desktop
      // services below, and `readProfilePatches` reuses this load instead of doing it twice.
      const discoverable = loadProfileDirectory('tzs', dir, installAnchor, { resolveBundle: resolveDesktopBundle })
      // E11: an unreadable bundle is skipped, never fatal, and said out loud once per start.
      reportSkippedBundles('tzs', discoverable)
      const loaded = builtHost ? discoverable : { ...discoverable, layers: [] }
      const bundleOwnsDesktop = builtHost && loaded.layers.some(layer => layer.packageName === DESKTOP_BUNDLE)
      const profile: ProfileContext = {
        name: 'desktop',
        dir,
        home,
        patchPath: join(dir, PROFILE_PATCH_FILENAME),
        installAnchor,
        resolveBundle: resolveDesktopBundle,
        cwd: this.stateDir,
        startedBundles: loaded.layers.map(layer => layer.packageName),
        overlayPaths: [],
        telemetryDisabledEnv: process.env.TZS_TELEMETRY_DISABLED,
        // `tzs.plugins` (§5.5) is a Loader entry of this profile, not a host-only plugin: a
        // settings namespace is only visible to `SettingsForms` when its entry sits in the root
        // Include tree. It stays in memory, so it never lands in the operator's patch file, but it
        // must be part of every composition — a reload that dropped it would take the namespace down.
        launcherPatches: [
          { insert: [{ id: PLUGINS_NAMESPACE, name: 'cordis:plugins' }] },
          // The bundle resolves its state root from `$TZS_HOME`, which is not where a desktop
          // install keeps sessions (`--state-dir` wins). Pin it here, in memory only, so both
          // owners of a profile write session data to the same place.
          ...bundleOwnsDesktop
            ? [{ id: DESKTOP_SESSION_PERSISTENCE_ROW, config: { root: join(resolve(this.stateDir), 'sessions') } }]
            : [],
        ],
      }
      const sharedLlm = this.sharedLlm
      const hostCtx = await boot('tzs', configPath, readProfilePatches('tzs', profile, loaded),
        (ctx) => {
          ctx.provide('profileContext', profile)
          ctx.loader.builtins.plugins = PluginsNamespace
          // Plugins must register against the LlmService the management API reads. Cordis
          // isolates service tables per root, so publishing the desktop runtime's instance
          // here is the only way to keep one catalog across both trees.
          if (sharedLlm !== undefined) ctx.reflect.provide('llm', unwrapTraceable(sharedLlm))
          if (this.sharedCredentials !== undefined) ctx.reflect.provide('credentials', this.sharedCredentials)
        },
        // Bare `@tzs/*` rows in a bundle patch belong to this installation, not to the profile
        // project: without the anchor they would resolve against the profile, which has no
        // node_modules until something is installed into it.
        pathToFileURL(installAnchor).href)
      this.ctx = hostCtx
      if (sharedLlm !== undefined) {
        hostCtx.effect(() => unwrapTraceable(sharedLlm).forwardCatalogEvents(hostCtx), 'Desktop shared LLM catalog events')
      }
      let capturedWebServer: PluginWebServerService | undefined

      if (!bundleOwnsDesktop) {
        // The host's own composition, used whenever the profile carries no desktop bundle: a
        // fresh checkout before `tzs-base` is installed, a profile whose bundle was removed,
        // and every embedding test. A selected, loadable `tzs-base` replaces all of it (§R1).
        await hostCtx.plugin(SessionStore)
        await hostCtx.plugin(SessionProjectionRegistry)
        // The confinement chain. `PermissionPresetService` (further down) refuses to compose
        // over an executor that does not confine, because every preset bundles a sandbox mode,
        // and it reads that mode from `ctx.shell.sandboxMode` — so the platform's confining
        // executor has to be mounted before it, over a `sandboxPolicy` that names its roots.
        await hostCtx.plugin(LocalSubprocessRuntime)
        await hostCtx.plugin(LocalSandboxProvider)
        await hostCtx.plugin(SandboxPolicyService, {
          mode: 'workspace-write',
          workspaceRoot: resolve(this.stateDir),
        })
        await hostCtx.plugin(process.platform === 'win32' ? SandboxPwshExecutor : SandboxBashExecutor)
        await hostCtx.plugin(ApprovalService, { policy: 'ask' })
        // shortcut: hosts that embed DesktopPluginHost without a shared runtime still boot a
        // private LlmService, which the management API cannot see; the desktop entry point
        // always passes one, so only embedding code can hit that split.
        if (sharedLlm === undefined) await hostCtx.plugin(LlmService)
        await hostCtx.plugin(SystemPrompt)
        // The composed filesystem every `fs` consumer reads; the profile bundle mounts the same
        // provider as its `fs` row, and `workspaceFiles` cannot activate without it.
        await hostCtx.plugin(LocalFileSystem)
        await hostCtx.plugin(ToolsService)
        await hostCtx.plugin(nativeToolExecutor)
        await hostCtx.plugin(TokenMeter)
        await hostCtx.plugin(CommandRuntime)
        await hostCtx.plugin(AgentRegistry)
        await hostCtx.plugin(AgentLoop)
        // The permission presets Remote service. Mounted after the agent registry because it
        // pins a preset onto every Agent at `agent/created`, and before the Gateway because the
        // Gateway resolves receivers per call by looking the service up on this same tree.
        await hostCtx.plugin(PermissionPresetService)
        await hostCtx.plugin(TypertRegistry)
        await hostCtx.plugin(RemoteAccessService)
        // The workspace file panel's Remote (`workspaceFiles/*`). A built host mounts the same
        // service from the profile's `tzs-base` row; this keeps a bundle-less host answering.
        await hostCtx.plugin(WorkspaceFiles)
        // `SessionStatusService` is a Remote service the Web client treats as a required
        // entry (`packages/client/web/src/boot-client.ts` `requiredClientEntryNames`): its
        // `sessionStatus/follow` stream is what the page opens first. Without it every
        // generation fails with `no active Remote method exports this endpoint` and the
        // connection controller retries forever. It injects `sessions` and
        // `sessionPersistence`, so both mounts must precede it; `TypertGatewayService`
        // resolves receivers per call and only needs them to exist by then.
        await hostCtx.plugin(sessionPersistenceSqlite, {
          root: join(resolve(this.stateDir), 'sessions'),
          compression: 'none',
          listConcurrency: 2,
          frameEvents: 64,
        })
        await hostCtx.plugin(SessionStatusService)
        await hostCtx.plugin(TypertGatewayService)
        // `@tzs/api-remotes` is the sole caller of `typertGateway.registerRemoteEvents`, i.e. the
        // only supply for the `$events` stream the page opens in every generation. Without it the
        // Gateway answers `gateway/service-unavailable` and the connection controller retries
        // forever (`packages/api/gateway/src/index.ts:535-563`). It injects `typertGateway`, so it
        // mounts after the Gateway, and it reads no other service.
        await hostCtx.plugin(apiRemotes)
        await hostCtx.plugin(ConfigEditor)
        await hostCtx.plugin(SettingsForms)
        await hostCtx.plugin(SettingsController)
      }
      const gateway = hostCtx.get('typertGateway')
      // Presence, not identity: when the profile's `tzs-base` supplies the gateway it arrives
      // through the Loader's bare-specifier resolution, which can be a second module instance of
      // `@tzs/api-gateway` than the one this file imports — `instanceof` would reject a healthy
      // tree there. Everything downstream (`typert.register`, `Peer`) fails loudly on a wrong shape.
      if (hostCtx.get('typert') === undefined || hostCtx.get('remoteAccess') === undefined
        || gateway === undefined || hostCtx.get('settings') === undefined
        || hostCtx.get('settingsController') === undefined || hostCtx.get('sessionStatus') === undefined
        || hostCtx.get('sessionPersistence') === undefined || hostCtx.get('permissionPresets') === undefined
        || hostCtx.get('fs') === undefined || hostCtx.get('workspaceFiles') === undefined) {
        await hostCtx.fiber.dispose()
        throw new Error('Desktop RPC services failed to activate')
      }
      await this.modelPluginSettings?.mount(hostCtx)
      hostCtx.typert.register(validateTypertManifest('@tzs/api-remote-access', remoteAccessDescriptors))
      hostCtx.typert.register(validateTypertManifest('@tzs/api-settings-controller', settingsDescriptors))
      // The file panel's six endpoints. `handleRpc` admits an endpoint only when `typert.local`
      // already owns it, so the mounted `workspaceFiles` service alone still answered 404 until
      // this line existed (R01/R02); ordering after the service's mount keeps its lookups live.
      hostCtx.typert.register(validateTypertManifest('@tzs/api-workspace-files', workspaceFilesDescriptors))
      hostCtx.typert.register(validateTypertManifest('@tzs/client-ui-session-status', sessionStatusDescriptors))
      // `handleRpc` admits an `/api/<ns>/<method>` request only when `typert.local` already owns
      // the endpoint, so a Remote service that merely sits on the tree stays unreachable (404)
      // until its manifest is committed here. The three rows above are registered for the same
      // reason; `permissionPresets` is the presets catalog the settings page and the composer
      // both read.
      hostCtx.typert.register(validateTypertManifest('@tzs/permission-presets', permissionPresetsDescriptors))
      hostCtx.typert.register(validateTypertManifest('@tzs/llm', llmDescriptors))
      // The desktop uses its built-in Agent composition. Keep the optional registry's
      // endpoints known to the Gateway so clients receive its typed unavailable result.
      hostCtx.typert.register(validateTypertManifest('@tzs/agent-preset-registry', agentPresetDescriptors))
      this.rpcGateway = gateway as TypertGatewayService
      this.rpcPeer = new Peer(hostCtx, { principal: { kind: 'owner' } })
      await hostCtx.plugin({
        name: 'desktop-plugin-webserver',
        apply(webCtx) {
          capturedWebServer = new PluginWebServerService(webCtx)
        },
      })
      const loader = new ExternalPluginHostLoader({
        // These legacy plugins are outside the profile Loader's entry tree.
        // Expose no Loader through their optional reload probes.
        hostContext: hostCtx.extend({ loader: undefined }),
        ...(capturedWebServer === undefined ? {} : { webServer: capturedWebServer }),
        availableServices: ['commands', 'agents', 'tools', 'llm', 'webServer', 'typert', 'remoteAccess', 'typertGateway', 'settings'],
        // External plugin settings live beside the profile (they can never be composed into its
        // patch), so a restart resolves the same stored row instead of schema defaults.
        resolveInitialConfig(id) {
          return hostCtx.configEditor.externalConfig(id)
        },
        // The plugin fiber is mounted outside the Loader tree; adopt it so `settings.describe()`
        // publishes its schema and `settings.mutate()` can write the stored row.
        registerConfigEntry({ id, name, config, fiber }) {
          hostCtx.configEditor.adopt({
            id,
            options: { id, name, config },
            fiber,
            parent: { tree: { ctx: fiber.ctx } },
          } as never)
        },
        anchorURLs: [import.meta.url],
      })

      this.webServer = capturedWebServer
      this.loader = loader
      return loader
    })()

    try {
      return await this.bootPromise
    } finally {
      this.bootPromise = undefined
    }
  }
}
