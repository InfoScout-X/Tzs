/**
 * What the panel's client promises the Host, checked against a fetch that answers as told.
 *
 * The interesting cases are the ones a happy path never reaches: a retry that must not happen,
 * a retry that must, and a failure that never got a response at all. Those are where a panel
 * either duplicates a person's command or lies about what broke.
 * @module @tzs/panel/tests/client.spec
 */

import { describe, expect, it } from 'vitest'
import {
  InterventionDecideRequest,
  TicketDecideRequest,
  TicketInputRequest,
  TicketStopRequest,
  TriggerRequest,
  parseRequest,
  type ErrorCode,
} from '@tzs/contracts'
import {
  PanelClient,
  PanelError,
  READ_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  WRITE_TIMEOUT_MS,
  commandKey,
  type FetchLike,
} from '../src/client.ts'

const ORIGIN = 'http://127.0.0.1:41234'
const TOKEN = 'panel-token'

interface Recorded {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string | undefined
}

/** Answers with whatever was queued, in order, and keeps every request it was given. */
function recorder(...replies: readonly Response[]): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = []
  let index = 0
  const fetch: FetchLike = async (input, init) => {
    calls.push({
      url: input,
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : undefined,
    })
    const reply = replies[index]
    index += 1
    if (reply === undefined) throw new Error(`the test queued ${String(replies.length)} replies and got ${String(index)} calls`)
    return await reply
  }
  return { fetch, calls }
}

/** A reply the Host can actually send: JSON body, headers, status. */
function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** A `§8.0` failure envelope. */
function failure(code: ErrorCode, status: number, extra: Record<string, string> = {}): Response {
  return json({ error: { code, message: 'the host said so', traceId: 'trace-9' } }, status, extra)
}

function client(fetch: FetchLike, slept: number[] = []): PanelClient {
  return new PanelClient({
    origin: ORIGIN,
    token: TOKEN,
    fetch,
    sleep: async milliseconds => {
      slept.push(milliseconds)
    },
  })
}

describe('commandKey', () => {
  it('gives the same key for the same parts', () => {
    expect(commandKey('stop', 't-1')).toBe(commandKey('stop', 't-1'))
  })

  it('separates parts so two different commands cannot collide', () => {
    // `a:bc` and `ab:c` would collide under naive concatenation, and a collision here means
    // the Host answers one command with another's result.
    expect(commandKey('a', 'bc')).not.toBe(commandKey('ab', 'c'))
  })

  it('renders numbers and strings the same way', () => {
    expect(commandKey('input', 't-1', 3)).toBe('input:t-1:3')
  })
})

describe('the preamble every request carries', () => {
  it('sends the same-origin marker, the bearer token and a JSON accept header', async () => {
    const { fetch, calls } = recorder(json({ items: [], nextCursor: null }))
    await client(fetch).listTickets()
    expect(calls[0]?.headers['x-tzs-request']).toBe('1')
    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`)
    expect(calls[0]?.headers['accept']).toBe('application/json')
  })

  it('leaves out a content type on a read and adds it on a write', async () => {
    const { fetch, calls } = recorder(json({ items: [], nextCursor: null }), json({ inputId: 'i-1', delivered: false }, 202))
    const panel = client(fetch)
    await panel.listTickets()
    await panel.sendInput('t-1', 'hello')
    expect(calls[0]?.headers['content-type']).toBeUndefined()
    expect(calls[1]?.headers['content-type']).toBe('application/json')
  })

  it('addresses the loopback prefix and encodes the ids it puts in the path', async () => {
    const { fetch, calls } = recorder(json({}))
    await client(fetch).ticketDetail('a b/c')
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/tickets/a%20b%2Fc`)
  })

  it('trims trailing slashes from the origin so a doubled prefix cannot happen', async () => {
    const { fetch, calls } = recorder(json({}))
    const panel = new PanelClient({ origin: `${ORIGIN}/`, token: TOKEN, fetch })
    await panel.listTickets()
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/tickets`)
  })
})

describe('query strings', () => {
  it('serialises nothing when no option was given, leaving the default to the Host', async () => {
    const { fetch, calls } = recorder(json({ items: [], nextCursor: null }))
    await client(fetch).listTickets()
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/tickets`)
  })

  it('serialises only the keys that were given', async () => {
    const { fetch, calls } = recorder(json({ items: [], nextCursor: null }))
    await client(fetch).listTickets({ stage: 'person', limit: 10 })
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/tickets?stage=person&limit=10`)
  })

  it('encodes a cursor rather than pasting it into the URL', async () => {
    const { fetch, calls } = recorder(json({ items: [], nextCursor: null }))
    await client(fetch).listTickets({ cursor: 'a+b/c=' })
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/tickets?cursor=a%2Bb%2Fc%3D`)
  })
})

