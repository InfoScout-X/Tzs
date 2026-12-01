/**
 * The Host↔Shell process protocol (`§8.13`), and nothing else.
 *
 * The two processes are one application, so the message set is small and closed: four
 * shapes, three of them from the Host. They live here rather than in either side's source
 * because the pair has to agree on them, and a shared module is the only way that agreement
 * is a fact rather than a convention two files happen to keep.
 *
 * What this module deliberately does not own: spawning, killing and timers. Those belong to
 * the caller, which keeps the policy testable without an Electron process and keeps this file
 * a description of a wire rather than a second supervisor.
 * @module @tzs/desktop-ipc/protocol
 */

import { TzsError } from '@tzs/error'

/** `§8.13`: a Host that has not reported a URL within this long is relaunched. */
export const STARTUP_TIMEOUT_MS = 30_000

/** `§8.13`: a Host that has not confirmed shutdown within this long is killed. */
export const SHUTDOWN_TIMEOUT_MS = 10_000

/** `§8.13`: relaunches before the Shell stops trying. */
export const MAX_RESTARTS = 3

/** A message the Host sends its parent (`§8.13`). */
export type HostToShell =
  /** The runtime is starting. Sent once per process, before `url`. */
  | { readonly type: 'starting' }
  /** The management API is listening. */
  | { readonly type: 'url'; readonly url: string; readonly token: string }
  /** Graceful shutdown finished; the process is about to exit. */
  | { readonly type: 'shutdown-complete' }

/** A message the Shell sends its Host (`§8.13`). */
export type ShellToHost =
  /** The secret injected at launch, echoed back to prove the child read its own arguments. */
  { readonly type: 'secret'; readonly secret: string }

/**
 * A message that does not fit the protocol.
 *
 * The Shell's answer to this is to kill the Host: an unrecognised message from your own
 * child means the two halves were built from different versions, and guessing which fields
 * survived that mismatch is how a stale Host keeps a window open on a URL nobody vouched for.
 */
export class IpcProtocolError extends TzsError {
  constructor(message: string) {
    super(message, 'IPC_PROTOCOL')
  }
}

/** Loopback names a Host may bind and a Shell will load (`§8.0`). */
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]', 'localhost']

/**
 * Render a value for an error message without letting it decide how long the message is.
 *
 * `JSON.stringify` on a circular structure throws, and on a hostile payload it can produce
 * megabytes of text that then goes into a log line. Both are failures of the reporting, not
 * of the protocol, so neither may become the reported failure.
 * @param value - whatever arrived on the channel.
 * @returns at most a few dozen characters naming its shape.
 */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return typeof value
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' ? `type ${JSON.stringify(type.slice(0, 40))}` : 'an object with no type'
}

/**
 * Check that a URL is one this application may load into a privileged window.
 *
 * The check is not decoration: the Shell opens the returned URL in a window that carries the
 * app's preload script, so a Host that reported `https://example.com` would be handing that
 * page the same bridge. `§8.0` binds the API to loopback and `§8.13` carries the URL here, so
 * the address space is decided once, at this edge.
 * @param url - the reported address.
 * @returns whether it is a plain-http loopback origin.
 */
export function isLoopbackOrigin(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  return LOOPBACK_HOSTS.includes(parsed.hostname)
}

/**
 * Parse a message from the Host (`§8.13`).
 * @param value - whatever `process.send` delivered.
 * @returns the message.
 * @throws {IpcProtocolError} when the shape is not one of the three the protocol defines.
 */
export function parseHostMessage(value: unknown): HostToShell {
  if (typeof value !== 'object' || value === null) {
    throw new IpcProtocolError(`the host sent ${describe(value)}, not a message`)
  }
  const candidate = value as Record<string, unknown>
  switch (candidate['type']) {
    case 'starting':
      return { type: 'starting' }
    case 'url': {
      const url = candidate['url']
      const token = candidate['token']
      if (typeof url !== 'string' || !isLoopbackOrigin(url)) {
        throw new IpcProtocolError(`the host announced ${JSON.stringify(String(url).slice(0, 200))}, which is not a loopback http origin`)
      }
      if (typeof token !== 'string' || token === '') {
        throw new IpcProtocolError('the host announced its url without a token')
      }
      return { type: 'url', url, token }
    }
    case 'shutdown-complete':
      return { type: 'shutdown-complete' }
    default:
      throw new IpcProtocolError(`the host sent ${describe(value)}, which this shell does not understand`)
  }
}

/**
 * Parse a message from the Shell.
 *
 * Only one shape, and it exists so the Host can prove it was started by the Shell that owns
 * it rather than by anything else on the machine that found its entry point.
 * @param value - whatever arrived on the channel.
 * @returns the message.
 * @throws {IpcProtocolError} when the shape is wrong.
 */
export function parseShellMessage(value: unknown): ShellToHost {
  if (typeof value !== 'object' || value === null) {
    throw new IpcProtocolError(`the shell sent ${describe(value)}, not a message`)
  }
  const candidate = value as Record<string, unknown>
  if (candidate['type'] !== 'secret') {
    throw new IpcProtocolError(`the shell sent ${describe(value)}, which this host does not understand`)
  }
  const secret = candidate['secret']
  if (typeof secret !== 'string' || secret === '') {
    throw new IpcProtocolError('the shell sent an empty secret')
  }
  return { type: 'secret', secret }
}
