/**
 * 复用形态: F2 | 来源: packages/platform/typert-protocol:src/index.ts:404
 *
 * The desktop's capability declaration: which Remote endpoints the shipped UI
 * may rely on, which ones are optional entry points, and what the Host can
 * actually answer right now. A registered Typert descriptor is not availability
 * — its Service still has to be mounted — so the report is read from the live
 * registry and the live Cordis tree on every call, and an optional entry is
 * actionable only while its endpoint resolves there.
 *
 * Readiness (`status: 'failed'`) means a required endpoint is not callable.
 * Diagnostics carry only ids, endpoints, and Service keys: no paths, tokens, or
 * environment values.
 * @module @tzs/desktop-host/capability-manifest
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, symbols } from '@tzs/cordis'
import { remoteMethods } from '@tzs/typert-protocol'
// Type-only: pulls the `ctx.typert` merge into this program.
import type {} from '@tzs/typert-registry'

/** Whether an endpoint is a boot precondition or an optional UI entry. */
export type CapabilityRequirement = 'required' | 'optional'

/** How the endpoint becomes callable. */
export type CapabilityRegistrationKind = 'typert-manifest' | 'service-marker'

/** Where an endpoint's registration lives, and when it happens. */
export interface CapabilityRegistration {
  /** Strict generated manifest, or a live Service's `@Remote` markers. */
  readonly kind: CapabilityRegistrationKind
  /** Package that performs the registration. */
  readonly package: string
  /** `host-start` for a manifest row, `plugin-mount` for a Service fiber. */
  readonly when: 'host-start' | 'plugin-mount'
}

/** One endpoint the shipped UI calls, declared independently of its registration. */
export interface CapabilityDeclaration {
  /** Stable dotted id used by diagnostics and tests. */
  readonly id: string
  /** Canonical `<namespace>/<method>` endpoint. */
  readonly endpoint: string
  /** Cordis Service key the endpoint belongs to. */
  readonly service: string
  readonly requirement: CapabilityRequirement
  /** UI surface that calls it (`web-client`, `ui-cordis`, ...). */
  readonly consumer: string
  readonly registration: CapabilityRegistration
  /** One-line operator meaning; never a path or credential. */
  readonly summary: string
}

/** Why an endpoint is not callable. */
export type CapabilityUnavailableReason = 'not-registered' | 'service-not-mounted' | 'method-missing'

/** Resolved state of one declared endpoint. */
export interface CapabilityState extends CapabilityDeclaration {
  readonly state: 'available' | 'unavailable'
  readonly reason?: CapabilityUnavailableReason
  /** `do-not-send` tells the UI to render a disabled entry and skip the request. */
  readonly requestPolicy: 'send' | 'do-not-send'
}

/** The whole readiness picture, safe to serve to an authenticated page. */
export interface CapabilityReport {
  readonly version: 1
  readonly status: 'ready' | 'failed'
  readonly checkedAt: string
  readonly required: readonly CapabilityState[]
  readonly optional: readonly CapabilityState[]
  /** Required endpoints that are not callable, by id. */
  readonly missingRequired: readonly string[]
  readonly diagnostics: readonly string[]
}

/** One live Remote endpoint as the Gateway would claim it. */
export interface LiveRemoteEndpoint {
  readonly endpoint: string
  readonly service: string
  readonly source: CapabilityRegistrationKind
}

/** Live endpoints keyed by canonical endpoint. */
export type LiveRemoteEndpointMap = ReadonlyMap<string, LiveRemoteEndpoint>

/** Inputs of a capability evaluation; built from a real Context by {@link readCapabilities}. */
export interface CapabilityProbe {
  readonly endpoints: LiveRemoteEndpointMap
  /** Whether the Cordis Service behind an endpoint is mounted on the tree. */
  readonly serviceMounted: (service: string) => boolean
}

