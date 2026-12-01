// @vitest-environment jsdom
import { Context } from '@tzs/cordis'
import { createClientModuleLoader } from '@tzs/client-web'
import { expect, it, vi } from 'vitest'
import type { PluginSummary } from '../src/api/host-client.ts'
import { ExternalClientPluginManager } from '../src/plugins/plugin-loader.ts'

it('S16 E waits for the client fiber and reports only the current generation', async () => {
  const ctx = new Context()
  const manager = new ExternalClientPluginManager()
  const loader = createClientModuleLoader()
  const append = document.head.appendChild.bind(document.head)
  const loaded = vi.spyOn(document.head, 'appendChild').mockImplementation(node => {
    append(node)
    if (node instanceof HTMLScriptElement) queueMicrotask(() => {
      const waitsForDependency = new URL(node.src).searchParams.get('generation') === 'old'
      loader.register('s16-client-proof', {
        name: 's16-client-proof',
        inject: waitsForDependency ? ['s16-test-dependency'] : [],
        apply() {},
      })
      node.dispatchEvent(new Event('load'))
    })
    return node
  })
  vi.stubGlobal('__TZS_MODULE_LOADER__', loader)
  const report = vi.fn(async () => {})
  const row = (generation: string): PluginSummary => ({
    id: 's16-client-proof', name: 's16-client-proof', version: '1.0.0', description: '', kind: 'external',
    enabled: true, hasClientUi: true, state: 'client_mounting', generation,
    clientUrl: `/modules/s16-client-proof/client.js?generation=${generation}`,
  })
  try {
    const pending = manager.sync(ctx, 'http://127.0.0.1:9020', [row('old')], report)
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1))
    expect(report).not.toHaveBeenCalled()
    const current = manager.sync(ctx, 'http://127.0.0.1:9020', [row('current')], report)
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(report).toHaveBeenCalled())
    expect(report.mock.calls).toEqual([['s16-client-proof', true, undefined, 'current']])
    const [active] = await Promise.all([current, pending])
    expect(active.activeIds).toEqual(new Set(['s16-client-proof']))
    await manager.sync(ctx, 'http://127.0.0.1:9020', [], report)
    expect(manager.getState().activeIds.size).toBe(0)
    expect(document.head.querySelector('[data-tzs-plugin-script]')).toBeNull()
  } finally {
    manager.disposeAll()
    await ctx.fiber.dispose()
    loaded.mockRestore()
    vi.unstubAllGlobals()
  }
})
