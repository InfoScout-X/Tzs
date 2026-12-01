/**
 * `§8.13` supervision: the timeouts, the budget, and the handshake.
 *
 * Everything here runs on a fake channel and a fake clock, which is the point: proving that a
 * silent Host is killed at thirty seconds must not take thirty seconds, and a real child
 * would make the test measure the operating system instead of the policy.
 */
import { describe, expect, it } from 'vitest'
import { HostSupervisor, type HostChannel, type TimerApi } from '../src/index.ts'

/** A channel that records what the supervisor did to it and lets a test drive it. */
class FakeChannel implements HostChannel {
  readonly sent: unknown[] = []
  readonly signals: string[] = []
  private messageListeners: ((message: unknown) => void)[] = []
  private exitListeners: ((code: number | null) => void)[] = []

  send(message: unknown): void {
    this.sent.push(message)
  }

  kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.signals.push(signal)
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.push(listener)
    return () => {
      this.messageListeners = this.messageListeners.filter(entry => entry !== listener)
    }
  }

  onExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.push(listener)
    return () => {
      this.exitListeners = this.exitListeners.filter(entry => entry !== listener)
    }
  }

  /** Deliver a message as if the child had sent it. */
  emit(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message)
  }

  /** Report the child exited. */
  exit(code: number | null = 0): void {
    for (const listener of [...this.exitListeners]) listener(code)
  }
}

/** Timers that fire only when a test says so. */
class FakeTimers implements TimerApi {
  private nextHandle = 1
  readonly armed = new Map<number, { action: () => void; milliseconds: number }>()

  setTimeout(action: () => void, milliseconds: number): unknown {
    const handle = this.nextHandle++
    this.armed.set(handle, { action, milliseconds })
    return handle
  }

  clearTimeout(handle: unknown): void {
    this.armed.delete(handle as number)
  }

  /** The one timer currently armed, or a failure naming what is armed instead. */
  only(): { action: () => void; milliseconds: number } {
    const entries = [...this.armed.values()]
    if (entries.length !== 1) {
      throw new Error(`expected exactly one armed timer, found ${String(entries.length)}`)
    }
    return entries[0] as { action: () => void; milliseconds: number }
  }

  /** Fire the single armed timer. */
  fire(): void {
    const timer = this.only()
    for (const [handle, entry] of this.armed) {
      if (entry === timer) this.armed.delete(handle)
    }
    timer.action()
  }
}

interface Rig {
  readonly supervisor: HostSupervisor
  readonly timers: FakeTimers
  readonly channels: FakeChannel[]
  readonly ready: { url: string; token: string }[]
  readonly protocolErrors: string[]
  readonly gaveUp: string[]
  readonly exits: (number | null)[]
}

function rig(): Rig {
  const timers = new FakeTimers()
  const channels: FakeChannel[] = []
  const ready: { url: string; token: string }[] = []
  const protocolErrors: string[] = []
  const gaveUp: string[] = []
  const exits: (number | null)[] = []
  const supervisor = new HostSupervisor({
    spawn: () => {
      const channel = new FakeChannel()
      channels.push(channel)
      return channel
    },
    secret: 'injected-secret',
    timers,
    hooks: {
      onReady: value => ready.push(value),
      onProtocolError: error => protocolErrors.push(error.message),
      onGaveUp: reason => gaveUp.push(reason),
      onExit: code => exits.push(code),
    },
  })
  return { supervisor, timers, channels, ready, protocolErrors, gaveUp, exits }
}

