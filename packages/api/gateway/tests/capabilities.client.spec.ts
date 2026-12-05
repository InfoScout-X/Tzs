/**
 * Capability-report gating on the Client Remote face.
 *
 * The Host publishes `GET /api/v1/capabilities`; these specs hold the wire
 * still and check the two properties the panels depend on: a declared
 * `do-not-send` endpoint never reaches `connection.rpc.call`, and a dispatch
 * still reaches the carrier in the same turn it was made.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@tzs/cordis'
import type { Fiber } from '@tzs/cordis'
import type { ConnectionHandle } from '@tzs/client-connection/client'
import type { InvocationDescriptor, RemoteResult } from '@tzs/typert-protocol'
import TypertRegistry from '@tzs/typert-registry'
import { apply, inject } from '../src/client/index.ts'
import { parseCapabilityReport } from '../src/client/capabilities.ts'

/** One declared row, shaped exactly as the Host's payload serves it. */
interface ReportRow {
  readonly id: string
  readonly endpoint: string
  readonly consumer: string
  readonly requirement: 'required' | 'optional'
  readonly state: 'available' | 'unavailable'
  readonly requestPolicy: 'send' | 'do-not-send'
  readonly reason?: string
}

/** A Host payload with one required row plus whatever the test declares. */
function reportPayload(optional: readonly ReportRow[]): unknown {
  return {
    version: 1,
    status: 'ready',
    checkedAt: '2026-12-05T00:00:00.000Z',
    required: [{
      id: 'session.list',
      endpoint: 'session/list',
      consumer: 'web-client',
      requirement: 'required',
      state: 'available',
      requestPolicy: 'send',
    }],
    optional,
    missingRequired: [],
    diagnostics: [],
    readiness: { ready: true, checkedAt: '2026-12-05T00:00:00.000Z' },
  }
}

/** The provider-list row the Web settings card consumes. */
function webRow(state: 'available' | 'unavailable'): ReportRow {
  return {
    id: 'web.listProviders',
    endpoint: 'web/listProviders',
    consumer: 'ui-settings-web-search',
    requirement: 'optional',
    state,
    requestPolicy: state === 'available' ? 'send' : 'do-not-send',
    ...(state === 'available' ? {} : { reason: 'not-registered' }),
  }
}

/** Zero-argument unary descriptor standing in for `web/listProviders`. */
function listProvidersDescriptor(): InvocationDescriptor {
  return {
    id: '@fixture/web#web/listProviders',
    service: 'web',
    namespace: 'web',
    method: 'listProviders',
    invocation: { kind: 'direct' },
    parameters: [],
    result: { mode: 'src-json' },
  }
}

/** The untyped face a fixture call goes through. */
interface FixtureRemote {
  readonly web: { listProviders(): Promise<RemoteResult<unknown>> }
}

interface Bench {
  readonly ctx: Context
  readonly client: Fiber
  readonly call: ReturnType<typeof vi.fn<ConnectionHandle['rpc']['call']>>
  readonly report: ReturnType<typeof vi.fn<() => Promise<Response>>>
  /** Deliver one Host generation the way the carrier's ready frame does. */
  connect(): Promise<void>
  /** Let a background read settle, the way a real reconnect is not simultaneous with one. */
  settle(): Promise<void>
}

/**
 * Install a Client Remote face over a carrier whose wire and report are both
 * test-owned. The transport global is what the page composition publishes in
 * production, so the reader takes exactly the production path.
 * @param respond - responder for `GET /api/v1/capabilities`.
 * @param value - business value a dispatched call answers with.
 * @returns the running face plus its spies.
 */
async function bench(respond: () => Promise<Response>, value: unknown = { providers: [] }): Promise<Bench> {
  const report = vi.fn<() => Promise<Response>>(respond)
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: report })
  const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue({ ok: true, value })
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  const start = vi.fn<ConnectionHandle['start']>(() => ({ stop: () => {} }))
  ctx.provide('connection', {
    interactions: 'answer',
    // An in-process carrier: no mux socket is opened, and these specs never stream.
    openWebSocket: () => { throw new Error('fixture does not open sockets') },
    isLoopback: true,
    generation: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    reconnect: () => {},
    rpc: { call, open: () => { throw new Error('fixture does not stream') } },
    registerGenerationSource: () => () => {},
    start,
  } satisfies ConnectionHandle)
  const client = ctx.plugin({ inject, apply })
  await client
  await ctx.remote.$mount({ package: '@fixture/web', descriptors: [listProvidersDescriptor()] })
  const settle = async (): Promise<void> => {
    // The read's body decode and the deferred reset both land within a turn or two.
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    await Promise.resolve()
  }
  const connect = async (): Promise<void> => {
    const before = report.mock.calls.length
    start.mock.calls.at(-1)![0].onConnected?.({ home: '/tmp' } as never)
    await vi.waitFor(() => { expect(report.mock.calls.length).toBeGreaterThan(before) })
    await settle()
  }
  return { ctx, client, call, report, connect, settle }
}

/** A 200 report response carrying `body`. */
function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** The face under test, without teaching the shared map a fixture namespace. */
function web(remote: unknown): FixtureRemote['web'] {
  return (remote as FixtureRemote).web
}

