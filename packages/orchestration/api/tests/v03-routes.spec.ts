// reuse-exempt: Exercises the Wave 2 API routes through the real authenticated loopback transport.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, PAGED_SESSION_BUDGET, V03_ERROR_CODES, type PagedSessionIndexEntry } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startHost, type FailoverSettings, type RunningHost, type V03ManagementPort } from '../src/index.ts'

function port() {
  const restored = { restoredFiles: ['note.txt'], deletedFiles: [], conflicts: [], undoCheckpointId: 'undo-1' }
  let settings: FailoverSettings = { autoFailoverEnabled: false, failoverChain: [] }
  return {
    checkpoints: {
      list: vi.fn(async (_id: string) => []),
      rollback: vi.fn<V03ManagementPort['checkpoints']['rollback']>(async () => restored),
      redo: vi.fn<V03ManagementPort['checkpoints']['redo']>(async () => restored),
    },
    history: {
      index: vi.fn(async (_id: string, _internal: boolean): Promise<PagedSessionIndexEntry[]> =>
        Array.from({ length: 1000 }, (_, seq) => ({ seq, kind: 'user/message', preview: '汉'.repeat(280),
          ...(seq === 0 ? {} : { parentSeq: seq - 1 }) }))),
      page: vi.fn<V03ManagementPort['history']['page']>(async () => ({ kind: 'full', items: [], nextCursor: '5' })),
    },
    llm: {
      settings: () => settings,
      configure: vi.fn(async (next: FailoverSettings) => (settings = next)),
      health: () => [],
      sealing: () => ({ backend: 'unavailable', available: false, policy: 'warn-plaintext' as const, degraded: true }),
      probe: vi.fn<NonNullable<V03ManagementPort['llm']>['probe']>(async provider => ({ provider, models: [] })),
    },
    autoloop: {
      status: () => ({ ready: true }),
      why: (runId: string) => {
        if (runId !== 'known') throw new ApiError('not-found', 'Autoloop run not found')
        return { runId }
      },
      wakeups: vi.fn((rule?: string) => ({ rule })),
      mutate: vi.fn<NonNullable<V03ManagementPort['autoloop']>['mutate']>(() => ({ accepted: true })),
    },
    memory: {
      entries: vi.fn<V03ManagementPort['memory']['entries']>((scope, limit) => ({ scope, limit, items: [], nextCursor: null })),
      stats: vi.fn((scope: string) => ({ scope, total: 0 })),
      mutate: vi.fn<V03ManagementPort['memory']['mutate']>(() => ({ changed: true })),
    },
    diagnostics: {
      checks: vi.fn(async () => []),
      bundle: vi.fn(async () => ({ bundlePath: 'redacted.zip' })),
    },
    killCua: vi.fn<() => void>(),
  } satisfies V03ManagementPort
}