const MANIFEST: readonly CapabilityDeclaration[] = [
  {
    id: 'session.list',
    endpoint: 'session/list',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session list for the sidebar.',
  },
  {
    id: 'session.create',
    endpoint: 'session/create',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Create a Direct Chat session.',
  },
  {
    id: 'session.events',
    endpoint: 'session/events',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Paged session history.',
  },
  {
    id: 'session.page',
    endpoint: 'session/page',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session paging alias used by the transcript.',
  },
  {
    id: 'session.follow',
    endpoint: 'session/follow',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Live session event stream.',
  },
  {
    id: 'session.observeEvent',
    endpoint: 'session/observeEvent',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Single-session event observer.',
  },
  {
    id: 'session.state',
    endpoint: 'session/state',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session state snapshot.',
  },
  {
    id: 'session.observeState',
    endpoint: 'session/observeState',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session state stream.',
  },
  {
    id: 'session.control',
    endpoint: 'session/control',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Cross-session control stream.',
  },
  {
    id: 'session.prompt',
    endpoint: 'session/prompt',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Send a prompt.',
  },
  {
    id: 'session.cancel',
    endpoint: 'session/cancel',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Cancel the running turn.',
  },
  {
    id: 'session.updateQueue',
    endpoint: 'session/updateQueue',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Edit the queued prompts.',
  },
  {
    id: 'session.attachment',
    endpoint: 'session/attachment',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Read one attachment.',
  },
  {
    id: 'session.selectModel',
    endpoint: 'session/selectModel',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Select the session model.',
  },
  {
    id: 'session.modelCatalog',
    endpoint: 'session/modelCatalog',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Model menu for the composer.',
  },
  {
    id: 'session.initializeDefaultModel',
    endpoint: 'session/initializeDefaultModel',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Resolve the default model before the first turn.',
  },
  {
    id: 'session.rename',
    endpoint: 'session/rename',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Rename a session.',
  },
  {
    id: 'session.fork',
    endpoint: 'session/fork',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Fork a session from the map.',
  },
  {
    id: 'session.search',
    endpoint: 'session/search',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Search sessions.',
  },
  {
    id: 'session.projections',
    endpoint: 'session/projections',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session projection snapshot.',
  },
  {
    id: 'session.observeProjections',
    endpoint: 'session/observeProjections',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Session projection stream.',
  },
  {
    id: 'session.wait',
    endpoint: 'session/wait',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Await a session condition.',
  },
  {
    id: 'session.canOpenWorkspacePath',
    endpoint: 'session/canOpenWorkspacePath',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Offer "open in workspace" only when supported.',
  },
  {
    id: 'session.openWorkspacePath',
    endpoint: 'session/openWorkspacePath',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Open a workspace path from the UI.',
  },
  {
    id: 'session.workspacePathApplications',
    endpoint: 'session/workspacePathApplications',
    service: 'desktopSessionRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Workspace path applications menu.',
  },
  {
    id: 'workspace.create',
    endpoint: 'workspace/create',
    service: 'desktopWorkspaceRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Register a workspace.',
  },
  {
    id: 'workspace.initializeDefault',
    endpoint: 'workspace/initializeDefault',
    service: 'desktopWorkspaceRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Resolve the default workspace.',
  },
  {
    id: 'workspace.follow',
    endpoint: 'workspace/follow',
    service: 'desktopWorkspaceRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Workspace baseline stream; the page never reaches ready without it.',
  },
  {
    id: 'fileUploads.upload',
    endpoint: 'fileUploads/upload',
    service: 'desktopFileUploadsRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Attach a file to a prompt.',
  },
  {
    id: 'fileReferences.list',
    endpoint: 'fileReferences/list',
    service: 'desktopFileReferencesRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: '@-mention file candidates.',
  },
  {
    id: 'skills.list',
    endpoint: 'skills/list',
    service: 'desktopSessionSkillsRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Skill catalog for the composer.',
  },
  {
    id: 'commands.list',
    endpoint: 'commands/list',
    service: 'desktopSessionCommandsRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Slash-command menu.',
  },
  {
    id: 'commands.execute',
    endpoint: 'commands/execute',
    service: 'desktopSessionCommandsRpc',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/desktop-host', when: 'host-start' },
    summary: 'Run a slash command.',
  },
  {
    id: 'settings.describe',
    endpoint: 'settings/describe',
    service: 'settingsController',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/api-settings-controller', when: 'host-start' },
    summary: 'Settings namespaces; the settings mirror reads it at apply.',
  },
  {
    id: 'credentials.describe',
    endpoint: 'credentials/describe',
    service: 'credentialsController',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/api-settings-controller', when: 'host-start' },
    summary: 'Whether a credential reference is configured.',
  },
  {
    id: 'permissionPresets.catalog',
    endpoint: 'permissionPresets/catalog',
    service: 'permissionPresets',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/permission-presets', when: 'host-start' },
    summary: 'Permission preset menu.',
  },
  {
    id: 'remoteAccess.follow',
    endpoint: 'remoteAccess/follow',
    service: 'remoteAccess',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/api-remote-access', when: 'host-start' },
    summary: 'Owner access baseline; the client mounts access from it.',
  },
  {
    id: 'sessionStatus.follow',
    endpoint: 'sessionStatus/follow',
    service: 'sessionStatus',
    requirement: 'required',
    consumer: 'web-client',
    registration: { kind: 'typert-manifest', package: '@tzs/client-ui-session-status', when: 'host-start' },
    summary: 'Unread and read-position baseline the page opens first.',
  },
  {
    id: 'cordis.inventory',
    endpoint: 'dynamicCordisRunner/inventory',
    service: 'dynamicCordisRunner',
    requirement: 'optional',
    consumer: 'ui-cordis',
    registration: { kind: 'service-marker', package: '@tzs/cordis-host-runner', when: 'plugin-mount' },
    summary: 'Dynamic Cordis plugin inventory panel.',
  },
  {
    id: 'cordis.syncInspectManifest',
    endpoint: 'dynamicCordisRunner/syncInspectManifest',
    service: 'dynamicCordisRunner',
    requirement: 'optional',
    consumer: 'cordis-client-runner',
    registration: { kind: 'service-marker', package: '@tzs/cordis-host-runner', when: 'plugin-mount' },
    summary: 'Client inspect-manifest synchronization for dynamic plugins.',
  },
  {
    id: 'web.listProviders',
    endpoint: 'web/listProviders',
    service: 'web',
    requirement: 'optional',
    consumer: 'ui-settings-web-search',
    registration: { kind: 'typert-manifest', package: '@tzs/web', when: 'host-start' },
    summary: 'Registered web search and fetch providers.',
  },
  {
    id: 'agentPresets.list',
    endpoint: 'agentPresets/list',
    service: 'agentPresets',
    requirement: 'optional',
    consumer: 'ui-agent-preset',
    registration: { kind: 'typert-manifest', package: '@tzs/agent-preset-registry', when: 'host-start' },
    summary: 'Agent preset roster and default.',
  },
]

