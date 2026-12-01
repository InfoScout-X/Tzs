/**
 * The listener itself (`§8.0`).
 *
 * Bound to `127.0.0.1` on port 0 unless told otherwise: `§8.0` puts the whole surface behind
 * loopback, and a fixed port is something a hostile local process can race for. The port the
 * kernel picked is reported back so the shell can hand the URL to a browser.
 * @module @tzs/api/server
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Api, type ApiDeps } from './routes.ts'
import type { Principal } from './transport.ts'

/** Optional handler for non-`/api/v1/*` requests (e.g. static SPA assets & `/modules/*`). */
export type NonApiFallbackHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  admit: (traceId: string) => Principal | undefined,
) => boolean | Promise<boolean>

/** What `listen` reports once the socket is open. */
export interface Bound {
  readonly server: Server
  readonly host: string
  readonly port: number
  /** `http://127.0.0.1:<port>`, the origin a panel or a `curl` is handed. */
  readonly origin: string
  close(): Promise<void>
}

/**
 * Where to bind.
 *
 * `port: 0` asks the kernel for a free port. A host other than `127.0.0.1` is refused rather
 * than accepted quietly: `§8.0` scopes the API to loopback, and a build that let the host be
 * configured would eventually be configured to `0.0.0.0` by somebody who meant well.
 */
export interface ListenOptions {
  readonly port?: number
  readonly host?: string
  /** Optional handler invoked for requests whose pathname does not start with `/api/v1`. */
  readonly fallbackHandler?: NonApiFallbackHandler
}

const LOOPBACK = '127.0.0.1'

/**
 * Start serving.
 * @param deps - engine, read model and tokens.
 * @param options - where to bind.
 * @returns the bound socket and a `close` that waits for in-flight requests.
 */
export async function listen(deps: ApiDeps, options: ListenOptions = {}): Promise<Bound> {
  const host = options.host ?? LOOPBACK
  if (host !== LOOPBACK && host !== '::1') {
    throw new Error(`the management API is loopback-only; refusing to bind ${host} (see §8.0)`)
  }
  const api = new Api(deps)
  const fallback = options.fallbackHandler
  const server = createServer((request, response) => {
    // `§8.0`: a handler that throws must still produce the envelope, and an unhandled
    // rejection inside a `node:http` listener terminates the process.
    void (async () => {
      const rawUrl = request.url ?? '/'
      const pathname = rawUrl.split('?', 1)[0] ?? '/'
      if (fallback !== undefined && !pathname.startsWith('/api/v1')) {
        const handled = await fallback(request, response, (traceId) => api.admitFallback(request, response, traceId))
        if (handled) return
      }
      await api.handle(request, response)
    })().catch(() => {
      if (!response.headersSent && !response.writableEnded) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      }
      if (!response.writableEnded) {
        response.end()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  let closing: Promise<void> | undefined
  return {
    server,
    host,
    port: address.port,
    origin: `http://${host}:${String(address.port)}`,
    close(): Promise<void> {
      // Held, not re-run: `§8.13` gives the Shell a shutdown timer and an escalates-to-SIGKILL
      // path, and both reach `close` a second time. A second `server.close()` rejects with
      // `ERR_SERVER_NOT_RUNNING`, which would turn a successful stop into a failed one.
      closing ??= new Promise<void>((resolve, reject) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.()
        }, 500)
        forceTimer.unref?.()
        server.close((error) => {
          clearTimeout(forceTimer)
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
          else resolve()
        })
        // Immediately close idle HTTP keep-alive sockets (e.g. fetch/Electron connection pools)
        // so graceful §8.13 shutdown does not hang waiting for keep-alive expiry.
        server.closeIdleConnections?.()
      })
      return closing
    },
  }
}