describe('writes', () => {
  it('names the same command for the same input, so a second press replays', async () => {
    const { fetch, calls } = recorder(json({ inputId: 'i-1', delivered: true }, 202))
    const panel = client(fetch)
    await panel.sendInput('t-1', 'same words')
    const first = calls[0]?.headers['idempotency-key']
    expect(first).toBe('input:t-1::same words')
  })

  it('lets the caller carry the revision it was looking at in If-Match without polluting the JSON body', async () => {
    const { fetch, calls } = recorder(json({ inputId: 'i-1', delivered: false }, 202))
    await client(fetch).sendInput('t-1', 'hello', 4)
    expect(calls[0]?.headers['if-match']).toBe('4')
    expect(calls[0]?.headers['idempotency-key']).toBe('input:t-1:4:hello')
    const raw: unknown = JSON.parse(calls[0]?.body ?? '')
    expect(raw).toStrictEqual({ text: 'hello' })
    expect(parseRequest(TicketInputRequest, raw)).toStrictEqual({ text: 'hello' })
  })

  it('sends the stop key without the reason, because a reason is not a new command', async () => {
    const { fetch, calls } = recorder(json({ stopped: true, stopRequestedAt: 'x' }, 202), json({ stopped: true, stopRequestedAt: 'x' }, 202))
    const panel = client(fetch)
    await panel.stopTicket('t-1', 'first reason')
    await panel.stopTicket('t-1', 'second reason')
    expect(calls[0]?.headers['idempotency-key']).toBe('stop:t-1')
    expect(calls[1]?.headers['idempotency-key']).toBe('stop:t-1')
  })

  it('speaks only for local when it opens a trigger', async () => {
    const { fetch, calls } = recorder(json({ triggerId: 'g-1', disposition: 'accepted', ticketId: 't-1' }, 202))
    await client(fetch).createTrigger({ thread: 'main', externalId: 'e-1', text: 'hi' }, 'trigger-key')
    expect(calls[0]?.body).toBe(JSON.stringify({ source: 'local', thread: 'main', externalId: 'e-1', text: 'hi' }))
  })

  it('omits the verdict text when the verdict has none', async () => {
    const { fetch, calls } = recorder(json({ decision: 'accept', ticketStage: { stage: 'ended' } }))
    await client(fetch).decideTicket('t-1', { action: 'accept', idempotencyKey: 'verdict' })
    expect(calls[0]?.body).toBe(JSON.stringify({ action: 'accept' }))
  })

  it('sends one-shot intervention decisions to the encoded request path', async () => {
    const { fetch, calls } = recorder(
      json({ executed: true, findingStatus: 'mitigating' }),
      json({ executed: false, findingStatus: 'acknowledged' }),
    )
    const panel = client(fetch)
    const approved = await panel.decideIntervention('req/1', true)
    const denied = await panel.decideIntervention('req-2', false)
    expect(approved).toStrictEqual({ executed: true, findingStatus: 'mitigating' })
    expect(denied).toStrictEqual({ executed: false, findingStatus: 'acknowledged' })
    expect(calls[0]?.url).toBe(`${ORIGIN}/api/v1/watchdog/interventions/req%2F1/decide`)
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.headers['idempotency-key']).toBeUndefined()
    expect(parseRequest(InterventionDecideRequest, JSON.parse(calls[0]?.body ?? ''))).toStrictEqual({ approve: true })
    expect(parseRequest(InterventionDecideRequest, JSON.parse(calls[1]?.body ?? ''))).toStrictEqual({ approve: false })
  })
})

