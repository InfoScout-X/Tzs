/**
 * The Host's half of `§8.13`.
 *
 * `protocol.ts` describes the wire and `supervisor.ts` is the Shell's policy for it; this file is
 * what the other process says. Three messages go up, one comes down, and the order matters:
 * `starting` before anything is served, the secret checked before the URL is announced, and
 * `shutdown-complete` only once the listener has actually stopped.
 *
 * What this module deliberately does not own: binding a socket, reading the state directory, and
 * choosing when to exit. Those belong to the Host program, which keeps the protocol testable
 * without a real API and keeps this file a description of a conversation rather than a second
 * process supervisor.
 * @module @tzs/desktop-ipc/host
 */

import { IpcProtocolError, isLoopbackOrigin, parseShellMessage, type HostToShell, type ShellToHost } from './protocol.ts'

/** The parent channel, narrowed to what this side needs. */
export interface HostSpeakChannel {
  /** Send one message to the Shell. */
  send(message: HostToShell): void
  /**
   * Receive raw messages from the Shell until the returned function is called.
   *
   * Raw, not parsed: the parse step is where a message from the wrong build is refused, and a
   * channel that parsed for its caller would leave the refusal impossible to test without a
   * process.
   */
  receive(handler: (raw: unknown) => void): () => void
}

/** What the Host program installs to hear about a refusal. */
export interface HostSpeakerHooks {
  /**
   * Called once when the handshake fails or a message does not fit the protocol.
   *
   * The Host's answer to either is to exit: a Host whose parent is not the Shell that launched it
   * has nobody to serve, and one that keeps serving is a process nobody can shut down through the
   * channel that opened it.
   * @param reason - what went wrong, in one English sentence for the log.
   */
  readonly onRefused?: (reason: string) => void
}

/** Arguments for {@link HostSpeaker}. */
export interface HostSpeakerOptions {
  /** The parent channel. */
  readonly channel: HostSpeakChannel
  /** The secret this process was launched with, read from `readLaunchSecret`. */
  readonly secret: string
  readonly hooks?: HostSpeakerHooks
}

/** The argv flag the Shell injects the secret under. */
export const SECRET_FLAG = '--tzs-secret'

/**
 * The argv entries that carry a launch secret, ready to append to a child's arguments.
 * @param secret - the value the Shell will expect back over the channel.
 * @returns one argv entry.
 */
export function launchSecretArgument(secret: string): string {
  return `${SECRET_FLAG}=${secret}`
}

/**
 * Read the launch secret out of a child's arguments.
 *
 * The value sits in the process's own argv, which any process running as the same user can read.
 * That is the honest limit of this handshake: it proves the message came from a Shell that knows
 * the secret this process was started with, which is what keeps a second window — or an older
 * build of the same app — from pointing this Host at something else. It is not a defence against
 * the user who launched it, and nothing that arrives this way should be trusted beyond that.
 * @param argv - arguments after the executable.
 * @returns the secret, or undefined when the flag is absent or empty.
 */
export function readLaunchSecret(argv: readonly string[]): string | undefined {
  const prefix = `${SECRET_FLAG}=`
  for (const argument of argv) {
    if (!argument.startsWith(prefix)) continue
    const value = argument.slice(prefix.length)
    return value === '' ? undefined : value
  }
  return undefined
}

/**
 * What the Host says to its Shell, in order.
 *
 * One instance per process: it records whether the handshake happened and whether a URL was ever
 * announced, so a program cannot accidentally announce twice or announce after a refusal.
 */
export class HostSpeaker {
  private readonly channel: HostSpeakChannel
  private readonly secret: string
  private readonly hooks: HostSpeakerHooks
  private stopListening: (() => void) | undefined
  private handshakeAnswer: Promise<boolean> | undefined
  private settleHandshake: ((accepted: boolean) => void) | undefined
  private announced = false
  private refused = false

  constructor(options: HostSpeakerOptions) {
    this.channel = options.channel
    this.secret = options.secret
    this.hooks = options.hooks ?? {}
  }

  /** Whether a URL was announced, which is what the Shell's startup timer waits for. */
  get isAnnounced(): boolean {
    return this.announced
  }

  /** Whether the conversation was abandoned, either by a bad secret or a bad message. */
  get isRefused(): boolean {
    return this.refused
  }

  /**
   * Tell the Shell the runtime is starting.
   *
   * Called before the socket is bound, because the Shell's startup timer starts at spawn: a Host
   * that said nothing until it had a URL would be indistinguishable from one that crashed.
   */
  starting(): void {
    this.channel.send({ type: 'starting' })
  }

  /**
   * Wait for the Shell's secret and check it against the one this process was launched with.
   *
   * The first message decides: the secret must be the first thing the Shell says, so a conversation
   * that begins with anything else is refused rather than skipped past. The returned promise
   * resolves once, so a program can await it before binding and a second caller can await the same
   * answer.
   * @returns true when the secret matched, false when the conversation was abandoned.
   */
  handshake(): Promise<boolean> {
    if (this.handshakeAnswer !== undefined) return this.handshakeAnswer
    this.handshakeAnswer = new Promise<boolean>((resolve) => {
      this.settleHandshake = resolve
      this.stopListening = this.channel.receive((raw) => {
        this.receive(raw)
      })
    })
    return this.handshakeAnswer
  }

  /**
   * Announce the listening API.
   *
   * Refuses a non-loopback URL rather than sending it: `§8.0` scopes the whole surface to loopback,
   * and a Shell that was handed `http://0.0.0.0:1234` would open a window on an address the Host
   * never should have bound.
   * @param url - origin the API is listening on.
   * @param token - bearer token the Shell hands to the panel.
   */
  announce(url: string, token: string): void {
    if (this.refused) return
    if (this.announced) throw new IpcProtocolError(`the URL ${url} was announced twice; only one URL exists per process`)
    if (!isLoopbackOrigin(url)) {
      this.refuse(`refusing to announce ${url}: the management API is loopback-only (see §8.0)`)
      return
    }
    if (token === '') {
      this.refuse('refusing to announce a URL with an empty token')
      return
    }
    this.announced = true
    this.channel.send({ type: 'url', url, token })
  }

  /**
   * Tell the Shell the shutdown finished.
   *
   * Only meaningful once the listener is closed: the Shell kills the process if this never
   * arrives, so sending it early would trade a wait for a truncated request rather than for a
   * quiet exit.
   */
  shutdownComplete(): void {
    this.stopListening?.()
    this.stopListening = undefined
    this.channel.send({ type: 'shutdown-complete' })
  }

  /** Stop listening for anything further without sending a message. */
  detach(): void {
    this.stopListening?.()
    this.stopListening = undefined
  }

  private receive(raw: unknown): void {
    let message: ShellToHost
    try {
      message = parseShellMessage(raw)
    } catch (error) {
      this.refuse(error instanceof Error ? error.message : String(error))
      return
    }
    if (message.secret !== this.secret) {
      this.refuse('the secret does not match the one this process was launched with')
      return
    }
    this.stopListening?.()
    this.stopListening = undefined
    this.settleHandshake?.(true)
    this.settleHandshake = undefined
  }

  private refuse(reason: string): void {
    if (this.refused) return
    this.refused = true
    this.detach()
    this.hooks.onRefused?.(reason)
    this.settleHandshake?.(false)
    this.settleHandshake = undefined
  }
}
