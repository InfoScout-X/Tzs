/**
 * The shell's supervision of one Host process (`§8.13`).
 *
 * The policy is small and the failure modes are not: a Host that never reports a URL, one
 * that dies while a window is open, one that ignores the shutdown signal. Each has a timeout
 * and a budget in the specification, and getting one wrong produces either a process that
 * lingers or a window that keeps reloading. So the decision logic lives here, driven by an
 * injected `spawn` and an injected timer — which is what lets every one of those failures be
 * tested without Electron, without a real child, and without waiting thirty seconds.
 *
 * What this class does not do: it never touches `process`, `child_process` or a window. The
 * caller supplies a channel and receives hooks. That keeps the one thing worth reviewing —
 * when to kill and when to give up — readable on a single screen.
 * @module @tzs/desktop-ipc/supervisor
 */

import {
  IpcProtocolError,
  MAX_RESTARTS,
  SHUTDOWN_TIMEOUT_MS,
  STARTUP_TIMEOUT_MS,
  parseHostMessage,
  type ShellToHost,
} from './protocol.ts'
import { mayRestart, restartDelayMs, type RestartBudget } from './residency.ts'

/** One running Host process, as the supervisor sees it. */
export interface HostChannel {
  /** Deliver a message to the child's IPC channel. */
  send(message: ShellToHost): void
  /** Signal the child. `SIGKILL` is the last resort after the shutdown window. */
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
  /**
   * Register a listener for child messages.
   * @returns an unsubscribe function.
   */
  onMessage(listener: (message: unknown) => void): () => void
  /**
   * Register a listener for child exit.
   * @returns an unsubscribe function.
   */
  onExit(listener: (code: number | null) => void): () => void
}

/** What the shell needs to open its window. */
export interface HostReady {
  /** Loopback origin the management API listens on. */
  readonly url: string
  /** Bearer token the window must present, which only this Shell and Host know. */
  readonly token: string
}

/** Where the supervisor is in its lifecycle. */
export type SupervisorState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'gave-up'

/** Timers, injected so a test does not spend thirty seconds proving a timeout. */
export interface TimerApi {
  setTimeout(action: () => void, milliseconds: number): unknown
  clearTimeout(handle: unknown): void
}

/** What the caller is told, and when. */
export interface SupervisorHooks {
  /** The Host reported a loopback origin. Called once per successful start. */
  readonly onReady?: (ready: HostReady) => void
  /** A Host said something a well-behaved Host cannot say. The process is killed. */
  readonly onProtocolError?: (error: IpcProtocolError) => void
  /** The relaunch budget is spent. The caller shows this and stops. */
  readonly onGaveUp?: (reason: string) => void
  /** The child exited, whatever the supervisor then did about it. */
  readonly onExit?: (code: number | null) => void
}

/** Construction arguments. */
export interface SupervisorOptions {
  /** Start one Host process. The argument is the relaunch count, 0 for the first. */
  readonly spawn: (attempt: number) => HostChannel
  /** Secret injected at launch and echoed back over the handshake. */
  readonly secret: string
  readonly hooks?: SupervisorHooks
  readonly timers?: TimerApi
}

