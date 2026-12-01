/**
 * S16-5 b5: a package that leaves the boot graph gives its module references back.
 *
 * Stylesheet text and DOM listeners each have their own owner and their own
 * release test (see the renderer's document-styles spec). What this file pins is
 * the module table: the row that leaves the graph must lose its materialized
 * record in `loadCache` and its registered factory, while a package the
 * remaining rows still request keeps both. The check runs against a real
 * `ClientModuleSystem` under a real Loader, because the table is only pruned at
 * the end of an `entries` reconciliation — there is no separate unload hook.
 */
import { Context } from '@tzs/cordis'
import Loader from '@tzs/cordis-plugin-loader'
import { expect, it } from 'vitest'
import * as modulesClient from '../src/client/index.ts'
import type { ClientModuleLoaderTarget, ClientModuleSystem, WebBootGraph } from '../src/client/index.ts'

const MODULES_ID = '@tzs/client-modules'
const KEEP = '@fixture/loadcache-keep'
const DROP = '@fixture/loadcache-drop'
const SHARED = '@fixture/loadcache-shared'

/** Document-relative combo reference, the form the page requests. */
function comboUrl(ids: readonly string[], rev: string): string {
  return `plugins/??${ids.map(id => `${id}/client.js`).join(',')}&rev=${rev}`
}

/** Dependencies each fixture row requests, so pruning has a real edge to follow. */
const EXTERNAL: Readonly<Record<string, readonly string[]>> = {
  [KEEP]: [SHARED],
  [DROP]: [SHARED],
  [SHARED]: [],
}

/** A served graph over `ids`, shaped like the Host's: bootstrap row plus application rows. */
function graph(ids: readonly string[]): WebBootGraph {
  const entries = [MODULES_ID, ...ids].map((id, index) => ({
    id,
    url: comboUrl([id], `r${String(index)}`),
    rev: `r${String(index)}`,
    ...(EXTERNAL[id] === undefined ? {} : { external: [...EXTERNAL[id]] }),
  }))
  return {
    rev: `graph:${ids.join(',')}`,
    entries,
    batches: [
      { phase: 'bootstrap', url: comboUrl([MODULES_ID], 'boot'), rev: 'boot', entries: [MODULES_ID] },
      { phase: 'application', url: comboUrl(ids, 'app'), rev: 'app', entries: [...ids] },
    ],
  }
}

/** One plugin-shaped factory per fixture row; the Loader only needs `apply`. */
function factoryFor(id: string): () => Record<string, unknown> {
  return () => ({ name: id, inject: [], apply() {} })
}

it('S16-5 b5 drops the loadCache record and the factory of a row that left the graph', async () => {
  const boot = graph([KEEP, DROP, SHARED])
  // Same facade shape the HTML installs: queue in, live registration out.
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue: [],
    load() {},
    create(options) {
      return modulesClient.createClientModuleSystem(
        target,
        { id: MODULES_ID, exports: modulesClient as unknown as Record<string, unknown> },
        options,
      )
    },
  }
  // One application batch carries every row, so one transport call registers all three.
  const loadBundle = async (url: string): Promise<void> => {
    for (const id of [KEEP, DROP, SHARED]) {
      if (!url.includes(`${id}/client.js`)) continue
      target.load({ id, factory: factoryFor(id) })
    }
  }
  const system: ClientModuleSystem = target.create({ boot, staticModules: [], loadBundle })
  const ctx = new Context()
  try {
    await ctx.plugin(Loader)
    const loader = ctx.loader
    loader.internal = system as never
    await system.entries.start(loader, system.manifest)

    // Precondition: all three fixture rows are materialized and owned by a Loader entry.
    for (const id of [KEEP, DROP, SHARED]) expect(system.loadCache.has(id), id).toBe(true)
    expect([...loader.entries()].map(entry => entry.options.name))
      .toEqual(expect.arrayContaining([KEEP, DROP, SHARED]))

    await system.entries.sync(graph([KEEP, SHARED]))

    // The dropped row is gone from the graph, from the Loader, from the module table, and from the factory table.
    expect(system.manifest.modules.map(row => row.id)).not.toContain(DROP)
    expect([...loader.entries()].map(entry => entry.options.name)).not.toContain(DROP)
    expect(system.loadCache.has(DROP)).toBe(false)
    expect([...system.activeRecords()].map(record => record.id)).not.toContain(DROP)
    // A stale factory would make this throw "duplicate factory registration".
    expect(() => { target.load({ id: DROP, factory: factoryFor(DROP) }) }).not.toThrow()

    // The still-requested dependency keeps its record: pruning follows edges, it does not empty the table.
    expect(system.loadCache.has(SHARED)).toBe(true)
    expect(system.loadCache.has(KEEP)).toBe(true)
    expect(system.entries.state.getSnapshot().failures).toEqual([])
  } finally {
    await system.dispose()
    await ctx.fiber.dispose()
  }
})