describe('starting the host', () => {
  it('sends the secret before anything else happens', () => {
    const test = rig()
    test.supervisor.start()
    expect(test.channels[0]?.sent).toStrictEqual([{ type: 'secret', secret: 'injected-secret' }])
  })

  it('does not spawn a second child when start is called twice', () => {
    const test = rig()
    test.supervisor.start()
    test.supervisor.start()
    expect(test.channels).toHaveLength(1)
  })

  it('reports the origin once the host announces one', () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'starting' })
    test.channels[0]?.emit({ type: 'url', url: 'http://127.0.0.1:41234', token: 'tok' })
    expect(test.ready).toStrictEqual([{ url: 'http://127.0.0.1:41234', token: 'tok' }])
    expect(test.supervisor.state).toBe('ready')
    // The startup timer is gone: the host answered in time, so nothing is waiting to kill it.
    expect(test.timers.armed.size).toBe(0)
  })

  it('kills a host that never announces a url in thirty seconds', () => {
    const test = rig()
    test.supervisor.start()
    expect(test.timers.only().milliseconds).toBe(30_000)
    test.timers.fire()
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM'])
  })

  it('counts the failed start once, when the killed host exits', () => {
    const test = rig()
    test.supervisor.start()
    test.timers.fire()
    test.channels[0]?.exit(null)
    // The relaunch is armed and it is the *first* one, which is the assertion: an immediate
    // retry is what a budget of zero spent produces. Counting the timeout as well as the exit
    // would leave the budget at two and this delay at two seconds.
    expect(test.timers.only().milliseconds).toBe(0)
    test.timers.fire()
    expect(test.supervisor.restarts).toBe(1)
    expect(test.channels).toHaveLength(2)
  })
})

describe('relaunching', () => {
  it('relaunches immediately after the first death, then backs off', () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.exit(1)
    expect(test.timers.only().milliseconds).toBe(0)
    test.timers.fire()
    test.channels[1]?.exit(1)
    expect(test.timers.only().milliseconds).toBe(1_000)
    test.timers.fire()
    test.channels[2]?.exit(1)
    expect(test.timers.only().milliseconds).toBe(2_000)
  })

  it('gives up after the third relaunch and says why', () => {
    const test = rig()
    test.supervisor.start()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      test.channels[attempt]?.exit(1)
      test.timers.fire()
    }
    // Four processes: the first plus three relaunches, which is what `§8.13` allows.
    expect(test.channels).toHaveLength(4)
    test.channels[3]?.exit(1)
    expect(test.supervisor.state).toBe('gave-up')
    expect(test.gaveUp).toHaveLength(1)
    expect(test.gaveUp[0]).toMatch(/exited 4 times/u)
  })

  it('does not relaunch a host the caller asked to stop', () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'url', url: 'http://127.0.0.1:1', token: 'tok' })
    void test.supervisor.stop()
    test.channels[0]?.exit(0)
    expect(test.supervisor.state).toBe('stopped')
    expect(test.timers.armed.size).toBe(0)
  })
})

describe('stopping', () => {
  it('asks politely, then kills after the shutdown window', async () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'url', url: 'http://127.0.0.1:1', token: 'tok' })
    const stopping = test.supervisor.stop()
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM'])
    expect(test.timers.only().milliseconds).toBe(10_000)
    test.timers.fire()
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM', 'SIGKILL'])
    test.channels[0]?.exit(null)
    await stopping
    expect(test.supervisor.state).toBe('stopped')
  })

  it('settles as soon as the host confirms, without spending the window', async () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'url', url: 'http://127.0.0.1:1', token: 'tok' })
    const stopping = test.supervisor.stop()
    test.channels[0]?.exit(0)
    await stopping
    // Nothing is left armed: a timer that outlived the child would eventually SIGKILL a pid
    // the operating system may already have reused.
    expect(test.timers.armed.size).toBe(0)
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM'])
  })

  it('is a no-op when no host was ever started', async () => {
    const test = rig()
    await test.supervisor.stop()
    expect(test.supervisor.state).toBe('stopped')
    expect(test.channels).toHaveLength(0)
  })
})

describe('a message the shell did not expect', () => {
  it('kills the host rather than guessing what the fields meant', () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'something-new', url: 'http://127.0.0.1:1' })
    expect(test.protocolErrors).toHaveLength(1)
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM'])
    expect(test.ready).toHaveLength(0)
  })

  it('kills a host that announces a public origin', () => {
    const test = rig()
    test.supervisor.start()
    test.channels[0]?.emit({ type: 'url', url: 'https://example.com', token: 'tok' })
    expect(test.protocolErrors[0]).toMatch(/not a loopback http origin/u)
    expect(test.channels[0]?.signals).toStrictEqual(['SIGTERM'])
  })
})
