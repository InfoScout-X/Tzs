/**
 * The `§8` surface, exercised through a real socket.
 *
 * Nothing here calls a handler directly. `§8.0` is a contract about headers, statuses and an
 * envelope, and every one of those lives in the transport; a unit test that skipped the
 * socket would be testing a function that no client will ever reach.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Engine,
  Queries,
  WatchdogService,
  type CommandContext,
  type InterventionDecideOptions,
} from '@tzs/core'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import {
  listen,
  type ApiDeps,
  type Bound,
  type MemorySearchHandler,
  type NonApiFallbackHandler,
  type PluginInstallHandler,
  type Principal,
  type RateLimitOptions,
} from '../src/index.ts'

const TOKEN = 'token-for-the-test'
const AT = '2026-11-26T08:30:00.000Z'

/** What `listen` needs and what a test wants to reach back into. */
interface Harness {
  readonly bound: Bound
  readonly store: Store
  readonly engine: Engine
  readonly watchdog: WatchdogService
  /** Call the API with the headers a well-behaved caller sends. */
  call(path: string, init?: RequestInit, token?: string): Promise<Response>
  /** Call the API with the headers as given, for the refusals. */
  raw(path: string, init: RequestInit): Promise<Response>
}

interface HarnessOptions {
  readonly tokens?: ReadonlyMap<string, Principal>
  readonly now?: () => number
  readonly rateLimit?: RateLimitOptions
  readonly requestTimeoutMs?: number
  readonly spillDirectory?: string
  readonly memorySearch?: MemorySearchHandler
  readonly fallbackHandler?: NonApiFallbackHandler
  readonly pluginInstaller?: PluginInstallHandler
  readonly interventionOptions?: () => InterventionDecideOptions
}

const scratch: string[] = []
const stores: Store[] = []
const bounds: Bound[] = []

afterEach(async () => {
  // Close before removing: an open SQLite handle keeps the file locked, and Windows reports
  // that as EPERM from rmSync rather than as "the store is still open".
  for (const bound of bounds.splice(0)) await bound.close()
  for (const store of stores.splice(0)) store.close()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

let counter = 0
function command(overrides: Partial<CommandContext> = {}): CommandContext {
  counter += 1
  const suffix = String(counter).padStart(12, '0')
  return {
    commandId: `00000000-0000-4000-8000-${suffix}`,
    traceId: `trace-${suffix}`,
    causationId: `cause-${suffix}`,
    actor: { source: 'local', id: 'root_user' },
    ...overrides,
  }
}

async function harness(
  input: ReadonlyMap<string, Principal> | HarnessOptions = new Map([[TOKEN, 'root_user']]),
): Promise<Harness> {
  const options: HarnessOptions =
    input instanceof Map ? { tokens: input } : (input as HarnessOptions)
  const tokens = options.tokens ?? new Map<string, Principal>([[TOKEN, 'root_user']])
  const now = options.now ?? (() => Date.parse(AT))
  const directory = mkdtempSync(join(tmpdir(), 'tzs-api-'))
  scratch.push(directory)
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  const engine = new Engine(store, {
    now,
    listed: () => true,
    mode: () => 'auto',
  })
  const watchdog = new WatchdogService(store, { now })
  const queries = new Queries(store, {
    version: '0.0.0-test',
    build: 'build-test',
    startedAt: '2026-11-26T08:00:00.000Z',
  })
  const deps: ApiDeps = {
    engine,
    queries,
    tokens,
    ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.spillDirectory === undefined ? {} : { spillDirectory: options.spillDirectory }),
    ...(options.memorySearch === undefined ? {} : { memorySearch: options.memorySearch }),
    ...(options.pluginInstaller === undefined ? {} : { pluginInstaller: options.pluginInstaller }),
    ...(options.interventionOptions === undefined
      ? {}
      : { interventionOptions: options.interventionOptions }),
  }
  const bound = await listen(deps, options.fallbackHandler === undefined ? {} : { fallbackHandler: options.fallbackHandler })
  bounds.push(bound)
  const call = (path: string, init: RequestInit = {}, token: string = TOKEN): Promise<Response> =>
    fetch(`${bound.origin}/api/v1${path}`, {
      ...init,
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init.headers,
      },
    })
  return { bound, store, engine, watchdog, call, raw: (path, init) => fetch(`${bound.origin}/api/v1${path}`, init) }
}