describe('Wave 2 management routes', () => {
  let stateDir: string
  let host: RunningHost
  let services: ReturnType<typeof port>

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'tzs-v03-api-'))
    services = port()
    host = await startHost({ stateDirectory: stateDir, v03: services, listen: { port: 0 } })
  })

  afterEach(async () => {
    await host?.shutdown()
    if (stateDir !== undefined) await rm(stateDir, { recursive: true, force: true })
  })

  const call = (path: string, method = 'GET', body?: unknown, authenticated = true) => fetch(
    host.ready.origin + '/api/v1/' + path,
    { method, headers: {
      'x-tzs-request': '1',
      ...(authenticated ? { authorization: 'Bearer ' + host.ready.token } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
  )

  it('authenticates checkpoint reads and exposes rollback conflicts and redo', async () => {
    expect((await call('sessions/session-1/checkpoints', 'GET', undefined, false)).status).toBe(401)
    expect(services.checkpoints.list).not.toHaveBeenCalled()
    expect((await call('sessions/session-1/checkpoints')).status).toBe(200)
    expect(services.checkpoints.list).toHaveBeenCalledWith('session-1')
    const conflicts = [{ path: 'note.txt', reason: 'modified-externally' }]
    services.checkpoints.rollback.mockRejectedValueOnce(Object.assign(new TzsError('conflict', V03_ERROR_CODES.E16), { conflicts }))
    const conflict = await call('sessions/session-1/checkpoints/rollback', 'POST', { turnSeq: 2, files: ['note.txt'] })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: { code: V03_ERROR_CODES.E16, conflicts } })
    const restored = await call('sessions/session-1/checkpoints/rollback', 'POST', { turnSeq: 2, force: true })
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({ undoCheckpointId: 'undo-1' })
    expect((await call('sessions/session-1/checkpoints/redo', 'POST', { undoCheckpointId: 'undo-1' })).status).toBe(200)
    expect(services.checkpoints.redo).toHaveBeenCalledWith('session-1', 'undo-1')
  })

  it('publishes failover configuration, credential degradation, and the LM Studio probe', async () => {
    expect(await (await call('llm/failover')).json()).toMatchObject({ autoFailoverEnabled: false })
    const settings = { autoFailoverEnabled: true, failoverChain: [{ provider: 'ollama', modelId: 'test' }] }
    expect(await (await call('llm/failover', 'PUT', settings)).json()).toEqual(settings)
    expect(await (await call('llm/health')).json()).toMatchObject({ sealing: { degraded: true, policy: 'warn-plaintext' } })
    expect((await call('llm/local/probe', 'POST', { provider: 'lm-studio' })).status).toBe(200)
    expect(services.llm.probe).toHaveBeenCalledWith('lm-studio')
    expect((await call('llm/local/probe', 'POST', { provider: 'remote' })).status).toBe(400)
  })

  it('validates automation controls and returns 404 for an unknown run', async () => {
    expect((await call('autoloop/status')).status).toBe(200)
    expect((await call('autoloop/why?runId=missing')).status).toBe(404)
    expect(await (await call('autoloop/why?runId=known')).json()).toEqual({ runId: 'known' })
    expect((await call('autoloop/wakeups?rule=brief')).status).toBe(200)
    for (const action of ['pause', 'resume', 'replay']) {
      expect((await call('autoloop/' + action, 'POST', { rule: 'brief', since: 123 })).status).toBe(200)
    }
    expect((await call('autoloop/answer', 'POST', { cardId: 'card', choice: 0 })).status).toBe(200)
    expect(services.autoloop.mutate).toHaveBeenLastCalledWith({ action: 'answer', cardId: 'card', choice: 0 }, 'root_user')
  })

  it('requires a scope on memory reads and writes', async () => {
    expect((await call('memory/entries')).status).toBe(400)
    expect((await call('memory/entries?scope=one&limit=10')).status).toBe(200)
    expect(services.memory.entries).toHaveBeenCalledWith('one', 10, undefined, undefined, undefined)
    expect((await call('memory/entries?scope=one&q=retry')).status).toBe(200)
    expect(services.memory.entries).toHaveBeenLastCalledWith('one', 25, undefined, undefined, 'retry')
    expect((await call('memory/entries?scope=one&q=%20')).status).toBe(400)
    expect((await call('memory/stats?scope=one')).status).toBe(200)
    for (const action of ['pin', 'archive', 'rollback', 'consolidate']) {
      expect((await call('memory/' + action, 'POST', { memoryId: 'm1', pinned: true })).status).toBe(400)
      expect((await call('memory/' + action, 'POST', { scope: 'one', memoryId: 'm1', pinned: true })).status).toBe(200)
    }
  })

  it('returns a bounded index and forwards the same options to pages and full', async () => {
    const index = await (await call('sessions/session-1/index')).text()
    expect(Buffer.byteLength(index)).toBeLessThanOrEqual(PAGED_SESSION_BUDGET.maxResponseBytes)
    expect(JSON.parse(index)).toMatchObject({ items: expect.arrayContaining([{ seq: 1, kind: 'user/message',
      preview: '汉'.repeat(280), parentSeq: 0 }]), nextCursor: expect.any(String) })
    for (const endpoint of ['pages', 'full']) {
      const page = await call(`sessions/session-1/${endpoint}?cursor=2&limit=4&seqs=3,5`)
      expect(await page.json()).toMatchObject({ nextCursor: '5' })
      expect(services.history.page).toHaveBeenLastCalledWith('session-1', {
        cursor: '2', limit: 4, seqs: [3, 5], includeInternal: false,
      })
    }
    services.history.page.mockRejectedValueOnce(new TzsError('corrupt', V03_ERROR_CODES.E32))
    const corrupt = await call('sessions/session-1/full')
    expect(corrupt.status).toBe(422)
    expect(await corrupt.json()).toMatchObject({ error: { code: V03_ERROR_CODES.E32 } })
  })

  it('writes exactly the checked UTF-8 page and rejects an over-budget item before sending it', async () => {
    const text = '🌺漢' + String.fromCharCode(0, 34, 92, 0xd800, 0xdc01, 0xdc02)
    const item = { seq: 3, kind: 'user/message', preview: text, parts: [{ kind: 'text', text }], truncated: false } as const
    const page = { kind: 'full', items: [item, { ...item, seq: 5 }], nextCursor: '5' } as const
    const expected = JSON.stringify(page)
    services.history.page.mockResolvedValueOnce(page)
    const actual = await call('sessions/session-1/pages')
    expect(actual.status).toBe(200)
    expect(Number(actual.headers.get('content-length'))).toBe(Buffer.byteLength(expected))
    expect(await actual.text()).toBe(expected)

    const huge = { ...item, parts: [{ kind: 'text' as const, text: 'x'.repeat(PAGED_SESSION_BUDGET.maxMessageBytes) }] }
    services.history.page.mockResolvedValueOnce({ kind: 'full', items: [huge], nextCursor: null })
    const refused = await call('sessions/session-1/pages')
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ error: { code: 'budget-exceeded' } })
  })
  it('maps doctor redaction errors and dispatches an authenticated kill', async () => {
    expect((await call('diagnostics/checks')).status).toBe(200)
    expect((await call('diagnostics/bundle', 'POST')).status).toBe(200)
    services.diagnostics.bundle.mockRejectedValueOnce(new TzsError('redaction', V03_ERROR_CODES.E28))
    const rejected = await call('diagnostics/bundle', 'POST')
    expect(rejected.status).toBe(422)
    expect(await rejected.json()).toMatchObject({ error: { code: V03_ERROR_CODES.E28 } })
    expect(await (await call('cua/kill', 'POST')).json()).toEqual({ killed: true })
    expect(services.killCua).toHaveBeenCalledTimes(1)
  })

  it.each([
    [V03_ERROR_CODES.E20, 503], [V03_ERROR_CODES.E21, 422],
    [V03_ERROR_CODES.E26, 403], [V03_ERROR_CODES.E31, 409],
  ])('maps %s to a structured HTTP response', async (code, status) => {
    services.llm.probe.mockRejectedValueOnce(new TzsError('private context', code))
    const response = await call('llm/local/probe', 'POST', { provider: 'ollama' })
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ error: { code, traceId: expect.any(String) } })
  })
})
