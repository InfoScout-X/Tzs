import { describe, expect, it } from 'vitest'
import {
  HostSpeaker,
  SECRET_FLAG,
  launchSecretArgument,
  readLaunchSecret,
  type HostSpeakChannel,
} from '../src/host.ts'
import type { HostToShell } from '../src/protocol.ts'

const SECRET = 'launch-secret'
const URL = 'http://127.0.0.1:41234'
const TOKEN = 'panel-token'

/** A channel that records what went up and lets a test push messages down. */
class FakeChannel implements HostSpeakChannel {
  readonly sent: HostToShell[] = []
  private handler: ((raw: unknown) => void) | undefined
  readonly listeners: (() => void)[] = []

  send(message: HostToShell): void {
    this.sent.push(message)
  }

  receive(handler: (raw: unknown) => void): () => void {
    this.handler = handler
    const off = (): void => {
      if (this.handler === handler) this.handler = undefined
    }
    this.listeners.push(off)
    return off
  }

  /** Deliver a message from the Shell, if the Host is still listening. */
  push(raw: unknown): void {
    this.handler?.(raw)
  }

  get listening(): boolean {
    return this.handler !== undefined
  }
}

/** A speaker wired to a fake channel, plus the refusals it reported. */
function harness(): { channel: FakeChannel; reasons: string[]; speaker: HostSpeaker } {
  const channel = new FakeChannel()
  const reasons: string[] = []
  const speaker = new HostSpeaker({
    channel,
    secret: SECRET,
    hooks: {
      onRefused: (reason) => {
        reasons.push(reason)
      },
    },
  })
  return { channel, reasons, speaker }
}

describe('the launch secret', () => {
  it('round-trips through argv', () => {
    expect(readLaunchSecret(['--config', 'x.yml', launchSecretArgument('abc')])).toBe('abc')
  })

  it('is absent when the flag is absent', () => {
    expect(readLaunchSecret(['--config', 'x.yml'])).toBeUndefined()
  })

  it('is absent when the flag is empty, so an empty secret is never a handshake', () => {
    expect(readLaunchSecret([`${SECRET_FLAG}=`])).toBeUndefined()
  })

  it('carries the flag name the Shell actually writes', () => {
    expect(launchSecretArgument('abc')).toBe('--tzs-secret=abc')
  })
})

describe('starting', () => {
  it('says so before anything is served', () => {
    const { channel, speaker } = harness()
    speaker.starting()
    expect(channel.sent).toStrictEqual([{ type: 'starting' }])
  })
})

describe('the handshake', () => {
  it('accepts the secret the process was launched with', async () => {
    const { channel, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'secret', secret: SECRET })
    await expect(answer).resolves.toBe(true)
    expect(speaker.isRefused).toBe(false)
  })

  it('refuses a secret from a different launch', async () => {
    const { channel, reasons, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'secret', secret: 'not-the-secret' })
    await expect(answer).resolves.toBe(false)
    expect(speaker.isRefused).toBe(true)
    expect(reasons).toStrictEqual(['the secret does not match the one this process was launched with'])
  })

  it('refuses anything that is not the protocol', async () => {
    const { channel, reasons, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'url', url: URL, token: TOKEN })
    await expect(answer).resolves.toBe(false)
    expect(reasons[0]).toContain('which this host does not understand')
  })

  it('stops listening once the secret matched', async () => {
    const { channel, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'secret', secret: SECRET })
    await answer
    expect(channel.listening).toBe(false)
  })

  it('answers the second caller with the same verdict rather than waiting again', async () => {
    const { channel, speaker } = harness()
    const first = speaker.handshake()
    const second = speaker.handshake()
    channel.push({ type: 'secret', secret: SECRET })
    await expect(Promise.all([first, second])).resolves.toStrictEqual([true, true])
  })

  it('reads a secret that arrived before anyone awaited it', async () => {
    // The Shell sends `secret` immediately after spawn, so the message can be sitting on the
    // channel before the Host has finished deciding to bind a socket.
    const { channel, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'secret', secret: SECRET })
    await expect(answer).resolves.toBe(true)
  })
})

describe('announcing the URL', () => {
  it('sends the origin and the token once', () => {
    const { channel, speaker } = harness()
    speaker.announce(URL, TOKEN)
    expect(channel.sent).toStrictEqual([{ type: 'url', url: URL, token: TOKEN }])
    expect(speaker.isAnnounced).toBe(true)
  })

  it('refuses to announce twice, because one process has one URL', () => {
    const { speaker } = harness()
    speaker.announce(URL, TOKEN)
    expect(() => {
      speaker.announce(URL, TOKEN)
    }).toThrow(/announced twice/u)
  })

  it('refuses an address that is not loopback rather than sending it', () => {
    const { channel, reasons, speaker } = harness()
    speaker.announce('http://0.0.0.0:41234', TOKEN)
    expect(channel.sent).toStrictEqual([])
    expect(speaker.isAnnounced).toBe(false)
    expect(reasons[0]).toContain('loopback-only')
  })

  it('refuses an empty token, which would let any local process in', () => {
    const { channel, speaker } = harness()
    speaker.announce(URL, '')
    expect(channel.sent).toStrictEqual([])
    expect(speaker.isAnnounced).toBe(false)
  })

  it('stays quiet once the conversation was abandoned', () => {
    const { channel, speaker } = harness()
    void speaker.handshake()
    channel.push({ type: 'secret', secret: 'wrong' })
    speaker.announce(URL, TOKEN)
    expect(channel.sent).toStrictEqual([])
  })
})

describe('shutting down', () => {
  it('reports completion and stops listening', async () => {
    const { channel, speaker } = harness()
    const answer = speaker.handshake()
    channel.push({ type: 'secret', secret: SECRET })
    await answer
    speaker.shutdownComplete()
    expect(channel.sent.at(-1)).toStrictEqual({ type: 'shutdown-complete' })
  })

  it('can be abandoned without claiming the shutdown finished', () => {
    const { channel, speaker } = harness()
    void speaker.handshake()
    speaker.detach()
    expect(channel.listening).toBe(false)
    expect(channel.sent).toStrictEqual([])
  })
})
