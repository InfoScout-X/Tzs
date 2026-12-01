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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import { LlmService } from '@tzs/llm'
import { createLlmManagementPort } from '@tzs/api'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PROVIDER = 'shared-probe'

/** A host entry that registers one adapter — the same call an external DSH plugin makes. */
function catalogPlugin(dir: string): string {
  const path = join(dir, 'catalog-plugin')
  mkdirSync(path)
  writeFileSync(join(path, 'package.json'), JSON.stringify({
    name: 'catalog-plugin', version: '1.0.0', type: 'module', main: './index.js',
  }))
  writeFileSync(join(path, 'index.js'), `
export const name = 'catalog-plugin'
export const inject = ['llm']
const MODELS = [{ provider: '${PROVIDER}', id: '${PROVIDER}-alpha', name: 'Shared Probe Alpha' }]
const adapter = {
  providerInfo: (provider) => ({ id: provider, name: 'Shared Probe' }),
  providerRetryPolicy: () => undefined,
  listModels: async (provider) => MODELS.filter((model) => model.provider === provider),
  resolveModel: async (provider, model) => ({
    provider, id: model, name: 'Shared Probe Alpha', context: { contextWindow: 32000 }, defaultMaxTokens: 2048,
  }),
  async *stream() {},
  complete: async () => { throw new Error('fixture cannot complete') },
}
export function apply(ctx) {
  const release = ctx.llm.registerAdapter(['${PROVIDER}'], adapter)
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
})