describe('Client capability gating', () => {
  it('refuses a declared unavailable endpoint without touching the wire', async () => {
    const fixture = await bench(async () => ok(reportPayload([webRow('unavailable')])))
    try {
      await fixture.connect()
      const result = await web(fixture.ctx.remote).listProviders()

      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error.code).toBe('gateway/invocation-unavailable')
      expect(result.error.details).toEqual({ endpoint: 'web/listProviders' })
      expect(result.error.message).toContain('no request was sent')
      expect(fixture.call).not.toHaveBeenCalled()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('sends when the report declares the endpoint available', async () => {
    const fixture = await bench(async () => ok(reportPayload([webRow('available')])), { providers: [{ id: 'p' }] })
    try {
      await fixture.connect()
      const result = await web(fixture.ctx.remote).listProviders()

      expect(result).toEqual({ ok: true, value: { providers: [{ id: 'p' }] } })
      expect(fixture.call).toHaveBeenCalledOnce()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('keeps sending when the Host serves no report, and asks it once per generation', async () => {
    const fixture = await bench(async () => new Response('Not Found', { status: 404 }))
    try {
      await fixture.connect()
      await web(fixture.ctx.remote).listProviders()
      await web(fixture.ctx.remote).listProviders()

      expect(fixture.call).toHaveBeenCalledTimes(2)
      expect(fixture.report).toHaveBeenCalledOnce()
      expect(fixture.ctx.remote.$capabilities).toBeUndefined()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('sends for an endpoint the report never declares', async () => {
    const fixture = await bench(async () => ok(reportPayload([])))
    try {
      await fixture.connect()
      const result = await web(fixture.ctx.remote).listProviders()

      expect(result.ok).toBe(true)
      expect(fixture.call).toHaveBeenCalledOnce()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('dispatches in the same turn the call is made, never behind a report read', async () => {
    const fixture = await bench(async () => ok(reportPayload([webRow('available')])))
    try {
      await fixture.connect()
      void web(fixture.ctx.remote).listProviders()

      // The panel code that awaits a call assumes the carrier was reached
      // synchronously; a gate that awaited here would break that contract.
      expect(fixture.call).toHaveBeenCalledOnce()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('stops refusing once a new generation mounts the plugin', async () => {
    let served = reportPayload([webRow('unavailable')])
    const fixture = await bench(async () => ok(served))
    try {
      await fixture.connect()
      const first = await web(fixture.ctx.remote).listProviders()
      expect(first.ok).toBe(false)
      expect(fixture.call).not.toHaveBeenCalled()

      // The Host restarted with the plugin mounted: the same page reconnects,
      // the report is re-read for the new generation, and the next call reaches
      // the wire.
      served = reportPayload([webRow('available')])
      await fixture.settle()
      await fixture.connect()
      const second = await web(fixture.ctx.remote).listProviders()

      expect(second.ok).toBe(true)
      expect(fixture.call).toHaveBeenCalledOnce()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('heals a refusal in the background when the plugin appears mid-session', async () => {
    let served = reportPayload([webRow('unavailable')])
    const fixture = await bench(async () => ok(served))
    try {
      await fixture.connect()
      expect((await web(fixture.ctx.remote).listProviders()).ok).toBe(false)
      await fixture.settle()

      // No reconnect: the same generation simply gains the plugin. A refusal
      // schedules one read (at most once a second, so a poll cannot become a
      // read loop); the call after that sees the new picture.
      served = reportPayload([webRow('available')])
      await new Promise((resolve) => { setTimeout(resolve, 1_100) })
      expect((await web(fixture.ctx.remote).listProviders()).ok).toBe(false)
      await vi.waitFor(() => {
        expect(fixture.ctx.remote.$capabilities?.endpoints.get('web/listProviders')?.state).toBe('available')
      })
      expect((await web(fixture.ctx.remote).listProviders()).ok).toBe(true)
      expect(fixture.call).toHaveBeenCalledOnce()
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('exposes the report for entry-level rendering', async () => {
    const fixture = await bench(async () => ok(reportPayload([webRow('unavailable')])))
    try {
      await fixture.ctx.remote.$capabilitiesRefresh?.()
      const snapshot = fixture.ctx.remote.$capabilities

      expect(snapshot?.status).toBe('ready')
      expect(snapshot?.endpoints.get('web/listProviders')).toMatchObject({
        state: 'unavailable', requestPolicy: 'do-not-send', consumer: 'ui-settings-web-search',
      })
    } finally {
      await fixture.client.dispose()
      vi.unstubAllGlobals()
    }
  })
})

describe('Capability payload parsing', () => {
  it('rejects a body that is not version 1 of the report', () => {
    expect(parseCapabilityReport({ version: 2 }, 1)).toBeUndefined()
    expect(parseCapabilityReport({ version: 1, status: 'ready' }, 1)).toBeUndefined()
    expect(parseCapabilityReport('not a report', 1)).toBeUndefined()
  })

  it('drops rows this page cannot act on and keeps readiness from the payload', () => {
    const snapshot = parseCapabilityReport({
      ...(reportPayload([webRow('unavailable'), { id: 'broken' } as never]) as object),
      readiness: { ready: false, checkedAt: '2026-12-05T00:00:00.000Z' },
      status: 'failed',
      missingRequired: ['session.list', 7],
    }, 5)

    expect(snapshot?.ready).toBe(false)
    expect(snapshot?.status).toBe('failed')
    expect(snapshot?.checkedAt).toBe('2026-12-05T00:00:00.000Z')
    expect(snapshot?.receivedAt).toBe(5)
    expect([...snapshot!.endpoints.keys()]).toEqual(['session/list', 'web/listProviders'])
    expect(snapshot?.missingRequired).toEqual(['session.list'])
  })
})
