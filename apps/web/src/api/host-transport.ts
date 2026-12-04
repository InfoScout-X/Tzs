/**
 * Host credentials for the kernel composition.
 *
 * When a Host boot graph is present the page is only a kernel: `@tzs/client-connection`
 * boots from a graph row and its unary RPC falls back to the bare browser `fetch`
 * (`packages/client/connection/src/client/rpc.ts` `createWebConnectionRpc`). The
 * management API admits nothing without `x-tzs-request: 1` plus a bearer token
 * (`packages/orchestration/api/src/transport.ts` `requireSameOrigin` / `requireToken`),
 * so a kernel page that never publishes `__DSH_TRANSPORT__` sees 401 on every call —
 * `GET /api/settings/describe`, `POST /api/v1/plugins/client-status`, and everything
 * built on them.
 *
 * `installConnection` reads `globalThis.__DSH_TRANSPORT__` once, at plugin apply time
 * (`packages/client/connection/src/client/index.ts:345-354`), which runs inside
 * `bootClient`. Publishing the transport before `bootClient` is therefore the whole fix.
 *
 * Spec 19 §6.5 and the S16.2 step bound the credential to the declared Host destination:
 * a call whose absolute URL leaves that origin is refused before the token is attached and
 * before it leaves the page. Refusals name no token — the message carries origins only.
 */

import { resolveInitialHostConnection, type HostConnection } from './host-client.ts'

export interface HostTransportHooks {
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly streamBaseUrl: string
  readonly createWebSocket: (url: string) => WebSocket
}

declare global {
  var __DSH_TRANSPORT__: HostTransportHooks | undefined
  var __DSH_FILE_UPLOAD__: Pick<HostTransportHooks, 'fetch'> | undefined
}

/**
 * `new URL(...).origin` spelling of `origin`, so equivalent inputs compare equal.
 * @param origin - Host base URL as supplied by the shell or the launch query.
 * @returns the origin with no trailing slash or path.
 */
function originOf(origin: string): string {
  return new URL(origin).origin
}

/**
 * Origin of a socket URL mapped onto its HTTP equivalent.
 *
 * `openConnectionWebSocket` rewrites the protocol to `ws:`/`wss:` before calling the
 * factory (`packages/client/connection/src/client/socket.ts`), so a plain `origin`
 * comparison would reject the Host's own sockets.
 * @param target - Parsed socket URL.
 * @returns the http/https origin the socket would upgrade from.
 */
function upgradedOriginOf(target: URL): string {
  const protocol = target.protocol === 'wss:' ? 'https:' : target.protocol === 'ws:' ? 'http:' : target.protocol
  return `${protocol}//${target.host}`
}

/**
 * Resolve `input` against the bound origin and refuse anything that leaves it.
 * @param input - Relative path or absolute URL handed to the transport.
 * @param bound - Bound Host origin.
 * @param what - `fetch` or `WebSocket`, used in the refusal message.
 * @returns the absolute href on the bound origin.
 */
function boundUrl(input: string | URL, bound: string, what: 'fetch' | 'WebSocket'): string {
  const target = new URL(input instanceof URL ? input.href : input, bound)
  const actual = what === 'WebSocket' ? upgradedOriginOf(target) : target.origin
  if (actual !== bound) {
    throw new Error(`host transport: refused ${what} to ${actual}; this page is bound to ${bound}`)
  }
  return target.href
}

/**
 * `fetch` that stamps the two headers the management API requires.
 *
 * The token travels in `host-client.ts`'s `TzsHostClient` today, but that class is
 * built by `AppShell` only — a kernel page has no instance of it.
 * @param connection - Bound Host connection.
 * @param bound - Bound Host origin, pre-normalised.
 */
function credentialedFetch(connection: HostConnection, bound: string): HostTransportHooks['fetch'] {
  return async (input, init) => {
    const href = boundUrl(input, bound, 'fetch')
    const headers = new Headers(init?.headers)
    headers.set('x-tzs-request', '1')
    if (connection.token.trim().length > 0) headers.set('authorization', `Bearer ${connection.token}`)
    return globalThis.fetch(href, { ...init, headers })
  }
}

/**
 * WebSocket factory that carries the bearer token in the query string.
 *
 * The browser `WebSocket` constructor accepts no headers, so an upgraded socket cannot
 * present `authorization`. Both Host upgrade handlers (`attachRemoteStreams`,
 * `attachWebSocketServer`) read the token from the request, and the terminal one already
 * accepts `?token=` — the remote mux mirrors that. `@tzs/client-connection` supplies the
 * completed URL to this factory (`client/socket.ts` `openConnectionWebSocket`), so the
 * token rides along without touching the gateway.
 * @param connection - Bound Host connection.
 * @param bound - Bound Host origin, pre-normalised.
 */
function credentialedWebSocket(connection: HostConnection, bound: string): HostTransportHooks['createWebSocket'] {
  return (url) => {
    const href = boundUrl(url, bound, 'WebSocket')
    if (connection.token.trim().length === 0) return new WebSocket(href)
    const target = new URL(href)
    target.searchParams.set('token', connection.token)
    return new WebSocket(target.href)
  }
}

/**
 * Build the transport hooks for one Host connection.
 *
 * Split out from {@link installHostTransport} so a test can drive the credential rules
 * with a synthetic token and a local carrier, without a running page.
 * @param connection - Bound Host connection.
 * @returns hooks that attach credentials only to the bound origin.
 */
export function createHostTransport(connection: HostConnection): HostTransportHooks {
  const bound = originOf(connection.origin)
  return {
    fetch: credentialedFetch(connection, bound),
    streamBaseUrl: bound,
    createWebSocket: credentialedWebSocket(connection, bound),
  }
}

/**
 * Publish the Host transport for the kernel composition and return the connection.
 *
 * Idempotent: an already published transport (a shell that owns one, or a second
 * `boot` pass) is left untouched so the earlier owner keeps its hooks.
 * @returns the connection the published hooks are bound to.
 */
export async function installHostTransport(): Promise<HostConnection> {
  const connection = await resolveInitialHostConnection()
  const transport = globalThis.__DSH_TRANSPORT__ ??= createHostTransport(connection)
  // The modular upload service reads this hook at boot; its standalone Worker
  // has no bearer token for Desktop Host's authenticated raw upload endpoint.
  globalThis.__DSH_FILE_UPLOAD__ ??= {
    fetch: (input, init) => transport.fetch(input, { ...init, redirect: 'error' }),
  }
  return connection
}
