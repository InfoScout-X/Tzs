/**
 * S16 / M9 (D5): plugins must register against the LlmService the management
 * API reads.
 *
 * `startDesktopLlmRuntime` owns one `LlmService` and hands its port to the
 * management API (`apps/desktop-host/src/llm-runtime.ts`). Cordis keeps a
 * separate service table per root, so `DesktopPluginHost` used to boot a second
 * `LlmService` for the plugin tree and every `ctx.llm.registerAdapter` call from
 * an external plugin landed in a catalog nothing could read. The Host now takes
 * the runtime's instance and publishes it into its own boot (`plugin-host.ts`
 * `ensureLoader`), which is what this spec pins: a dropped `sharedLlm` argument
 * or a re-added `hostCtx.plugin(LlmService)` puts the adapter back into the
 * invisible catalog and the assertion on `listAdapters` fails here instead of
 * on a user's model picker.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import { LlmService } from '@tzs/llm'
import { createLlmManagementPort, startHost } from '@tzs/api'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRunStore, ReactLoopWorkerAdapter } from '@tzs/worker-runtime'
import { DirectChatService } from '../src/direct-chat.ts'
import { DesktopPluginHost } from '../src/plugin-host.ts'
import { startDesktopLlmRuntime } from '../src/llm-runtime.ts'
import { createDesktopWorkbench } from '../src/workbench.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PROVIDER = 'shared-probe'

/** A host entry that registers one adapter — the same call an external DSH plugin makes. */
function catalogPlugin(dir: string, provider = PROVIDER, name = 'catalog-plugin'): string {
  const path = join(dir, name)
  mkdirSync(path)
  writeFileSync(join(path, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module', main: './index.js',
  }))
  writeFileSync(join(path, 'index.js'), `
export const name = '${name}'
export const inject = ['llm']
const MODELS = [{ provider: '${provider}', id: '${provider}-alpha', name: 'Shared Probe Alpha' }]
const adapter = {
  providerInfo: (provider) => ({ id: provider, name: 'Shared Probe' }),
  providerRetryPolicy: () => undefined,
  listModels: async (provider) => MODELS.filter((model) => model.provider === provider),
  resolveModel: async (provider, model) => ({
    provider, id: model, name: 'Shared Probe Alpha', context: { contextWindow: 32000 }, defaultMaxTokens: 2048,
  }),
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }
  },
  async *stream() {
    const text = 'external adapter reply'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
  complete: async () => { throw new Error('fixture cannot complete') },
}
export function apply(ctx) {
  const release = ctx.llm.registerAdapter(['${provider}'], adapter)
  ctx.effect(() => release)
}
`)
  return path
}