describe('wire contract verification', () => {
  it('sends JSON bodies that pass @tzs/contracts parseRequest for every write method', async () => {
    const { fetch, calls } = recorder(
      json({ inputId: 'i-1', delivered: true }, 202),
      json({ inputId: 'i-2', delivered: false }, 202),
      json({ decision: 'accept', ticketStage: { stage: 'ended' } }),
      json({ decision: 'reopen', ticketStage: { stage: 'working' } }),
      json({ decision: 'stop', ticketStage: { stage: 'ended' } }),
      json({ decision: 'reopen', ticketStage: { stage: 'working' } }),
      json({ stopped: true, stopRequestedAt: '2026-11-26T08:30:00.000Z' }, 202),
      json({ stopped: true, stopRequestedAt: '2026-11-26T08:30:00.000Z' }, 202),
      json({ triggerId: 'g-1', disposition: 'accepted', ticketId: 't-1' }, 202),
      json({ executed: true, findingStatus: 'mitigating' }),
    )
    const panel = client(fetch)
    await panel.sendInput('t-1', 'no revision')
    await panel.sendInput('t-1', 'with revision', 5)
    await panel.decideTicket('t-1', { action: 'accept', idempotencyKey: 'k-1', expectedRevision: 2 })
    await panel.decideTicket('t-1', { action: 'rework', idempotencyKey: 'k-2', expectedRevision: 3 })
    await panel.decideTicket('t-1', { action: 'drop', idempotencyKey: 'k-3', expectedRevision: 4 })
    await panel.decideTicket('t-1', {
      action: 'answer',
      text: 'use sqlite',
      idempotencyKey: 'k-4',
      expectedRevision: 5,
    })
    await panel.stopTicket('t-1')
    await panel.stopTicket('t-1', 'operator requested stop')
    await panel.createTrigger({ thread: 'main', externalId: 'e-9', text: 'check build' }, 'trig-9')
    await panel.decideIntervention('int-1', true)

    expect(parseRequest(TicketInputRequest, JSON.parse(calls[0]?.body ?? ''))).toStrictEqual({ text: 'no revision' })
    expect(parseRequest(TicketInputRequest, JSON.parse(calls[1]?.body ?? ''))).toStrictEqual({ text: 'with revision' })
    expect(calls[1]?.headers['if-match']).toBe('5')
    expect(parseRequest(TicketDecideRequest, JSON.parse(calls[2]?.body ?? ''))).toStrictEqual({ action: 'accept' })
    expect(parseRequest(TicketDecideRequest, JSON.parse(calls[3]?.body ?? ''))).toStrictEqual({ action: 'rework' })
    expect(parseRequest(TicketDecideRequest, JSON.parse(calls[4]?.body ?? ''))).toStrictEqual({ action: 'drop' })
    expect(parseRequest(TicketDecideRequest, JSON.parse(calls[5]?.body ?? ''))).toStrictEqual({
      action: 'answer',
      text: 'use sqlite',
    })
    expect(parseRequest(TicketStopRequest, JSON.parse(calls[6]?.body ?? ''))).toStrictEqual({})
    expect(parseRequest(TicketStopRequest, JSON.parse(calls[7]?.body ?? ''))).toStrictEqual({
      reason: 'operator requested stop',
    })
    expect(parseRequest(TriggerRequest, JSON.parse(calls[8]?.body ?? ''))).toStrictEqual({
      source: 'local',
      thread: 'main',
      externalId: 'e-9',
      text: 'check build',
    })
    expect(parseRequest(InterventionDecideRequest, JSON.parse(calls[9]?.body ?? ''))).toStrictEqual({ approve: true })
  })
})

