// reuse-exempt: Host 对齐测试固定 S23、S25、S29、S34 的 HTTP 与 RPC 封装。
import { afterEach, expect, it, vi } from 'vitest'
import { HostHttpError, TzsHostClient } from '../src/api/host-client.ts'
import { chatFailure, conflictPaths } from '../src/api/wave2.ts'

const client = new TzsHostClient({ origin: 'https://host.test', token: 'fixture-token' })
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

afterEach(() => vi.unstubAllGlobals())

it('queries the message pages endpoint with cancellation and keeps the index separate', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response({ kind: 'full', items: [{ seq: 12, parts: [] }], nextCursor: null }))
    .mockResolvedValueOnce(response({ kind: 'index', items: [], nextCursor: null }))
  vi.stubGlobal('fetch', fetch)
  const signal = new AbortController().signal
  expect((await client.wave2.sessionFragment('s-1', 12, signal))?.seq).toBe(12)
  await client.wave2.sessionIndex('s-1', '12', signal)
  expect(fetch).toHaveBeenNthCalledWith(1, 'https://host.test/api/v1/sessions/s-1/pages?seqs=12&limit=1', expect.objectContaining({ signal }))
  expect(fetch).toHaveBeenNthCalledWith(2, expect.stringContaining('/index?'), expect.objectContaining({ signal }))
})

it('preserves the E16 conflict paths and sends force only on the explicit retry', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response({ error: {
      code: 'CHECKPOINT_DIRTY_CONFLICT', message: 'Workspace changed', traceId: 'trace-1',
      conflicts: [{ path: 'a.ts', reason: 'modified-externally' }],
    } }, 409))
    .mockResolvedValueOnce(response({ restoredFiles: ['a.ts'], deletedFiles: [], conflicts: [], undoCheckpointId: 'undo-1' }))
  vi.stubGlobal('fetch', fetch)
  const error = await client.wave2.rollbackCheckpoint('s-1', 3, ['a.ts']).catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(HostHttpError)
  if (!(error instanceof HostHttpError)) return
  expect(error.code).toBe('CHECKPOINT_DIRTY_CONFLICT')
  expect(conflictPaths(error.details)).toEqual(['a.ts'])
  await client.wave2.rollbackCheckpoint('s-1', 3, ['a.ts'], true)
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { turnSeq: 3, files: ['a.ts'] }, { turnSeq: 3, files: ['a.ts'], force: true },
  ])
})

it.each([
  { conflicts: ['a.ts'] },
  { details: { conflicts: [{ path: 'a.ts' }] } },
  { paths: ['a.ts'] },
  { error: { details: { conflicts: [{ path: 'a.ts' }] } } },
])('extracts conflict paths from %j', value => {
  expect(conflictPaths(value)).toEqual(['a.ts'])
})

it('maps failover rule IDs, limits memory detail to its scope and uses the existing fork cursor', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
    if (String(url).endsWith('/session/fork')) {
      const request = JSON.parse(String(init?.body)) as { rpcId: string }
      return response({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { sessionId: 'child' } } })
    }
    if (String(url).includes('/memory/entries?')) return response({ items: [], nextCursor: null })
    return response({ autoFailoverEnabled: true, failoverChain: [{ provider: 'ollama', modelId: 'local' }] })
  })
  vi.stubGlobal('fetch', fetch)
  const result = await client.wave2.saveFailover({ autoFailoverEnabled: true, failoverChain: [{ providerId: 'ollama', modelId: 'local' }] })
  expect(result.failoverChain).toEqual([{ providerId: 'ollama', modelId: 'local' }])
  await client.wave2.memoryEntries('project/a', undefined, 'm-1', 'cursor')
  await expect(client.wave2.continueSession('s-1', { seq: 18, parentSeq: 2, path: [2, 18] })).resolves.toEqual({ sessionId: 'child' })
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ failoverChain: [{ provider: 'ollama', modelId: 'local' }] })
  expect(new URL(String(fetch.mock.calls[1]?.[0])).searchParams.toString()).toBe('scope=project%2Fa&limit=25&memoryId=m-1&cursor=cursor')
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({ payload: { args: { request: { sessionId: 's-1', atSeq: 18 } } } })
  expect(chatFailure({ error: { code: 'RATE_LIMIT', details: { manualCandidates: [{ providerId: 'p', modelId: 'm' }, {}] } } }))
    .toEqual({ code: 'RATE_LIMIT', manualCandidates: [{ providerId: 'p', modelId: 'm' }] })
})
it('writes provider settings through scoped RPC and stores the secret separately', async () => {
  const requests: { method: string; args: unknown }[] = []
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
    const rpc = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: unknown } }
    requests.push({ method: rpc.method, args: rpc.payload.args })
    return response({ type: 'server-response', rpcId: rpc.rpcId, result: {
      ok: true,
      value: rpc.method === 'settings/describe' ? {
        writable: true, namespaces: [{ ns: 'llm-pi-ai', revision: 7, value: { providers: { bridge: { models: [{ id: 'existing' }] } } } }],
      } : null,
    } })
  })
  vi.stubGlobal('fetch', fetch)
  await client.wave2.saveProvider({
    id: 'bridge', protocol: 'openai-compatible', baseUrl: 'https://local.test/v1', models: [{ id: 'new', capabilities: { vision: true } }], apiKey: 'fixture-key',
  })
  expect(requests).toEqual([
    { method: 'settings/describe', args: {} },
    { method: 'settings/mutate', args: {
      ns: 'llm-pi-ai',
      ops: [{ op: 'set', path: ['providers', 'bridge'], value: {
        api: 'openai-completions', baseURL: 'https://local.test/v1', apiKeyEnv: 'TZS_BYOK_BRIDGE',
        models: [{ id: 'existing' }, { id: 'new', input: ['text', 'image'] }],
      } }],
      expectedRevision: 7,
    } },
    { method: 'credentials/set', args: { ref: 'TZS_BYOK_BRIDGE', value: 'fixture-key' } },
  ])
})

it('keeps a fragment batch query across Host byte-budget cursors', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response({ kind: 'full', items: [{ seq: 2 }], nextCursor: '2' }))
    .mockResolvedValueOnce(response({ kind: 'full', items: [{ seq: 5 }], nextCursor: null }))
  vi.stubGlobal('fetch', fetch)
  const signal = new AbortController().signal
  expect(await client.wave2.sessionFragments('s-1', [2, 5], signal)).toEqual([{ seq: 2 }, { seq: 5 }])
  const search = fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams)
  expect(search.map(query => [query.get('seqs'), query.get('limit'), query.get('cursor')]))
    .toEqual([['2,5', '2', null], ['2,5', '2', '2']])
})