describe('S16 D5: external plugin adapters reach the management API catalog', () => {
  it('publishes the runtime LlmService into the plugin tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-shared-llm-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    // Exactly what `startDesktopLlmRuntime` boots: its own root, its own LlmService.
    const llmCtx = new Context()
    await llmCtx.plugin(LlmService)
    cleanups.push(() => llmCtx.fiber.dispose())
    const llm = llmCtx.get('llm')!
    const port = createLlmManagementPort(llm)

    const host = new DesktopPluginHost(dir, llm)
    cleanups.push(() => host.dispose())

    const before = port.listProviders().map(entry => entry.id)
    expect(before).not.toContain(PROVIDER)

    const record = await host.load(catalogPlugin(dir))
    expect(record.hostLoaded).toBe(true)

    // The catalog the management API serves, not the plugin tree's private one.
    expect(port.listProviders().map(entry => entry.id)).toContain(PROVIDER)
    expect(port.listModels({ provider: PROVIDER, includeHidden: true }).map(model => model.id))
      .toEqual([`${PROVIDER}-alpha`])

    // Unloading the plugin releases the adapter registration from that same catalog.
    await host.unload('catalog-plugin')
    expect(port.listProviders().map(entry => entry.id)).not.toContain(PROVIDER)
    expect(port.listModels({ includeHidden: true }).filter(model => model.provider === PROVIDER)).toEqual([])
  }, 60_000)
  it('shadows bundled WorkBuddy and OFM by live provider registration and restores user preferences', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-model-shadow-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const store = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    cleanups.push(() => store.close())
    const runtime = await startDesktopLlmRuntime({ stateDir: dir, runStore: store, byokAdapters: [] })
    cleanups.push(() => runtime.dispose())
    const host = new DesktopPluginHost(dir, runtime.llm)
    cleanups.push(() => host.dispose())
    const bench = createDesktopWorkbench({ stateDir: dir, runStore: store, pluginHost: host, modelPlugins: runtime.modelPlugins })
    cleanups.push(() => bench.closePluginLifecycle())
    const notifications: number[] = []
    const stopNotifications = runtime.ctx.on('llm/adapters-updated', () => { notifications.push(1) })
    cleanups.push(() => { stopNotifications() })
    const providers = [
      { name: 'external-workbuddy-fixture', provider: 'workbuddy', bundled: 'llm-workbuddy' },
      { name: 'external-ofm-fixture', provider: 'our-free-model', bundled: 'llm-our-free-model' },
    ]
    const state = (id: string): string | undefined => bench.listPlugins().find(plugin => plugin.id === id)?.state
    for (const { name, provider, bundled } of providers) {
      expect(state(bundled)).toBe('active')
      const before = notifications.length
      expect(await bench.registerLocalPlugin(catalogPlugin(dir, provider, name))).toMatchObject({ hostLoaded: true })
      expect(notifications.length).toBeGreaterThan(before)
      expect(state(bundled)).toBe('external-active')
      expect(runtime.llm.getProvider(provider)).toBeUndefined()
      expect(runtime.port.listModels({ provider }).map(model => model.id)).toEqual([provider + '-alpha'])
    }
    runtime.port.setDefaultModel?.({ provider: 'workbuddy', modelId: 'workbuddy-alpha' })
    expect(runtime.port.getDefaultModel?.()).toMatchObject({ provider: 'workbuddy', modelId: 'workbuddy-alpha' })
    expect(runtime.port.getSuperAgentDefaultModel?.()).toEqual({ model: null, source: 'unset' })
    await bench.togglePlugin('llm-our-free-model', false)
    await bench.togglePlugin(providers[1]!.name, false)
    expect(state('llm-our-free-model')).toBe('disabled')
    expect(runtime.port.listModels({ provider: 'our-free-model' })).toEqual([])
    // The loader can unwind its own client-mount deadline independently of a workbench call.
    await host.unload(providers[0]!.name)
    await expect.poll(() => state('llm-workbuddy')).toBe('active')
    expect(runtime.llm.getProvider('workbuddy')).toBeDefined()
    await bench.togglePlugin('llm-workbuddy', false)
    expect(runtime.port.listModels()).toEqual([])
    expect(runtime.port.getDefaultModel?.()).toBeUndefined()
    expect(store.getDefaultLlmConfig()).toMatchObject({ provider: 'workbuddy', modelId: 'workbuddy-alpha' })
  }, 60_000)
  it('selects and streams from a plugin-owned model without registering a self-referencing route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-shared-turn-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const stateDirectory = join(dir, 'state')
    const spillDirectory = join(dir, 'spill')
    const workspace = join(dir, 'workspace')
    for (const path of [stateDirectory, spillDirectory, workspace]) mkdirSync(path)

    const ctx = new Context()
    await ctx.plugin(LlmService)
    cleanups.push(() => ctx.fiber.dispose())
    const llm = ctx.llm
    const runStore = new AgentRunStore(join(stateDirectory, 'agent-runs.sqlite'))
    cleanups.push(() => runStore.close())
    const directChat = new DirectChatService({
      stateDir: stateDirectory, spillDir: spillDirectory, runStore, llm, llmService: llm,
    })
    cleanups.push(() => directChat.dispose())
    const plugins = new DesktopPluginHost(stateDirectory, llm)
    cleanups.push(() => plugins.dispose())
    const host = await startHost({
      stateDirectory,
      spillDirectory,
      activeSessions: () => directChat.countActiveSessions(),
      directChat: directChat.port,
      llm: createLlmManagementPort(llm),
      listen: { port: 0, fallbackHandler: (req, res, admit) => plugins.handleRpc(req, res, admit) },
      configureRuntime: async () => { await plugins.start(directChat); return {} },
    })
    cleanups.push(() => host.shutdown())
    expect((await plugins.load(catalogPlugin(dir))).hostLoaded).toBe(true)
    const model = PROVIDER + '-alpha'
    expect(llm.getProvider(PROVIDER)).toBeUndefined()
    expect(llm.listModels({ provider: PROVIDER }).map(row => row.id)).toEqual([model])

    const headers = {
      authorization: 'Bearer ' + host.ready.token,
      'x-tzs-request': '1',
      'content-type': 'application/json',
    }
    const rpc = async (method: string, request?: object): Promise<unknown> => {
      const response = await fetch(host.ready.origin + '/api/' + method, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args: request === undefined ? {} : { request } } }),
      })
      expect(response.status).toBe(200)
      return await response.json()
    }

    const checkCatalog = async (expected: string[]) => {
      const rpcCatalog = await rpc('session/modelCatalog') as {
        result: { ok: boolean; value: { groups: { id: string; models: { id: string }[] }[] } }
      }
      expect(rpcCatalog.result.ok).toBe(true)
      const rpcKeys = rpcCatalog.result.value.groups
        .flatMap(group => group.models.map(item => group.id + '/' + item.id)).sort()
      const rest = await fetch(host.ready.origin + '/api/v1/llm/models', { headers })
      expect(rest.status).toBe(200)
      const body = await rest.json() as { items: { provider: string; id: string }[] }
      expect(body.items.map(item => item.provider + '/' + item.id).sort()).toEqual(rpcKeys)
      expect(rpcKeys).toEqual(expected)
    }
    await checkCatalog([PROVIDER + '/' + model])

    const { sessionId } = await directChat.port.createSession({ workspaceDir: workspace })
    expect(await rpc('session/selectModel', { sessionId, provider: PROVIDER, model })).toMatchObject({
      result: { ok: true, value: { selected: { provider: PROVIDER, model } } },
    })
    const prompt = { sessionId, requestId: 's16-plugin-first-turn', mode: 'queue', content: [{ type: 'text', text: 'hello adapter' }] }
    expect(await rpc('session/prompt', prompt)).toMatchObject({ result: { ok: true, value: { accepted: true } } })
    await expect.poll(async () => {
      const detail = await directChat.port.getSession(sessionId)
      return detail.turnState === 'idle' && detail.events.some(event =>
        event.kind === 'text-delta' && JSON.stringify(event.payload).includes('external adapter reply'))
    }, { timeout: 12_000 }).toBe(true)
    expect(llm.getProvider(PROVIDER)).toBeUndefined()
    expect(llm.listModels({ provider: PROVIDER }).map(row => row.id)).toEqual([model])

    await plugins.unload('catalog-plugin')
    expect(await rpc('session/prompt', { ...prompt, requestId: 's16-plugin-unloaded' })).toMatchObject({
      result: { ok: false, error: { code: 'session/model-unavailable' } },
    })
    expect(llm.listModels({ provider: PROVIDER })).toEqual([])
    await checkCatalog([])
  }, 60_000)

  it('runs a Worker bound to an external model without wrapping the shared route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-shared-worker-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const workspaceDir = join(dir, 'workspace')
    mkdirSync(workspaceDir)
    const ctx = new Context()
    await ctx.plugin(LlmService)
    cleanups.push(() => ctx.fiber.dispose())
    const llm = ctx.llm
    const runStore = new AgentRunStore(join(dir, 'agent-runs.sqlite'))
    cleanups.push(() => runStore.close())
    const plugins = new DesktopPluginHost(dir, llm)
    cleanups.push(() => plugins.dispose())
    expect((await plugins.load(catalogPlugin(dir))).hostLoaded).toBe(true)
    const worker = new ReactLoopWorkerAdapter({ stateDir: dir, runStore, llm, llmService: llm })
    cleanups.push(() => worker.dispose())
    const id = randomUUID()
    const origin = randomUUID()
    const timestamp = new Date().toISOString()
    runStore.setTicketConfig({ ticketId: id, workspaceDir, provider: PROVIDER, modelId: PROVIDER + '-alpha' })
    const result = await worker.launchTurn({
      ticketId: id, sessionId: 'worker-' + id, attempt: 1, assignmentId: randomUUID(), leaseEpoch: 1,
      inputs: [], toolSurface: [],
      ticket: {
        id, title: 'Work through the external adapter', decisionId: randomUUID(),
        origin: { triggerId: origin, triggerIds: [origin] }, channels: [], assignments: [],
        createdAt: timestamp, updatedAt: timestamp, revision: 1,
        mandate: {
          strength: 'explicit', policyVersion: 'test', basis: { via: 'addressed', addressed: 'direct' },
          actor: { id: 'test', source: 'local' }, scope: 'workspace',
        },
      },
    })
    expect(result.report, result.summary).toBe('ready')
    expect(result.summary).toContain('external adapter reply')
    expect(llm.getProvider(PROVIDER)).toBeUndefined()
    expect(llm.listModels({ provider: PROVIDER }).map(row => row.id)).toEqual([PROVIDER + '-alpha'])
  }, 60_000)

})