/** The declaration every packaged desktop build is measured against. */
export const DESKTOP_CAPABILITIES: readonly CapabilityDeclaration[] = MANIFEST

function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

/** Unwrap a Cordis traceable Service view to the instance carrying its markers. */
function originalOf(receiver: object): object {
  const original: unknown = Reflect.get(receiver, symbols.original)
  return isObject(original) ? original : receiver
}

/**
 * Enumerate the endpoints the Gateway would claim for this tree: strict Typert
 * registrations first, then every mounted Service exposing `@Remote` markers.
 * A descriptor alone is not enough — its Service has to exist — so callers must
 * still check {@link CapabilityProbe.serviceMounted}.
 * @param ctx - live Cordis context owning `typert`.
 * @returns endpoints keyed by canonical `<namespace>/<method>`.
 */
export function liveRemoteEndpoints(ctx: Context): LiveRemoteEndpointMap {
  const endpoints = new Map<string, LiveRemoteEndpoint>()
  for (const entry of ctx.typert.local.list()) {
    endpoints.set(`${entry.namespace}/${entry.method}`, {
      endpoint: `${entry.namespace}/${entry.method}`,
      service: entry.service,
      source: 'typert-manifest',
    })
  }
  for (const [serviceKey, definition] of Object.entries(ctx.reflect.props)) {
    if (definition.type !== 'service') continue
    const receiver: unknown = ctx.get(serviceKey)
    if (!isObject(receiver)) continue
    const original = originalOf(receiver)
    const binding: unknown = Reflect.get(original, 'typertRemote')
    if (!isObject(binding)) continue
    const namespace: unknown = Reflect.get(binding, 'namespace')
    if (typeof namespace !== 'string') continue
    for (const marker of remoteMethods(original)) {
      const endpoint = `${namespace}/${marker.exportName ?? marker.method}`
      if (endpoints.has(endpoint)) continue
      endpoints.set(endpoint, { endpoint, service: serviceKey, source: 'service-marker' })
    }
  }
  return endpoints
}

