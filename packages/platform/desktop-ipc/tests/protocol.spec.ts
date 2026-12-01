/**
 * `§8.13` message shapes, and the refusals that keep a bad one from being acted on.
 */
import { describe, expect, it } from 'vitest'
import {
  IpcProtocolError,
  MAX_RESTARTS,
  SHUTDOWN_TIMEOUT_MS,
  STARTUP_TIMEOUT_MS,
  isLoopbackOrigin,
  parseHostMessage,
  parseShellMessage,
} from '../src/index.ts'

describe('what the host may announce', () => {
  it('accepts the three messages the protocol defines', () => {
    expect(parseHostMessage({ type: 'starting' })).toStrictEqual({ type: 'starting' })
    expect(parseHostMessage({ type: 'url', url: 'http://127.0.0.1:41234', token: 'secret' })).toStrictEqual({
      type: 'url',
      url: 'http://127.0.0.1:41234',
      token: 'secret',
    })
    expect(parseHostMessage({ type: 'shutdown-complete' })).toStrictEqual({ type: 'shutdown-complete' })
  })

  it('refuses a url that is not loopback http', () => {
    // The shell loads this url into a window that carries the app's preload bridge, so a host
    // naming a public origin would be handing that origin the same bridge.
    for (const url of [
      'https://example.com',
      'http://example.com',
      'http://192.168.1.5:8080',
      'file:///etc/passwd',
      'http://user:pass@127.0.0.1:1234',
      'not a url',
    ]) {
      expect(() => parseHostMessage({ type: 'url', url, token: 'secret' }), url).toThrow(IpcProtocolError)
    }
  })

  it('accepts both loopback spellings the specification binds', () => {
    expect(isLoopbackOrigin('http://127.0.0.1:1')).toBe(true)
    expect(isLoopbackOrigin('http://[::1]:1')).toBe(true)
    expect(isLoopbackOrigin('http://localhost:1')).toBe(true)
  })

  it('refuses a url with no token', () => {
    // A url without a token is a server nobody can call: every route answers 401. Accepting it
    // would leave the shell showing a window that cannot load anything.
    for (const token of ['', 42, null, undefined]) {
      expect(() => parseHostMessage({ type: 'url', url: 'http://127.0.0.1:1', token })).toThrow(IpcProtocolError)
    }
  })

  it('refuses an unknown type without echoing its payload', () => {
    const long = 'x'.repeat(100_000)
    // A message from our own child that we do not understand means the halves disagree, and
    // the payload of such a message is exactly what must not reach a log line whole.
    expect(() => parseHostMessage({ type: long })).toThrow(IpcProtocolError)
    expect(() => parseHostMessage({ type: long })).toThrow(/does not understand/u)
    try {
      parseHostMessage({ type: long })
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(200)
    }
  })

  it('refuses something that is not a message at all', () => {
    for (const value of [null, undefined, 'starting', 42, []]) {
      expect(() => parseHostMessage(value)).toThrow(IpcProtocolError)
    }
  })

  it('names the failure with a code a caller can route on', () => {
    try {
      parseHostMessage({ type: 'nope' })
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as IpcProtocolError).code).toBe('IPC_PROTOCOL')
    }
  })
})

describe('what the shell may send', () => {
  it('accepts the secret handshake', () => {
    expect(parseShellMessage({ type: 'secret', secret: 'abc' })).toStrictEqual({ type: 'secret', secret: 'abc' })
  })

  it('refuses an empty secret, which proves nothing', () => {
    expect(() => parseShellMessage({ type: 'secret', secret: '' })).toThrow(IpcProtocolError)
  })

  it('refuses a message it does not know', () => {
    expect(() => parseShellMessage({ type: 'url', url: 'http://127.0.0.1:1', token: 'x' })).toThrow(IpcProtocolError)
    expect(() => parseShellMessage(null)).toThrow(IpcProtocolError)
  })
})

describe('the timeouts', () => {
  it('starts a host for thirty seconds before relaunching it', () => {
    expect(STARTUP_TIMEOUT_MS).toBe(30_000)
  })

  it('waits ten seconds for a shutdown before killing', () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBe(10_000)
  })

  it('relaunches three times', () => {
    expect(MAX_RESTARTS).toBe(3)
  })
})
