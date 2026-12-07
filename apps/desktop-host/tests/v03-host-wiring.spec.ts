// reuse-exempt: Exercises W2A composition with real persistence and in-process provider, Feishu, and desktop doubles.
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { credentialRef } from '@tzs/credentials'
import { ElectronSafeStorageBackend, UnavailableSealBackend } from '@tzs/credentials-os-seal'
import { MockDesktopUiaDriver } from '@tzs/desktop-cua'
import type { LlmRequest } from '@tzs/llm'
import { createOpenAICompatibleProvider, ProviderError, type ByokProviderAdapter } from '@tzs/llm-providers'
import type { ToolRunContext } from '@tzs/tools'
import { AgentRunStore } from '@tzs/worker-runtime'
import { displays, target, windowOf } from '../../../packages/execution/desktop-cua/tests/fixture.ts'
import { startAutoloop } from '../src/autoloop-runtime.ts'
import { startCua } from '../src/cua-runtime.ts'
import { startDesktopLlmRuntime } from '../src/llm-runtime.ts'
import { diagnosticsManagement, memoryManagement } from '../src/v03-management.ts'

let root: string
const dispose: (() => Promise<void> | void)[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tzs-v03-wiring-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  try {
    for (const release of dispose.splice(0).reverse()) await release()
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

function adapter(id: string, stream: ByokProviderAdapter['stream']): ByokProviderAdapter {
  const models = createOpenAICompatibleProvider({ id, models: [{ id: 'fake', tools: true, vision: true }] })
  return {
    id, displayName: id, routes: models.routes,
    listModels: () => models.listModels(),
    resolveModel: value => models.resolveModel(value),
    refreshModels: () => models.refreshModels(),
    complete: () => Promise.reject(new Error('Use the routed stream')),
    stream,
  }
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const chunks: T[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

it('persists BYOK routing, keeps disabled failover on the selected channel, and exposes manual candidates', async () => {
  const store = new AgentRunStore(join(root, 'runs.sqlite'))
  dispose.push(() => store.close())
  const primary = vi.fn(async function* () {
    yield { type: 'error' as const, error: ProviderError.normalize(undefined, 'EMPTY_RESPONSE') }
  })
  const fallback = vi.fn(async function* () {
    yield { type: 'text-delta' as const, text: 'fallback response' }
    yield { type: 'finish' as const, finishReason: 'stop' as const }
  })
  const adapters = [adapter('primary', primary), adapter('lm-studio', fallback)]
  const options = { stateDir: root, runStore: store, byokAdapters: adapters, sealer: new UnavailableSealBackend(), onSealWarning: vi.fn() }
  const runtime = await startDesktopLlmRuntime(options)
  dispose.push(() => runtime.dispose())
  expect(runtime.byok.settings().autoFailoverEnabled).toBe(false)
  const failoverChain = [{ provider: 'primary', modelId: 'fake' }, { provider: 'lm-studio', modelId: 'fake' }]
  await runtime.byok.configure({ autoFailoverEnabled: false, failoverChain })
  const request: LlmRequest = { model: 'fake', messages: [], metadata: { sessionId: 'test-session' } }
  const routed = runtime.llm.getProvider('primary')
  if (routed?.stream === undefined) throw new Error('Missing BYOK provider')
  await expect(collect(routed.stream(request))).rejects.toMatchObject({
    code: 'EMPTY_RESPONSE', manualCandidates: [{ providerId: 'lm-studio', modelId: 'fake' }],
  })
  expect(fallback).not.toHaveBeenCalled()
  expect(runtime.byok.takeFailure('test-session')).toMatchObject({
    manualCandidates: [{ providerId: 'lm-studio', modelId: 'fake' }],
  })
  await runtime.byok.configure({ autoFailoverEnabled: true, failoverChain })
  expect(await collect(routed.stream(request))).toContainEqual({ type: 'text-delta', text: 'fallback response' })
  expect(await runtime.byok.probe('lm-studio')).toMatchObject({ provider: 'lm-studio' })
  await runtime.dispose()
  const restarted = await startDesktopLlmRuntime(options)
  dispose.push(() => restarted.dispose())
  expect(restarted.byok.settings()).toEqual({ autoFailoverEnabled: true, failoverChain })
})

it('does not start a failover request through a provider removed mid-turn', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const primary = adapter('primary-live', async function* () {
    started.resolve()
    await release.promise
    yield { type: 'error', error: ProviderError.normalize(undefined, 'RATE_LIMIT') }
  })
  const fallback = vi.fn(async function* (request: LlmRequest) {
    yield { type: 'text-delta' as const, text: request.model }
    yield { type: 'finish' as const, finishReason: 'stop' as const }
  })
  const runtime = await startDesktopLlmRuntime({
    stateDir: root, byokAdapters: [primary],
    sealer: new UnavailableSealBackend(), onSealWarning: vi.fn(),
  })
  dispose.push(() => runtime.dispose())
  const remove = runtime.byok.register(adapter('removed-fallback', fallback))
  await runtime.byok.configure({
    autoFailoverEnabled: true,
    failoverChain: [
      { provider: primary.id, modelId: 'fake' },
      { provider: 'removed-fallback', modelId: 'fake' },
    ],
  })
  const routed = runtime.llm.getProvider(primary.id)
  if (routed?.stream === undefined) throw new Error('Missing BYOK provider')
  const attempts = collect(routed.stream({ model: 'fake', messages: [] }))
  const assertion = expect(attempts).rejects.toMatchObject({ code: V03_ERROR_CODES.E20 })
  await started.promise
  remove()
  release.resolve()
  await assertion
  expect(fallback).not.toHaveBeenCalled()
  expect(runtime.llm.getProvider('removed-fallback')).toBeUndefined()
})

it('uses strict OS sealing for the managed credential provider and observes unavailable fallback', async () => {
  const secureDir = join(root, 'sealed')
  const backend = new ElectronSafeStorageBackend({
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8').reverse(),
    decryptString: (bytes) => Buffer.from(bytes).reverse().toString('utf8'),
  })
  const sealer = vi.spyOn(backend, 'seal')
  const secure = await startDesktopLlmRuntime({ stateDir: secureDir, sealer: backend, byokAdapters: [] })
  dispose.push(() => secure.dispose())
  const ref = credentialRef('S24_TEST_CREDENTIAL')
  await secure.ctx.credentials.set(ref, 'credential-plain-fixture')
  const yaml = await readFile(join(secureDir, 'llm', '.credentials.yaml'), 'utf8')
  expect(yaml).toContain('tzs-sealed:')
  expect(yaml).not.toContain('credential-plain-fixture')
  expect(sealer).toHaveBeenCalledTimes(1)
  expect(secure.byok.sealing?.()).toMatchObject({ available: true, policy: 'strict', degraded: false })

  const warn = vi.fn()
  const fallback = await startDesktopLlmRuntime({ stateDir: root, sealer: new UnavailableSealBackend(), byokAdapters: [], onSealWarning: warn })
  dispose.push(() => fallback.dispose())
  expect(fallback.byok.sealing?.()).toMatchObject({ available: false, policy: 'warn-plaintext', degraded: true })
  expect(warn).toHaveBeenCalledTimes(1)
})

it('strictly scopes memory reads and mutations, and writes a redacted diagnostic ZIP', async () => {
  const store = new AmeMemoryStore(join(root, 'memory.sqlite'))
  dispose.push(() => store.close())
  for (const scope of ['one', 'two']) {
    store.applyOperation({ opType: 'create', memoryId: scope, actor: 'test', reason: 'seed', candidate: {
      scope, type: 'fact', entity: 'fixture', attribute: 'setting', valueText: scope,
      excerpt: 'Example memory', evidenceRefs: [{ sessionId: 'seed', seqRange: [1, 1] }],
    } })
  }
  const memory = memoryManagement(store)
  expect(memory.stats('one')).toMatchObject({ scope: 'one', total: 1 })
  expect(() => memory.mutate({ action: 'pin', scope: 'two', memoryId: 'one', pinned: true }, 'root_user'))
    .toThrow(expect.objectContaining({ code: 'not-found' }))
  expect(() => memory.entries('two', 10, undefined, 'one')).toThrow(expect.objectContaining({ code: 'not-found' }))
  memory.mutate({ action: 'pin', scope: 'one', memoryId: 'one', pinned: true }, 'root_user')
  expect(memory.entries('one', 10, undefined, 'one')).toMatchObject({
    items: [{ id: 'one', pinned: true, decayScore: expect.any(Number) }], history: expect.arrayContaining([expect.any(Object)]),
  })
  memory.mutate({ action: 'archive', scope: 'one', memoryId: 'one' }, 'root_user')
  memory.mutate({ action: 'rollback', scope: 'one', memoryId: 'one', targetVersion: 1 }, 'root_user')
  expect(store.getMemory('one')?.status).toBe('active')
  const diagnostics = diagnosticsManagement(root)
  expect(await diagnostics.checks()).toEqual(expect.any(Array))
  const summary = await diagnostics.bundle() as { bundlePath: string }
  expect((await readFile(summary.bundlePath)).subarray(0, 2).toString()).toBe('PK')
})

it('takes the Feishu callback lock once and degrades when lark is unavailable', async () => {
  const config = { workspaceDir: root, feishu: { userId: 'ou_test', answerers: ['ou_test'] } }
  const log = vi.fn()
  const dispatch = vi.fn(() => Promise.reject(new Error('Unexpected scheduled job')))
  const card = { sendCardMessage: async () => 'card-ref', patchCardMessage: async () => {} }
  const host = await startAutoloop(root, root, config, dispatch, log, {
    ...card,
    async *watchCardActions(signal) {
      await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
      yield undefined
    },
  })
  dispose.push(() => host.close())
  expect(await readFile(join(root, 'autoloop-feishu.lock'), 'utf8')).toContain(String(process.pid))
  await expect(startAutoloop(root, root, config, dispatch, log, {
    ...card, async *watchCardActions() { yield undefined },
  })).rejects.toMatchObject({ code: 'conflict' })
  await host.close()
  const fresh = join(root, 'without-lark')
  await mkdir(fresh)
  const degraded = await startAutoloop(fresh, root, config, dispatch, log, {
    ...card, async *watchCardActions() { yield await Promise.reject(new Error('lark unavailable')) },
  })
  dispose.push(() => degraded.close())
  await expect.poll(() => degraded.status()).toMatchObject({ feishu: 'unavailable' })
  expect(log).toHaveBeenCalledWith('Autoloop Feishu callback listener is unavailable')
  expect(() => degraded.why('missing')).toThrow(expect.objectContaining({ code: 'not-found' }))
})

it('dispatches a scheduled Autoloop turn and commits its receipt without a network provider', async () => {
  let now = Date.parse('2026-12-03T00:00:01.000Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const wire = vi.fn(async () => ({
    sessionId: 'scheduled-session', output: '\x60\x60\x60agent-autoloop\n{"outcome":"done"}\n\x60\x60\x60',
  }))
  const runtime = await startAutoloop(root, root, {
    workspaceDir: root,
    rules: [{ name: 'offline-schedule', agent: 'fixture', prompt: 'Compile the local note',
      when: { cron: '* * * * *', timeZone: 'UTC' } }],
  }, wire, vi.fn())
  dispose.push(() => runtime.close())
  now += 60_000
  await expect.poll(() => wire.mock.calls.length, { timeout: 5_000 }).toBe(1)
  await expect.poll(() => Object.values((runtime.status() as { runs: Record<string, unknown> }).runs), { timeout: 5_000 })
    .toEqual([expect.objectContaining({ state: 'done', sessionId: 'scheduled-session' })])
})

it('requires a trusted CUA arm and tainted approval, and interrupts a running desktop action', async () => {
  const driver = new MockDesktopUiaDriver({ displays, windows: [windowOf()], actionDelayMs: 2_000 })
  const sources = [{ windowHandle: target.windowHandle, processName: target.processName, windowTitle: target.windowTitle }]
  const runContext = { signal: new AbortController().signal } as ToolRunContext
  const args = { target, action: { kind: 'click', x: -780, y: 100 } }
  const unarmed = await startCua(sources, false, driver)
  dispose.push(() => unarmed.close())
  await expect(unarmed.tool(() => false, async () => true).execute(args, runContext)).rejects.toMatchObject({
    code: 'CUA_KILLED_OR_DENIED', reason: 'not-armed',
  })
  const runtime = await startCua(sources, true, driver)
  dispose.push(() => runtime.close())
  const approve = vi.fn(async () => true)
  const action = Promise.resolve(runtime.tool(() => true, approve).execute(args, runContext))
  const rejection = expect(action).rejects.toMatchObject({ code: 'CUA_KILLED_OR_DENIED', reason: 'killed' })
  await expect.poll(() => driver.started).toBe(1)
  const started = performance.now()
  runtime.kill()
  await rejection
  expect(performance.now() - started).toBeLessThan(100)
  expect(approve).toHaveBeenCalledTimes(1)
  expect(driver.actions).toHaveLength(0)
})