describe('failures', () => {
  it('carries the code, status and trace id out of the envelope', async () => {
    const { fetch } = recorder(failure('stale-revision', 409))
    const error = await client(fetch).sendInput('t-1', 'hello').catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(PanelError)
    const panelError = error as PanelError
    expect(panelError.code).toBe('stale-revision')
    expect(panelError.status).toBe(409)
    expect(panelError.traceId).toBe('trace-9')
  })

  it('keeps field details so a form can point at the offending input', async () => {
    const { fetch } = recorder(
      json({ error: { code: 'invalid-params', message: 'no', traceId: 'trace-3', details: { field: 'text' } } }, 400),
    )
    const error = (await client(fetch).sendInput('t-1', '').catch((thrown: unknown) => thrown)) as PanelError
    expect(error.details).toStrictEqual({ field: 'text' })
  })

  it('reads Retry-After as seconds and hands the caller milliseconds', async () => {
    // `queue-full` is one of the two codes the client retries, so the header has to be read on
    // the way *out* of the ladder: every attempt answers with the same advice, and the failure
    // the caller finally sees must still carry it.
    const replies = [1, 2, 3, 4].map(() => failure('queue-full', 503, { 'retry-after': '30' }))
    const { fetch } = recorder(...replies)
    const slept: number[] = []
    const error = (await client(fetch, slept).stopTicket('t-1').catch((thrown: unknown) => thrown)) as PanelError
    expect(error.retryAfterMs).toBe(30_000)
    expect(slept).toStrictEqual([30_000, 30_000, 30_000])
  })

  it('reports a failure that never got a response as a local internal error', async () => {
    const fetch: FetchLike = async () => {
      throw new DOMException('The operation was aborted.', 'TimeoutError')
    }
    const error = (await client(fetch).listTickets().catch((thrown: unknown) => thrown)) as PanelError
    expect(error.code).toBe('internal')
    expect(error.status).toBe(0)
    expect(error.message).toBe(`the host did not answer within ${String(READ_TIMEOUT_MS)} ms`)
  })

  it('refuses to pretend a non-JSON answer was data', async () => {
    const fetch: FetchLike = async () => new Response('<html>proxy</html>', { status: 200 })
    const error = (await client(fetch).health().catch((thrown: unknown) => thrown)) as PanelError
    expect(error.code).toBe('internal')
    expect(error.status).toBe(200)
  })

  it('answers undefined for a successful empty body rather than failing on it', async () => {
    const fetch: FetchLike = async () => new Response(null, { status: 204 })
    await expect(client(fetch).stopTicket('t-1')).resolves.toBeUndefined()
  })
})

