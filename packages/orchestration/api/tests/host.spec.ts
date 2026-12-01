import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostSpeakChannel, HostToShell } from '@tzs/desktop-ipc'
import { EffectQueue, OutboxService } from '@tzs/core'
import { DATABASE_FILE, Store, lockHeldBySomeone } from '@tzs/orchestration-store'
import { mintToken, startHost, type RunningHost } from '../src/index.ts'

const SECRET = 'launch-secret'

/**
 * A parent channel that records what went up and lets a test push messages down.
 *
 * Messages pushed before the Host has registered a listener are held, not dropped: Node's IPC
 * channel queues what arrives while nobody is reading, and the Shell sends `secret` immediately
 * after spawn — before this process has finished opening a database.
 */
class FakeChannel implements HostSpeakChannel {
  readonly sent: HostToShell[] = []
  onSend: ((message: HostToShell) => void) | undefined
  private handler: ((raw: unknown) => void) | undefined
  private readonly held: unknown[] = []
  private announceListening: (() => void) | undefined
  private readonly listening$ = new Promise<void>((resolve) => {
    this.announceListening = resolve
  })

  send(message: HostToShell): void {
    this.sent.push(message)
    this.onSend?.(message)
  }

  receive(handler: (raw: unknown) => void): () => void {
    this.handler = handler
    for (const raw of this.held.splice(0)) handler(raw)
    this.announceListening?.()
    return (): void => {
      if (this.handler === handler) this.handler = undefined
    }
  }

  push(raw: unknown): void {
    if (this.handler === undefined) this.held.push(raw)
    else this.handler(raw)
  }

  /** Resolves once the Host is listening, so a test does not have to sleep and hope. */
  whenListening(): Promise<void> {
    return this.listening$
  }

  get listening(): boolean {
    return this.handler !== undefined
  }
}

const scratch: string[] = []
const running: RunningHost[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-host-'))
  scratch.push(directory)
  return directory
}

afterEach(async () => {
  for (const host of running.splice(0)) await host.shutdown()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A port nobody is using right now, so a test can prove the Host gave it back. */
async function freePort(): Promise<number> {
  const { createServer } = await import('node:http')
  const probe = createServer()
  await new Promise<void>((keep) => {
    probe.listen(0, '127.0.0.1', keep)
  })
  const address = probe.address()
  if (address === null || typeof address === 'string') throw new Error('no port to probe with')
  await new Promise<void>((done) => {
    probe.close(() => {
      done()
    })
  })
  return address.port
}

function call(origin: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: {
      'x-tzs-request': '1',
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
  })
}

describe('a token', () => {
  it('is 32 hex characters of randomness, not a guessable counter', () => {
    const token = mintToken()
    expect(token).toMatch(/^[0-9a-f]{32}$/u)
    expect(mintToken()).not.toBe(token)
  })
})

describe('starting without a Shell', () => {
  it('serves the API and reports the origin it bound', async () => {
    const host = await startHost({ stateDirectory: stateDirectory(), version: '1.2.3', build: 'b-9' })
    running.push(host)
    expect(host.ready.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    const response = await call(host.ready.origin, host.ready.token, '/api/v1/health')
    expect(response.status).toBe(200)
    const body: { status: string } = await response.json()
    expect(body.status).toBe('ok')
  })

  it('answers the state document with the build it was given', async () => {
    const host = await startHost({ stateDirectory: stateDirectory(), version: '1.2.3', build: 'b-9' })
    running.push(host)
    const response = await call(host.ready.origin, host.ready.token, '/api/v1/state')
    const body: { version: string; build: string } = await response.json()
    expect(body.version).toBe('1.2.3')
    expect(body.build).toBe('b-9')
  })

  it('accepts a trigger, which is the whole point of the wiring', async () => {
    const host = await startHost({ stateDirectory: stateDirectory() })
    running.push(host)
    const response = await call(host.ready.origin, host.ready.token, '/api/v1/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local',
        thread: 'main',
        externalId: 'e-1',
        text: 'fix the retry loop',
      }),
    })
    expect(response.status).toBe(202)
    const body: { disposition: string; ticketId?: string } = await response.json()
    expect(body.disposition).toBe('accepted')
    expect(body.ticketId).toBeTypeOf('string')
  })
})

describe('starting under a Shell', () => {
  it('says it is starting before it has a URL to announce', async () => {
    const channel = new FakeChannel()
    const pending = startHost({ stateDirectory: stateDirectory(), channel, secret: SECRET })
    // The Shell sends `secret` immediately after spawn, so this can arrive before the Host has
    // finished opening the database and started listening.
    channel.push({ type: 'secret', secret: SECRET })
    const host = await pending
    running.push(host)
    expect(channel.sent[0]).toStrictEqual({ type: 'starting' })
  })

  it('announces the URL and token only after the secret checks out', async () => {
    const channel = new FakeChannel()
    const pending = startHost({ stateDirectory: stateDirectory(), channel, secret: SECRET })
    await channel.whenListening()
    // Listening for the secret, and nothing has gone up that a second window could use.
    expect(channel.sent.some((message) => message.type === 'url')).toBe(false)
    channel.push({ type: 'secret', secret: SECRET })
    const host = await pending
    running.push(host)
    const announced = channel.sent.at(-1)
    expect(announced).toStrictEqual({ type: 'url', url: host.ready.origin, token: host.ready.token })
    expect(channel.listening).toBe(false)
  })

  it('refuses a launch whose secret does not match, and leaves nothing open behind', async () => {
    const directory = stateDirectory()
    const port = await freePort()
    const channel = new FakeChannel()
    const reasons: string[] = []
    const pending = startHost({
      stateDirectory: directory,
      channel,
      secret: SECRET,
      listen: { port },
      onRefused: (reason) => {
        reasons.push(reason)
      },
    })
    channel.push({ type: 'secret', secret: 'not-the-secret' })
    await expect(pending).rejects.toThrow(/handshake did not complete/u)
    expect(reasons).toHaveLength(1)
    // The port is free again: a refused start must not hold a socket the next attempt needs.
    expect(await lockHeldBySomeone(directory)).toBe(false)
    const { createServer } = await import('node:http')
    const reuse = createServer()
    await new Promise<void>((keep, fail) => {
      reuse.once('error', fail)
      reuse.listen(port, '127.0.0.1', keep)
    })
    await new Promise<void>((done) => {
      reuse.close(() => {
        done()
      })
    })
  })

  it('announces nothing when started by hand', async () => {
    const channel = new FakeChannel()
    const host = await startHost({ stateDirectory: stateDirectory() })
    running.push(host)
    expect(channel.sent).toStrictEqual([])
  })
})