/** A trigger body, unique per call unless the caller pins the external id. */
function triggerBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1
  return {
    source: 'local',
    thread: 'thread-1',
    externalId: `msg-${String(counter)}`,
    text: 'please summarize the issue',
    ...overrides,
  }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

describe('the preamble', () => {
  it('refuses a request that never announced itself as ours', async () => {
    const test = await harness()
    const response = await test.raw('/tickets', { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(response.status).toBe(401)
    const body = await json(response)
    expect((body['error'] as Record<string, unknown>)['code']).toBe('unauthorized')
  })

  it('refuses a bearer token it does not know', async () => {
    const test = await harness()
    const response = await test.raw('/tickets', {
      headers: { 'x-tzs-request': '1', authorization: 'Bearer not-the-token' },
    })
    expect(response.status).toBe(401)
  })

  it('refuses a caller that names no body at all', async () => {
    const test = await harness()
    const response = await test.raw('/tickets', { headers: { 'x-tzs-request': '1' } })
    expect(response.status).toBe(401)
  })

  it('does not leak whether a ticket exists to a caller without a token', async () => {
    const test = await harness()
    const known = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'exists',
        text: 'real work',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const missing = await test.raw('/tickets/00000000-0000-4000-8000-000000000000', {
      headers: { 'x-tzs-request': '1' },
    })
    const real = await test.raw(`/tickets/${String(known.ticketId)}`, {
      headers: { 'x-tzs-request': '1' },
    })
    // Same answer for both: a 401 that changed shape would tell an unauthenticated caller
    // which ids are real.
    expect(missing.status).toBe(real.status)
    expect(real.status).toBe(401)
  })

  it('answers an unknown path with not-found rather than a bare 404 page', async () => {
    const test = await harness()
    const response = await test.call('/nope')
    expect(response.status).toBe(404)
    expect((await json(response))['error']).toMatchObject({ code: 'not-found' })
  })

  it('sticks a trace id on every failure so one request can be grepped', async () => {
    const test = await harness()
    const body = await json(await test.call('/nope'))
    const error = body['error'] as Record<string, unknown>
    expect(typeof error['traceId']).toBe('string')
    expect((error['traceId'] as string).length).toBeGreaterThan(0)
  })
})

describe('§8.1 POST /triggers', () => {
  it('opens a ticket and says which', async () => {
    const test = await harness()
    const response = await test.call('/triggers', { method: 'POST', body: JSON.stringify(triggerBody()) })
    expect(response.status).toBe(202)
    const body = await json(response)
    expect(body['disposition']).toBe('accepted')
    expect(typeof body['ticketId']).toBe('string')
  })

  it('answers a resend under the same key with the same trigger', async () => {
    const test = await harness()
    const body = triggerBody({ idempotencyKey: 'key-1' })
    const first = await json(await test.call('/triggers', { method: 'POST', body: JSON.stringify(body) }))
    const second = await json(await test.call('/triggers', { method: 'POST', body: JSON.stringify(body) }))
    expect(second['triggerId']).toBe(first['triggerId'])
  })

  it('reads the key from the header when the body carries none', async () => {
    const test = await harness()
    const body = triggerBody()
    const send = (): Promise<Response> =>
      test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'idempotency-key': 'header-key' },
      })
    const first = await json(await send())
    const second = await json(await send())
    expect(second['triggerId']).toBe(first['triggerId'])
  })

  it('refuses a key reused for a different message', async () => {
    const test = await harness()
    await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify(triggerBody({ idempotencyKey: 'shared' })),
    })
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify(triggerBody({ idempotencyKey: 'shared', text: 'different words' })),
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'conflict' })
  })

  it('refuses an empty message rather than opening a ticket nobody can read', async () => {
    const test = await harness()
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify(triggerBody({ text: '' })),
    })
    expect(response.status).toBe(400)
    const error = (await json(response))['error'] as Record<string, unknown>
    expect(error['code']).toBe('invalid-params')
    expect((error['details'] as Record<string, unknown>)['field']).toBe('text')
  })

  it('refuses a field the contract does not define', async () => {
    const test = await harness()
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify(triggerBody({ actor: 'admin' })),
    })
    expect(response.status).toBe(400)
  })

  it('ignores a sender the body names when deciding who acted', async () => {
    const test = await harness()
    const body = await json(
      await test.call('/triggers', {
        method: 'POST',
        body: JSON.stringify(triggerBody({ sender: { id: 'admin', name: 'Somebody Important' } })),
      }),
    )
    const trigger = test.store.one<{ actor_id: string }>('SELECT actor_id AS actor_id FROM trigger WHERE id = ?', String(body['triggerId']))
    expect(trigger?.actor_id).toBe('local:root_user')
  })
})