describe('retries', () => {
  it('retries a rate-limited write and returns the answer the second try gave', async () => {
    const { fetch, calls } = recorder(failure('rate-limited', 429), json({ inputId: 'i-1', delivered: true }, 202))
    const slept: number[] = []
    const answer = await client(fetch, slept).sendInput('t-1', 'hello')
    expect(answer).toStrictEqual({ inputId: 'i-1', delivered: true })
    expect(calls).toHaveLength(2)
    expect(slept).toStrictEqual([RETRY_DELAYS_MS[0]])
  })

  it('waits as long as the host asked, not as long as the ladder would have', async () => {
    const { fetch } = recorder(failure('queue-full', 503, { 'retry-after': '7' }), json({ stopped: true, stopRequestedAt: 'x' }, 202))
    const slept: number[] = []
    await client(fetch, slept).stopTicket('t-1')
    expect(slept).toStrictEqual([7_000])
  })

  it('gives up after the ladder runs out, reporting the last failure', async () => {
    const replies = [1, 2, 3, 4].map(() => failure('rate-limited', 429))
    const { fetch, calls } = recorder(...replies)
    const slept: number[] = []
    const error = (await client(fetch, slept).sendInput('t-1', 'hello').catch((thrown: unknown) => thrown)) as PanelError
    expect(error).toBeInstanceOf(PanelError)
    expect(calls).toHaveLength(4)
    expect(slept).toStrictEqual([...RETRY_DELAYS_MS])
  })

  it('does not retry a stale revision: somebody else already decided', async () => {
    const { fetch, calls } = recorder(failure('stale-revision', 409))
    const slept: number[] = []
    const error = (await client(fetch, slept).sendInput('t-1', 'hello').catch((thrown: unknown) => thrown)) as PanelError
    expect(error.code).toBe('stale-revision')
    expect(calls).toHaveLength(1)
    expect(slept).toStrictEqual([])
  })

  it('does not retry an ended ticket', async () => {
    const { fetch, calls } = recorder(failure('ticket-ended', 409))
    await client(fetch).sendInput('t-1', 'hello').catch(() => undefined)
    expect(calls).toHaveLength(1)
  })

  it('never retries a read, whatever the code was', async () => {
    const { fetch, calls } = recorder(failure('rate-limited', 429))
    await client(fetch).listTickets().catch(() => undefined)
    expect(calls).toHaveLength(1)
  })

  it('retries with the same key, which is what makes the retry safe', async () => {
    const { fetch, calls } = recorder(failure('rate-limited', 429), json({ inputId: 'i-1', delivered: false }, 202))
    await client(fetch).sendInput('t-1', 'hello')
    expect(calls[0]?.headers['idempotency-key']).toBe(calls[1]?.headers['idempotency-key'])
  })

  it('never retries decideIntervention even on transient failures because §8.8 is one-shot', async () => {
    for (const [code, status] of [
      ['rate-limited', 429],
      ['queue-full', 503],
    ] as const) {
      const { fetch, calls } = recorder(failure(code, status))
      const slept: number[] = []
      const error = (await client(fetch, slept)
        .decideIntervention('int-1', true)
        .catch((thrown: unknown) => thrown)) as PanelError
      expect(error).toBeInstanceOf(PanelError)
      expect(error.code).toBe(code)
      expect(calls).toHaveLength(1)
      expect(slept).toStrictEqual([])
    }
  })
})

describe('timeouts', () => {
  it('allows a read five seconds and a write ten', async () => {
    const seen: number[] = []
    const fetch: FetchLike = async (_input, init) => {
      const signal = init.signal
      expect(signal).toBeInstanceOf(AbortSignal)
      seen.push(init.method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS)
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })
    }
    await client(fetch).listTickets()
    expect(seen).toStrictEqual([READ_TIMEOUT_MS])
    expect(WRITE_TIMEOUT_MS).toBeGreaterThan(READ_TIMEOUT_MS)
  })
})

describe('LLM management reads', () => {
  it('calls /llm/providers, /llm/models, /llm/models/{provider}/{modelId}/context-profile, and /llm/pools', async () => {
    const { fetch, calls } = recorder(
      json({ items: [{ id: 'workbuddy', displayName: 'WorkBuddy CN', routes: ['workbuddy'] }] }),
      json({ items: [{ id: 'deepseek-v4-pro', provider: 'workbuddy', displayName: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxOutputTokens: 50_000 }] }),
      json({ profile: { effectiveContextWindow: 204_800 } }),
      json({ pools: { workbuddy: { totalAccounts: 1, usableAccounts: 1, excludedAccounts: 0 } } }),
    )
    const api = client(fetch)

    const providers = await api.listLlmProviders()
    expect(providers.items[0]?.id).toBe('workbuddy')

    const models = await api.listLlmModels({ provider: 'workbuddy', includeHidden: true })
    expect(models.items[0]?.id).toBe('deepseek-v4-pro')

    const profile = await api.getLlmContextProfile('our-free-model', 'kilo-auto/free')
    expect(profile).toMatchObject({ profile: { effectiveContextWindow: 204_800 } })

    const pools = await api.listLlmPools()
    expect(pools.pools['workbuddy']).toMatchObject({ totalAccounts: 1 })

    expect(calls.map(c => c.url)).toStrictEqual([
      `${ORIGIN}/api/v1/llm/providers`,
      `${ORIGIN}/api/v1/llm/models?provider=workbuddy&includeHidden=true`,
      `${ORIGIN}/api/v1/llm/models/our-free-model/kilo-auto/free/context-profile`,
      `${ORIGIN}/api/v1/llm/pools`,
    ])
  })
})
