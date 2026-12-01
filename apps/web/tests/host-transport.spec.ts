/**
 * The kernel transport must bind credentials to the declared Host origin only.
 *
 * Spec 19 §6.5 requires the same-origin header and bearer on management calls, and the
 * S16.2 step adds that a call leaving the bound Host is refused before the token is
 * attached. These cases drive the hooks with a synthetic token and a local carrier, so a
 * regression that leaks the token to another origin fails here rather than in the field.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHostTransport } from '../src/api/host-transport.ts'

const ORIGIN = 'http://127.0.0.1:45678'
const TOKEN = 'synthetic-token-0000000000000000'
const CONNECTION = { origin: ORIGIN, token: TOKEN }

const realFetch = globalThis.fetch
const realWebSocket = globalThis.WebSocket

/**
 * Minimal `WebSocket` stand-in that records the opened URL.
 * @param opened - Collector for every constructed URL.
 * @returns a constructor-shaped stub for `globalThis.WebSocket`.
 */
function makeSocketStub(opened: string[]): typeof WebSocket {
  return class {
    public constructor(url: string | URL) {
      opened.push(String(url))
    }
  } as unknown as typeof WebSocket
}

afterEach(() => {
  globalThis.fetch = realFetch
  if (realWebSocket === undefined) Reflect.deleteProperty(globalThis, 'WebSocket')
  else globalThis.WebSocket = realWebSocket
})

describe('host transport credential binding', () => {
  it('stamps both headers on a relative path', async () => {
    const seen: { url: string; headers: Headers }[] = []
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) })
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    await createHostTransport(CONNECTION).fetch('/api/v1/plugins')

    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(`${ORIGIN}/api/v1/plugins`)
    expect(seen[0]!.headers.get('x-tzs-request')).toBe('1')
    expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('keeps credentials on an absolute URL that stays on the bound origin', async () => {
    const seen: Headers[] = []
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    await createHostTransport(CONNECTION).fetch(`${ORIGIN}/api/v1/plugins`, { method: 'GET' })

    expect(seen[0]!.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('refuses a cross-origin fetch before the token is attached', async () => {
    const carrier = vi.fn(async () => new Response('{}', { status: 200 }))
    globalThis.fetch = carrier as unknown as typeof fetch
    const transport = createHostTransport(CONNECTION)

    await expect(transport.fetch('https://elsewhere.example/api/v1/plugins')).rejects.toThrow(
      /refused fetch to https:\/\/elsewhere\.example; this page is bound to http:\/\/127\.0\.0\.1:45678/,
    )
    expect(carrier).not.toHaveBeenCalled()
  })

  it('refuses a differing port on the same host', async () => {
    const carrier = vi.fn(async () => new Response('{}', { status: 200 }))
    globalThis.fetch = carrier as unknown as typeof fetch

    await expect(createHostTransport(CONNECTION).fetch('http://127.0.0.1:45679/api/v1/plugins')).rejects.toThrow(
      /refused fetch/,
    )
    expect(carrier).not.toHaveBeenCalled()
  })

  it('refuses a cross-origin socket before it is constructed', () => {
    const opened: string[] = []
    globalThis.WebSocket = makeSocketStub(opened)

    // The factory receives the upgraded scheme, so a `wss:` URL reports its `https:` origin.
    expect(() => createHostTransport(CONNECTION).createWebSocket('wss://elsewhere.example/api/remote.mux')).toThrow(
      /refused WebSocket to https:\/\/elsewhere\.example; this page is bound to http:\/\/127\.0\.0\.1:45678/,
    )
    expect(opened).toEqual([])
  })

  it('accepts the Host socket scheme and carries the token', () => {
    const opened: string[] = []
    globalThis.WebSocket = makeSocketStub(opened)

    createHostTransport(CONNECTION).createWebSocket('ws://127.0.0.1:45678/api/remote.mux')

    expect(opened).toHaveLength(1)
    const target = new URL(opened[0]!)
    expect(target.protocol).toBe('ws:')
    expect(target.host).toBe('127.0.0.1:45678')
    expect(target.searchParams.get('token')).toBe(TOKEN)
  })

  it('omits the authorization header when the connection carries no token', async () => {
    const seen: Headers[] = []
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    await createHostTransport({ origin: ORIGIN, token: '' }).fetch('/api/v1/plugins')

    expect(seen[0]!.get('x-tzs-request')).toBe('1')
    expect(seen[0]!.has('authorization')).toBe(false)
  })
})