describe('§8.2 GET /tickets', () => {
  it('lists newest first and pages without repeating a row', async () => {
    const test = await harness()
    for (const id of ['a', 'b', 'c']) {
      await test.engine.intake(
        {
          source: 'local',
          thread: 'thread-1',
          externalId: id,
          text: `ticket ${id}`,
          actor: { source: 'local', id: 'u1' },
          human: true,
          addressed: 'direct',
          at: AT,
        },
        command(),
      )
    }
    const first = await json(await test.call('/tickets?limit=2'))
    const items = first['items'] as Record<string, unknown>[]
    expect(items).toHaveLength(2)
    expect(typeof first['nextCursor']).toBe('string')
    const second = await json(
      await test.call(`/tickets?limit=2&cursor=${encodeURIComponent(String(first['nextCursor']))}`),
    )
    const secondItems = second['items'] as Record<string, unknown>[]
    const seen = new Set(items.map(item => item['ticketId']))
    for (const item of secondItems) expect(seen.has(item['ticketId'])).toBe(false)
  })

  it('refuses limit=201 and names the field', async () => {
    const test = await harness()
    const response = await test.call('/tickets?limit=201')
    expect(response.status).toBe(400)
    const error = (await json(response))['error'] as Record<string, unknown>
    expect(error['code']).toBe('invalid-params')
    expect((error['details'] as Record<string, unknown>)['field']).toBe('limit')
  })

  it('refuses a cursor it did not issue instead of starting over', async () => {
    const test = await harness()
    const response = await test.call('/tickets?cursor=not-a-cursor')
    expect(response.status).toBe(400)
    expect((await json(response))['error']).toMatchObject({ code: 'invalid-params' })
  })

  it('answers an empty installation with an empty page', async () => {
    const test = await harness()
    const body = await json(await test.call('/tickets'))
    expect(body['items']).toStrictEqual([])
    expect(body['nextCursor']).toBeNull()
  })

  it('refuses a stage nobody defined', async () => {
    const test = await harness()
    const response = await test.call('/tickets?stage=finished')
    expect(response.status).toBe(400)
  })
})

describe('§8.3 GET /tickets/{id}', () => {
  it('answers with the detail the panel renders', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'detail',
        text: 'please summarize the issue',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const body = await json(await test.call(`/tickets/${String(opened.ticketId)}`))
    expect(body['ticketId']).toBe(opened.ticketId)
    expect(body['stage']).toMatchObject({ stage: 'working' })
    expect(body['mandate']).toMatchObject({ strength: 'explicit' })
    expect(body['artifacts']).toStrictEqual([])
  })

  it('answers not-found for an id nothing holds', async () => {
    const test = await harness()
    const response = await test.call('/tickets/00000000-0000-4000-8000-000000000000')
    expect(response.status).toBe(404)
    expect((await json(response))['error']).toMatchObject({ code: 'not-found' })
  })
})