const systemTimers: TimerApi = {
  setTimeout: (action, milliseconds) => setTimeout(action, milliseconds),
  clearTimeout: handle => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/**
 * Supervise the Host process for the life of the desktop window (`§8.13`).
 *
 * One instance per Shell. `start()` may be called again after `stopped` or `gave-up`, which
 * is what a user pressing "restart" does; a second call while running is a no-op rather than
 * a second child.
 */
export class HostSupervisor {
  private readonly options: SupervisorOptions
  private readonly timers: TimerApi
  private channel: HostChannel | undefined
  private detach: readonly (() => void)[] = []
  private timer: { handle: unknown } | undefined
  private used = 0
  private current: SupervisorState = 'idle'
  private stopWaiters: (() => void)[] = []

  constructor(options: SupervisorOptions) {
    this.options = options
    this.timers = options.timers ?? systemTimers
  }

  /** Where the supervision stands. */
  get state(): SupervisorState {
    return this.current
  }

  /** Relaunches spent so far, which is also the number the next spawn receives. */
  get restarts(): number {
    return this.used
  }

  /**
   * Start the Host, unless one is already running.
   *
   * A failed start still returns normally: the relaunch policy runs on its own timers, and a
   * caller that had to await success would have to reimplement the budget to know how long to
   * wait. Progress is reported through the hooks.
   */
  start(): void {
    if (this.current === 'starting' || this.current === 'ready' || this.current === 'stopping') return
    this.used = 0
    this.launch()
  }

  /**
   * Ask the Host to stop, and settle when it has.
   *
   * Sends `SIGTERM`, which is the graceful request, then waits the shutdown window before
   * `SIGKILL`. Resolves either way — a caller that had to distinguish the two would be
   * deciding what to do about a process that is gone in both cases.
   * @returns a promise that settles once the child has exited.
   */
  async stop(): Promise<void> {
    if (this.current === 'idle' || this.current === 'stopped' || this.current === 'gave-up') {
      this.current = 'stopped'
      return
    }
    const channel = this.channel
    if (channel === undefined) return
    this.current = 'stopping'
    const settled = new Promise<void>(resolve => {
      this.stopWaiters.push(resolve)
      // The window starts now. A Host that answers `shutdown-complete` clears the timer; one
      // that does not is killed, and the exit resolves the very same promise.
      this.arm(SHUTDOWN_TIMEOUT_MS, () => {
        channel.kill('SIGKILL')
      })
    })
    channel.kill('SIGTERM')
    await settled
  }

  /** Start one child and wire its events to the policy. */
  private launch(): void {
    this.current = 'starting'
    const attempt = this.used
    let channel: HostChannel
    try {
      channel = this.options.spawn(attempt)
    } catch (error) {
      this.giveUp(`the host could not be started: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.channel = channel
    this.detach = [
      channel.onMessage(message => {
        this.receive(message)
      }),
      channel.onExit(code => {
        this.exited(code)
      }),
    ]
    // The handshake goes out immediately: a Host that never receives it refuses to serve, and
    // finding that out at the thirty-second timeout would blame the wrong thing.
    channel.send({ type: 'secret', secret: this.options.secret })
    this.arm(STARTUP_TIMEOUT_MS, () => {
      // `§8.13`: no url in thirty seconds is a failed start. Killed rather than abandoned so
      // the relaunch does not race a child that is still binding its port. The exit handler
      // does the counting, so a start that never happened costs exactly one relaunch — the
      // same one an exit would have cost.
      channel.kill('SIGTERM')
    })
  }

  /** Handle one message from the child. */
  private receive(value: unknown): void {
    let message
    try {
      message = parseHostMessage(value)
    } catch (error) {
      const failure = error instanceof IpcProtocolError ? error : new IpcProtocolError(String(error))
      // A message from our own child that we do not understand means the halves were built
      // from different versions. Killing is the only safe answer: the fields we did not
      // recognise might have been the ones carrying the security decision.
      this.options.hooks?.onProtocolError?.(failure)
      this.channel?.kill('SIGTERM')
      return
    }
    switch (message.type) {
      case 'starting':
        // Already known; a Host that says it twice is harmless.
        return
      case 'url':
        this.clearTimer()
        this.current = 'ready'
        this.options.hooks?.onReady?.({ url: message.url, token: message.token })
        return
      case 'shutdown-complete':
        this.clearTimer()
        return
    }
  }

  /** Handle child exit, deciding whether to relaunch. */
  private exited(code: number | null): void {
    this.clearTimer()
    this.closeChannel()
    const wasStopping = this.current === 'stopping'
    this.options.hooks?.onExit?.(code)
    if (wasStopping) {
      this.current = 'stopped'
      this.settleStopWaiters()
      return
    }
    const budget: RestartBudget = { used: this.used, limit: MAX_RESTARTS }
    if (!mayRestart(budget)) {
      this.giveUp(`the host exited ${String(MAX_RESTARTS + 1)} times without staying up`)
      return
    }
    this.arm(restartDelayMs(this.used), () => {
      this.used += 1
      this.launch()
    })
  }

  /** Record that the budget is spent, and tell the caller. */
  private giveUp(reason: string): void {
    this.current = 'gave-up'
    this.closeChannel()
    this.settleStopWaiters()
    this.options.hooks?.onGaveUp?.(reason)
  }

  /** Arm the one timer this supervisor allows itself at a time. */
  private arm(milliseconds: number, action: () => void): void {
    this.clearTimer()
    this.timer = {
      handle: this.timers.setTimeout(() => {
        this.timer = undefined
        action()
      }, milliseconds),
    }
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    this.timers.clearTimeout(this.timer.handle)
    this.timer = undefined
  }

  private closeChannel(): void {
    const detach = this.detach
    this.detach = []
    for (const off of detach) off()
    this.channel = undefined
  }

  private settleStopWaiters(): void {
    for (const resolve of this.stopWaiters.splice(0)) resolve()
  }
}
