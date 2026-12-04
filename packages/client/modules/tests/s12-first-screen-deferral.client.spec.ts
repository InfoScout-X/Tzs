/**
 * S12 first screen: the eager closure and the deferred tier.
 *
 * §12.4 caps the first screen at 6,000,000 decoded JS bytes, and 77 self-contained
 * client bundles sit far above it. The Host therefore batches only the closure the
 * first screen waits on (the critical entry names and the `immediately` rows, plus
 * everything they `inject`), and the page releases the rest at idle. These checks
 * pin the split itself, the manifest that carries it, and the release path that
 * makes the deferred rows reachable.
 */
import { Context } from '@tzs/cordis'
import Loader from '@tzs/cordis-plugin-loader'
import { describe, expect, it } from 'vitest'
import { bootInjections, eagerEntryIds } from '../src/index.ts'
import * as modulesClient from '../src/client/index.ts'
import type { ClientModuleLoaderTarget, ClientModuleSystem, WebBootEntry, WebBootGraph } from '../src/client/index.ts'

const MODULES_ID = '@tzs/client-modules'
const CRITICAL = '@tzs/client-ui-chat'
const DEFERRED = '@fixture/s12-deferred'

/** Document-relative combo reference, the form the page requests. */
function comboUrl(ids: readonly string[], rev: string): string {
  return `plugins/??${ids.map(id => `${id}/client.js`).join(',')}&rev=${rev}`
}

/** One row per id, with the `inject` edges the caller declares. */
function row(id: string, inject: readonly string[] = [], immediately = false): WebBootEntry {
  return {
    id,
    url: comboUrl([id], `r-${id}`),
    rev: `r-${id}`,
    ...(inject.length === 0 ? {} : { inject: [...inject] }),
    ...(immediately ? { immediately: true } : {}),
  }
}

describe('S12 eager closure', () => {
  it('follows inject edges from the critical rows and leaves the rest out', () => {
    const entries = [row(MODULES_ID), row(CRITICAL, ['@tzs/client-ui-renderer']), row('@tzs/client-ui-renderer'), row(DEFERRED)]
    const eager = eagerEntryIds(entries)
    expect([...eager].sort()).toEqual([CRITICAL, MODULES_ID, '@tzs/client-ui-renderer'].sort())
    expect(eager.has(DEFERRED)).toBe(false)
  })

  it('keeps an immediately row and everything it injects', () => {
    const entries = [row(MODULES_ID), row('@tzs/api-gateway', ['@tzs/typert-registry'], true), row('@tzs/typert-registry'), row(DEFERRED)]
    const eager = eagerEntryIds(entries)
    expect(eager.has('@tzs/api-gateway')).toBe(true)
    expect(eager.has('@tzs/typert-registry')).toBe(true)
    expect(eager.has(DEFERRED)).toBe(false)
  })

  it('falls back to every row when the roster carries no critical entry', () => {
    // A fixture roster has no @tzs/client-ui-chat, so an empty closure would defer the
    // whole page; the graph then loads eagerly instead of rendering nothing.
    const entries = [row('@fixture/one'), row('@fixture/two')]
    expect([...eagerEntryIds(entries)].sort()).toEqual(['@fixture/one', '@fixture/two'])
  })
})