describe('§8.4 POST /tickets/{id}/input', () => {
  it('files the words and reports that no turn is holding the pen', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'input',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const response = await test.call(`/tickets/${String(opened.ticketId)}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'also check the logs' }),
    })
    expect(response.status).toBe(202)
    const body = await json(response)
    expect(typeof body['inputId']).toBe('string')
    expect(body['delivered']).toBe(false)
  })

  it('refuses an empty input', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'input-empty',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const response = await test.call(`/tickets/${String(opened.ticketId)}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: '' }),
    })
    expect(response.status).toBe(400)
  })

  it('answers stale-revision for a view somebody else already moved', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'stale',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const path = `/tickets/${String(opened.ticketId)}/input`
    await test.call(path, { method: 'POST', body: JSON.stringify({ text: 'one' }) })
    const response = await test.call(path, {
      method: 'POST',
      body: JSON.stringify({ text: 'two' }),
      headers: { 'if-match': '1' },
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'stale-revision' })
  })

  it('refuses input on a ticket that has ended', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'ended',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    await test.call(`/tickets/${String(opened.ticketId)}/stop`, { method: 'POST', body: '{}' })
    const response = await test.call(`/tickets/${String(opened.ticketId)}/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'too late' }),
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'ticket-ended' })
  })
})

describe('§8.5 POST /tickets/{id}/stop', () => {
  it('stops once and keeps the instant on a second stop', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'stop',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const path = `/tickets/${String(opened.ticketId)}/stop`
    const first = await json(await test.call(path, { method: 'POST', body: '{}' }))
    const second = await json(await test.call(path, { method: 'POST', body: '{}' }))
    expect(first['stopped']).toBe(true)
    expect(second['stopRequestedAt']).toBe(first['stopRequestedAt'])
    expect(first['stopRequestedAt']).toBe(AT)
  })

  it('answers not-found for a ticket nobody opened', async () => {
    const test = await harness()
    const response = await test.call('/tickets/00000000-0000-4000-8000-000000000000/stop', {
      method: 'POST',
      body: '{}',
    })
    expect(response.status).toBe(404)
  })
})

describe('§8.6 POST /tickets/{id}/decide', () => {
  it('T05 refuses accept before any delivery is verified', async () => {
    const test = await harness()
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify({
        source: 'local', thread: 'delivery-test', externalId: 'missing',
        text: 'Create sa-smoke.txt containing SA-QA-20261204',
      }),
    })
    expect(response.status).toBe(202)
    const ticketId = String((await json(response))['ticketId'])
    const verdict = await test.call(`/tickets/${ticketId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'accept' }),
    })
    const detail = await test.call(`/tickets/${ticketId}`)
    expect((await json(detail))['acceptanceEligible']).toBe(false)
    expect(verdict.status).toBe(409)
    expect((await json(verdict))['error']).toMatchObject({ code: 'TICKET_ACCEPTANCE_NOT_READY' })
    expect(test.engine.ticket(ticketId).ended).toBeUndefined()
  })

  it('reports the decision the domain made, not the verb the person clicked', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'decide',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const response = await test.call(`/tickets/${String(opened.ticketId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'rework', text: 'try again' }),
    })
    expect(response.status).toBe(200)
    const body = await json(response)
    // `rework` is a request verb; the domain records `reopen`, and the wire reports the
    // domain.
    expect(body['decision']).toBe('reopen')
    expect(body['ticketStage']).toMatchObject({ stage: 'working' })
  })

  it('closes a ticket on accept and says so in the stage', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'accept',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const ticketId = String(opened.ticketId)
    const assignment = test.engine.ticket(ticketId).assignments[0]!
    test.engine.assignmentStarted(assignment.id, command())
    test.engine.turnEnded(assignment.id, 'ready', 'Verified report', command())
    const body = await json(
      await test.call(`/tickets/${ticketId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ action: 'accept' }),
      }),
    )
    expect(body['decision']).toBe('accept')
    expect(body['ticketStage']).toMatchObject({ stage: 'ended' })
  })

  it('refuses an answer with nothing in it', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'answer-empty',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const response = await test.call(`/tickets/${String(opened.ticketId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'answer' }),
    })
    expect(response.status).toBe(400)
    expect((await json(response))['error']).toMatchObject({ code: 'invalid-params' })
  })

  it('refuses a second verdict formed against the same view', async () => {
    const test = await harness()
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-1',
        externalId: 'double',
        text: 'first ask',
        actor: { source: 'local', id: 'u1' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const path = `/tickets/${String(opened.ticketId)}/decide`
    // Both callers read revision 1. The first verdict moves the ticket; the second is formed
    // against a view that no longer exists, which is exactly what `§8.6` calls `conflict`.
    const first = await test.call(path, {
      method: 'POST',
      body: JSON.stringify({ action: 'rework' }),
      headers: { 'if-match': '1' },
    })
    expect(first.status).toBe(200)
    const response = await test.call(path, {
      method: 'POST',
      body: JSON.stringify({ action: 'drop' }),
      headers: { 'if-match': '1' },
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'conflict' })
  })
})

describe('§8.7 and §8.11', () => {
  it('answers an empty finding list with an empty page', async () => {
    const test = await harness()
    const body = await json(await test.call('/watchdog/findings'))
    expect(body['items']).toStrictEqual([])
    expect(body['nextCursor']).toBeNull()
  })

  it('reports health as a list of checks rather than a single word', async () => {
    const test = await harness()
    const body = await json(await test.call('/health'))
    expect(body['status']).toBe('ok')
    expect((body['checks'] as Record<string, unknown>[]).map(check => check['name'])).toStrictEqual([
      'store',
      'effects',
      'outbox',
    ])
  })

  it('reports every stage at zero on a quiet installation', async () => {
    const test = await harness()
    const body = await json(await test.call('/state'))
    expect(body['tickets']).toStrictEqual({ byStage: { working: 0, person: 0, idle: 0, ended: 0 } })
    expect(body['watchdog']).toStrictEqual({ status: 'healthy', activeFindings: 0 })
  })
})

describe('the body ceiling', () => {
  it('refuses a body past the ceiling with a code the client can read', async () => {
    const test = await harness(new Map([[TOKEN, 'root_user']]))
    const huge = 'x'.repeat(1_048_577)
    const response = await test.call('/triggers', {
      method: 'POST',
      body: JSON.stringify(triggerBody({ text: huge })),
    })
    expect(response.status).toBe(400)
    const error = (await json(response))['error'] as Record<string, unknown>
    expect(error['code']).toBe('invalid-params')
    expect((error['details'] as Record<string, unknown>)['field']).toBe('body')
  })

  it('refuses a body that is not JSON', async () => {
    const test = await harness()
    const response = await test.call('/triggers', { method: 'POST', body: '{' })
    expect(response.status).toBe(400)
  })

  it('refuses a write that carries no body at all', async () => {
    const test = await harness()
    const response = await test.call('/triggers', { method: 'POST' })
    expect(response.status).toBe(400)
  })
})

describe('what the surface refuses to pretend', () => {
  it('answers not-found for an unknown intervention request id', async () => {
    const test = await harness()
    const response = await test.call('/watchdog/interventions/00000000-0000-4000-8000-000000000000/decide', {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(response.status).toBe(404)
    expect((await json(response))['error']).toMatchObject({ code: 'not-found' })
  })

  it('says memory search is not wired rather than answering with an empty index', async () => {
    const test = await harness()
    const response = await test.call('/memory/search?q=retry')
    expect(response.status).toBe(500)
    expect((await json(response))['error']).toMatchObject({ code: 'internal' })
  })

  it('answers empty-query before it reaches the missing index', async () => {
    const test = await harness()
    const response = await test.call('/memory/search?q=')
    expect(response.status).toBe(400)
    expect((await json(response))['error']).toMatchObject({ code: 'empty-query' })
  })
})

describe('§8.0 principal RBAC', () => {
  const WORKER_TOKEN = 'worker-token'
  const WATCHDOG_TOKEN = 'watchdog-token'
  const ADMIN_TOKEN = 'admin-token'
  const ALL_TOKENS: ReadonlyMap<string, Principal> = new Map([
    [TOKEN, 'root_user'],
    [ADMIN_TOKEN, 'admin'],
    [WATCHDOG_TOKEN, 'watchdog'],
    [WORKER_TOKEN, 'worker'],
  ])

  it('refuses worker with 401 unauthorized on protected ticket, plugin, and intervention routes', async () => {
    const test = await harness({ tokens: ALL_TOKENS })
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-rbac',
        externalId: 'rbac-1',
        text: 'rbac test',
        actor: { source: 'local', id: 'root_user' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const ticketId = String(opened.ticketId)
    const refusedCalls: Array<Promise<Response>> = [
      test.call('/triggers', { method: 'POST', body: JSON.stringify(triggerBody()) }, WORKER_TOKEN),
      test.call('/tickets', { method: 'GET' }, WORKER_TOKEN),
      test.call(`/tickets/${ticketId}`, { method: 'GET' }, WORKER_TOKEN),
      test.call(`/tickets/${ticketId}/input`, { method: 'POST', body: JSON.stringify({ text: 'hi' }) }, WORKER_TOKEN),
      test.call(`/tickets/${ticketId}/stop`, { method: 'POST', body: '{}' }, WORKER_TOKEN),
      test.call(`/tickets/${ticketId}/decide`, { method: 'POST', body: JSON.stringify({ action: 'accept' }) }, WORKER_TOKEN),
      test.call('/watchdog/findings', { method: 'GET' }, WORKER_TOKEN),
      test.call('/memory/search?q=retry', { method: 'GET' }, WORKER_TOKEN),
      test.call('/plugins/install', { method: 'POST', body: JSON.stringify({ spec: 'example-plugin' }) }, WORKER_TOKEN),
      test.call(
        '/watchdog/interventions/00000000-0000-4000-8000-000000000000/decide',
        { method: 'POST', body: JSON.stringify({ approve: true }) },
        WORKER_TOKEN,
      ),
    ]
    for (const pending of refusedCalls) {
      const response = await pending
      expect(response.status).toBe(401)
      expect((await json(response))['error']).toMatchObject({ code: 'unauthorized' })
    }
  })

  it('refuses watchdog on human-only write routes while allowing ticket inspection', async () => {
    const test = await harness({ tokens: ALL_TOKENS })
    const opened = await test.engine.intake(
      {
        source: 'local',
        thread: 'thread-rbac-wd',
        externalId: 'rbac-wd-1',
        text: 'watchdog inspection target',
        actor: { source: 'local', id: 'root_user' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const ticketId = String(opened.ticketId)

    // Watchdog can inspect ticket detail and findings.
    expect((await test.call(`/tickets/${ticketId}`, { method: 'GET' }, WATCHDOG_TOKEN)).status).toBe(200)
    expect((await test.call('/watchdog/findings', { method: 'GET' }, WATCHDOG_TOKEN)).status).toBe(200)

    // Watchdog is refused on human-only routes.
    const refusedCalls: Array<Promise<Response>> = [
      test.call('/triggers', { method: 'POST', body: JSON.stringify(triggerBody()) }, WATCHDOG_TOKEN),
      test.call(`/tickets/${ticketId}/input`, { method: 'POST', body: JSON.stringify({ text: 'hi' }) }, WATCHDOG_TOKEN),
      test.call(`/tickets/${ticketId}/stop`, { method: 'POST', body: '{}' }, WATCHDOG_TOKEN),
      test.call(`/tickets/${ticketId}/decide`, { method: 'POST', body: JSON.stringify({ action: 'accept' }) }, WATCHDOG_TOKEN),
      test.call('/plugins/install', { method: 'POST', body: JSON.stringify({ spec: 'example-plugin' }) }, WATCHDOG_TOKEN),
      test.call(
        '/watchdog/interventions/00000000-0000-4000-8000-000000000000/decide',
        { method: 'POST', body: JSON.stringify({ approve: true }) },
        WATCHDOG_TOKEN,
      ),
    ]
    for (const pending of refusedCalls) {
      const response = await pending
      expect(response.status).toBe(401)
      expect((await json(response))['error']).toMatchObject({ code: 'unauthorized' })
    }

    // Admin is permitted on human routes.
    const adminTrigger = await test.call(
      '/triggers',
      { method: 'POST', body: JSON.stringify(triggerBody()) },
      ADMIN_TOKEN,
    )
    expect(adminTrigger.status).toBe(202)
  })
})

describe('§8.8 POST /watchdog/interventions/{requestId}/decide', () => {
  function openIntervention(
    test: Harness,
    externalId: string,
    action: 'request_status' | 'pause' = 'pause',
    expiresInMs = 60_000,
  ): { ticketId: string; assignmentId: string; findingId: string; requestId: string } {
    const opened = test.engine.intake(
      {
        source: 'local',
        thread: 'thread-wd',
        externalId,
        text: 'long running work',
        actor: { source: 'local', id: 'root_user' },
        human: true,
        addressed: 'direct',
        at: AT,
      },
      command(),
    )
    const ticketId = String(opened.ticketId)
    const assignmentId = test.engine.ticket(ticketId).assignments[0]!.id
    test.engine.assignmentStarted(assignmentId, command())
    const [finding] = test.watchdog.observe({
      ticketId,
      assignmentId,
      leaseEpoch: 1,
      repeatedTool: { count: 5, windowMs: 60_000, evidence: `tool:grep/${externalId}` },
    })
    const intervention = test.watchdog.requestIntervention(finding!.id, action, { expiresInMs })
    return { ticketId, assignmentId, findingId: finding!.id, requestId: intervention.requestId }
  }

  it('executes an approved intervention and returns executed=true and findingStatus=mitigating', async () => {
    const executed: string[] = []
    const test = await harness({
      interventionOptions: () => ({
        execute: (req) => {
          executed.push(req.requestId)
        },
      }),
    })
    const { requestId } = openIntervention(test, 'int-approve')
    const response = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(response.status).toBe(200)
    expect(await json(response)).toStrictEqual({ executed: true, findingStatus: 'mitigating' })
    expect(executed).toStrictEqual([requestId])
  })

  it('records a rejected intervention when approve=false and refuses a repeat decide with 409 conflict', async () => {
    const test = await harness()
    const { requestId } = openIntervention(test, 'int-reject')

    const first = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: false }),
    })
    expect(first.status).toBe(200)
    expect(await json(first)).toStrictEqual({ executed: false, findingStatus: 'open' })

    const repeat = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(repeat.status).toBe(409)
    expect((await json(repeat))['error']).toMatchObject({ code: 'conflict' })
  })

  it('answers 409 lease-epoch-mismatch when the assignment lease epoch has advanced', async () => {
    const test = await harness()
    const { assignmentId, requestId } = openIntervention(test, 'int-lease')
    // Simulate a lease epoch bump on the assignment.
    test.store.run('UPDATE assignment SET lease_epoch = lease_epoch + 1 WHERE id = ?', assignmentId)

    const response = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(response.status).toBe(409)
    expect((await json(response))['error']).toMatchObject({ code: 'lease-epoch-mismatch' })
  })

  it('answers 410 intervention-expired when the clock has passed expiresAt', async () => {
    let nowMs = Date.parse(AT)
    const test = await harness({ now: () => nowMs })
    const { requestId } = openIntervention(test, 'int-expire', 'pause', 5_000)

    nowMs += 10_000
    const response = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(response.status).toBe(410)
    expect((await json(response))['error']).toMatchObject({ code: 'intervention-expired' })
  })

  it('answers 500 watchdog-action-failed when the intervention execution callback throws', async () => {
    const test = await harness({
      interventionOptions: () => ({
        execute: () => {
          throw new Error('worker socket unreachable')
        },
      }),
    })
    const { requestId } = openIntervention(test, 'int-fail')

    const response = await test.call(`/watchdog/interventions/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve: true }),
    })
    expect(response.status).toBe(500)
    expect((await json(response))['error']).toMatchObject({ code: 'watchdog-action-failed' })
  })
})

