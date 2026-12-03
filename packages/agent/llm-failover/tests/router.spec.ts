// reuse-exempt: 自编双态路由样例，通过回环 HTTP 服务器逐次核对路由、冷却及诊断。
import { createServer, type Server, type ServerResponse } from 'node:http'
import { inspect } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { createOpenAICompatibleProvider } from '@tzs/llm-providers'
import { ByokFailoverRouter, type FailoverStreamOptions, type FailoverChain } from '../src/index.ts'

const secret = 'private-fixture-d6124f21'
const request = { model: 'unused', messages: [{ role: 'user', content: 'Hello' }] } as const
const modelId = 'mock-openai-1'
const servers: Server[] = []
type Reply = (response: ServerResponse) => void

function sse(response: ServerResponse, ...frames: unknown[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`)
  response.end('data: [DONE]\n\n')
}

function success(response: ServerResponse): void {
  sse(response, { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] })
}

function empty(response: ServerResponse): void {
  sse(response, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12 } })
}

function http(status: number, retryAfter?: string, limitedUntil?: string): Reply {
  return response => {
    response.writeHead(status, retryAfter === undefined ? {} : { 'Retry-After': retryAfter })
    response.end(JSON.stringify({ error: { message: `Failure with ${secret}`, limitedUntil } }))
  }
}

async function fixture(replies: readonly Reply[], capabilities = [true, true, false]): Promise<{
  chain: FailoverChain; attempts: string[]; setPrimary: (reply: Reply) => void
}> {
  const attempts: string[] = []
  let cursor = 0
  let primary: Reply = success
  const server = createServer((incoming, outgoing) => {
    incoming.resume()
    const provider = (incoming.url ?? '').split('/')[1] ?? ''
    attempts.push(provider)
    const reply = provider === 'primary' ? replies[cursor++] ?? primary : success
    reply(outgoing)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback port')
  return {
    attempts,
    setPrimary: reply => { primary = reply },
    chain: ['primary', 'backup', 'basic'].map((id, index) => ({
      modelId,
      adapter: createOpenAICompatibleProvider({
        id, apiKey: secret, baseUrl: `http://127.0.0.1:${address.port}/${id}`,
        models: [{ id: modelId, tools: capabilities[index] === true, vision: index === 1, contextWindow: index === 1 ? 16000 : 8000 }],
      }),
    })),
  }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
    server.closeAllConnections()
  })))
})

async function collect(router: ByokFailoverRouter, options?: FailoverStreamOptions) {
  const chunks = []
  for await (const chunk of router.stream(request, options)) chunks.push(chunk)
  return chunks
}

const primaryRoute = { providerId: 'primary', modelId }
const backupRoute = { providerId: 'backup', modelId }
const toolRequirements = { requiresTools: true }

it.each([
  { upstream: empty, code: 'EMPTY_RESPONSE', wait: 15_000 },
  { upstream: http(429, '2'), code: 'RATE_LIMIT', wait: 2_000 },
  { upstream: http(503), code: 'SERVER', wait: 15_000 },
  { upstream: http(401), code: 'AUTH', wait: undefined },
])('defaults to manual mode after $code and returns healthy compatible suggestions', async ({ upstream, code, wait }) => {
  const { chain, attempts } = await fixture([upstream])
  const now = Date.UTC(2026, 0, 1)
  const router = new ByokFailoverRouter({ chain, now: () => now })
  expect(router.autoFailoverEnabled).toBe(false)
  const error = await collect(router, { requirements: toolRequirements }).catch((failure: unknown) => failure)
  expect(error).toMatchObject({ code, manualCandidates: [backupRoute] })
  expect(attempts).toEqual(['primary'])
  const snapshot = router.getHealthSnapshot()
  expect(snapshot[0]).toEqual({
    ...primaryRoute,
    status: wait === undefined ? 'disabled' : 'cooldown',
    consecutiveFailures: 1,
    ...(wait === undefined ? {} : { cooldownUntil: new Date(now + wait).toISOString() }),
  })
  expect(Object.isFrozen(snapshot)).toBe(true)
  expect(Object.isFrozen(snapshot[0])).toBe(true)
  expect(inspect({ error, snapshot }, { showHidden: true, depth: null })).not.toContain(secret)
  expect((await collect(router, { selected: backupRoute, requirements: toolRequirements }))[0]).toEqual({ type: 'text-delta', text: 'answer' })
  expect(attempts).toEqual(['primary', 'backup'])
})

