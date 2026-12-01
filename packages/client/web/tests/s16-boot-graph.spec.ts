/**
 * S16-2 b1: the page consumes the Host boot graph.
 *
 * The served page receives `window.__ModuleLoader__` (queue form, built by the
 * inline script from `bootInjections`) plus `window.__TZS_BOOT__`. This test
 * replays that exact handoff: it executes the real inline queue script, queues
 * the bootstrap registration the way a batch script would, and then requires
 * `prepareDesktopClientModules()` to hand `bootClient` a module system that
 * creates every graph row exactly once.
 */
// @vitest-environment jsdom
import { Context } from '@tzs/cordis'
import { expect, it, vi } from 'vitest'
import type { WebBootGraph } from '@tzs/client-modules/client'
import * as modulesClient from '@tzs/client-modules/client'
import { bootInjections } from '@tzs/client-modules'
import { prepareDesktopClientModules } from '../src/index.ts'
import { bootClient } from '../src/boot-client.ts'

const BOOTSTRAP_ID = '@tzs/client-modules'
// `prepareDesktopClientModules` prefetches the renderer, so a served graph always carries it.
const ROW_IDS = ['@tzs/client-ui-renderer', '@tzs/client-ui-theme', '@tzs/client-ui-slots', '@tzs/client-locale'] as const

/** A graph shaped like the served one: one bootstrap row, plus plugin rows. */
function graph(): WebBootGraph {
  const entries = [BOOTSTRAP_ID, ...ROW_IDS].map((id, index) => ({
    id,
    url: `plugins/??${id}/client.js&rev=rev${String(index)}`,
    rev: `rev${String(index)}`,
    ...(id === BOOTSTRAP_ID ? { immediately: true } : {}),
  }))
  return {
    rev: 's16-boot-graph',
    release: { version: '0.1.0', commit: 's16-b2' },
    entries,
    batches: [
      { phase: 'bootstrap', url: `plugins/??${BOOTSTRAP_ID}/client.js&rev=rev0`, rev: 'rev0', entries: [BOOTSTRAP_ID] },
      { phase: 'application', url: 'plugins/??@tzs/client-ui-theme/client.js,@tzs/client-ui-slots/client.js,@tzs/client-locale/client.js&rev=rev1', rev: 'rev1', entries: [...ROW_IDS] },
    ],
  }
}

/** Install the served globals: run the real inline queue script, then queue registrations. */
function installPage(graphValue: WebBootGraph): void {
  const g = globalThis as unknown as Record<string, unknown>
  g['__TZS_BOOT__'] = graphValue
  const inline = bootInjections(graphValue).find(row => row.kind === 'script')
  if (inline === undefined || inline.kind !== 'script') throw new Error('bootInjections produced no inline queue script')
  new Function(inline.text)()
  const target = g['__ModuleLoader__'] as { pendingQueue: unknown[]; mode: string }
  expect(target.mode).toBe('queue')
  target.pendingQueue.push({ id: BOOTSTRAP_ID, factory: () => modulesClient })
  for (const id of ROW_IDS) {
    target.pendingQueue.push({ id, factory: () => ({ name: id, inject: [], apply() {} }) })
  }
}

it('S16-2 b1 boots the served graph through the queue target and starts entries once', async () => {
  const graphValue = graph()
  installPage(graphValue)
  const ctx = new Context()
  try {
    const prepared = await prepareDesktopClientModules()
    if (prepared === undefined) throw new Error('the page carried a Host graph, so prepareDesktopClientModules must return the module system')

    // The graph arrives split into two views of the same rows, not two halves of a sum.
    expect(prepared.manifest.modules.length).toBe(graphValue.entries.length)
    expect(prepared.manifest.plugins.length).toBe(graphValue.entries.length)
    expect(prepared.manifest.modules.map(row => row.id).sort()).toEqual(graphValue.entries.map(entry => entry.id).sort())

    const states: [string, string][] = []
    await bootClient({ ctx, modules: prepared.modules, manifest: prepared.manifest, onEntryState: (name, state) => { states.push([name, state]) } })

    // `@tzs/client-modules` bound the module system and the config resolver.
    expect(ctx.get('modules')).toBe(prepared.modules)
    expect(ctx.get('config')).toBeDefined()
    expect([...prepared.modules.entries.state.getSnapshot().failures]).toEqual([])
    for (const id of [BOOTSTRAP_ID, ...ROW_IDS]) expect(states.some(([name]) => name === id)).toBe(true)

    // Exactly one `start` reached the module system: a second one is the documented error.
    const loader = ctx.loader
    expect(() => prepared.modules.entries.start(loader, prepared.manifest)).toThrow('client-modules: entries already started')
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('S16-2 b1 returns undefined when the page has no Host graph', async () => {
  const g = globalThis as unknown as Record<string, unknown>
  g['__ModuleLoader__'] = { mode: 'live' }
  const ctx = new Context()
  try {
    await expect(prepareDesktopClientModules()).resolves.toBeUndefined()
    expect(g['__TZS_MODULE_LOADER__']).toBeDefined()
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})