describe('§8.9 memorySearch and §8.10 pluginInstaller ports', () => {
  it('delegates GET /memory/search to memorySearch when configured', async () => {
    const seen: Array<{ q: string; trigram: boolean; scope?: string; limit?: number }> = []
    const test = await harness({
      memorySearch: (query) => {
        seen.push(query)
        return {
          items: [
            {
              memoryId: 'mem-1',
              type: 'episode',
              status: 'active',
              excerpt: 'webhook retry backoff fix',
              evidenceRefs: [{ sessionId: 'worker-1', seqRange: [1, 4] }],
              version: 1,
            },
          ],
          nextCursor: null,
        }
      },
    })
    const response = await test.call('/memory/search?q=retry&scope=local&limit=10')
    expect(response.status).toBe(200)
    const body = await json(response)
    expect((body['items'] as unknown[]).length).toBe(1)
    expect(seen).toStrictEqual([{ q: 'retry', trigram: true, scope: 'local', limit: 10 }])
  })

  it('delegates POST /plugins/install to pluginInstaller when configured', async () => {
    const test = await harness({
      pluginInstaller: (req) => ({
        installId: `install:${req.spec}`,
        status: 'pending-approval',
      }),
    })
    const response = await test.call('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: '@tzs/example-plugin' }),
    })
    expect(response.status).toBe(202)
    expect(await json(response)).toStrictEqual({
      installId: 'install:@tzs/example-plugin',
      status: 'pending-approval',
    })
  })
})