it('switches before content, skips cooling routes, and restores the preferred route with a half-open probe', async () => {
  const start = Date.UTC(2026, 0, 1)
  let now = start
  const { chain, attempts } = await fixture([http(429, '2'), http(503)])
  const router = new ByokFailoverRouter({ chain, now: () => now })
  router.autoFailoverEnabled = true
  const decisions: unknown[] = []
  const options = { requirements: toolRequirements, onDecision: (decision: unknown) => decisions.push(decision) }
  const elapsedStart = performance.now()
  await collect(router, options)
  expect(performance.now() - elapsedStart).toBeLessThan(1000)
  expect(decisions).toEqual([{ action: 'keep', ...primaryRoute }, { action: 'switch', ...backupRoute }])
  expect(router.select(toolRequirements)).toEqual({ action: 'switch', ...backupRoute })
  expect(router.getHealthSnapshot()[0]).toMatchObject({ cooldownUntil: new Date(start + 2_000).toISOString() })
  await collect(router, options)
  expect(attempts).toEqual(['primary', 'backup', 'backup'])

  now += 2_000
  await collect(router, options)
  expect(router.getHealthSnapshot()[0]).toMatchObject({
    consecutiveFailures: 2, cooldownUntil: new Date(now + 60_000).toISOString(),
  })
  now += 60_000
  await collect(router, options)
  expect(attempts).toEqual(['primary', 'backup', 'backup', 'primary', 'backup', 'primary'])
  expect(router.getHealthSnapshot()[0]).toEqual({ ...primaryRoute, status: 'healthy', consecutiveFailures: 0 })
  router.autoFailoverEnabled = false
  expect(router.select(toolRequirements)).toEqual({ action: 'keep', ...primaryRoute })
})

it.each(['header', 'limitedUntil'] as const)('uses an absolute cooldown from %s and reports E20 while exhausted', async source => {
  let now = Date.UTC(2026, 0, 1)
  const expiry = new Date(now + 4000)
  const { chain, attempts } = await fixture([
    source === 'header' ? http(429, expiry.toUTCString()) : http(429, undefined, expiry.toISOString()),
  ])
  const router = new ByokFailoverRouter({ chain: chain.slice(0, 1), now: () => now, autoFailoverEnabled: true })
  await expect(collect(router)).rejects.toMatchObject({ code: V03_ERROR_CODES.E20, cause: { code: 'RATE_LIMIT' } })
  expect(router.getHealthSnapshot()[0]?.cooldownUntil).toBe(expiry.toISOString())
  await expect(collect(router)).rejects.toMatchObject({ code: V03_ERROR_CODES.E20 })
  expect(attempts).toEqual(['primary'])
  now = +expiry
  await expect(collect(router)).resolves.toMatchObject([{ type: 'text-delta' }, { type: 'finish' }])
})

it('holds a single half-open probe and applies 15s, 60s and 5min backoff', async () => {
  let now = Date.UTC(2026, 0, 1)
  const { chain, attempts, setPrimary } = await fixture([http(503), http(503), http(503)])
  const router = new ByokFailoverRouter({ chain, now: () => now, autoFailoverEnabled: true })
  for (const delay of [15_000, 60_000, 300_000]) {
    await collect(router)
    expect(router.getHealthSnapshot()[0]?.cooldownUntil).toBe(new Date(now + delay).toISOString())
    now += delay
  }
  let respond: () => void = () => { throw new Error('Missing probe') }
  const received = new Promise<void>(resolve => {
    setPrimary(response => {
      respond = () => success(response)
      resolve()
    })
  })
  const probe = collect(router)
  await received
  await collect(router)
  expect(attempts.slice(-2)).toEqual(['primary', 'backup'])
  respond()
  await probe
  expect(router.getHealthSnapshot()[0]?.status).toBe('healthy')
})