/**
 * Read the live endpoints and Service presence a report is derived from.
 * @param ctx - live Cordis context.
 * @returns the probe for {@link evaluateCapabilities}.
 */
export function probeCapabilities(ctx: Context): CapabilityProbe {
  return {
    endpoints: liveRemoteEndpoints(ctx),
    serviceMounted: (service) => isObject(ctx.get(service)),
  }
}

/**
 * Resolve one declaration against a probe.
 * @param declaration - declared endpoint.
 * @param probe - live endpoints and Service presence.
 * @returns the state, its reason when unavailable, and the UI request policy.
 */
export function resolveCapability(
  declaration: CapabilityDeclaration,
  probe: CapabilityProbe,
): CapabilityState {
  const live = probe.endpoints.get(declaration.endpoint)
  const mounted = probe.serviceMounted(live?.service ?? declaration.service)
  if (live !== undefined && mounted) {
    return { ...declaration, state: 'available', requestPolicy: 'send' }
  }
  const reason: CapabilityUnavailableReason = live === undefined
    ? (mounted ? 'method-missing' : 'not-registered')
    : 'service-not-mounted'
  return { ...declaration, state: 'unavailable', reason, requestPolicy: 'do-not-send' }
}

/**
 * Build the readiness report. Required endpoints decide `status`; an optional
 * endpoint's absence is recorded but never fails readiness.
 * @param probe - live endpoints and Service presence.
 * @param now - clock override for tests.
 * @returns the report served to the page and logged at readiness.
 */
export function evaluateCapabilities(probe: CapabilityProbe, now: number = Date.now()): CapabilityReport {
  const required = MANIFEST.filter(entry => entry.requirement === 'required')
    .map(entry => resolveCapability(entry, probe))
  const optional = MANIFEST.filter(entry => entry.requirement === 'optional')
    .map(entry => resolveCapability(entry, probe))
  const missingRequired = required.filter(entry => entry.state === 'unavailable')
  const diagnostics = missingRequired.map(entry =>
    `required Remote method unavailable: ${entry.endpoint} (${entry.reason ?? 'unknown'})`)
  return {
    version: 1,
    status: missingRequired.length === 0 ? 'ready' : 'failed',
    checkedAt: new Date(now).toISOString(),
    required,
    optional,
    missingRequired: missingRequired.map(entry => entry.id),
    diagnostics,
  }
}

/**
 * Read the report from the live tree. Nothing is cached: a Service mounted or
 * disposed after the previous read changes the next answer.
 * @param ctx - live Cordis context.
 * @param now - clock override for tests.
 * @returns the current report.
 */
export function readCapabilities(ctx: Context, now: number = Date.now()): CapabilityReport {
  return evaluateCapabilities(probeCapabilities(ctx), now)
}

/**
 * Whether the UI may issue a request for an endpoint right now. Unknown
 * endpoints answer `false`: an undeclared endpoint is not an actionable entry.
 * @param report - current report.
 * @param endpoint - canonical `<namespace>/<method>`.
 * @returns true only for a declared, available endpoint.
 */