describe('shutting down', () => {
  it('stops passes, closes listener, releases SQLite/lock, and sends shutdown-complete strictly in order', async () => {
    const directory = stateDirectory()
    const channel = new FakeChannel()
    const pending = startHost({ stateDirectory: directory, channel, secret: SECRET })
    channel.push({ type: 'secret', secret: SECRET })
    const host = await pending
    expect(await lockHeldBySomeone(directory)).toBe(true)
    expect(host.passes.isStarted()).toBe(true)

    const order: string[] = []
    const originalPassesStop = host.passes.stop.bind(host.passes)
    Object.defineProperty(host.passes, 'stop', {
      value: async (): Promise<void> => {
        await originalPassesStop()
        order.push('passes-stopped')
      },
    })

    const originalStateClose = host.ready.state.close.bind(host.ready.state)
    Object.defineProperty(host.ready.state, 'close', {
      value: async (): Promise<void> => {
        // Passes must already be stopped and listener must already be closed before SQLite/lock closes.
        expect(host.passes.isStarted()).toBe(false)
        await expect(call(host.ready.origin, host.ready.token, '/api/v1/health')).rejects.toThrow()
        order.push('listener-closed')
        // shutdown-complete must NOT have been announced yet.
        expect(channel.sent.some((message) => message.type === 'shutdown-complete')).toBe(false)
        await originalStateClose()
        expect(await lockHeldBySomeone(directory)).toBe(false)
        order.push('state-closed')
      },
    })

    channel.onSend = (message): void => {
      if (message.type === 'shutdown-complete') {
        order.push('shutdown-complete')
      }
    }

    await host.shutdown()

    expect(order).toStrictEqual([
      'passes-stopped',
      'listener-closed',
      'state-closed',
      'shutdown-complete',
    ])
    expect(host.watchdog.heartbeat().status).toBe('stopping')
    expect(channel.sent.at(-1)).toStrictEqual({ type: 'shutdown-complete' })
  })

  it('can be asked twice without complaining', async () => {
    const host = await startHost({ stateDirectory: stateDirectory() })
    await host.shutdown()
    await expect(host.shutdown()).resolves.toBeUndefined()
  })
})

describe('boot service wiring and stale reclamation', () => {
  it('wires healthBoard, watchdog, effects, outbox, and passes and reclaims stale rows on boot', async () => {
    const directory = stateDirectory()

    // Seed stale `running` effect and `sending` outbox rows as if a prior process crashed mid-flight.
    const priorStore = new Store(join(directory, DATABASE_FILE))
    try {
      const priorEffects = new EffectQueue(priorStore, {})
      priorEffects.enqueue('launch', 'launch/stale-1', { assignmentId: 'stale-1' })
      priorEffects.claim(1) // now in `running` state

      const priorOutbox = new OutboxService(priorStore, {
        send: async () => ({ status: 'sent' }),
      })
      const row = priorOutbox.enqueue('local', 'stale-msg-1', { text: 'hello' })
      priorStore.run(`UPDATE outbox SET status = 'sending' WHERE id = ?`, row.id)
    } finally {
      priorStore.close()
    }

    const reconciled: string[] = []
    const handledEffects: string[] = []
    const host = await startHost({
      stateDirectory: directory,
      passIntervalMs: 60_000,
      effectHandlers: {
        launch: (task) => {
          handledEffects.push(task.key)
        },
      },
      outboxTransport: {
        send: async () => ({ status: 'sent' }),
        reconcile: async (row) => {
          reconciled.push(row.externalId)
          return 'sent'
        },
      },
    })
    running.push(host)

    expect(host.healthBoard).toBeDefined()
    expect(host.watchdog).toBeDefined()
    expect(host.effects).toBeDefined()
    expect(host.outbox).toBeDefined()
    expect(host.passes.isStarted()).toBe(true)

    // Stale rows were reclaimed on boot: effect moved to `failed` (due immediately) and outbox moved to `outcome_unknown`.
    expect(host.effects.rows().find((row) => row.key === 'launch/stale-1')?.state).toBe('failed')
    expect(host.outbox?.list('outcome_unknown')).toHaveLength(1)

    // Running one pass drains reclaimed effects and reconciles reclaimed outbox rows.
    await host.passes.runOnce()
    expect(handledEffects).toStrictEqual(['launch/stale-1'])
    expect(reconciled).toStrictEqual(['stale-msg-1'])
    expect(host.effects.stats().pending).toBe(0)
    expect(host.outbox?.list('sent')).toHaveLength(1)
  })
})
