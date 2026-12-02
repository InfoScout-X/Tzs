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
import { writeFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { Context, symbols } from '@tzs/cordis'
import { AgentRegistry } from '@tzs/agent'
import { AgentLoop } from '@tzs/agent-loop'
import TypertGatewayService, { REMOTE_STREAM_MUX_PATH } from '@tzs/api-gateway'
import RemoteAccessService from '@tzs/api-remote-access'
import { TYPERT as remoteAccessDescriptors } from '@tzs/api-remote-access/typert'
import * as apiRemotes from '@tzs/api-remotes'
import SettingsController from '@tzs/api-settings-controller'
import { TYPERT as settingsDescriptors } from '@tzs/api-settings-controller/typert'
import SessionStatusService from '@tzs/client-ui-session-status'
import { TYPERT as sessionStatusDescriptors } from '@tzs/client-ui-session-status/typert'
import { MAX_BODY_BYTES, requireToken, writeFailure, writeTimeout, type Principal } from '@tzs/api'
import { boot, initProfile, PROFILE_PATCH_FILENAME, readProfilePatches, type ProfileContext } from '@tzs/app-boot'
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
import ConfigEditor from '@tzs/config-editor'
import { ApiError } from '@tzs/contracts'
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
import { mountDesktopSessionRpc } from './session-rpc.ts'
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

  /**
   * @param stateDir Host state directory.
   * @param sharedLlm LlmService owned by `startDesktopLlmRuntime` — the same instance the
   *   management API (`/api/v1/llm/*`) reads. When omitted (tests, embedding) the host
   *   boots a private one instead.
   */
  constructor(private readonly stateDir: string, private readonly sharedLlm?: LlmService) {}

  /** Start the Host services before serving the desktop. */
  async start(sessions: DirectChatService): Promise<void> {
    await this.ensureLoader()
    if (this.ctx === undefined) throw new Error('Desktop RPC is not started')
    await sessions.recoverRpcForks()
    await mountDesktopSessionRpc(this.ctx, sessions)
    this.sessions = sessions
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
      const configPath = join(dir, 'cordis.yml')
      try {
        await writeFile(configPath, '[]\n', { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const profile: ProfileContext = {
        name: 'desktop',
        dir,
        home,
        patchPath: join(dir, PROFILE_PATCH_FILENAME),
        installAnchor: join(dir, 'package.json'),
        cwd: this.stateDir,
        startedBundles: [],
        overlayPaths: [],
        telemetryDisabledEnv: process.env.TZS_TELEMETRY_DISABLED,
        // `tzs.plugins` (§5.5) is a Loader entry of this profile, not a host-only plugin: a
        // settings namespace is only visible to `SettingsForms` when its entry sits in the root
        // Include tree. It stays in memory, so it never lands in the operator's patch file, but it
        // must be part of every composition — a reload that dropped it would take the namespace down.
        launcherPatches: [{ insert: [{ id: PLUGINS_NAMESPACE, name: 'cordis:plugins' }] }],
      }
      const sharedLlm = this.sharedLlm
      const hostCtx = await boot('tzs', configPath, readProfilePatches('tzs', profile),
        (ctx) => {
          ctx.provide('profileContext', profile)
          ctx.loader.builtins.plugins = PluginsNamespace
          // Plugins must register against the LlmService the management API reads. Cordis
          // isolates service tables per root, so publishing the desktop runtime's instance
          // here is the only way to keep one catalog across both trees.
          if (sharedLlm !== undefined) ctx.reflect.provide('llm', unwrapTraceable(sharedLlm))
        })
      this.ctx = hostCtx
      let capturedWebServer: PluginWebServerService | undefined

      await hostCtx.plugin(SessionStore)
      await hostCtx.plugin(SessionProjectionRegistry)
      // shortcut: hosts that embed DesktopPluginHost without a shared runtime still boot a
      // private LlmService, which the management API cannot see; the desktop entry point
      // always passes one, so only embedding code can hit that split.
      if (sharedLlm === undefined) await hostCtx.plugin(LlmService)
      await hostCtx.plugin(SystemPrompt)
      await hostCtx.plugin(ToolsService)
      await hostCtx.plugin(nativeToolExecutor)
      await hostCtx.plugin(TokenMeter)
      await hostCtx.plugin(CommandRuntime)
      await hostCtx.plugin(AgentRegistry)
      await hostCtx.plugin(AgentLoop)
      await hostCtx.plugin(TypertRegistry)
      await hostCtx.plugin(RemoteAccessService)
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
      const gateway = hostCtx.get('typertGateway')
      if (hostCtx.get('typert') === undefined || hostCtx.get('remoteAccess') === undefined
        || !(gateway instanceof TypertGatewayService) || hostCtx.get('settings') === undefined
        || hostCtx.get('settingsController') === undefined || hostCtx.get('sessionStatus') === undefined
        || hostCtx.get('sessionPersistence') === undefined) {
        await hostCtx.fiber.dispose()
        throw new Error('Desktop RPC services failed to activate')
      }
      hostCtx.typert.register(validateTypertManifest('@tzs/api-remote-access', remoteAccessDescriptors))
      hostCtx.typert.register(validateTypertManifest('@tzs/api-settings-controller', settingsDescriptors))
      hostCtx.typert.register(validateTypertManifest('@tzs/client-ui-session-status', sessionStatusDescriptors))
      this.rpcGateway = gateway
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