describe('S12 deferred manifest', () => {
  /** A graph whose application batch carries only the eager row. */
  const graph: WebBootGraph = {
    rev: 's12-graph',
    entries: [row(MODULES_ID), row(CRITICAL, ['@tzs/client-ui-renderer']), row('@tzs/client-ui-renderer'), row(DEFERRED)],
    batches: [
      { phase: 'bootstrap', url: comboUrl([MODULES_ID], 'boot'), rev: 'boot', entries: [MODULES_ID] },
      { phase: 'application', url: comboUrl([CRITICAL, '@tzs/client-ui-renderer'], 'app'), rev: 'app', entries: [CRITICAL, '@tzs/client-ui-renderer'] },
    ],
  }

  it('marks the rows outside every batch deferred and keeps their single-row URL', () => {
    const manifest = modulesClient.parseBootManifest(graph)
    const deferredRow = manifest.plugins.find(plugin => plugin.id === DEFERRED)
    expect(deferredRow?.deferred).toBe(true)
    const module = manifest.modules.find(entry => entry.id === DEFERRED)
    // No batch carries it, so its single-row combo reference becomes the arrival target.
    expect(module?.initialUrl).toBe(comboUrl([DEFERRED], `r-${DEFERRED}`))
    expect(manifest.plugins.find(plugin => plugin.id === CRITICAL)?.deferred).toBe(false)
  })

  it('never preloads a deferred row', () => {
    const preloads = bootInjections(graph).flatMap(entry => entry.kind === 'script-preload' ? [entry.src] : [])
    expect(preloads).toHaveLength(1)
    expect(preloads[0]).not.toContain(DEFERRED)
  })
})

describe('S12 deferred release', () => {
  const EAGER_FIXTURES = ['@fixture/s12-eager', '@fixture/s12-eager-dep']
  const LAZY_FIXTURES = ['@fixture/s12-late', '@fixture/s12-later']

  /** Eager row plus a deferred one, with the critical id present so the closure is non-empty. */
  function bootGraph(): WebBootGraph {
    const entries = [
      row(MODULES_ID),
      row(CRITICAL, EAGER_FIXTURES),
      ...EAGER_FIXTURES.map(id => row(id)),
      ...LAZY_FIXTURES.map(id => row(id)),
    ]
    return {
      rev: 's12-release',
      entries,
      batches: [
        { phase: 'bootstrap', url: comboUrl([MODULES_ID], 'boot'), rev: 'boot', entries: [MODULES_ID] },
        { phase: 'application', url: comboUrl([CRITICAL, ...EAGER_FIXTURES], 'app'), rev: 'app', entries: [CRITICAL, ...EAGER_FIXTURES] },
      ],
    }
  }

  it('creates only the eager rows until the page releases the tier', async () => {
    const target: ClientModuleLoaderTarget = {
      mode: 'queue',
      pendingQueue: [],
      load() {},
      create(options) {
        return modulesClient.createClientModuleSystem(target, { id: MODULES_ID, exports: modulesClient as unknown as Record<string, unknown> }, options)
      },
    }
    const loaded: string[] = []
    const loadBundle = async (url: string): Promise<void> => {
      for (const id of [CRITICAL, ...EAGER_FIXTURES, ...LAZY_FIXTURES]) {
        if (!url.includes(`${id}/client.js`)) continue
        loaded.push(id)
        target.load({ id, factory: () => ({ name: id, inject: [], apply() {} }) })
      }
    }
    const system: ClientModuleSystem = target.create({ boot: bootGraph(), staticModules: [], loadBundle })
    const ctx = new Context()
    try {
      await ctx.plugin(Loader)
      const loader = ctx.loader
      loader.internal = system as never
      await system.entries.start(loader, system.manifest)

      const active = (): string[] => [...loader.entries()].map(entry => entry.options.name)
      expect(active()).toEqual(expect.arrayContaining([CRITICAL, ...EAGER_FIXTURES]))
      for (const id of LAZY_FIXTURES) expect(active()).not.toContain(id)
      // A deferred row is never fetched by the initial pass, only created when released.
      for (const id of LAZY_FIXTURES) expect(loaded).not.toContain(id)

      await system.entries.releaseDeferred()

      for (const id of LAZY_FIXTURES) expect(active()).toContain(id)
      expect(system.entries.state.getSnapshot().failures).toEqual([])
      // Releasing twice reconciles to the same set rather than re-creating rows.
      const settled = active().length
      await system.entries.releaseDeferred()
      expect(active()).toHaveLength(settled)
    } finally {
      await system.dispose()
      await ctx.fiber.dispose()
    }
  })
})