export function canRequest(report: CapabilityReport, endpoint: string): boolean {
  return [...report.required, ...report.optional]
    .some(entry => entry.endpoint === endpoint && entry.state === 'available')
}

/** How a failed Remote call should be presented to the user. */
export type RemoteFailureKind = 'unavailable' | 'forbidden' | 'not-found' | 'other'

/** Codes that mean the endpoint itself is not served by this build. */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'gateway/invocation-unavailable',
  'gateway/definition-unavailable',
  'gateway/service-unavailable',
  'gateway/method-unavailable',
  'gateway/lookup-unavailable',
  'gateway/context-unavailable',
])

/**
 * Separate "this build does not serve the method", "this principal may not use
 * it", and "the resource the method names is gone" so a page never renders one
 * as the other. A transport 404 on a Remote endpoint means the Gateway claimed
 * no method there, which is unavailability, not a missing resource.
 * @param failure - a failed `RemoteResult`, a thrown RemoteError, or anything else.
 * @returns the presentation kind; `other` keeps the caller's own error handling.
 */
export function classifyRemoteFailure(failure: unknown): RemoteFailureKind {
  const record = isObject(failure) ? failure : {}
  const code = typeof record.code === 'string' ? record.code : undefined
  const message = typeof record.message === 'string' ? record.message : ''
  if (code !== undefined) {
    if (UNAVAILABLE_CODES.has(code)) return 'unavailable'
    if (code === 'remote-access/denied' || code === 'gateway/interactions-forbidden') return 'forbidden'
    if (code === 'not-found' || code.endsWith('/not-found') || code.endsWith('-not-found')) return 'not-found'
  }
  if (/HTTP 404|no active Remote method|is no longer mounted|not mounted/.test(message)) return 'unavailable'
  if (/HTTP 403|access denied/i.test(message)) return 'forbidden'
  return 'other'
}

/** One `HealthBoard` row for the Host's `/health` projection. */
export interface CapabilityHealth {
  readonly name: 'capabilities'
  readonly status: 'ok' | 'down'
  readonly detail: string
}

/**
 * Project the report onto the Host health board.
 * @param report - current report.
 * @returns a row whose detail never carries a path or credential.
 */
export function capabilityHealth(report: CapabilityReport): CapabilityHealth {
  if (report.status === 'ready') return { name: 'capabilities', status: 'ok', detail: 'all required Remote methods are mounted' }
  return {
    name: 'capabilities',
    status: 'down',
    detail: `missing required Remote methods: ${report.missingRequired.join(', ')}`,
  }
}

/** The wire body of `GET /api/v1/capabilities`. */
export interface CapabilityPayload extends CapabilityReport {
  readonly readiness: { readonly ready: boolean; readonly checkedAt: string }
}

/**
 * Add the explicit readiness flag the Shell renders beside diagnostics.
 * @param report - current report.
 * @returns the JSON payload served to an authenticated page.
 */
export function capabilityPayload(report: CapabilityReport): CapabilityPayload {
  return { ...report, readiness: { ready: report.status === 'ready', checkedAt: report.checkedAt } }
}

/** What the HTTP entry needs; the router supplies the reader so it can share its snapshot. */
export interface CapabilityHttpDeps {
  readonly read: () => CapabilityReport
}

/**
 * Serve `GET /api/v1/capabilities` on the Host's loopback listener. Returns
 * `false` for any other path so it composes after the API router's own routes.
 * The caller owns authentication: this handler exposes no secret and no path.
 * @param deps - report reader.
 * @returns a Node HTTP handler reporting whether it answered.
 */
export function createCapabilityHttpHandler(
  deps: CapabilityHttpDeps,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname !== '/api/v1/capabilities') return false
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET', 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'use GET' } }))
      return true
    }
    const body = JSON.stringify(capabilityPayload(deps.read()))
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    response.end(body)
    return true
  }
}