it('uses Retry-After and switches even when the error body stays open', async () => {
  const now = Date.UTC(2026, 0, 1)
  const { chain, attempts } = await fixture([response => {
    response.writeHead(429, { 'Retry-After': '5' })
    response.flushHeaders()
  }])
  const router = new ByokFailoverRouter({ chain, now: () => now, autoFailoverEnabled: true })
  const started = performance.now()
  await collect(router)
  expect(performance.now() - started).toBeLessThan(1000)
  expect(attempts).toEqual(['primary', 'backup'])
  expect(router.getHealthSnapshot()[0]?.cooldownUntil).toBe(new Date(now + 5000).toISOString())
})

it('never switches after streaming content when the connection drops', async () => {
  const { chain, attempts } = await fixture([response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
  }])
  const router = new ByokFailoverRouter({ chain, autoFailoverEnabled: true })
  const stream = router.stream(request)
  expect((await stream.next()).value).toEqual({ type: 'text-delta', text: 'partial' })
  const [server] = servers
  if (server === undefined) throw new Error('Missing server')
  server.closeAllConnections()
  await expect(stream.next()).rejects.toMatchObject({ code: 'TRANSPORT' })
  expect(attempts).toEqual(['primary'])
  expect(router.getHealthSnapshot()[0]?.status).toBe('cooldown')
})

it('checks tool, vision and context requirements before issuing requests and before switching', async () => {
  const { chain, attempts } = await fixture([http(503)], [true, false, true])
  const router = new ByokFailoverRouter({ chain })
  await expect(collect(router, { selected: backupRoute, requirements: toolRequirements })).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
  await expect(collect(router, { requirements: { requiresVision: true } })).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
  await expect(collect(router, { requirements: { minContextWindow: 8001 } })).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
  expect(attempts).toEqual([])
  router.autoFailoverEnabled = true
  await collect(router, { requirements: toolRequirements })
  expect(attempts).toEqual(['primary', 'basic'])

  const incompatible = await fixture([empty], [true, false, false])
  const failures = new ByokFailoverRouter({ chain: incompatible.chain, autoFailoverEnabled: true })
  await expect(collect(failures, { requirements: toolRequirements })).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
  expect(incompatible.attempts).toEqual(['primary'])

  const allIncompatible = new ByokFailoverRouter({ chain: incompatible.chain.slice(1), autoFailoverEnabled: true })
  await expect(collect(allIncompatible, { requirements: toolRequirements })).rejects.toMatchObject({ code: V03_ERROR_CODES.E21 })
  expect(incompatible.attempts).toEqual(['primary'])
})

it('reads the live toggle after an in-flight request fails and leaves cancellation out of health state', async () => {
  let fail: () => void = () => { throw new Error('Missing attempt') }
  let received: () => void = () => undefined
  const started = new Promise<void>(resolve => { received = resolve })
  const { chain, attempts } = await fixture([response => {
    fail = () => http(503)(response)
    received()
  }])
  const router = new ByokFailoverRouter({ chain, autoFailoverEnabled: true })
  const result = collect(router).catch((failure: unknown) => failure)
  await started
  router.autoFailoverEnabled = false
  fail()
  expect(await result).toMatchObject({ code: 'SERVER' })
  const caller = new AbortController()
  caller.abort(new Error(secret))
  await expect(collect(router, { selected: backupRoute, signal: caller.signal })).rejects.toMatchObject({ code: 'ABORTED' })
  expect(router.getHealthSnapshot()[1]).toEqual({ ...backupRoute, status: 'healthy', consecutiveFailures: 0 })
  expect(attempts).toEqual(['primary'])
})