describe('§8.0 rate limiting and request timeout', () => {
  it('shares the authenticated rate bucket with the fallback RPC carrier', async () => {
    const traceId = 'rpc-fallback-test'
    const test = await harness({
      rateLimit: { maxRequests: 1, windowMs: 10_000 },
      fallbackHandler(_request, response, admit) {
        if (admit(traceId) !== undefined) response.writeHead(204).end()
        return true
      },
    })
    expect((await test.call('/health')).status).toBe(200)
    const limited = await fetch(`${test.bound.origin}/api/settings/describe`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${TOKEN}` },
    })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await json(limited))['error']).toMatchObject({ code: 'rate-limited', traceId })
  })

  it('answers 429 rate-limited with Retry-After when a principal exceeds the window', async () => {
    let nowMs = Date.parse(AT)
    const test = await harness({
      rateLimit: { maxRequests: 2, windowMs: 10_000, now: () => nowMs },
    })

    expect((await test.call('/health')).status).toBe(200)
    expect((await test.call('/health')).status).toBe(200)

    const limited = await test.call('/health')
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect((await json(limited))['error']).toMatchObject({ code: 'rate-limited' })

    // Once the window slides past the previous requests, traffic is accepted again.
    nowMs += 10_001
    expect((await test.call('/health')).status).toBe(200)
  })

  it('answers 504 without double-writing when a route exceeds requestTimeoutMs', async () => {
    let finishSlow: (() => void) | undefined
    const test = await harness({
      requestTimeoutMs: 40,
      memorySearch: async () => {
        await new Promise<void>((resolve) => {
          finishSlow = resolve
        })
        return { items: [], nextCursor: null }
      },
    })

    const response = await test.call('/memory/search?q=slow')
    expect(response.status).toBe(504)
    const body = await json(response)
    expect(body['error']).toMatchObject({
      code: 'internal',
      message: 'Request processing timed out',
    })
    expect(typeof (body['error'] as Record<string, unknown>)['traceId']).toBe('string')

    // Let the underlying handler finish afterwards to prove it does not throw or double-write.
    finishSlow?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))

    // Subsequent requests on the same server continue normally.
    expect((await test.call('/health')).status).toBe(200)
  })
})
